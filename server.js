'use strict';

// Homey Web Dashboard proxy
//
// Serves the Web Dashboard frontend (github.com/stefan-schweiger/dev.schweiger.dashboard) and sits between the
// browsers and Homey:
//   - /api/*        is forwarded to Homey with the API key added here; the key never reaches a browser.
//   - /socket.io    is this server's own socket.io: it speaks Homey's realtime handshake to the browsers and relays
//                   the events of the URIs they subscribe to over ONE connection that this server keeps with Homey.
//   - /local/*      widget modes (sandboxed / storage / trusted), kept in /data.
//   - /app/v1/*     the Android Auto app (car-app.js), with a token per phone.
//   - other GETs    (app widgets' HTML, icons, images) are forwarded to Homey without a key, as Homey serves them
//                   to anyone on the network anyway.
// With DASHBOARD_PASSWORD set, browsers sign in once and get a long-lived session cookie.

const crypto = require('node:crypto');
const floorplanDxf = require('./floorplan-dxf.js');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const httpProxy = require('http-proxy');
const { Server } = require('socket.io');
// Homey's socket.io server speaks v4 (it serves the v4 browser client the frontend uses: onAny, socket.active).
const { io: ioClient } = require('socket.io-client');

// ---------------------------------------------------------------------------------------------------------------
// Configuration

const config = {
  homeyUrl: (process.env.HOMEY_URL || '').trim().replace(/\/+$/, ''),
  token: (process.env.HOMEY_TOKEN || '').trim(),
  port: Number(process.env.PORT || 8080),
  password: process.env.DASHBOARD_PASSWORD || '',
  sessionDays: Number(process.env.SESSION_DAYS || 365),
  trustProxy: process.env.TRUST_PROXY === 'true',
  dataDir: process.env.DATA_DIR || '/data',
  publicDir: process.env.PUBLIC_DIR || path.join(__dirname, 'public'),
  insecureTls: process.env.HOMEY_INSECURE_TLS === 'true',
  language: (process.env.DASHBOARD_LANGUAGE || '').trim().toLowerCase(),
};

function fail(message) {
  console.error(`Configuratiefout: ${message}`);
  process.exit(1);
}

if (!/^https?:\/\/[^/]+$/.test(config.homeyUrl)) fail('HOMEY_URL ontbreekt of is ongeldig (bv. https://192-168-1-50.homey.homeylocal.com of http://192.168.1.50).');
if (!config.token) fail('HOMEY_TOKEN (de API-sleutel) ontbreekt.');
if (!fs.existsSync(path.join(config.publicDir, 'index.html'))) fail(`Geen frontend gevonden in ${config.publicDir}.`);
fs.mkdirSync(config.dataDir, { recursive: true });
try {
  fs.accessSync(config.dataDir, fs.constants.W_OK);
} catch {
  fail(`Kan niet schrijven in ${config.dataDir}. Geef de map op je pc aan gebruiker 1000: chown 1000:1000 data`);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---------------------------------------------------------------------------------------------------------------
// Small JSON store in /data

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.dataDir, file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const target = path.join(config.dataDir, file);
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${target}.tmp`, target);
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions: a signed, HttpOnly cookie. Deleting /data/session-secret signs out every browser.

const COOKIE = 'hwd_session';

const sessionSecret = (() => {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(config.dataDir, 'session-secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
})();

const sign = (value) => crypto.createHmac('sha256', sessionSecret).update(value).digest('base64url');

function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function isAuthenticated(req) {
  if (!config.password) return true;
  const value = parseCookies(req.headers.cookie)[COOKIE];
  if (!value) return false;
  const [issued, signature] = value.split('.');
  if (!issued || !signature || !safeEqual(signature, sign(issued))) return false;
  return Date.now() - Number(issued) < config.sessionDays * 86400000;
}

function sessionCookie(req) {
  const issued = String(Date.now());
  const secure = requestOrigin(req).startsWith('https:') ? '; Secure' : '';
  return `${COOKIE}=${issued}.${sign(issued)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionDays * 86400}${secure}`;
}

// Login throttling: 5 wrong passwords per address, then a minute's wait.
const attempts = new Map();

function clientAddress(req) {
  if (config.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress;
}

// ---------------------------------------------------------------------------------------------------------------
// Request helpers

function requestOrigin(req) {
  const proto = (config.trustProxy && req.headers['x-forwarded-proto']) || (req.socket.encrypted ? 'https' : 'http');
  const host = (config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
  return `${String(proto).split(',')[0].trim()}://${String(host).split(',')[0].trim()}`;
}

// Cross-site requests must not reach Homey through a browser on the network: an Origin, when sent, must be ours.
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin == null) return true; // same-origin GETs and non-browser clients
  return origin === requestOrigin(req); // also refuses "null", the origin of sandboxed frames
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// The same, as bytes (an uploaded picture)
function readBinary(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Login page

const loginPage = (error = '') => `<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Homey Dashboard – aanmelden</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  form { display: grid; gap: 12px; width: min(320px, 90vw); }
  h1 { font-size: 1.25rem; margin: 0 0 4px; }
  input, button { font: inherit; padding: 10px 12px; border-radius: 10px; border: 1px solid #8884; }
  button { background: #2a7de1; color: #fff; border: 0; cursor: pointer; }
  p { margin: 0; color: #d33; }
</style></head>
<body><form method="post" action="/login">
  <h1>Homey Dashboard</h1>
  <input type="password" name="password" placeholder="Wachtwoord" autofocus autocomplete="current-password" required>
  <button type="submit">Aanmelden</button>
  ${error ? `<p>${error}</p>` : ''}
</form></body></html>`;

async function handleLogin(req, res) {
  if (!config.password) return send(res, 302, '', { Location: '/' });
  if (req.method === 'GET') return send(res, 200, loginPage());
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });

  const address = clientAddress(req);
  const entry = attempts.get(address) ?? { count: 0, until: 0 };
  if (entry.until > Date.now()) return send(res, 429, loginPage('Te veel pogingen. Probeer het over een minuut opnieuw.'));

  let password = '';
  try {
    password = new URLSearchParams(await readBody(req, 4096)).get('password') ?? '';
  } catch {
    return send(res, 400, loginPage('Ongeldige aanvraag.'));
  }

  if (!safeEqual(password, config.password)) {
    entry.count += 1;
    if (entry.count >= 5) Object.assign(entry, { count: 0, until: Date.now() + 60000 });
    attempts.set(address, entry);
    log(`Mislukte aanmelding vanaf ${address}`);
    return send(res, 401, loginPage('Verkeerd wachtwoord.'));
  }
  attempts.delete(address);
  log(`Aangemeld vanaf ${address}`);
  send(res, 302, '', { Location: '/', 'Set-Cookie': sessionCookie(req) });
}

// ---------------------------------------------------------------------------------------------------------------
// Proxy to Homey

const proxy = httpProxy.createProxyServer({
  target: config.homeyUrl,
  changeOrigin: true,
  secure: !config.insecureTls,
  xfwd: false,
  proxyTimeout: 60000,
});

proxy.on('proxyReq', (proxyReq, req) => {
  // Nothing of the browser's own credentials goes to Homey; only the key added here.
  proxyReq.removeHeader('cookie');
  proxyReq.removeHeader('authorization');
  proxyReq.removeHeader('origin');
  proxyReq.removeHeader('referer');
  if (req.withHomeyKey) proxyReq.setHeader('Authorization', `Bearer ${config.token}`);
});

proxy.on('proxyRes', (proxyRes, req) => {
  // Homey's own cookies have no business on this origin.
  delete proxyRes.headers['set-cookie'];
  if (req.withHomeyKey) proxyRes.headers['cache-control'] = proxyRes.headers['cache-control'] ?? 'no-store';
  // An app widget's files keep their address when the app is updated: the browser asks every time whether there is a
  // newer one (an unchanged file costs a short "not modified"), so a new version shows at the next load, not days later
  else if (/^\/app\/[^/]+\/widgets\//.test(req.url || '')) {
    proxyRes.headers['cache-control'] = 'no-cache';
    delete proxyRes.headers.expires;
  }
});

