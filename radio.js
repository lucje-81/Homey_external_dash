'use strict';

// Web radio, straight from this server: stations from radio-browser.info (free, open), your favourites (data/radio.json),
// and where they play:
//   - Homey devices that can play an address (a Flow card such as the Sonos app's "Play URL"), run through Homey;
//   - players on the local network that take a stream over UPnP/DLNA (AVTransport): Sonos, many receivers (Marantz,
//     Denon, Yamaha, Onkyo …), network speakers. Found by asking every address of the network on port 1900 (works from a
//     container in Docker's own network too, where multicast does not reach the LAN); the network is the one Homey is in,
//     or RADIO_SCAN (e.g. 192.168.1.0/24, several separated by commas);
//   - the screen itself (the widget plays the stream, passed through here so an http stream plays on an https page).
// What a station plays now (artist – title) is read from the stream itself (ICY metadata), when the station sends it.

const dgram = require('dgram');
const http = require('http');
const https = require('https');

const MIRRORS = (process.env.RADIO_BROWSER || 'de2.api.radio-browser.info,fi1.api.radio-browser.info,de1.api.radio-browser.info')
  .split(',').map((s) => s.trim()).filter(Boolean);
const AGENT = 'HomeyWebDashboard/1.0 (+https://github.com/lucje-81/Homey_external_dash)';
const ID = /^[\w-]{8,64}$/;

