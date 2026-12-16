// The doorbell on the TVs that are on: when a doorbell rings (its alarm_doorbell turns true in Homey), its camera is
// cast to every TV that is on at that moment, as a live stream (cast.js, Google Cast built into the TV), and stopped
// again after a while (longer when it rings again). A TV that is off stays off: no waiting for it to start.
//
// .env: CAST_TVS=Grote tv=10.10.100.120,Kleine tv=10.10.100.121   (the TV's name in Homey = the address of its Cast)
//       CAST_KEY (also for /tv/…), CAST_STREAM=deurbel (go2rtc), CAST_SECONDS=60, CAST_DOORBELL (name or id; default:
//       every device with a doorbell), CAST_MEDIA_BASE (default http://GO2RTC_HOST_IP:8080: the address the TV fetches)

'use strict';

const { castLive } = require('./cast.js');
const { withTv } = require('./lg-tv.js');

const BROWSER = 'com.webos.app.browser';

function parseTvs(text) {
  return String(text || '').split(',').map((part) => {
    const at = part.lastIndexOf('=');
    return at > 0 ? { name: part.slice(0, at).trim(), host: part.slice(at + 1).trim() } : null;
  }).filter((tv) => tv && tv.name && /^[\w.:-]+$/.test(tv.host));
}