proxy.on('error', (error, req, res) => {
  log(`Homey niet bereikbaar voor ${req.method} ${req.url}: ${error.message}`);
  if (res && !res.headersSent && typeof res.writeHead === 'function') send(res, 502, { error: 'Homey is niet bereikbaar' });
  else res?.destroy?.();
});

// ---------------------------------------------------------------------------------------------------------------
// One realtime connection to Homey, shared by every browser

class HomeyRealtime extends EventEmitter {
  constructor() {
    super();
    this.counts = new Map(); // uri -> number of browsers subscribed
    this.handlers = new Map(); // uri -> listener on the api socket
    this.api = null;
    this.connected = false;
    this.lastError = null;
    this.lastErrorAt = 0;
    this.downSince = Date.now();
  }

  start() {
    this.root = ioClient(config.homeyUrl, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      rejectUnauthorized: !config.insecureTls,
    });
    this.retries = 0;
    // A watchdog: not connected for a minute while nothing is trying any more, then try again (no silent standstill)
    setInterval(() => {
      if (!this.connected && Date.now() - this.downSince > 60000 && !this.root.active) {
        log('Realtime: nog altijd geen verbinding, opnieuw proberen');
        this.root.connect();
      }
    }, 30000);
    this.root.on('connect', () => {
      this.retries = 0;
      this.handshake();
    });
    this.root.on('disconnect', (reason) => {
      this.setConnected(false, `verbinding verbroken (${reason})`);
      // Homey closed it itself (a restart of its web service, a new login …): socket.io then does not try again by
      // itself, so we do, a little later each time
      if (reason === 'io server disconnect') this.reconnectSoon();
    });
    this.root.on('connect_error', (error) => {
      this.setConnected(false, 'kan niet verbinden');
      // Also while never connected: say why, but not on every retry.
      const reason = [error.message, error.description?.message ?? error.description, error.context?.statusText]
        .filter(Boolean)
        .join(' – ');
      if (reason !== this.lastError || Date.now() - this.lastErrorAt > 60000) {
        log(`Realtime: kan niet verbinden met ${config.homeyUrl}: ${reason || error}`);
        this.lastError = reason;
        this.lastErrorAt = Date.now();
      }
    });
  }

  handshake() {
    this.root.emit('handshakeClient', { token: config.token }, (error, result) => {
      if (error) {
        log(`Realtime: Homey weigerde de sleutel (${error.error_description ?? error.error ?? JSON.stringify(error)})`);
        setTimeout(() => this.root.connected && this.handshake(), 10000);
        return;
      }
      if (this.api == null) {
        this.api = this.root.io.socket(result.namespace);
        this.api.on('connect', () => {
          for (const uri of this.counts.keys()) this.subscribeOnHomey(uri);
          this.setConnected(true, `verbonden (${result.namespace})`);
        });
        this.api.on('disconnect', (reason) => {
          this.setConnected(false, `namespace verbroken (${reason})`);
          // closed by Homey: shake hands again (the root connection may still be there)
          if (reason === 'io server disconnect') setTimeout(() => {
            if (this.root.connected && !this.api.active) this.handshake();
            else if (!this.root.active) this.reconnectSoon();
          }, 2000);
        });
        // The namespace can be refused when it raced a reconnect; shake hands again.
        const retry = () => setTimeout(() => {
          if (this.root.connected && !this.api.active) this.handshake();
        }, 2000);
        this.api.on('connect_error', retry);
        for (const uri of this.counts.keys()) this.listen(uri);
      }
      // Not when it is already connecting (a second connect packet makes Homey drop the connection).
      if (!this.api.active) this.api.connect();
    });
  }

  reconnectSoon() {
    clearTimeout(this.reconnectTimer);
    const wait = Math.min(30000, 2000 * 2 ** Math.min(this.retries, 4));
    this.retries += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.root.connected && !this.root.active) this.root.connect();
    }, wait);
  }

  setConnected(connected, why) {
    if (!connected && this.connected) this.downSince = Date.now();
    if (this.connected === connected) return;
    this.connected = connected;
    log(`Realtime naar Homey: ${why}`);
    this.emit(connected ? 'up' : 'down');
  }

  listen(uri) {
    if (this.api == null || this.handlers.has(uri)) return;
    const handler = (event, data) => this.emit('event', uri, event, data);
    this.handlers.set(uri, handler);
    this.api.on(uri, handler);
  }

  subscribeOnHomey(uri) {
    this.api.emit('subscribe', uri, (error) => {
      if (error) log(`Realtime: abonneren op ${uri} mislukt: ${error.message ?? JSON.stringify(error)}`);
    });
  }

  retain(uri) {
    const count = this.counts.get(uri) ?? 0;
    this.counts.set(uri, count + 1);
    if (count > 0) return;
    this.listen(uri);
    if (this.api?.connected) this.subscribeOnHomey(uri);
  }

  release(uri) {
    const count = (this.counts.get(uri) ?? 1) - 1;
    if (count > 0) {
      this.counts.set(uri, count);
      return;
    }
    this.counts.delete(uri);
    const handler = this.handlers.get(uri);
    if (handler) {
      this.api?.off(uri, handler);
      this.handlers.delete(uri);
    }
    if (this.api?.connected) this.api.emit('unsubscribe', uri);
  }
}

const homey = new HomeyRealtime();
homey.setMaxListeners(20);

// ---------------------------------------------------------------------------------------------------------------
// Widget modes (sandboxed by default; 'storage' and 'trusted' chosen per widget in the dashboard's widget settings)

