'use strict';

// Spotify, straight from this server (not through Homey): what plays, the Spotify Connect devices and your playlists,
// and play / pause / next / previous / volume / shuffle / repeat / start a playlist / move playback to another device.
//
// It needs a Spotify app of your own (developer.spotify.com, Development Mode, owner with Premium): SPOTIFY_CLIENT_ID
// and SPOTIFY_CLIENT_SECRET in .env, and its redirect URI https://<your dashboard>/spotify/callback (or
// SPOTIFY_REDIRECT_URI). The secret and the tokens stay on this server (data/spotify.json); browsers only see
// /local/spotify/*, behind the dashboard's sign-in. Connecting is done once, from Settings in the dashboard.

const crypto = require('crypto');

const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'playlist-read-private', 'playlist-read-collaborative', 'user-library-read',
].join(' ');
// (the two base addresses can be changed for tests only)
const API = process.env.SPOTIFY_TEST_API || 'https://api.spotify.com/v1';
const ACCOUNTS = process.env.SPOTIFY_TEST_ACCOUNTS || 'https://accounts.spotify.com';
const PLAYER_TTL = 1500; // several browsers polling share one request
const CONTEXT_URI = /^spotify:(playlist|album|artist|show):\w{1,64}$/;
const ITEM_URI = /^spotify:(track|episode):\w{1,64}$/;