module.exports = function radio({ homeyGet, homeyRequest, homeyUrl, readJson, writeJson, send, readBody, log, isSameOrigin, announce }) {
  let store = readJson('radio.json', null) || {};
  store = { favorites: [], renderers: [], playing: {}, ...store };
  const seen = new Map(); // station id → station, from searches (to play or pass through without asking again)
  for (const s of store.favorites) seen.set(s.id, s);
  let scan = { running: null, at: store.scannedAt || 0 };
  let homeyTargets = { at: 0, list: [], promise: null };
  const icy = new Map(); // stream address → { at, title, promise }

  const save = () => writeJson('radio.json', store);

  // ----- radio-browser.info -----

  async function rb(path) {
    let last;
    for (const host of MIRRORS) {
      try {
        const base = /^https?:\/\//.test(host) ? host : `https://${host}`; // (a full address only for tests)
        const response = await fetch(`${base}${path}`, { headers: { 'User-Agent': AGENT }, signal: AbortSignal.timeout(7000) });
        if (!response.ok) throw new Error(`radio-browser ${response.status}`);
        return await response.json();
      } catch (error) {
        last = error;
      }
    }
    throw last || new Error('radio-browser niet bereikbaar');
  }

  const slim = (s) => ({
    id: s.stationuuid,
    name: String(s.name || '').trim().slice(0, 80) || '?',
    url: s.url_resolved || s.url,
    logo: /^https?:\/\//.test(s.favicon || '') ? s.favicon : null,
    tags: String(s.tags || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 3),
    country: s.countrycode || '',
    codec: s.codec || '',
    bitrate: Number(s.bitrate) || 0,
    hls: s.hls === 1 || /\.m3u8(\?|$)/i.test(s.url_resolved || ''),
  });

  async function search(q) {
    const params = new URLSearchParams({ order: 'clickcount', reverse: 'true', limit: '30', hidebroken: 'true' });
    if (q) params.set('name', q);
    else params.set('countrycode', 'BE');
    const list = (await rb(`/json/stations/search?${params}`)).map(slim).filter((s) => ID.test(s.id || '') && /^https?:\/\//.test(s.url || ''));
    for (const s of list) seen.set(s.id, s);
    return list;
  }

  async function station(id) {
    if (!ID.test(id || '')) throw Object.assign(new Error('Onbekende zender'), { status: 400 });
    if (seen.has(id)) return seen.get(id);
    const [s] = await rb(`/json/stations/byuuid?uuids=${encodeURIComponent(id)}`);
    if (!s) throw Object.assign(new Error('Onbekende zender'), { status: 404 });
    const found = slim(s);
    seen.set(id, found);
    return found;
  }

  // ----- Homey devices that play an address -----

  // "homey:app:com.sonos:sonos" → "Sonos"
  const appName = (driverId) => {
    const app = String(driverId || '').split(':')[2] || '';
    const last = app.split('.').pop();
    return last ? last[0].toUpperCase() + last.slice(1) : '';
  };

  async function loadHomeyTargets() {
    const [cards, devices] = await Promise.all([homeyGet('/api/manager/flow/flowcardaction'), homeyGet('/api/manager/devices/device')]);
    const byDevice = new Map();
    for (const card of Object.values(cards || {})) {
      const owner = String(card.ownerUri || '');
      if (!owner.startsWith('homey:device:')) continue;
      const args = (card.args || []).filter((a) => a.type !== 'device');
      const text = args.filter((a) => a.type === 'text');
      const last = String(card.id || '').split(':').pop();
      const words = `${last} ${text[0]?.name || ''} ${card.title || ''}`;
      if (text.length !== 1 || !/url|stream/i.test(words)) continue;
      // not a card that shows a web page (the Chromecast app's "Cast a webpage")
      if (/web|page|pagina|site|image|afbeelding|video/i.test(`${last} ${card.title || ''}`)) continue;
      const others = args.filter((a) => a !== text[0]);
      // a card with only the address is best; one with a volume besides is fine too
      if (others.some((a) => !['range', 'number'].includes(a.type))) continue;
      // the better card: one that says it is for sound, and the fewer other choices
      const score = others.length * 10 + (/audio|sound|geluid|music|muziek|radio|stream/i.test(words) ? 0 : 5);
      const deviceId = owner.slice('homey:device:'.length);
      const best = byDevice.get(deviceId);
      if (best && best.score <= score) continue;
      byDevice.set(deviceId, { card: card.id, uri: owner, arg: text[0].name, others, score });
    }
    const list = [];
    for (const [deviceId, entry] of byDevice) {
      const device = devices?.[deviceId];
      if (!device) continue;
      list.push({ id: `homey:${deviceId}`, kind: 'homey', name: device.name, model: appName(device.driverId), deviceId, ...entry });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getHomeyTargets() {
    if (Date.now() - homeyTargets.at < 120000) return homeyTargets.list;
    if (!homeyTargets.promise) {
      homeyTargets.promise = loadHomeyTargets()
        .then((list) => { homeyTargets = { at: Date.now(), list, promise: null }; return list; })
        .catch((error) => { log(`Radio: Homey-toestellen: ${error.message}`); homeyTargets = { at: Date.now() - 90000, list: homeyTargets.list, promise: null }; return homeyTargets.list; });
    }
    return homeyTargets.promise;
  }

  // ----- UPnP / DLNA players on the network -----

  function subnets() {
    const own = (process.env.RADIO_SCAN || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (own.length) return own;
    try {
      const host = new URL(homeyUrl).hostname;
      if (/^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/.test(host)) return [`${host.split('.').slice(0, 3).join('.')}.0/24`];
    } catch { /* no address */ }
    return [];
  }

  function hostsOf(cidr) {
    const [base, bits] = cidr.split('/');
    const parts = base.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !(n >= 0 && n <= 255))) return [];
    const size = Math.max(22, Math.min(30, Number(bits) || 24)); // at most 1024 addresses
    const start = ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
    const mask = size === 32 ? 0xffffffff : (~((1 << (32 - size)) - 1)) >>> 0;
    const first = (start & mask) >>> 0;
    const out = [];
    for (let i = 1; i < 2 ** (32 - size) - 1; i += 1) {
      const n = first + i;
      out.push([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
    }
    return out;
  }

  const tag = (xml, name) => {
    const m = xml.match(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`));
    return m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim() : '';
  };

  async function describe(location) {
    const response = await fetch(location, { signal: AbortSignal.timeout(4000) });
    const xml = await response.text();
    const services = {};
    for (const m of xml.matchAll(/<service>([\s\S]*?)<\/service>/g)) {
      const type = tag(m[1], 'serviceType');
      const control = tag(m[1], 'controlURL');
      const kind = /:AVTransport:/.test(type) ? 'av' : /:RenderingControl:/.test(type) ? 'rc' : null;
      if (kind && !services[kind]) services[kind] = { type, url: new URL(control, tag(xml, 'URLBase') || location).href };
    }
    if (!services.av) return null;
    const manufacturer = tag(xml, 'manufacturer');
    const udn = tag(xml, 'UDN').replace(/^uuid:/, '');
    return {
      id: `upnp:${udn || location}`.slice(0, 120),
      kind: 'upnp',
      name: tag(xml, 'roomName') || tag(xml, 'friendlyName') || new URL(location).hostname,
      model: [manufacturer, tag(xml, 'modelName')].filter(Boolean).join(' '),
      sonos: /sonos/i.test(manufacturer),
      host: new URL(location).hostname,
      av: services.av,
      rc: services.rc || null,
    };
  }

  async function runScan() {
    const nets = subnets();
    const locations = new Set();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (msg) => {
      const m = String(msg).match(/^location:\s*(\S+)/im);
      if (m && /^https?:\/\//.test(m[1])) locations.add(m[1]);
    });
    socket.on('error', () => {});
    await new Promise((resolve) => socket.bind(0, resolve));
    const ask = (st, host) => Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${host}:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`);
    const types = ['urn:schemas-upnp-org:device:MediaRenderer:1', 'urn:schemas-upnp-org:service:AVTransport:1'];
    // on the whole network at once (reaches the LAN only when the container shares the host's network) …
    try { socket.setBroadcast(true); } catch { /* not allowed */ }
    for (const st of types) socket.send(ask(st, '239.255.255.250'), 1900, '239.255.255.250', () => {});
    // … and every address on its own
    const hosts = nets.flatMap(hostsOf);
    for (let i = 0; i < hosts.length; i += 1) {
      for (const st of types) socket.send(ask(st, hosts[i]), 1900, hosts[i], () => {});
      if (i % 32 === 31) await new Promise((r) => setTimeout(r, 15));
    }
    // Sonos players also show their description on port 1400: asked there too, at the same time
    const sonos = async () => {
      for (let i = 0; i < hosts.length; i += 48) {
        await Promise.all(hosts.slice(i, i + 48).map(async (host) => {
          const url = `http://${host}:1400/xml/device_description.xml`;
          try {
            const response = await fetch(url, { signal: AbortSignal.timeout(900) });
            if (response.ok) locations.add(url);
            else response.body?.cancel();
          } catch { /* nothing there */ }
        }));
      }
    };
    await Promise.all([sonos(), new Promise((r) => setTimeout(r, 3500))]);
    socket.close();
    const found = [];
    const results = await Promise.all([...locations].map((l) => describe(l).catch(() => null)));
    for (const r of results) if (r && !found.some((f) => f.id === r.id)) found.push(r);
    found.sort((a, b) => a.name.localeCompare(b.name));
    store.renderers = found;
    store.scannedAt = Date.now();
    save();
    log(`Radio: ${found.length} speler(s) op het netwerk gevonden (${nets.join(', ') || 'geen netwerk bekend'})`);
    return found;
  }

  function startScan() {
    if (!scan.running) {
      scan.running = runScan()
        .catch((error) => { log(`Radio: zoeken mislukt: ${error.message}`); return store.renderers; })
        .finally(() => { scan = { running: null, at: Date.now() }; announce('radio', { scanned: Date.now() }); });
    }
    return scan.running;
  }

  const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  async function soap(service, action, args = {}) {
    const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>`
      + `<u:${action} xmlns:u="${service.type}">${Object.entries(args).map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
    const response = await fetch(service.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${service.type}#${action}"` },
      body,
      signal: AbortSignal.timeout(6000),
    });
    const text = await response.text();
    if (!response.ok) {
      const code = tag(text, 'errorCode');
      throw new Error(code === '800' || code === '701'
        ? 'Deze speler zit in een groep: speel af op de speler die de groep leidt'
        : `De speler weigert (${tag(text, 'errorDescription') || code || response.status})`);
    }
    return text;
  }

  function didl(s, sonos) {
    const item = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/">`
      + `<item id="R:0/0/0" parentID="R:0/0" restricted="true"><dc:title>${xmlEsc(s.name)}</dc:title><upnp:class>object.item.audioItem.audioBroadcast</upnp:class>`
      + (sonos ? '<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON65031_</desc>' : '')
      + `<res protocolInfo="http-get:*:${s.codec && /aac/i.test(s.codec) ? 'audio/aac' : 'audio/mpeg'}:*">${xmlEsc(s.url)}</res></item></DIDL-Lite>`;
    return item;
  }

  // ----- targets: what plays where -----

  async function targets() {
    const homeyList = await getHomeyTargets();
    return [...homeyList, ...store.renderers];
  }

  async function target(id) {
    const found = (await targets()).find((x) => x.id === id);
    if (!found) throw Object.assign(new Error('Onbekend toestel'), { status: 404 });
    return found;
  }

  async function play(t, s) {
    if (t.kind === 'homey') {
      const args = { [t.arg]: s.url };
      const device = t.others.length ? await homeyGet(`/api/manager/devices/device/${encodeURIComponent(t.deviceId)}`).catch(() => null) : null;
      const volume = typeof device?.capabilitiesObj?.volume_set?.value === 'number' ? device.capabilitiesObj.volume_set.value : 0.3;
      for (const other of t.others) args[other.name] = typeof other.max === 'number' && other.max > 1 ? Math.round(volume * other.max) : volume;
      await homeyRequest('POST', `/api/manager/flow/flowcardaction/${encodeURIComponent(t.uri)}/${encodeURIComponent(t.card)}/run`, { args });
    } else {
      if (s.hls) throw Object.assign(new Error('Deze zender (HLS) kan niet op een netwerkspeler: kies een andere of dit scherm'), { status: 400 });
      const uri = t.sonos && /^http:\/\//.test(s.url) ? `x-rincon-mp3radio://${s.url.slice('http://'.length)}` : s.url;
      await soap(t.av, 'SetAVTransportURI', { InstanceID: 0, CurrentURI: uri, CurrentURIMetaData: didl(s, t.sonos) });
      await soap(t.av, 'Play', { InstanceID: 0, Speed: 1 });
    }
    store.playing[t.id] = { station: s, at: Date.now() };
    save();
    rb(`/json/url/${encodeURIComponent(s.id)}`).catch(() => {}); // counts the listen, as radio-browser asks
  }

  async function stop(t) {
    if (t.kind === 'homey') {
      await homeyRequest('PUT', `/api/manager/devices/device/${encodeURIComponent(t.deviceId)}/capability/speaker_playing`, { value: false });
    } else {
      await soap(t.av, 'Stop', { InstanceID: 0 });
    }
  }

  async function setVolume(t, percent) {
    if (t.kind === 'homey') {
      await homeyRequest('PUT', `/api/manager/devices/device/${encodeURIComponent(t.deviceId)}/capability/volume_set`, { value: percent / 100 });
    } else if (t.rc) {
      await soap(t.rc, 'SetVolume', { InstanceID: 0, Channel: 'Master', DesiredVolume: Math.round(percent) });
    } else throw Object.assign(new Error('Dit toestel laat het volume niet regelen'), { status: 400 });
  }

  // Whether it plays and how loud; the station is the one started from here last
  async function status(t) {
    const out = { id: t.id, playing: null, volume: null, station: store.playing[t.id]?.station || null };
    try {
      if (t.kind === 'homey') {
        const device = await homeyGet(`/api/manager/devices/device/${encodeURIComponent(t.deviceId)}`);
        const caps = device?.capabilitiesObj || {};
        out.playing = caps.speaker_playing ? caps.speaker_playing.value === true : null;
        out.volume = typeof caps.volume_set?.value === 'number' ? Math.round(caps.volume_set.value * 100) : null;
        out.title = [caps.speaker_artist?.value, caps.speaker_track?.value].filter(Boolean).join(' – ') || null;
      } else {
        const info = await soap(t.av, 'GetTransportInfo', { InstanceID: 0 });
        out.playing = /PLAYING|TRANSITIONING/.test(tag(info, 'CurrentTransportState'));
        if (t.rc) out.volume = Number(tag(await soap(t.rc, 'GetVolume', { InstanceID: 0, Channel: 'Master' }), 'CurrentVolume')) || 0;
      }
    } catch (error) {
      out.error = error.message;
    }
    return out;
  }

  // ----- the stream: what it plays now (ICY), and passed through for the screen itself -----

  function openStream(url, headers, redirects = 3) {
    return new Promise((resolve, reject) => {
      let parsed;
      try { parsed = new URL(url); } catch { return reject(new Error('Ongeldig adres')); }
      if (!/^https?:$/.test(parsed.protocol)) return reject(new Error('Ongeldig adres'));
      const req = (parsed.protocol === 'https:' ? https : http).get(parsed, { headers: { 'User-Agent': AGENT, ...headers }, timeout: 8000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(openStream(new URL(res.headers.location, url).href, headers, redirects - 1));
        }
        if (res.statusCode >= 400) {
          res.resume();
          return reject(new Error(`Zender ${res.statusCode}`));
        }
        resolve(res);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }

  async function readIcy(url) {
    const res = await openStream(url, { 'Icy-MetaData': '1' });
    const every = Number(res.headers['icy-metaint']);
    if (!every) {
      res.destroy();
      return null;
    }
    return new Promise((resolve) => {
      let skip = every;
      let need = -1;
      let meta = Buffer.alloc(0);
      const done = (value) => { res.destroy(); resolve(value); };
      const timer = setTimeout(() => done(null), 8000);
      res.on('data', (chunk) => {
        let i = 0;
        while (i < chunk.length) {
          if (skip > 0) {
            const n = Math.min(skip, chunk.length - i);
            skip -= n; i += n;
          } else if (need < 0) {
            need = chunk[i] * 16; i += 1;
            if (need === 0) { skip = every; need = -1; }
          } else {
            const n = Math.min(need, chunk.length - i);
            meta = Buffer.concat([meta, chunk.subarray(i, i + n)]);
            need -= n; i += n;
            if (need === 0) {
              clearTimeout(timer);
              const m = meta.toString('utf8').match(/StreamTitle='([\s\S]*?)';/);
              return done(m && m[1].trim() ? m[1].trim().slice(0, 160) : null);
            }
          }
        }
        return null;
      });
      res.on('error', () => done(null));
      res.on('end', () => done(null));
    });
  }

  async function nowPlaying(s) {
    const cached = icy.get(s.url);
    if (cached && Date.now() - cached.at < 20000) return cached.promise;
    const promise = s.hls ? Promise.resolve(null) : readIcy(s.url).catch(() => null);
    icy.set(s.url, { at: Date.now(), promise });
    if (icy.size > 50) icy.delete(icy.keys().next().value);
    return promise;
  }

  async function passThrough(req, res, s) {
    if (s.hls) return send(res, 400, { error: 'HLS-zender: niet door te geven' });
    let upstream;
    try {
      upstream = await openStream(s.url, {});
    } catch (error) {
      return send(res, 502, { error: error.message });
    }
    res.writeHead(200, {
      'Content-Type': upstream.headers['content-type'] || 'audio/mpeg',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    upstream.pipe(res);
    const end = () => upstream.destroy();
    req.on('close', end);
    res.on('close', end);
    return null;
  }

  // ----- /local/radio/* (signed in; changes need the frontend's Authorization header and our origin) -----

  const listOf = (list) => list.map((x) => ({ id: x.id, kind: x.kind, name: x.name, model: x.model || '', volume: x.kind === 'homey' || !!x.rc }));

  async function handleLocal(req, res, pathname) {
    try {
      const query = new URL(req.url, 'http://local').searchParams;
      const streamMatch = pathname.match(/^\/local\/radio\/stream\/([\w-]{8,64})$/);
      if (streamMatch && req.method === 'GET') return passThrough(req, res, await station(streamMatch[1]));
      if (req.method !== 'GET' && (!req.headers.authorization || !isSameOrigin(req))) return send(res, 403, { error: 'Forbidden' });
      if (pathname === '/local/radio/state' && req.method === 'GET') {
        const all = await targets();
        const chosen = all.find((x) => x.id === query.get('target'));
        return send(res, 200, {
          favorites: store.favorites,
          targets: listOf(all),
          scanning: !!scan.running,
          scannedAt: store.scannedAt || 0,
          networks: subnets(),
          target: chosen ? await status(chosen) : null,
        });
      }
      if (pathname === '/local/radio/search' && req.method === 'GET') {
        return send(res, 200, await search((query.get('q') || '').trim().slice(0, 80)));
      }
      if (pathname === '/local/radio/now' && req.method === 'GET') {
        const s = await station(query.get('id'));
        return send(res, 200, { title: await nowPlaying(s) });
      }
      if (req.method !== 'POST' && req.method !== 'PUT') return send(res, 404, { error: 'Not found' });
      let body;
      try {
        body = JSON.parse((await readBody(req, 8192)) || '{}');
      } catch {
        return send(res, 400, { error: 'Ongeldige JSON' });
      }
      if (pathname === '/local/radio/scan') {
        startScan();
        return send(res, 200, { scanning: true });
      }
      if (pathname === '/local/radio/favorite') {
        const s = await station(body.id);
        const without = store.favorites.filter((f) => f.id !== s.id);
        store.favorites = body.on === false ? without : [...without, s].slice(-60);
        save();
        announce('radio', { favorites: true });
        return send(res, 200, store.favorites);
      }
      if (pathname === '/local/radio/favorites-order') {
        if (!Array.isArray(body.ids)) return send(res, 400, { error: 'Ongeldige volgorde' });
        const rank = (id) => { const i = body.ids.indexOf(id); return i < 0 ? 1e9 : i; };
        store.favorites = [...store.favorites].sort((a, b) => rank(a.id) - rank(b.id));
        save();
        return send(res, 200, store.favorites);
      }
      const t = await target(String(body.target || ''));
      if (pathname === '/local/radio/play') {
        await play(t, await station(body.id));
        return send(res, 200, { ok: true });
      }
      if (pathname === '/local/radio/stop') {
        await stop(t);
        return send(res, 200, { ok: true });
      }
      if (pathname === '/local/radio/volume') {
        if (!Number.isFinite(body.volume)) return send(res, 400, { error: 'Ongeldig volume' });
        await setVolume(t, Math.max(0, Math.min(100, body.volume)));
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return send(res, error.status || 502, { error: error.message });
    }
  }

  // the network once at the start, if it was never searched
  if (!store.scannedAt) setTimeout(() => startScan(), 5000);

  return { handleLocal };
};