const LOCAL_URI = 'homey:local:webdashboard';
const WIDGET_MODES = ['sandboxed', 'storage', 'trusted'];
let widgetModes = readJson('widget-modes.json', {});
// How this page shows a widget (not stored in the dashboard, so the Homey app is unaffected): for cameras the picture's
// proportions (ratio) and whether it fills the frame or is shown whole (fit).
const LAYOUT_RATIOS = ['default', 'auto', '16:9', '4:3', '1:1', '3:4', '9:16'];
const LAYOUT_FITS = ['cover', 'contain'];
// backgrounds: a picture uploaded here (its file name) or a web address; how visible, how blurred, how it fills
const BACKGROUND_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const BACKGROUND_FITS = ['cover', 'contain', 'tile'];
const backgroundDir = path.join(config.dataDir, 'backgrounds');
function validBackground(value) {
  if (typeof value !== 'string') return false;
  if (/^[a-f0-9]{20}\.(?:jpg|png|webp|gif)$/.test(value)) return true;
  if (value.length > 600 || /["'()\\\s<>]/.test(value)) return false;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
let widgetLayout = readJson('widget-layout.json', {});
// Floor plans (frontend/js/floorplan.js): a Homey dashboard shown as plans instead of columns. Per dashboard id:
// { showNames, floors: [{ id, name, image, rooms?, markers: [{ id, deviceId, x, y }] }] }, x and y from 0 to 1 on the picture.
let floorplans = readJson('floorplans.json', {});
function cleanFloorplan(body) {
  const id = (value) => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
  const floors = (Array.isArray(body?.floors) ? body.floors : []).slice(0, 12).filter((floor) => id(floor?.id)).map((floor) => ({
    id: floor.id,
    name: String(floor.name ?? '').slice(0, 40),
    image: /^[a-f0-9]{20}\.(?:jpg|png|webp|gif|svg)$/.test(floor.image ?? '') ? floor.image : '',
    // drawn from a DXF: the drawing, the layers shown and the lines' colour, to draw it again with other layers
    ...(floor.dxf && /^[a-f0-9]{20}\.dxf$/.test(floor.dxf.source ?? '') ? { dxf: {
      source: floor.dxf.source,
      layers: (Array.isArray(floor.dxf.layers) ? floor.dxf.layers : []).filter((name) => typeof name === 'string').slice(0, 2000).map((name) => name.slice(0, 255)),
      lines: ['light', 'dark', 'colors'].includes(floor.dxf.lines) ? floor.dxf.lines : 'light',
    } } : {}),
    // a room plan (an SVG with a <path class="room" data-name="…"> per room): rooms clickable, matched to zones by name
    ...(floor.rooms === true && /\.svg$/.test(floor.image ?? '') ? { rooms: true } : {}),
    // per room of a room plan (its name in the plan) the id of its Homey zone, or '' for none: survives a rename in Homey
    ...(floor.roomZones && typeof floor.roomZones === 'object' && !Array.isArray(floor.roomZones) ? {
      roomZones: Object.fromEntries(Object.entries(floor.roomZones).slice(0, 200)
        .filter(([name, zoneId]) => typeof name === 'string' && name.length <= 80 && (zoneId === '' || id(zoneId)))),
    } : {}),
    // devices taken off this plan: not laid out again in their room when zoomed in
    ...(Array.isArray(floor.hidden) && floor.hidden.length ? {
      hidden: [...new Set(floor.hidden.filter((id) => typeof id === 'string' && /^[\w.:-]{1,64}$/.test(id)))].slice(0, 500),
    } : {}),
    markers: (Array.isArray(floor.markers) ? floor.markers : []).slice(0, 300)
      .filter((m) => id(m?.id) && id(m?.deviceId) && Number.isFinite(m.x) && Number.isFinite(m.y))
      .map((m) => ({ id: m.id, deviceId: m.deviceId, // a room plan can reach past its frame (a garden around the house): a little room outside 0..1
        x: Math.min(4, Math.max(-3, m.x)), y: Math.min(4, Math.max(-3, m.y)),
        ...(['switch', 'sheet'].includes(m.tap) ? { tap: m.tap } : {}) })),
  }));
  return { showNames: body?.showNames !== false, floors };
}
// A symbol per dashboard (an emoji, chosen when it is made or renamed), for the row of symbols at the top
let dashboardIcons = readJson('dashboard-icons.json', {});
// The order of the dashboards, as dragged in the row of symbols (an array of ids)
let dashboardOrder = readJson('dashboard-order.json', []);
// Columns that keep their own height (left out of "columns end together"), per dashboard: { dashboardId: [indexes] }
let columnsFree = readJson('columns-free.json', {});

// ---------------------------------------------------------------------------------------------------------------
// Web frames: pages that refuse to be shown in a frame (X-Frame-Options, CSP frame-ancestors) are fetched here and
// passed on without those headers. Only addresses that a Web frame widget on one of the dashboards shows, so this is
// no open proxy. The page is served sandboxed (no access to this origin, its cookies or the Homey API); its own
// images, scripts and links still load from the original site (<base href>).

function homeyGet(pathname) {
  return homeyRequest('GET', pathname);
}

function homeyRequest(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, config.homeyUrl);
    const client = url.protocol === 'https:' ? https : http;
    const payload = body == null ? null : JSON.stringify(body);
    const req = client.request(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      rejectUnauthorized: !config.insecureTls,
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) return reject(new Error(`Homey ${res.statusCode}: ${text.slice(0, 200)}`));
        try {
          resolve(text ? JSON.parse(text) : null);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

// The Android Auto app (car-app.js): car dashboards, a token per phone, and what the app may operate.
const carApp = require('./car-app.js')({
  homeyGet, homeyRequest, homey, readJson, writeJson, send, readBody, safeEqual, log, clientAddress,
  announce: (event, payload) => realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, event, payload),
});

// Spotify straight from this server (spotify.js): sign-in once from Settings, then what plays and the controls
const spotify = require('./spotify.js')({
  readJson, writeJson, send, readBody, log, requestOrigin, isSameOrigin, homeyGet, homeyRequest,
  announce: (event, payload) => realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, event, payload),
});

// Web radio (radio.js): stations from radio-browser.info, favourites, and players on Homey and the network
const radio = require('./radio.js')({
  homeyGet, homeyRequest, homeyUrl: config.homeyUrl, readJson, writeJson, send, readBody, log, isSameOrigin,
  announce: (event, payload) => realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, event, payload),
});

// Live camera streams from go2rtc (camera-streams.js, go2rtc.yaml): only when GO2RTC_URL is set
const cameraStreams = require('./camera-streams.js').createCameraStreams({
  url: process.env.GO2RTC_URL, send, readBody, log, isSameOrigin, castKey: process.env.CAST_KEY, publicDir: config.publicDir,
});

let frameUrls = { at: 0, urls: new Set() };

async function frameAllowed(href) {
  const age = Date.now() - frameUrls.at;
  if (age < 15000 && frameUrls.urls.has(href)) return true;
  // A widget added just now isn't known yet: ask Homey again, but not more than every 2 seconds.
  if (age >= 2000) {
    const dashboards = await homeyGet('/api/manager/dashboards/dashboard');
    const urls = new Set();
    for (const dashboard of Object.values(dashboards ?? {})) {
      for (const column of dashboard.columns ?? []) {
        for (const widget of column.widgets ?? []) {
          if (widget.type !== 'web_frame') continue;
          try {
            urls.add(new URL(widget.data?.url).href);
          } catch {
            // Not a valid address; the widget says so itself.
          }
        }
      }
    }
    frameUrls = { at: Date.now(), urls };
  }
  return frameUrls.urls.has(href);
}

const FRAME_TIMEOUT = 15000;
const FRAME_LIMIT = 15 * 1024 * 1024;

async function fetchPage(href, method = 'GET') {
  return fetch(href, {
    method,
    redirect: 'follow',
    signal: AbortSignal.timeout(FRAME_TIMEOUT),
    headers: { 'User-Agent': 'Mozilla/5.0 (Homey Web Dashboard)', Accept: 'text/html,*/*;q=0.8' },
  });
}

function refusesFraming(headers) {
  const xfo = headers.get('x-frame-options');
  const csp = headers.get('content-security-policy') ?? '';
  const ancestors = csp.split(';').map((part) => part.trim()).find((part) => part.toLowerCase().startsWith('frame-ancestors'));
  return Boolean(xfo) || (ancestors != null && !/frame-ancestors\s+\*\s*$/i.test(ancestors));
}

async function handleFrame(req, res, searchParams, info) {
  let href;
  try {
    href = new URL(searchParams.get('url') ?? '').href;
  } catch {
    return send(res, 400, { error: 'Ongeldig adres' });
  }
  if (!/^https?:$/.test(new URL(href).protocol)) return send(res, 400, { error: 'Alleen http en https' });
  try {
    if (!(await frameAllowed(href))) return send(res, 403, { error: 'Dit adres staat in geen enkele Web frame-widget' });
  } catch (error) {
    return send(res, 502, { error: `Homey niet bereikbaar: ${error.message}` });
  }

  let upstream;
  try {
    upstream = await fetchPage(href);
  } catch (error) {
    if (info) return send(res, 200, { reachable: false, refuses: false, error: error.cause?.message ?? error.message });
    const reason = String(error.cause?.message ?? error.message).replace(/[<>&]/g, '');
    return send(res, 502, `<!DOCTYPE html><meta charset="utf-8"><body style="font:15px system-ui;padding:16px;color:#888">De pagina kon niet geladen worden: ${reason}</body>`);
  }
  if (info) {
    upstream.body?.cancel().catch(() => {});
    return send(res, 200, { reachable: true, refuses: refusesFraming(upstream.headers) });
  }

  const type = upstream.headers.get('content-type') ?? 'application/octet-stream';
  const length = Number(upstream.headers.get('content-length') ?? 0);
  if (length > FRAME_LIMIT) return send(res, 413, { error: 'Pagina te groot' });
  let body = Buffer.from(await upstream.arrayBuffer());
  if (body.length > FRAME_LIMIT) return send(res, 413, { error: 'Pagina te groot' });
  if (type.includes('text/html')) {
    // Relative addresses resolve against the original page (after redirects), not against this server.
    const base = `<base href="${upstream.url.replace(/"/g, '%22')}">`;
    const html = body.toString('utf8');
    body = Buffer.from(/<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (head) => `${head}${base}`) : `${base}${html}`);
  }
  res.writeHead(upstream.status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // Even opened on its own, the page runs without this origin's rights.
    'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

// ---------------------------------------------------------------------------------------------------------------
// Screens and flows: each browser registers as a screen (its own random id, a name you can change in its Settings).
// A Homey flow can show a dashboard or highlight a widget on one screen or all of them, with an HTTP request to
// /flow/... carrying the flow key (FLOW_KEY, or the one generated in /data/flow-key). What the screens show is announced
// to them over the realtime connection.

const ALL_SCREENS = 'all';
let screens = readJson('screens.json', {}); // id → { name, lastSeen }
// screens never renamed and not seen for two months are forgotten (an old browser, a cleared one): they come back
// when they open again. A named one stays: a tablet that is never reloaded is not seen again either.
{
  const old = Object.keys(screens).filter((id) => !screens[id].named && Date.now() - (screens[id].lastSeen ?? 0) > 60 * 86400000);
  if (old.length) {
    for (const id of old) delete screens[id];
    writeJson('screens.json', screens);
  }
}
const highlights = new Map(); // screen id or 'all' → highlight
const highlightTimers = new Map(); // highlight id → timer
const onCloseFlows = new Map(); // highlight id → flow to start when it is closed (onclose)

const flowKey = (() => {
  if (process.env.FLOW_KEY) return process.env.FLOW_KEY.trim();
  const file = path.join(config.dataDir, 'flow-key');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const key = crypto.randomBytes(12).toString('base64url');
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  }
})();

const validScreenId = (id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
const cleanName = (name) => (typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : null);
const norm = (text) => String(text ?? '').trim().toLowerCase();

function listScreens() {
  return Object.entries(screens).map(([id, screen]) => ({ id, ...screen })).sort((a, b) => a.name.localeCompare(b.name));
}

function saveScreens() {
  writeJson('screens.json', screens);
  realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'screens', listScreens());
  reportToCompactWidgets();
}

// Messages: a pop-up on one screen or all of them, from the Flow card of the Compact Widgets app (its realtime event
// dashboard-message) or from /flow/message. That app is told which screens and dashboards exist, for the card's choices.
const COMPACT_WIDGETS_URI = 'homey:app:compact.widgets';
let reportTimer = null;
function reportToCompactWidgets() {
  clearTimeout(reportTimer);
  reportTimer = setTimeout(async () => {
    try {
      const dashboards = await homeyGet('/api/manager/dashboards/dashboard').catch(() => ({}));
      await homeyRequest('PUT', '/api/app/compact.widgets/web-dashboard', {
        screens: listScreens().map((screen) => ({ id: screen.id, name: screen.name })),
        dashboards: Object.values(dashboards ?? {}).map((dashboard) => ({ id: dashboard.id, name: dashboard.name })),
      });
      if (reportFailed) log('Compact Widgets: schermen en dashboards doorgegeven');
      reportFailed = false;
    } catch (error) {
      // Compact Widgets not installed (yet), or too old for messages: said once, tried again every two minutes
      if (!reportFailed) log(`Compact Widgets: schermen doorgeven lukt niet (${error.message.slice(0, 120)}); opnieuw om de 2 minuten`);
      reportFailed = true;
      clearTimeout(reportRetry);
      reportRetry = setTimeout(reportToCompactWidgets, 2 * 60 * 1000);
    }
  }, 2000);
}
let reportFailed = false;
let reportRetry = null;

async function showMessage(input) {
  const text = String(input.text ?? '').trim().slice(0, 500);
  if (!text) throw Object.assign(new Error('Geen tekst (text)'), { status: 400 });
  const target = screenTarget(input.screen);
  const seconds = Number(input.seconds);
  const message = {
    id: crypto.randomBytes(6).toString('hex'),
    text,
    kind: ['info', 'warning', 'alarm'].includes(norm(input.kind)) ? norm(input.kind) : 'info',
    seconds: Number.isFinite(seconds) && input.seconds !== '' ? Math.max(0, Math.min(3600, Math.round(seconds))) : 10,
    sound: !['off', 'uit', 'false', '0', 'no', 'nee'].includes(norm(input.sound)),
    screenId: target,
  };
  if (input.dashboard) message.dashboardId = (await findDashboard(String(input.dashboard))).id;
  realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'message', message);
  log(`Melding op ${target === ALL_SCREENS ? 'alle schermen' : screens[target].name}: ${text.slice(0, 60)}`);
  return { ok: true };
}