module.exports = function spotify({ readJson, writeJson, send, readBody, log, requestOrigin, isSameOrigin, announce, homeyGet, homeyRequest }) {
  const clientId = (process.env.SPOTIFY_CLIENT_ID || '').trim();
  const clientSecret = (process.env.SPOTIFY_CLIENT_SECRET || '').trim();
  const configured = Boolean(clientId && clientSecret);
  let tokens = readJson('spotify.json', null); // { access, refresh, expires, user }
  const pending = new Map(); // state → { at, redirect }
  let player = { at: 0, data: null, promise: null };

  const redirectUri = (req) => (process.env.SPOTIFY_REDIRECT_URI || '').trim() || `${requestOrigin(req)}/spotify/callback`;

  async function tokenRequest(params) {
    const response = await fetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body.error_description || body.error || `Spotify ${response.status}`), { status: response.status });
    return body;
  }

  function save(next) {
    tokens = next;
    if (tokens) writeJson('spotify.json', tokens);
    else writeJson('spotify.json', null);
  }

  async function accessToken() {
    if (!tokens?.refresh) throw Object.assign(new Error('Spotify is niet gekoppeld'), { status: 409 });
    if (tokens.access && tokens.expires > Date.now() + 30000) return tokens.access;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
    save({ ...tokens, access: body.access_token, refresh: body.refresh_token || tokens.refresh, expires: Date.now() + (body.expires_in || 3600) * 1000 });
    return tokens.access;
  }

  async function api(method, path, body) {
    const call = async (token) => fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let response = await call(await accessToken());
    if (response.status === 401 && tokens) {
      tokens = { ...tokens, expires: 0 };
      response = await call(await accessToken());
    }
    if (response.status === 204) return null;
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const message = data?.error?.message || `Spotify ${response.status}`;
      throw Object.assign(new Error(message), { status: response.status, reason: data?.error?.reason });
    }
    return data;
  }

  // What plays, cut to what the widget shows
  function slimPlayer(p) {
    if (!p) return { active: false };
    const item = p.item || null;
    const images = item?.album?.images || item?.images || item?.show?.images || [];
    return {
      active: true,
      playing: p.is_playing === true,
      progress: p.progress_ms ?? null,
      shuffle: p.shuffle_state === true,
      repeat: p.repeat_state || 'off',
      device: p.device ? { id: p.device.id, name: p.device.name, type: p.device.type, volume: p.device.volume_percent, canVolume: p.device.supports_volume !== false } : null,
      context: p.context ? { uri: p.context.uri, type: p.context.type } : null,
      item: item ? {
        name: item.name,
        artists: (item.artists || []).map((a) => a.name).join(', ') || item.show?.name || '',
        album: item.album?.name || '',
        duration: item.duration_ms ?? null,
        image: (images.find((i) => i.width && i.width <= 320) || images[0] || {}).url || null,
        imageLarge: (images[0] || {}).url || null,
        uri: item.uri,
      } : null,
      at: Date.now(),
    };
  }

  // ----- what played last: kept here (data/spotify-last.json), as Spotify says nothing once no device is active -----
  let last = readJson('spotify-last.json', null);
  function rememberLast(data) {
    if (!data.active || !data.item || !data.device) return;
    const changed = !last || last.item?.uri !== data.item.uri || last.device?.id !== data.device.id;
    last = { item: data.item, context: data.context, progress: data.progress, device: { id: data.device.id, name: data.device.name, type: data.device.type }, at: Date.now() };
    if (changed) writeJson('spotify-last.json', last);
  }
  // the Homey TV a Spotify device is (its name remembered when it was started from here)
  function tvOfDevice(name) {
    const tv = name && Object.values(savedTvs()).find((x) => x.spotifyName === name);
    return tv ? { id: tv.id, name: tv.name } : null;
  }

  // Go on with what played last: on a device Spotify lists (the last one, or the one chosen), or on a TV started through
  // Homey; from the same song, at the same place, in the same playlist or album
  async function resume({ deviceId, tvId }) {
    if (!last?.item) throw Object.assign(new Error('Er is nog niets gespeeld om mee verder te gaan'), { status: 409 });
    let target = deviceId || null;
    if (!target) {
      const devices = (await api('GET', '/me/player/devices'))?.devices || [];
      const same = devices.find((d) => d.id === last.device?.id || d.name === last.device?.name);
      const tv = tvId || tvOfDevice(last.device?.name)?.id;
      if (same && !same.is_restricted) target = same.id;
      else if (tv) target = (await startOnTv(tv, { play: false })).id;
      else throw Object.assign(new Error(`${last.device?.name || 'Het laatste toestel'} is niet beschikbaar: kies een toestel`), { status: 409, noDevice: true });
    }
    const context = last.context?.uri && /^spotify:(playlist|album|show):/.test(last.context.uri) ? last.context.uri : null;
    const body = context
      ? { context_uri: context, offset: { uri: last.item.uri }, position_ms: last.progress || 0 }
      : { uris: [last.item.uri], position_ms: last.progress || 0 };
    await api('PUT', `/me/player/play?device_id=${enc(target)}`, body);
    player.at = 0;
    log(`Spotify: verder met ${last.item.name} op ${last.device?.name || target}`);
    return { ok: true };
  }

  async function getPlayer() {
    if (Date.now() - player.at < PLAYER_TTL && player.data) return player.data;
    if (player.promise) return player.promise;
    player.promise = api('GET', '/me/player?additional_types=track,episode')
      .then((p) => {
        const data = slimPlayer(p);
        rememberLast(data);
        // nothing plays: what played last, to go on with (the widget shows it dimmed, ▶ goes on)
        if (!data.active && last) data.last = { ...last, tv: tvOfDevice(last.device?.name) };
        player = { at: Date.now(), data, promise: null };
        return player.data;
      })
      .catch((error) => {
        player.promise = null;
        throw error;
      });
    return player.promise;
  }

  const imageOf = (images, size = 320) => ((images || []).find((i) => i.width && i.width <= size) || (images || [])[0] || {}).url || null;
  // a song, cut to what a list row shows
  const slimTrack = (t, image) => (t && t.uri ? {
    name: t.name, uri: t.uri, artists: (t.artists || []).map((a) => a.name).join(', ') || t.show?.name || '',
    duration: t.duration_ms ?? null, image: imageOf(t.album?.images || t.images, 120) || image || null, album: t.album?.uri || null,
  } : null);

  // Search: songs, artists, albums and playlists (Spotify gives at most 10 of each now)
  async function search(q) {
    const data = await api('GET', `/search?${new URLSearchParams({ q, type: 'track,artist,album,playlist', limit: '8' })}`);
    return {
      tracks: (data?.tracks?.items || []).map((t) => slimTrack(t)).filter(Boolean),
      artists: (data?.artists?.items || []).filter(Boolean).map((a) => ({ name: a.name, uri: a.uri, image: imageOf(a.images, 160) })),
      albums: (data?.albums?.items || []).filter(Boolean).map((a) => ({ name: a.name, uri: a.uri, image: imageOf(a.images, 160), sub: (a.artists || []).map((x) => x.name).join(', ') })),
      playlists: (data?.playlists?.items || []).filter(Boolean).map((p) => ({ name: p.name, uri: p.uri, image: imageOf(p.images, 160), sub: p.owner?.display_name || '' })),
    };
  }

  // What is in a playlist or album (its songs), or an artist (its albums). Spotify only gives the songs of your own
  // playlists (and those you work on with others); for another's playlist: restricted, and it can only be played whole.
  async function contents(uri) {
    const [, kind, id] = uri.split(':');
    if (kind === 'playlist') {
      const data = await api('GET', `/playlists/${id}/items?limit=100&additional_types=track,episode`).catch((error) => {
        if (error.status === 403 || error.status === 404) return null;
        throw error;
      });
      const rows = data?.items;
      if (!Array.isArray(rows)) return { kind, restricted: true, items: [] };
      return { kind, items: rows.map((r) => slimTrack(r?.item || r?.track)).filter(Boolean), total: data.total ?? rows.length };
    }
    if (kind === 'album') {
      const album = await api('GET', `/albums/${id}`);
      const image = imageOf(album?.images, 120);
      const rows = album?.tracks?.items || (await api('GET', `/albums/${id}/tracks?limit=50`))?.items || [];
      return { kind, items: rows.map((t) => slimTrack(t, image)).filter(Boolean), sub: (album?.artists || []).map((a) => a.name).join(', ') };
    }
    if (kind === 'artist') {
      const data = await api('GET', `/artists/${id}/albums?include_groups=album,single,compilation&limit=40`);
      return { kind, albums: (data?.items || []).filter(Boolean).map((a) => ({ name: a.name, uri: a.uri, image: imageOf(a.images, 160), sub: (a.release_date || '').slice(0, 4) })) };
    }
    return { kind, items: [] };
  }

  async function queue() {
    const data = await api('GET', '/me/player/queue');
    return { current: slimTrack(data?.currently_playing), items: (data?.queue || []).slice(0, 30).map((t) => slimTrack(t)).filter(Boolean) };
  }

  // ----- TVs that can start Spotify themselves -----
  // A TV's Spotify app is a Spotify Connect device only while it is open. So the TVs on Homey whose Flow card starts an
  // app (LG: "Launch application") and offers Spotify are listed too: picked, the TV is turned on, Spotify is started on
  // it through that card, and once the TV has reported to Spotify the music moves there. A TV that is off cannot give
  // its list of apps, so what it gave last is kept (data/spotify-tvs.json).
  const enc = encodeURIComponent;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let tvs = { at: 0, list: [], promise: null };
  const savedTvs = () => readJson('spotify-tvs.json', null) || {};

  async function findApp(uri, cardId, arg) {
    const items = await homeyGet(`/api/manager/flow/flowcardaction/${enc(uri)}/${enc(cardId)}/autocomplete?name=${enc(arg)}&query=spotify`);
    return (Array.isArray(items) ? items : []).find((i) => /spotify/i.test(String(i?.name || ''))) || null;
  }

  async function loadTvs() {
    if (!homeyGet) return [];
    const [cards, devices] = await Promise.all([homeyGet('/api/manager/flow/flowcardaction'), homeyGet('/api/manager/devices/device')]);
    const saved = savedTvs();
    const list = [];
    let complete = true;
    for (const card of Object.values(cards || {})) {
      const owner = String(card.ownerUri || '');
      if (!owner.startsWith('homey:device:')) continue;
      const device = devices?.[owner.slice('homey:device:'.length)];
      if (!device || !['tv', 'tvbox', 'settopbox'].includes(device.virtualClass || device.class)) continue;
      const args = (card.args || []).filter((a) => a.type !== 'device');
      const last = String(card.id || '').split(':').pop();
      if (args.length !== 1 || args[0].type !== 'autocomplete' || /input|source/i.test(last)) continue;
      if (!(/app|launch/i.test(last) || /app|applicati/i.test(`${card.title || ''} ${args[0].name}`))) continue;
      let app = null;
      let offline = false;
      try {
        app = await findApp(owner, card.id, args[0].name);
      } catch {
        offline = true; // a TV that is off does not answer
        complete = false;
      }
      // Spotify found, or not known yet (the TV was off: asked again when it is started); a TV that answered without
      // Spotify among its apps is left out
      if (app || offline) {
        list.push({ id: device.id, name: device.name, uri: owner, card: card.id, arg: args[0].name, app: app || saved[device.id]?.app || null, spotifyName: saved[device.id]?.spotifyName || null });
      }
    }
    const next = Object.fromEntries(list.filter((t) => t.app).map((t) => [t.id, t]));
    if (JSON.stringify(next) !== JSON.stringify(saved)) writeJson('spotify-tvs.json', next);
    tvs = { at: complete ? Date.now() : Date.now() - 8 * 60000, list, promise: null };
    return list;
  }

  function spotifyTvs() {
    if (Date.now() - tvs.at < 10 * 60000) return Promise.resolve(tvs.list);
    if (!tvs.promise) {
      tvs.promise = loadTvs().catch((error) => {
        log(`Spotify: tv's in Homey: ${error.message}`);
        tvs = { at: Date.now() - 8 * 60000, list: tvs.list, promise: null };
        return tvs.list;
      });
    }
    return tvs.promise;
  }

  async function startOnTv(deviceId, { play = true } = {}) {
    const tv = (await spotifyTvs()).find((t) => t.id === deviceId);
    if (!tv) throw Object.assign(new Error('Onbekende tv'), { status: 404 });
    const listed = async () => (await api('GET', '/me/player/devices'))?.devices || [];
    const now = await listed();
    const before = new Set(now.map((d) => d.id));
    const remember = (found) => {
      if (tv.spotifyName === found.name) return;
      tv.spotifyName = found.name;
      writeJson('spotify-tvs.json', { ...savedTvs(), [tv.id]: { ...tv } });
    };
    // its Spotify is open and reported already (its name from an earlier start): the music goes there, no new start
    const open = tv.spotifyName && now.find((d) => d.name === tv.spotifyName && !d.is_restricted);
    if (open) {
      if (play) await api('PUT', '/me/player', { device_ids: [open.id], play: true });
      player.at = 0;
      log(`Spotify: muziek naar ${open.name} (${tv.name}, Spotify stond al open)`);
      return { name: open.name, id: open.id };
    }
    const device = await homeyGet(`/api/manager/devices/device/${enc(deviceId)}`);
    const onoff = device?.capabilitiesObj?.onoff;
    let { app } = tv;
    if (onoff && onoff.value !== true && onoff.setable !== false) {
      await homeyRequest('PUT', `/api/manager/devices/device/${enc(deviceId)}/capability/onoff`, { value: true });
      // An LG TV waking up: Homey says "on" at once, about 8 s later briefly "off" (not reachable yet), and only a few
      // seconds after that it is really there. An app started before then gets lost. So: wait until it has been on
      // again for a while, past that dip, and answers for its apps; then a few seconds more for webOS to settle.
      const since = Date.now();
      let steadyFrom = null;
      while (Date.now() - since < 60000) {
        await sleep(1500);
        const on = (await homeyGet(`/api/manager/devices/device/${enc(deviceId)}`).catch(() => null))?.capabilitiesObj?.onoff?.value === true;
        if (!on || Date.now() - since < 11000) { steadyFrom = null; continue; }
        steadyFrom = steadyFrom || Date.now();
        if (Date.now() - steadyFrom < 2000) continue;
        const found = await findApp(tv.uri, tv.card, tv.arg).catch(() => null);
        if (found) { app = found; break; }
      }
      log(`Spotify: ${tv.name} is opgestart na ${Math.round((Date.now() - since) / 1000)} s`);
      await sleep(4000);
    }
    // the app as the TV names it: asked now if it was off before (a few tries, while it wakes up)
    for (let i = 0; !app && i < 6; i += 1) {
      app = await findApp(tv.uri, tv.card, tv.arg).catch(() => null);
      if (!app) await sleep(3000);
    }
    if (!app) throw Object.assign(new Error(`${tv.name} gaf geen Spotify-app door: staat de tv aan en is Spotify erop geïnstalleerd?`), { status: 502 });
    if (!tv.app) {
      tv.app = app;
      writeJson('spotify-tvs.json', { ...savedTvs(), [tv.id]: { ...tv } });
    }
    const launch = () => homeyRequest('POST', `/api/manager/flow/flowcardaction/${enc(tv.uri)}/${enc(tv.card)}/run`, { args: { [tv.arg]: app } });
    await launch();
    log(`Spotify: gestart op ${tv.name}, wachten tot de tv zich bij Spotify meldt`);
    // the TV's Spotify reports to Spotify a few seconds after it opened
    const words = tv.name.toLowerCase().split(/\W+/).filter((w) => w.length > 2 && w !== 'tv');
    for (let i = 0; i < 22; i += 1) {
      await sleep(2000);
      // not reported after 20 s: the start got lost (the TV still busy), so once more
      if (i === 10) {
        log(`Spotify: ${tv.name} meldde zich nog niet, Spotify nog eens starten`);
        await launch().catch(() => {});
      }
      const list = (await listed()).filter((d) => !d.is_restricted);
      const tvsListed = list.filter((d) => /tv/i.test(d.type || ''));
      const found = (tv.spotifyName && list.find((d) => d.name === tv.spotifyName))
        || list.find((d) => !before.has(d.id) && /tv/i.test(d.type || ''))
        || list.find((d) => !before.has(d.id))
        || tvsListed.find((d) => words.some((w) => d.name.toLowerCase().includes(w)))
        || (tvsListed.length === 1 ? tvsListed[0] : null);
      if (found) {
        remember(found);
        if (play) await api('PUT', '/me/player', { device_ids: [found.id], play: true });
        player.at = 0;
        log(`Spotify: muziek naar ${found.name} (${tv.name})`);
        return { name: found.name, id: found.id };
      }
    }
    throw Object.assign(new Error(`Spotify is gestart op ${tv.name}, maar de tv meldde zich niet bij Spotify. Is de Spotify-app op de tv aangemeld met hetzelfde account?`), { status: 504 });
  }

  // which devices Spotify gives, in the log when that changes (to see why one is missing)
  let lastDevices = null;
  function logDevices(list) {
    const text = list.map((d) => `${d.name} (${d.type}${d.is_restricted ? ', niet bestuurbaar' : ''})`).join(', ') || 'geen';
    if (text !== lastDevices) log(`Spotify: toestellen volgens Spotify: ${text}`);
    lastDevices = text;
  }

  function status() {
    return { configured, connected: Boolean(tokens?.refresh), user: tokens?.user || null };
  }

  // ----- sign-in: /spotify/login → Spotify → /spotify/callback -----

  function login(req, res) {
    if (!configured) return send(res, 409, { error: 'SPOTIFY_CLIENT_ID en SPOTIFY_CLIENT_SECRET ontbreken in .env' });
    const state = crypto.randomBytes(18).toString('hex');
    for (const [key, value] of pending) if (Date.now() - value.at > 600000) pending.delete(key);
    pending.set(state, { at: Date.now(), redirect: redirectUri(req) });
    const url = new URL(`${ACCOUNTS}/authorize`);
    url.search = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirectUri(req), scope: SCOPES, state }).toString();
    return send(res, 302, '', { Location: url.toString() });
  }

  async function callback(req, res, params) {
    const state = params.get('state');
    const entry = state && pending.get(state);
    pending.delete(state);
    const page = (title, text) => send(res, 200, `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 20px;line-height:1.5">
<h2>${title}</h2><p>${text}</p><p><a href="/">Terug naar het dashboard</a></p></body>`, { 'Content-Type': 'text/html; charset=utf-8' });
    if (!entry) return page('Spotify niet gekoppeld', 'Deze aanmelding is verlopen of niet van hier. Probeer opnieuw vanuit Instellingen.');
    if (params.get('error')) return page('Spotify niet gekoppeld', `Spotify meldt: ${String(params.get('error')).replace(/[<>&"]/g, '')}.`);
    try {
      const body = await tokenRequest({ grant_type: 'authorization_code', code: params.get('code') || '', redirect_uri: entry.redirect });
      save({ access: body.access_token, refresh: body.refresh_token, expires: Date.now() + (body.expires_in || 3600) * 1000 });
      const me = await api('GET', '/me').catch(() => null);
      if (me) save({ ...tokens, user: { name: me.display_name || me.id, product: me.product || null } });
      log(`Spotify gekoppeld${me ? ` (${me.display_name || me.id})` : ''}`);
      announce('spotify', status());
      return send(res, 302, '', { Location: '/?spotify=connected' });
    } catch (error) {
      log(`Spotify koppelen mislukt: ${error.message}`);
      return page('Spotify niet gekoppeld', `Het koppelen lukte niet: ${String(error.message).replace(/[<>&"]/g, '')}. Kijk na of de Client ID, het Client secret en het redirect-adres kloppen.`);
    }
  }

  // ----- /local/spotify/* (signed in; changes need the frontend's Authorization header and our origin) -----

  const COMMANDS = {
    play: () => ['PUT', '/me/player/play'],
    pause: () => ['PUT', '/me/player/pause'],
    next: () => ['POST', '/me/player/next'],
    previous: () => ['POST', '/me/player/previous'],
    volume: (b) => (Number.isFinite(b.percent) ? ['PUT', `/me/player/volume?volume_percent=${Math.max(0, Math.min(100, Math.round(b.percent)))}`] : null),
    shuffle: (b) => ['PUT', `/me/player/shuffle?state=${b.state === true}`],
    repeat: (b) => (['off', 'context', 'track'].includes(b.state) ? ['PUT', `/me/player/repeat?state=${b.state}`] : null),
    seek: (b) => (Number.isFinite(b.ms) && b.ms >= 0 ? ['PUT', `/me/player/seek?position_ms=${Math.round(b.ms)}`] : null),
    transfer: (b) => (typeof b.deviceId === 'string' && /^[\w-]{1,80}$/.test(b.deviceId) ? ['PUT', '/me/player', { device_ids: [b.deviceId], play: b.play === true }] : null),
    // a playlist, album or artist; from one of its songs (offset) when given
    playContext: (b) => (typeof b.uri === 'string' && CONTEXT_URI.test(b.uri) && (b.offset == null || (typeof b.offset === 'string' && ITEM_URI.test(b.offset)))
      ? ['PUT', `/me/player/play${typeof b.deviceId === 'string' && /^[\w-]{1,80}$/.test(b.deviceId) ? `?device_id=${b.deviceId}` : ''}`,
        { context_uri: b.uri, ...(b.offset ? { offset: { uri: b.offset } } : {}) }] : null),
    // one song on its own
    playItem: (b) => (typeof b.uri === 'string' && ITEM_URI.test(b.uri) ? ['PUT', '/me/player/play', { uris: [b.uri] }] : null),
    queue: (b) => (typeof b.uri === 'string' && ITEM_URI.test(b.uri) ? ['POST', `/me/player/queue?uri=${encodeURIComponent(b.uri)}`] : null),
  };

  async function handleLocal(req, res, pathname) {
    try {
      if (pathname === '/local/spotify/status' && req.method === 'GET') return send(res, 200, status());
      if (req.method !== 'GET' && (!req.headers.authorization || !isSameOrigin(req))) return send(res, 403, { error: 'Forbidden' });
      if (pathname === '/local/spotify/disconnect' && req.method === 'POST') {
        save(null);
        player = { at: 0, data: null, promise: null };
        log('Spotify ontkoppeld');
        announce('spotify', status());
        return send(res, 200, status());
      }
      if (!configured || !tokens?.refresh) return send(res, 409, { error: 'Spotify is niet gekoppeld', ...status() });
      if (pathname === '/local/spotify/player' && req.method === 'GET') return send(res, 200, await getPlayer());
      if (pathname === '/local/spotify/tvs' && req.method === 'GET') {
        return send(res, 200, (await spotifyTvs()).map((t) => ({ id: t.id, name: t.name })));
      }
      if (pathname === '/local/spotify/devices' && req.method === 'GET') {
        const data = await api('GET', '/me/player/devices');
        logDevices(data?.devices || []);
        return send(res, 200, (data?.devices || []).map((d) => ({ id: d.id, name: d.name, type: d.type, active: d.is_active, volume: d.volume_percent, restricted: d.is_restricted })));
      }
      if (pathname === '/local/spotify/playlists' && req.method === 'GET') {
        const data = await api('GET', '/me/playlists?limit=50');
        return send(res, 200, (data?.items || []).filter(Boolean).map((p) => ({
          id: p.id, name: p.name, uri: p.uri, owner: p.owner?.display_name || '',
          image: ((p.images || []).find((i) => i.width && i.width <= 320) || (p.images || [])[0] || {}).url || null,
        })));
      }
      const query = new URL(req.url, 'http://local').searchParams;
      if (pathname === '/local/spotify/search' && req.method === 'GET') {
        const q = (query.get('q') || '').trim().slice(0, 100);
        return send(res, 200, q.length < 2 ? { tracks: [], artists: [], albums: [], playlists: [] } : await search(q));
      }
      if (pathname === '/local/spotify/contents' && req.method === 'GET') {
        const uri = query.get('uri') || '';
        if (!CONTEXT_URI.test(uri)) return send(res, 400, { error: 'Ongeldig adres' });
        return send(res, 200, await contents(uri));
      }
      if (pathname === '/local/spotify/queue' && req.method === 'GET') return send(res, 200, await queue());
      if (pathname === '/local/spotify/tv' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 1024)) || '{}');
        } catch {
          return send(res, 400, { error: 'Ongeldige JSON' });
        }
        if (typeof body?.deviceId !== 'string' || !/^[\w-]{1,64}$/.test(body.deviceId)) return send(res, 400, { error: 'Ongeldige tv' });
        return send(res, 200, await startOnTv(body.deviceId));
      }
      if (pathname === '/local/spotify/resume' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 1024)) || '{}');
        } catch {
          return send(res, 400, { error: 'Ongeldige JSON' });
        }
        const id = (v) => (typeof v === 'string' && /^[\w-]{1,80}$/.test(v) ? v : undefined);
        return send(res, 200, await resume({ deviceId: id(body?.deviceId), tvId: id(body?.tvId) }));
      }
      if (pathname === '/local/spotify/command' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 2048)) || '{}');
        } catch {
          return send(res, 400, { error: 'Ongeldige JSON' });
        }
        const make = COMMANDS[body?.action];
        const call = make && make(body);
        if (!call) return send(res, 400, { error: 'Onbekend commando' });
        await api(call[0], call[1], call[2]);
        player.at = 0; // the next poll asks Spotify again
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      // 404 from the player: no active device; 403: not allowed (e.g. no Premium, or a restricted device)
      const status = error.status === 404 ? 409 : error.status === 401 ? 409 : error.status || 502;
      return send(res, status, { error: error.message, reason: error.reason || null, noDevice: error.noDevice === true || error.status === 404 });
    }
  }

  return { login, callback, handleLocal, status };
};