function createDoorbellCast({ homey, homeyGet, homeyRequest, log, dataDir, env = process.env }) {
  // browser (default): the TV's own browser on a WebRTC page, nearly without delay (lg-tv.js, an LG webOS TV);
  // cast: Google Cast, a live MP4 (some 20 s behind: the Cast player buffers first)
  const mode = String(env.CAST_MODE || 'browser').trim() === 'cast' ? 'cast' : 'browser';
  const browserStream = String(env.CAST_BROWSER_STREAM || 'deurbel').trim();
  const tvs = parseTvs(env.CAST_TVS);
  const key = String(env.CAST_KEY || '').trim();
  // the stream for a tv: deurbel_tv in go2rtc.yaml (AAC sound, which a tv's Cast player plays)
  const stream = String(env.CAST_STREAM || 'deurbel_tv').trim();
  // MP4: with the re-made stream (deurbel_tv) an LG's Cast player plays a live MP4; its HLS fails (LOAD_FAILED)
  const format = String(env.CAST_FORMAT || 'mp4').trim() === 'hls' ? 'hls' : 'mp4';
  const seconds = Math.max(10, Math.min(600, Number(env.CAST_SECONDS) || 60));
  const base = String(env.CAST_MEDIA_BASE || (env.GO2RTC_HOST_IP ? `http://${env.GO2RTC_HOST_IP}:8080` : '')).replace(/\/+$/, '');
  const doorbellWanted = String(env.CAST_DOORBELL || '').trim().toLowerCase();
  const enabled = tvs.length > 0 && key.length >= 16 && base !== '' && /^[\w-]+$/.test(stream) && /^[\w-]+$/.test(browserStream);
  const pageUrl = `${base}/tv/${key}/deurbel.html?stream=${browserStream}`;
  const mediaUrl = `${base}/tv/${key}/${stream}.${format === 'hls' ? 'm3u8' : 'mp4'}`;
  const contentType = format === 'hls' ? 'application/x-mpegURL' : 'video/mp4';

  const doorbells = new Set(); // uris watched
  const sessions = new Map(); // host -> { stop, timer }

  async function resolve() {
    const devices = Object.values((await homeyGet('/api/manager/devices/device/')) ?? {});
    const found = devices.filter((d) => (doorbellWanted
      ? d.id === doorbellWanted || String(d.name).trim().toLowerCase() === doorbellWanted
      : d.capabilitiesObj?.alarm_doorbell != null));
    for (const d of found) {
      const uri = `homey:device:${d.id}`;
      if (!doorbells.has(uri)) {
        doorbells.add(uri);
        homey.retain(uri);
      }
    }
    for (const tv of tvs) {
      const device = devices.find((d) => String(d.name).trim().toLowerCase() === tv.name.toLowerCase());
      tv.id = device?.id ?? null;
      if (!tv.id) log(`Deurbel naar tv: geen toestel "${tv.name}" in Homey`);
    }
    log(`Deurbel naar tv (${mode === 'browser' ? 'browser van de tv' : 'Google Cast'}): ${found.map((d) => d.name).join(', ') || 'geen deurbel gevonden'} → ${tvs.map((tv) => `${tv.name} (${tv.host})`).join(', ')}`);
  }

  // Whether the TV is on, and what it shows (an LG reports its app as speaker_track: "VRT MAX", "Netflix" …)
  async function tvState(tv) {
    if (!tv.id) return { on: false };
    const device = await homeyGet(`/api/manager/devices/device/${tv.id}`).catch(() => null);
    return { on: device?.capabilitiesObj?.onoff?.value === true, showing: String(device?.capabilitiesObj?.speaker_track?.value ?? '').trim() };
  }

  // After the doorbell: back to what the TV showed (stopping a cast leaves an LG on its home screen). The TV's own
  // Flow cards in Homey: its app ("Start …") or its input ("TV-ingang …"), the one whose name matches what it showed.
  const enc = encodeURIComponent;
  async function restore(tv, showing) {
    if (!showing || !homeyRequest) return;
    const uri = `homey:device:${tv.id}`;
    const cards = Object.values((await homeyGet('/api/manager/flow/flowcardaction').catch(() => null)) ?? {})
      .filter((card) => card.ownerUri === uri && (card.args ?? []).filter((a) => a.type !== 'device').length === 1)
      .filter((card) => (card.args ?? []).some((a) => a.type === 'autocomplete'));
    const wanted = showing.toLowerCase();
    // apps first, then inputs
    cards.sort((a, b) => Number(/input|source/i.test(a.id)) - Number(/input|source/i.test(b.id)));
    for (const card of cards) {
      const arg = card.args.find((a) => a.type === 'autocomplete').name;
      const items = await homeyGet(`/api/manager/flow/flowcardaction/${enc(uri)}/${enc(card.id)}/autocomplete?name=${enc(arg)}&query=${enc(showing)}`).catch(() => null);
      const list = Array.isArray(items) ? items : [];
      const item = list.find((i) => String(i?.name ?? '').trim().toLowerCase() === wanted)
        ?? list.find((i) => String(i?.name ?? '').toLowerCase().startsWith(wanted));
      if (!item) continue;
      await homeyRequest('POST', `/api/manager/flow/flowcardaction/${enc(uri)}/${enc(card.id)}/run`, { args: { [arg]: item } });
      log(`Deurbel naar tv: ${tv.name} terug naar ${item.name}`);
      return;
    }
    log(`Deurbel naar tv: ${tv.name} toonde "${showing}", niet teruggevonden bij zijn apps of ingangen`);
  }

  function stopLater(tv) {
    const session = sessions.get(tv.host);
    clearTimeout(session.timer);
    session.timer = setTimeout(async () => {
      sessions.delete(tv.host);
      await session.stop();
      log(`Deurbel naar tv: ${tv.name} weer vrij`);
      if (session.restored) return;
      // the TV needs a moment to leave the cast
      setTimeout(() => restore(tv, session.showing).catch((error) => log(`Deurbel naar tv: terugzetten lukte niet: ${error.message}`)), 2500);
    }, seconds * 1000);
  }

  // The TV's own browser on the doorbell page; afterwards the app it showed, started again (or the browser closed)
  async function openBrowser(tv) {
    const before = await withTv(tv.host, dataDir, log, async (lg) => {
      const app = await lg.foreground().catch(() => '');
      await lg.open(pageUrl);
      return app;
    });
    if (before) log(`Deurbel naar tv: ${tv.name} toonde app ${before}`);
    return {
      restores: Boolean(before),
      stop: async () => {
        await withTv(tv.host, dataDir, log, async (lg) => {
          if (before && before !== BROWSER) {
            await lg.launch(before);
            log(`Deurbel naar tv: ${tv.name} terug naar ${before}`);
          }
          // and the browser closed, so the doorbell page does not keep the camera's stream open in the background
          await lg.close(BROWSER).catch(() => {});
        }).catch((error) => log(`Deurbel naar tv: ${tv.name} terugzetten lukte niet: ${error.message}`));
      },
    };
  }

  // It rings (or a test): the camera on every TV that is on; on one that shows it already, a little longer
  async function ring(why = 'aangebeld') {
    await Promise.all(tvs.map(async (tv) => {
      if (sessions.has(tv.host)) return stopLater(tv);
      const state = await tvState(tv);
      if (!state.on) return undefined;
      sessions.set(tv.host, { stop: async () => {}, timer: null, showing: state.showing }); // taken, while it starts
      if (state.showing) log(`Deurbel naar tv: ${tv.name} toont nu "${state.showing}"`);
      try {
        const started = mode === 'browser' ? await openBrowser(tv) : await castLive(tv.host, mediaUrl, {
          title: 'Deurbel',
          contentType,
          report: (text) => log(`Deurbel naar tv: ${tv.name} meldt ${text}`),
        });
        sessions.get(tv.host).stop = started.stop;
        sessions.get(tv.host).restored = started.restores === true;
        stopLater(tv);
        log(`Deurbel naar tv: ${why}, camera op ${tv.name}`);
      } catch (error) {
        sessions.delete(tv.host);
        log(`Deurbel naar tv: ${tv.name} lukte niet: ${error.message}`);
      }
      return undefined;
    }));
  }

  function start() {
    if (!enabled) {
      if (env.CAST_TVS) log('Deurbel naar tv: CAST_TVS staat er, maar CAST_KEY (16+ tekens) of GO2RTC_HOST_IP/CAST_MEDIA_BASE ontbreekt');
      return;
    }
    const setup = () => resolve().catch((error) => log(`Deurbel naar tv: toestellen ophalen mislukt: ${error.message}`));
    homey.on('up', setup);
    if (homey.connected) setup();
    homey.on('event', (uri, event, data) => {
      if (doorbells.has(uri) && event === 'capability' && data?.capabilityId === 'alarm_doorbell' && data.value === true) {
        ring().catch((error) => log(`Deurbel naar tv: ${error.message}`));
      }
    });
  }

  return { start, ring, enabled: () => enabled };
}

module.exports = { createDoorbellCast, parseTvs };