function announceHighlights() {
  realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'highlight', { highlights: Object.fromEntries(highlights) });
}

// "all", a screen's id or its name.
function screenTarget(value) {
  const wanted = norm(value);
  if (!wanted || wanted === ALL_SCREENS || wanted === 'alle') return ALL_SCREENS;
  if (screens[value]) return value;
  const found = Object.entries(screens).find(([, screen]) => norm(screen.name) === wanted);
  if (found == null) throw Object.assign(new Error(`Geen scherm met de naam "${value}". Bekende schermen: ${listScreens().map((screen) => screen.name).join(', ') || 'geen'}`), { status: 404 });
  return found[0];
}

async function findDashboard(value) {
  const dashboards = await homeyGet('/api/manager/dashboards/dashboard');
  const wanted = norm(value);
  const dashboard = dashboards[value] ?? Object.values(dashboards).find((candidate) => norm(candidate.name) === wanted);
  if (dashboard == null) throw Object.assign(new Error(`Geen dashboard "${value}". Dashboards: ${Object.values(dashboards).map((candidate) => candidate.name).join(', ')}`), { status: 404 });
  return dashboard;
}

// A widget by id, by its title, or by the device or zone it shows, as the Homey app names it.
async function findWidget(dashboard, value) {
  const widgets = (dashboard.columns ?? []).flatMap((column) => column.widgets ?? []);
  const byId = widgets.find((widget) => widget.id === value);
  if (byId) return { widget: byId, name: byId.title || value };
  const [devices, zones] = await Promise.all([
    homeyGet('/api/manager/devices/device').catch(() => ({})),
    homeyGet('/api/manager/zones/zone').catch(() => ({})),
  ]);
  const named = widgets.map((widget) => {
    const data = widget.data ?? {};
    const subject = devices[data.deviceId ?? data.cameraId ?? data.lightId ?? data.speakerId]?.name ?? zones[data.zoneId]?.name;
    return { widget, name: widget.title || subject || widget.type };
  });
  const wanted = norm(value);
  const found = named.find((candidate) => norm(candidate.name) === wanted)
    ?? named.find((candidate) => norm(candidate.name).includes(wanted));
  if (found == null) throw Object.assign(new Error(`Geen widget "${value}" op ${dashboard.name}. Widgets: ${named.map((candidate) => candidate.name).join(', ')}`), { status: 404 });
  return found;
}

