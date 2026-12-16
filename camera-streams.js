// Camera streams from go2rtc, next to Homey: for a camera whose stream through Homey has no sound (a Reolink doorbell),
// go2rtc (its own container, see go2rtc.yaml) takes the camera's RTSP stream itself, makes its sound opus for the
// browser, and passes the browser's microphone back to the camera (RTSP backchannel). This server only hands WebRTC
// offers on to go2rtc's API, which stays inside Docker's network; the picture and sound go from go2rtc to the browser.
//
// A stream named "<name>_spreken" (or "<name>_talk"), when there is one, is the one used for talking, so the stream for
// watching can leave the backchannel closed (a doorbell's button is blocked while it is open).

'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const TALK_SUFFIXES = ['_spreken', '_talk'];

// "rtsp://user:password@host" → "rtsp://***@host", also when the address is broken (spaces, a missing host)
function hideSecrets(text) {
  return String(text ?? '').replace(/([a-z][\w+.-]*:\/\/)[^/@\s"']*@/gi, '$1***@').replace(/([a-z][\w+.-]*:\/\/)[^"\s]*@/gi, '$1***@');
}

function createCameraStreams({ url, send, readBody, log, isSameOrigin, castKey, publicDir }) {
  const key = String(castKey || '').trim();
  const base = String(url || '').trim().replace(/\/+$/, '');
  let cache = null;
  let cacheAt = 0;

  async function api(path, options = {}) {
    const response = await fetch(`${base}${path}`, { ...options, signal: AbortSignal.timeout(15000) });
    const text = await response.text();
    if (!response.ok) throw new Error(text.trim().slice(0, 200) || `go2rtc ${response.status}`);
    return text ? JSON.parse(text) : null;
  }

  // The streams go2rtc knows, without the ones only for talking: [{ name, talk }]
  async function streams() {
    if (!base) return [];
    if (cache && Date.now() - cacheAt < 30_000) return cache;
    const all = Object.keys((await api('/api/streams')) ?? {});
    cache = all.filter((name) => !TALK_SUFFIXES.some((s) => name.endsWith(s))).map((name) => ({
      name,
      talk: TALK_SUFFIXES.map((s) => name + s).find((n) => all.includes(n)) ?? name,
    }));
    cacheAt = Date.now();
    return cache;
  }

  async function handleLocal(req, res, pathname) {
    if (!base) return send(res, 200, []);
    try {
      if (pathname === '/local/camera-streams' && req.method === 'GET') return send(res, 200, (await streams()).map((s) => s.name));
      const offer = pathname.match(/^\/local\/camera-streams\/([\w-]{1,64})\/offer$/);
      if (offer && req.method === 'POST') {
        if (!isSameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
        const stream = (await streams()).find((s) => s.name === offer[1]);
        if (!stream) return send(res, 404, { error: 'Onbekende stroom' });
        const body = JSON.parse(await readBody(req, 64 * 1024));
        if (typeof body?.offer !== 'string' || !body.offer.startsWith('v=')) return send(res, 400, { error: 'Geen offer' });
        const src = body.talk === true ? stream.talk : stream.name;
        const answer = await api(`/api/webrtc?src=${encodeURIComponent(src)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'offer', sdp: body.offer }),
        });
        return send(res, 200, { answerSdp: answer?.sdp ?? '' });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      // go2rtc's errors can hold the camera's address with its user name and password: never in a log or a browser
      const message = hideSecrets(error.message);
      log(`Camera (go2rtc): ${message}`);
      return send(res, 502, { error: `go2rtc: ${message}` });
    }
  }

  // ---- For a tv (Google Cast: Homey's "Cast a video"): a camera as a video address, without signing in ----
  // /tv/<CAST_KEY>/<stream>.mp4 (a live MP4) and /tv/<CAST_KEY>/<stream>.m3u8 (HLS, with /tv/<CAST_KEY>/hls/… after
  // it): go2rtc's own, passed through. The key in the path is the only lock, so it is long and random (.env), and the
  // address gives a camera's picture only: no dashboards, no devices, no talking.
  function keyMatches(given) {
    if (key.length < 16) return false;
    const a = Buffer.from(String(given));
    const b = Buffer.from(key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function pipe(req, res, path) {
    const started = Date.now();
    let bytes = 0;
    const upstream = http.request(`${base}${path}`, { method: 'GET', headers: { 'user-agent': 'homey-dashboard' } }, (answer) => {
      answer.on('data', (chunk) => { bytes += chunk.length; });
      // go2rtc's reason when it cannot (ffmpeg failing …), into the log
      if ((answer.statusCode ?? 500) >= 400) {
        let text = '';
        answer.on('data', (chunk) => { if (text.length < 500) text += chunk.toString('utf8'); });
        answer.on('end', () => log(`Camera voor een tv: go2rtc zegt: ${hideSecrets(text.trim()).slice(0, 400)}`));
      }
      if (!path.startsWith('/api/hls/')) log(`Camera voor een tv: ${req.headers['user-agent']?.slice(0, 60) ?? '?'} haalt ${path.split('?')[0].replace('/api/', '')} (${answer.statusCode}, ${answer.headers['content-type'] ?? '?'})`);
      const headers = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Type, Content-Length' };
      for (const name of ['content-type', 'content-length']) if (answer.headers[name]) headers[name] = answer.headers[name];
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    upstream.on('error', (error) => {
      log(`Camera for a tv (go2rtc): ${hideSecrets(error.message)}`);
      if (!res.headersSent) send(res, 502, { error: 'go2rtc' });
      else res.destroy();
    });
    // the tv stops watching: stop asking go2rtc
    res.on('close', () => {
      upstream.destroy();
      if (!path.startsWith('/api/hls/')) log(`Camera voor een tv: gestopt na ${Math.round((Date.now() - started) / 1000)} s, ${Math.round(bytes / 1024)} kB`);
    });
    upstream.end();
  }

  let segmentsLogged = 0;
  async function handleCast(req, res, pathname, search) {
    const match = pathname.match(/^\/tv\/([^/]+)\/(.+)$/);
    const ok = base && match && keyMatches(match[1]);
    const rest = match?.[2] ?? '';
    // every request of a tv, without the key: what a Cast player asks is the first thing to know when it fails
    if (rest.startsWith('hls/playlist') || !rest.startsWith('hls/') || (rest.startsWith('hls/') && segmentsLogged++ < 3)) {
      if (!rest.startsWith('hls/')) segmentsLogged = 0;
      log(`Camera voor een tv: ${req.method} ${ok ? rest : '(verkeerde sleutel)'}${req.headers.range ? ` ${req.headers.range}` : ''} van ${req.socket.remoteAddress?.replace('::ffff:', '') ?? '?'} (${String(req.headers['user-agent'] ?? '?').slice(0, 70)})`);
    }
    if (!ok) return send(res, 404, { error: 'Not found' });
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Expose-Headers': 'Content-Type, Content-Length',
    };
    // a player checks first: CORS (OPTIONS) and the type (HEAD), answered without starting the camera
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.method === 'HEAD') {
      const type = rest.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : rest.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
      res.writeHead(200, { ...cors, 'Content-Type': type, 'Cache-Control': 'no-store' });
      return res.end();
    }
    // the doorbell page for a TV's own browser (lg-tv.js opens it) and its WebRTC offer, to watch only
    if (rest === 'deurbel.html' && req.method === 'GET') {
      const page = await require('node:fs/promises').readFile(require('node:path').join(publicDir, 'tv', 'deurbel.html')).catch(() => null);
      if (!page) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end(page);
    }
    // what the TV's browser can do (microphones), from the doorbell page: into the log only
    if (rest === 'info' && req.method === 'POST') {
      const info = JSON.parse(await readBody(req, 8 * 1024).catch(() => '{}') || '{}');
      log(`Camera voor een tv: browser van de tv: https ${info.secure ? 'ja' : 'nee'}, microfoon-toegang ${info.media ? 'ja' : 'nee'}, microfoons: ${Array.isArray(info.inputs) && info.inputs.length ? info.inputs.slice(0, 5).map(String).join(', ').slice(0, 200) : 'geen'}`);
      return send(res, 200, { ok: true });
    }
    const offer = rest.match(/^([\w-]{1,64})\/offer$/);
    if (offer && req.method === 'POST') {
      try {
        const stream = (await streams()).find((s) => s.name === offer[1]);
        if (!stream) return send(res, 404, { error: 'Not found' });
        const body = JSON.parse(await readBody(req, 64 * 1024));
        if (typeof body?.offer !== 'string' || !body.offer.startsWith('v=')) return send(res, 400, { error: 'Geen offer' });
        // talking from the TV (a USB microphone on it): the stream for talking, with the camera's backchannel
        const src = body.talk === true ? stream.talk : stream.name;
        const answer = await api(`/api/webrtc?src=${encodeURIComponent(src)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'offer', sdp: body.offer }),
        });
        if (body.talk === true) log('Camera voor een tv: er wordt gesproken vanaf de tv');
        return send(res, 200, { answerSdp: answer?.sdp ?? '' });
      } catch (error) {
        log(`Camera voor een tv (go2rtc): ${hideSecrets(error.message)}`);
        return send(res, 502, { error: 'go2rtc' });
      }
    }
    if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
    try {
      if (rest.startsWith('hls/') && /^hls\/[\w.-]+$/.test(rest)) return pipe(req, res, `/api/${rest}${search}`);
      const file = rest.match(/^([\w-]{1,64})\.(mp4|m3u8)$/);
      if (!file || !(await streams()).some((s) => s.name === file[1])) return send(res, 404, { error: 'Not found' });
      return pipe(req, res, `/api/stream.${file[2]}?src=${encodeURIComponent(file[1])}`);
    } catch (error) {
      log(`Camera for a tv (go2rtc): ${hideSecrets(error.message)}`);
      return send(res, 502, { error: 'go2rtc' });
    }
  }

  return { handleLocal, handleCast, enabled: () => Boolean(base) };
}

module.exports = { createCameraStreams };