// A flow by id or name, standard or advanced. It must be one that can be started (in a standard flow: the card
// "This flow is started" as its trigger), which needs the homey.flow.start permission on the key.
async function findFlow(value) {
  const [flows, advanced] = await Promise.all([
    homeyGet('/api/manager/flow/flow').catch(() => ({})),
    homeyGet('/api/manager/flow/advancedflow').catch(() => ({})),
  ]);
  const all = [
    ...Object.values(flows ?? {}).map((flow) => ({ ...flow, advanced: false })),
    ...Object.values(advanced ?? {}).map((flow) => ({ ...flow, advanced: true })),
  ];
  const wanted = norm(value);
  const flow = all.find((candidate) => candidate.id === value) ?? all.find((candidate) => norm(candidate.name) === wanted);
  if (flow == null) throw Object.assign(new Error(`Geen flow "${value}" gevonden (of de API-sleutel mag flows niet lezen).`), { status: 404 });
  if (flow.triggerable === false) throw Object.assign(new Error(`De flow "${flow.name}" kan niet gestart worden: geef hem als trigger "Deze flow is gestart".`), { status: 400 });
  return { id: flow.id, name: flow.name, advanced: flow.advanced };
}

function runFlow(flow, why) {
  const kind = flow.advanced ? 'advancedflow' : 'flow';
  homeyRequest('POST', `/api/manager/flow/${kind}/${encodeURIComponent(flow.id)}/trigger`, {})
    .then(() => log(`Flow "${flow.name}" gestart (${why})`))
    .catch((error) => log(`Flow "${flow.name}" starten mislukt: ${error.message}`));
}

function closeHighlight(id, closedBy) {
  const closing = [...highlights].filter(([, highlight]) => highlight.id === id);
  if (closing.length === 0) return false;
  for (const [screenId] of closing) highlights.delete(screenId);
  clearTimeout(highlightTimers.get(id));
  highlightTimers.delete(id);
  const closed = closing[0][1];
  log(`Uitlichten van ${closed.name} gesloten (${closedBy})`);
  announceHighlights();
  // Closed on a screen or by its timer (not by a flow, which knows already): start the flow given with onclose.
  const flow = onCloseFlows.get(id);
  onCloseFlows.delete(id);
  if (flow && closedBy !== 'flow') runFlow(flow, `uitlichten gesloten: ${closedBy === 'screen' ? 'op een scherm' : 'na de tijd'}`);
  return true;
}

async function flowShowDashboard(params) {
  const target = screenTarget(params.get('screen'));
  const dashboard = await findDashboard(params.get('dashboard'));
  realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'show-dashboard', { dashboardId: dashboard.id, screenId: target });
  log(`Flow: dashboard ${dashboard.name} op ${target === ALL_SCREENS ? 'alle schermen' : screens[target].name}`);
  return { ok: true, dashboard: dashboard.name };
}

async function flowHighlight(params) {
  const target = screenTarget(params.get('screen'));
  const dashboard = await findDashboard(params.get('dashboard'));
  const { widget, name } = await findWidget(dashboard, params.get('widget'));
  const onClose = params.get('onclose') ? await findFlow(params.get('onclose')) : null;
  const highlight = {
    id: crypto.randomBytes(8).toString('hex'),
    target,
    dashboardId: dashboard.id,
    widgetId: widget.id,
    name,
    dashboardName: dashboard.name,
    size: norm(params.get('size')) === 'fullscreen' || norm(params.get('size')) === 'volledig' ? 'fullscreen' : 'large',
  };
  const replaced = new Set([...highlights.values()].map((shown) => shown.id));
  if (target === ALL_SCREENS) {
    highlights.clear();
    for (const id of [ALL_SCREENS, ...Object.keys(screens)]) highlights.set(id, highlight);
  } else {
    highlights.set(target, highlight);
  }
  const still = new Set([...highlights.values()].map((shown) => shown.id));
  for (const id of replaced) {
    if (!still.has(id)) {
      clearTimeout(highlightTimers.get(id));
      highlightTimers.delete(id);
    }
  }
  for (const id of [...onCloseFlows.keys()]) if (!still.has(id)) onCloseFlows.delete(id);
  if (onClose) onCloseFlows.set(highlight.id, onClose);
  const seconds = Number(params.get('seconds'));
  if (seconds > 0) highlightTimers.set(highlight.id, setTimeout(() => closeHighlight(highlight.id, 'timer'), Math.min(seconds, 86400) * 1000));
  log(`Flow: ${name} uitgelicht op ${target === ALL_SCREENS ? 'alle schermen' : screens[target].name}`);
  announceHighlights();
  return { ok: true, widget: name, dashboard: dashboard.name, ...(onClose ? { onclose: onClose.name } : {}) };
}

function flowCloseHighlight(params) {
  const target = screenTarget(params.get('screen'));
  const ids = target === ALL_SCREENS ? [...new Set([...highlights.values()].map((highlight) => highlight.id))] : [highlights.get(target)?.id];
  let closed = 0;
  for (const id of ids) if (id && closeHighlight(id, 'flow')) closed += 1;
  return { ok: true, closed };
}

async function handleFlow(req, res, pathname, searchParams) {
  const params = new URLSearchParams(searchParams);
  // Also as a POST with a JSON or form body (the HTTP request card's body).
  if (req.method === 'POST') {
    const text = await readBody(req, 8192).catch(() => '');
    let extra = {};
    try {
      extra = text.trim().startsWith('{') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    } catch {
      // Ignore an unreadable body; the query may have it all.
    }
    for (const [key, value] of Object.entries(extra)) if (value != null) params.set(key, String(value));
  } else if (req.method !== 'GET') {
    return send(res, 405, { error: 'GET of POST' });
  }
  const given = params.get('key') ?? String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!given || !safeEqual(given, flowKey)) return send(res, 401, { error: 'Verkeerde of ontbrekende flow-sleutel (key)' });
  try {
    if (pathname === '/flow/show-dashboard') return send(res, 200, await flowShowDashboard(params));
    if (pathname === '/flow/highlight') return send(res, 200, await flowHighlight(params));
    if (pathname === '/flow/close-highlight') return send(res, 200, flowCloseHighlight(params));
    if (pathname === '/flow/screens') return send(res, 200, listScreens());
    if (pathname === '/flow/message') return send(res, 200, await showMessage(Object.fromEntries(params)));
    return send(res, 404, { error: 'Onbekende flow-actie' });
  } catch (error) {
    log(`Flow ${pathname}: ${error.message}`);
    return send(res, error.status ?? 502, { error: error.message });
  }
}

async function handleScreens(req, res, pathname) {
  if (pathname === '/local/highlight' && req.method === 'GET') {
    const id = new URL(req.url, 'http://local').searchParams.get('screen');
    const known = validScreenId(id) && screens[id] != null;
    return send(res, 200, { highlight: highlights.get(known ? id : ALL_SCREENS) ?? null });
  }
  // Forget a screen (Settings → This screen → Other screens); one that opens again comes back under its browser name
  const forget = req.method === 'DELETE' && pathname.match(/^\/local\/screens\/([0-9a-f]{32})$/);
  if (forget) {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    if (screens[forget[1]] == null) return send(res, 404, { error: 'Onbekend scherm' });
    const { [forget[1]]: gone, ...rest } = screens;
    screens = rest;
    highlights.delete(forget[1]);
    log(`Scherm vergeten: ${gone.name}`);
    saveScreens();
    return send(res, 200, {});
  }
  if (!['POST', 'PUT'].includes(req.method)) return send(res, 405, { error: 'Method not allowed' });
  if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
  let body;
  try {
    body = JSON.parse((await readBody(req, 4096)) || '{}');
  } catch {
    return send(res, 400, { error: 'Ongeldige JSON' });
  }
  if (pathname === '/local/highlight/close') {
    if (body.id != null) closeHighlight(String(body.id), 'screen');
    return send(res, 200, {});
  }
  if (pathname === '/local/screen-hello') {
    if (!validScreenId(body.id)) return send(res, 400, { error: 'Ongeldig scherm-id' });
    let screen = screens[body.id];
    if (screen == null) {
      screen = { name: cleanName(body.name) ?? 'Browser', lastSeen: Date.now() };
      screens = { ...screens, [body.id]: screen };
      log(`Nieuw scherm: ${screen.name}`);
      saveScreens();
    } else if (Date.now() - screen.lastSeen > 3600000) {
      screens = { ...screens, [body.id]: { ...screen, lastSeen: Date.now() } };
      writeJson('screens.json', screens);
    }
    const everywhere = highlights.get(ALL_SCREENS);
    if (everywhere != null && !highlights.has(body.id)) {
      highlights.set(body.id, everywhere);
      announceHighlights();
    }
    // a screen that opens: the app may have been installed or updated since
    if (reportFailed) reportToCompactWidgets();
    return send(res, 200, { name: screens[body.id].name });
  }
  const rename = pathname.match(/^\/local\/screens\/([0-9a-f]{32})$/);
  if (rename) {
    const name = cleanName(body.name);
    if (screens[rename[1]] == null || name == null) return send(res, 400, { error: 'Onbekend scherm of lege naam' });
    screens = { ...screens, [rename[1]]: { ...screens[rename[1]], name, named: true } };
    saveScreens();
    return send(res, 200, { name });
  }
  return send(res, 404, { error: 'Not found' });
}

async function handleLocal(req, res, pathname) {
  if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
  if (pathname === '/local/widget-modes' && req.method === 'GET') return send(res, 200, widgetModes);
  if (pathname === '/local/screens' && req.method === 'GET') return send(res, 200, listScreens());
  if (pathname === '/local/highlight' || pathname === '/local/highlight/close' || pathname === '/local/screen-hello'
    || pathname.startsWith('/local/screens/')) return handleScreens(req, res, pathname);
  if (pathname === '/local/frame' && req.method === 'GET') return handleFrame(req, res, new URL(req.url, 'http://local').searchParams, false);
  if (pathname === '/local/frame-info' && req.method === 'GET') return handleFrame(req, res, new URL(req.url, 'http://local').searchParams, true);

  if (pathname === '/local/dashboard-icons' && req.method === 'GET') return send(res, 200, dashboardIcons);
  if (pathname === '/local/columns-free' && req.method === 'GET') return send(res, 200, columnsFree);
  const freeMatch = pathname.match(/^\/local\/columns-free\/([\w-]{1,64})$/);
  if (freeMatch && req.method === 'PUT') {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 2048));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    if (!Array.isArray(body?.free)) return send(res, 400, { error: 'Ongeldige kolommen' });
    const free = [...new Set(body.free.filter((i) => Number.isInteger(i) && i >= 0 && i < 50))].sort((a, b) => a - b);
    const next = { ...columnsFree };
    if (free.length) next[freeMatch[1]] = free;
    else delete next[freeMatch[1]];
    columnsFree = next;
    writeJson('columns-free.json', columnsFree);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'columns-free', columnsFree);
    return send(res, 200, columnsFree);
  }
  if (pathname === '/local/dashboard-order' && req.method === 'GET') return send(res, 200, dashboardOrder);
  if (pathname === '/local/dashboard-order' && req.method === 'PUT') {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 8192));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    if (!Array.isArray(body?.order)) return send(res, 400, { error: 'Ongeldige volgorde' });
    dashboardOrder = [...new Set(body.order.filter((id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id)))].slice(0, 200);
    writeJson('dashboard-order.json', dashboardOrder);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'dashboard-order', dashboardOrder);
    return send(res, 200, dashboardOrder);
  }
  const iconMatch = pathname.match(/^\/local\/dashboard-icons\/([\w-]{1,64})$/);
  if (iconMatch && req.method === 'PUT') {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    // a few characters (an emoji can be several code points), no markup or control characters
    const icon = typeof body?.icon === 'string' ? body.icon.replace(/[\u0000-\u001f<>&"'`]/g, '').trim().slice(0, 16) : '';
    const next = { ...dashboardIcons };
    if (icon) next[iconMatch[1]] = icon;
    else delete next[iconMatch[1]];
    dashboardIcons = next;
    writeJson('dashboard-icons.json', dashboardIcons);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'dashboard-icons', dashboardIcons);
    return send(res, 200, dashboardIcons);
  }
  if (pathname === '/local/floorplans' && req.method === 'GET') return send(res, 200, floorplans);
  const floorplanMatch = pathname.match(/^\/local\/floorplans\/([\w-]{1,64})$/);
  if (floorplanMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    const next = { ...floorplans };
    if (req.method === 'DELETE') delete next[floorplanMatch[1]];
    else {
      let body;
      try {
        body = JSON.parse(await readBody(req, 256 * 1024));
      } catch {
        return send(res, 400, { error: 'Ongeldige JSON' });
      }
      next[floorplanMatch[1]] = cleanFloorplan(body);
    }
    floorplans = next;
    writeJson('floorplans.json', floorplans);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'floorplans', floorplans);
    return send(res, 200, floorplans);
  }
  if (pathname === '/local/widget-layout' && req.method === 'GET') return send(res, 200, widgetLayout);
  const layoutMatch = pathname.match(/^\/local\/widget-layout\/([\w-]{1,64})$/);
  if (layoutMatch && req.method === 'PUT') {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    const layout = {};
    if (LAYOUT_RATIOS.includes(body?.ratio) && body.ratio !== 'default') layout.ratio = body.ratio;
    if (LAYOUT_FITS.includes(body?.fit) && body.fit !== 'cover') layout.fit = body.fit;
    // the widget's title opens this dashboard
    if (typeof body?.link === 'string' && /^[\w-]{1,64}$/.test(body.link)) layout.link = body.link;
    // a live camera's picture from go2rtc (camera-streams.js) instead of from Homey
    if (typeof body?.stream === 'string' && /^[\w-]{1,64}$/.test(body.stream)) layout.stream = body.stream;
    // a background picture (widgets and, under dash-<id>, dashboards)
    if (validBackground(body?.bg)) {
      layout.bg = body.bg;
      const opacity = Math.round(Number(body.bgOpacity));
      if (Number.isFinite(opacity) && opacity >= 0 && opacity <= 100 && opacity !== 40) layout.bgOpacity = opacity;
      const blur = Math.round(Number(body.bgBlur));
      if (Number.isFinite(blur) && blur > 0 && blur <= 30) layout.bgBlur = blur;
      if (BACKGROUND_FITS.includes(body.bgFit) && body.bgFit !== 'cover') layout.bgFit = body.bgFit;
    }
    const next = { ...widgetLayout };
    if (Object.keys(layout).length === 0) delete next[layoutMatch[1]];
    else next[layoutMatch[1]] = layout;
    widgetLayout = next;
    writeJson('widget-layout.json', widgetLayout);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'widget-layout', widgetLayout);
    return send(res, 200, widgetLayout);
  }
  if (pathname.startsWith('/local/car-') || pathname.startsWith('/local/app-tokens')) {
    let body = null;
    if (req.method !== 'GET') {
      if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
      try {
        body = JSON.parse((await readBody(req, 4096)) || '{}');
      } catch {
        return send(res, 400, { error: 'Ongeldige JSON' });
      }
    }
    return carApp.handleLocal(req, res, pathname, body);
  }
  const match = pathname.match(/^\/local\/widget-modes\/([^/]+)$/);
  if (match && req.method === 'PUT') {
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    const widgetId = decodeURIComponent(match[1]);
    if (!WIDGET_MODES.includes(body?.mode) || !/^[\w-]{1,64}$/.test(widgetId)) return send(res, 400, { error: 'Ongeldige modus' });
    const next = { ...widgetModes };
    if (body.mode === WIDGET_MODES[0]) delete next[widgetId];
    else next[widgetId] = body.mode;
    widgetModes = next;
    writeJson('widget-modes.json', widgetModes);
    realtimeNamespace.to(LOCAL_URI).emit(LOCAL_URI, 'widget-modes', widgetModes);
    log(`Widget ${widgetId}: modus ${body.mode}`);
    return send(res, 200, widgetModes);
  }
  send(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------------------------------------------
// Static frontend

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const publicRoot = path.resolve(config.publicDir);

function staticFile(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const file = path.resolve(publicRoot, `.${decoded === '/' ? '/index.html' : decoded}`);
  if (!file.startsWith(publicRoot + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function serveStatic(req, res, file) {
  const isIndex = path.basename(file) === 'index.html';
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    // The frontend has no build step or hashed names, so browsers check for a newer file every time.
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...(isIndex ? { 'Referrer-Policy': 'same-origin' } : {}),
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------------------------------------------------------
// Routing

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://local');

  if (pathname === '/healthz') return send(res, 200, { ok: true, homeyRealtime: homey.connected });
  // a camera for a tv (Google Cast): the key in the address instead of signing in (camera-streams.js)
  if (pathname.startsWith('/tv/')) return cameraStreams.handleCast(req, res, pathname, new URL(req.url, 'http://local').search);
  if (pathname === '/login') return handleLogin(req, res);
  if (pathname === '/logout') {
    return send(res, 302, '', { Location: config.password ? '/login' : '/', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` });
  }

  // The frontend's standalone mode reads its connection from config.json: Homey is "this server", and the token is a
  // placeholder (the real key is added by the proxy). `proxy: true` turns on widget modes kept by this server.
  if (pathname === '/config.json') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    return send(res, 200, {
      homeyUrl: requestOrigin(req),
      token: 'proxy',
      proxy: true,
      signIn: Boolean(config.password),
      ...(config.language ? { language: config.language } : {}),
    });
  }

  if (pathname === '/spotify/login' || pathname === '/spotify/callback' || pathname === '/spotify/widget') {
    if (!isAuthenticated(req)) return send(res, 302, '', { Location: '/login' });
    if (pathname === '/spotify/login') return spotify.login(req, res);
    if (pathname === '/spotify/widget') return serveStatic(req, res, path.join(publicRoot, 'spotify.html'));
    return spotify.callback(req, res, new URL(req.url, 'http://local').searchParams);
  }
  // Backgrounds of dashboards and widgets (widget-layout: bg): an uploaded picture, kept in DATA_DIR/backgrounds
  if (pathname === '/local/background-image' && req.method === 'POST') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    const ext = BACKGROUND_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
    if (!ext) return send(res, 415, { error: 'Alleen JPEG, PNG, WebP of GIF' });
    let data;
    try {
      data = await readBinary(req, 12 * 1024 * 1024);
    } catch {
      return send(res, 413, { error: 'De afbeelding is groter dan 12 MB' });
    }
    if (data.length < 32) return send(res, 400, { error: 'Geen afbeelding' });
    const file = `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 20)}.${ext}`;
    fs.mkdirSync(backgroundDir, { recursive: true });
    fs.writeFileSync(path.join(backgroundDir, file), data);
    return send(res, 200, { file });
  }
  // A floor plan from a DXF drawing (floorplan-dxf.js): kept, its layers listed; then drawn as SVG with chosen layers
  if (pathname === '/local/floorplan-dxf' && req.method === 'POST') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let data;
    try {
      data = await readBinary(req, 40 * 1024 * 1024);
    } catch {
      return send(res, 413, { error: 'De tekening is groter dan 40 MB' });
    }
    const text = data.toString('utf8');
    if (!/^\s*0\s*\r?\n\s*SECTION/.test(text)) return send(res, 415, { error: 'Dit is geen DXF-bestand (een DWG eerst als DXF bewaren)' });
    try {
      const layers = floorplanDxf.layersOf(text);
      const source = `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 20)}.dxf`;
      fs.mkdirSync(backgroundDir, { recursive: true });
      fs.writeFileSync(path.join(backgroundDir, source), data);
      return send(res, 200, { source, layers });
    } catch (error) {
      return send(res, 400, { error: `De tekening kon niet gelezen worden: ${error.message}` });
    }
  }
  // A room plan: an SVG with a <path class="room" data-name="…"> per room (frontend/js/floorplan.js shows it inline,
  // so it must hold no scripts, event handlers, links or anything that loads)
  if (pathname === '/local/floorplan-svg' && req.method === 'POST') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let data;
    try {
      data = await readBinary(req, 10 * 1024 * 1024);
    } catch {
      return send(res, 413, { error: 'Het plan is groter dan 10 MB' });
    }
    const text = data.toString('utf8');
    if (!/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/.test(text)) return send(res, 415, { error: 'Dit is geen SVG-bestand' });
    if (/<script|<foreignObject|<iframe|<!ENTITY|<!DOCTYPE|\son\w+\s*=|href\s*=|url\s*\(|@import|javascript:/i.test(text)) {
      return send(res, 400, { error: 'Het plan bevat scripts, links of verwijzingen naar buiten' });
    }
    const rooms = [...text.matchAll(/<path\b[^>]*\bclass="room"[^>]*>/g)]
      .map((m) => m[0].match(/\bdata-name="([^"]*)"/)?.[1]).filter(Boolean);
    if (rooms.length === 0) return send(res, 400, { error: 'Geen ruimtes gevonden (<path class="room" data-name="…">)' });
    const image = `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 20)}.svg`;
    fs.mkdirSync(backgroundDir, { recursive: true });
    fs.writeFileSync(path.join(backgroundDir, image), data);
    return send(res, 200, { image, rooms });
  }
  // the layers of a drawing kept earlier (to choose other ones)
  if (pathname === '/local/floorplan-dxf' && req.method === 'GET') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    const source = new URL(req.url, 'http://local').searchParams.get('source') ?? '';
    if (!/^[a-f0-9]{20}\.dxf$/.test(source) || !fs.existsSync(path.join(backgroundDir, source))) return send(res, 404, { error: 'Tekening niet gevonden' });
    return send(res, 200, { source, layers: floorplanDxf.layersOf(fs.readFileSync(path.join(backgroundDir, source), 'utf8')) });
  }
  if (pathname === '/local/floorplan-dxf/render' && req.method === 'POST') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    if (!req.headers.authorization || !isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 64 * 1024));
    } catch {
      return send(res, 400, { error: 'Ongeldige JSON' });
    }
    if (!/^[a-f0-9]{20}\.dxf$/.test(body?.source ?? '') || !fs.existsSync(path.join(backgroundDir, body.source))) return send(res, 404, { error: 'Tekening niet gevonden' });
    try {
      const svg = floorplanDxf.render(fs.readFileSync(path.join(backgroundDir, body.source), 'utf8'), {
        layers: (Array.isArray(body.layers) ? body.layers : []).filter((name) => typeof name === 'string').slice(0, 2000),
        lines: ['light', 'dark', 'colors'].includes(body.lines) ? body.lines : 'light',
      });
      const image = `${crypto.createHash('sha256').update(svg).digest('hex').slice(0, 20)}.svg`;
      fs.writeFileSync(path.join(backgroundDir, image), svg);
      return send(res, 200, { image });
    } catch (error) {
      return send(res, error.status ?? 500, { error: error.message });
    }
  }
  const backgroundMatch = pathname.match(/^\/backgrounds\/([a-f0-9]{20}\.(?:jpg|png|webp|gif|svg))$/);
  if (backgroundMatch) {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    const file = path.join(backgroundDir, backgroundMatch[1]);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Niet gevonden' });
    const ext = backgroundMatch[1].split('.').pop();
    const type = ext === 'svg' ? 'image/svg+xml' : Object.keys(BACKGROUND_TYPES).find((key) => BACKGROUND_TYPES[key] === ext);
    // an SVG (a drawn floor plan) only as a picture: nothing in it may run or load
    const extra = ext === 'svg' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'X-Content-Type-Options': 'nosniff' } : {};
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable', ...extra });
    return fs.createReadStream(file).pipe(res);
  }
  if (pathname === '/energy/widget') {
    if (!isAuthenticated(req)) return send(res, 302, '', { Location: '/login' });
    return serveStatic(req, res, path.join(publicRoot, 'energy.html'));
  }
  if (pathname.startsWith('/local/energy/') && pathname !== '/local/energy/shape') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    return energy.handleLocal(req, res, pathname, new URL(req.url, 'http://local').searchParams);
  }
  if (pathname === '/radio/widget') {
    if (!isAuthenticated(req)) return send(res, 302, '', { Location: '/login' });
    return serveStatic(req, res, path.join(publicRoot, 'radio.html'));
  }
  if (pathname.startsWith('/local/radio/')) {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    return radio.handleLocal(req, res, pathname);
  }
  // What Homey Energy answers (its reports have no documented shape): the structure with a few examples, for building
  // the energy widget against the real thing. Signed in only; no values beyond a few samples.
  if (pathname === '/local/energy/shape') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    const shape = (value, depth = 0) => {
      if (Array.isArray(value)) return value.length ? [`${value.length} items`, ...value.slice(0, 2).map((v) => shape(v, depth + 1))] : [];
      if (value && typeof value === 'object') {
        if (depth > 5) return '{…}';
        const keys = Object.keys(value);
        const out = {};
        // maps keyed by ids (devices, zones): two of them
        const idLike = keys.length > 6 && keys.every((k) => /^[0-9a-f-]{20,}$|^homey:/i.test(k));
        for (const k of idLike ? keys.slice(0, 2) : keys.slice(0, 40)) out[k] = shape(value[k], depth + 1);
        if (idLike) out['…'] = `${keys.length} keys`;
        return out;
      }
      return value;
    };
    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const yearMonth = date.slice(0, 7);
    const week = (() => {
      const d = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
      const day = d.getUTCDay() || 7;
      d.setUTCDate(d.getUTCDate() + 4 - day);
      const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
      return `${d.getUTCFullYear()}-W${pad(Math.ceil(((d - yearStart) / 86400000 + 1) / 7))}`;
    })();
    const ask = (path) => homeyGet(path).then(shape, (error) => `fout: ${error.message}`);
    const result = {};
    for (const [name, path] of Object.entries({
      live: '/api/manager/energy/live',
      day: `/api/manager/energy/report/day?date=${date}`,
      week: `/api/manager/energy/report/week?isoWeek=${week}`,
      month: `/api/manager/energy/report/month?yearMonth=${yearMonth}`,
      available: '/api/manager/energy/reports/available',
      currency: '/api/manager/energy/currency',
      priceType: '/api/manager/energy/price/electricity/type',
      state: '/api/manager/energy/state',
    })) result[name] = await ask(path);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(result, null, 1));
  }
  // a test of the doorbell on the TVs (as if it rang), for a signed-in browser
  if (pathname === '/local/doorbell-cast/test') {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    if (!doorbellCast.enabled()) return send(res, 200, { ok: false, error: 'Niet ingesteld (CAST_TVS, CAST_KEY)' });
    doorbellCast.ring('test').catch(() => {});
    return send(res, 200, { ok: true, message: 'De deurbel gaat naar de tv\'s die aanstaan; zie het logboek' });
  }
  if (pathname === '/local/camera-streams' || pathname.startsWith('/local/camera-streams/')) {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    return cameraStreams.handleLocal(req, res, pathname);
  }
  if (pathname.startsWith('/local/spotify/')) {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    return spotify.handleLocal(req, res, pathname);
  }
  if (pathname.startsWith('/local/')) return handleLocal(req, res, pathname);
  if (pathname.startsWith('/app/v1/')) return carApp.handleApp(req, res, pathname);
  if (pathname.startsWith('/flow/')) return handleFlow(req, res, pathname, new URL(req.url, 'http://local').searchParams);

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    if (!isAuthenticated(req)) return send(res, 401, { error: 'Niet aangemeld' });
    // Changes need the frontend's Authorization header (which a cross-site form or image can't send) and our Origin.
    const reads = req.method === 'GET' || req.method === 'HEAD';
    if (!reads && (!req.headers.authorization || !isSameOrigin(req))) return send(res, 403, { error: 'Forbidden' });
    req.withHomeyKey = true;
    return proxy.web(req, res);
  }

  const file = staticFile(pathname);
  if (file) {
    if (path.basename(file) === 'index.html' && !isAuthenticated(req)) return send(res, 302, '', { Location: '/login' });
    return serveStatic(req, res, file);
  }

  // Everything else Homey serves to anyone on the network (app widgets' pages, icons): forwarded without a key.
  if (req.method === 'GET' || req.method === 'HEAD') return proxy.web(req, res);
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    log(`Fout bij ${req.method} ${req.url}: ${error.stack ?? error}`);
    if (!res.headersSent) send(res, 500, { error: 'Interne fout' });
    else res.destroy();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Realtime for the browsers: Homey's handshake, answered here

const io = new Server(server, {
  serveClient: true,
  transports: ['websocket', 'polling'],
  // While this server has no connection to Homey, browsers can't connect either: they show "Offline" and, once
  // Homey is back, reconnect and reload the dashboard (the frontend's own reconnect handling).
  allowRequest: (req, callback) => callback(null, isAuthenticated(req) && isSameOrigin(req) && homey.connected),
});

io.on('connection', (socket) => {
  socket.on('handshakeClient', (_data, ack) => {
    if (typeof ack === 'function') ack(null, { namespace: '/realtime' });
  });
});

const realtimeNamespace = io.of('/realtime');

realtimeNamespace.on('connection', (socket) => {
  const uris = new Set();

  socket.on('subscribe', (uri, ack) => {
    if (typeof uri === 'string' && uri.length < 256 && !uris.has(uri)) {
      uris.add(uri);
      socket.join(uri);
      if (uri !== LOCAL_URI) homey.retain(uri);
    }
    if (typeof ack === 'function') ack(null);
  });

  socket.on('unsubscribe', (uri, ack) => {
    if (uris.delete(uri)) {
      socket.leave(uri);
      if (uri !== LOCAL_URI) homey.release(uri);
    }
    if (typeof ack === 'function') ack(null);
  });

  socket.on('disconnect', () => {
    for (const uri of uris) if (uri !== LOCAL_URI) homey.release(uri);
    uris.clear();
  });
});

homey.on('event', (uri, event, data) => realtimeNamespace.to(uri).emit(uri, event, data));

homey.on('down', () => {
  // Drop the browsers' connections (not a socket.io "server disconnect", which they wouldn't retry) so they reconnect
  // and refresh once Homey is back.
  for (const client of Object.values(io.engine.clients)) client.close();
});

// ---------------------------------------------------------------------------------------------------------------

// Homey Energy for the energy widget (energy.js)
const energy = require('./energy.js').createEnergy({ homeyGet, send, log });

// The doorbell's camera on the TVs that are on, when it rings (doorbell-cast.js, cast.js)
const doorbellCast = require('./doorbell-cast.js').createDoorbellCast({ homey, homeyGet, homeyRequest, log, dataDir: config.dataDir });

server.listen(config.port, () => {
  log(`Homey Web Dashboard op poort ${config.port} → ${config.homeyUrl}`);
  if (!config.password) log('Let op: geen DASHBOARD_PASSWORD ingesteld; iedereen op je netwerk kan het dashboard openen en bedienen.');
  log(`Flow-sleutel (voor /flow/...): ${flowKey}`);
  homey.start();
  // the Flow card of Compact Widgets: its messages, and the screens and dashboards it may offer
  homey.retain(COMPACT_WIDGETS_URI);
  homey.on('event', (uri, event, data) => {
    if (uri !== COMPACT_WIDGETS_URI || event !== 'dashboard-message' || data == null) return;
    showMessage(data).catch((error) => log(`Melding van Compact Widgets: ${error.message}`));
  });
  homey.on('up', () => reportToCompactWidgets());
  setInterval(reportToCompactWidgets, 30 * 60 * 1000).unref();
  doorbellCast.start();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('Afsluiten…');
    io.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
