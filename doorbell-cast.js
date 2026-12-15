// The doorbell on the TVs that are on: when a doorbell rings (its alarm_doorbell turns true in Homey), its camera is
// cast to every TV that is on at that moment, as a live stream (cast.js, Google Cast built into the TV), and stopped
// again after a while (longer when it rings again). A TV that is off stays off: no waiting for it to start.
//
// .env: CAST_TVS=Grote tv=10.10.100.120,Kleine tv=10.10.100.121   (the TV's name in Homey = the address of its Cast)
//       CAST_KEY (also for /tv/…), CAST_STREAM=deurbel (go2rtc), CAST_SECONDS=60, CAST_DOORBELL (name or id; default:
//       every device with a doorbell), CAST_MEDIA_BASE (default http://GO2RTC_HOST_IP:8080: the address the TV fetches)

'use strict';

const { castLive } = require('./cast.js');

function parseTvs(text) {
  return String(text || '').split(',').map((part) => {
    const at = part.lastIndexOf('=');
    return at > 0 ? { name: part.slice(0, at).trim(), host: part.slice(at + 1).trim() } : null;
  }).filter((tv) => tv && tv.name && /^[\w.:-]+$/.test(tv.host));
}

function createDoorbellCast({ homey, homeyGet, log, env = process.env }) {
  const tvs = parseTvs(env.CAST_TVS);
  const key = String(env.CAST_KEY || '').trim();
  // the stream for a tv: deurbel_tv in go2rtc.yaml (AAC sound, which a tv's Cast player plays)
  const stream = String(env.CAST_STREAM || 'deurbel_tv').trim();
  const format = String(env.CAST_FORMAT || 'mp4').trim() === 'hls' ? 'hls' : 'mp4';
  const seconds = Math.max(10, Math.min(600, Number(env.CAST_SECONDS) || 60));
  const base = String(env.CAST_MEDIA_BASE || (env.GO2RTC_HOST_IP ? `http://${env.GO2RTC_HOST_IP}:8080` : '')).replace(/\/+$/, '');
  const doorbellWanted = String(env.CAST_DOORBELL || '').trim().toLowerCase();
  const enabled = tvs.length > 0 && key.length >= 16 && base !== '' && /^[\w-]+$/.test(stream);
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
    log(`Deurbel naar tv: ${found.map((d) => d.name).join(', ') || 'geen deurbel gevonden'} → ${tvs.map((tv) => `${tv.name} (${tv.host})`).join(', ')}`);
  }

  async function isOn(tv) {
    if (!tv.id) return false;
    const device = await homeyGet(`/api/manager/devices/device/${tv.id}`).catch(() => null);
    return device?.capabilitiesObj?.onoff?.value === true;
  }

  function stopLater(tv) {
    const session = sessions.get(tv.host);
    clearTimeout(session.timer);
    session.timer = setTimeout(async () => {
      sessions.delete(tv.host);
      await session.stop();
      log(`Deurbel naar tv: ${tv.name} weer vrij`);
    }, seconds * 1000);
  }

  // It rings (or a test): the camera on every TV that is on; on one that shows it already, a little longer
  async function ring(why = 'aangebeld') {
    await Promise.all(tvs.map(async (tv) => {
      if (sessions.has(tv.host)) return stopLater(tv);
      if (!(await isOn(tv))) return undefined;
      sessions.set(tv.host, { stop: async () => {}, timer: null }); // taken, while it starts
      try {
        const started = await castLive(tv.host, mediaUrl, {
          title: 'Deurbel',
          contentType,
          report: (text) => log(`Deurbel naar tv: ${tv.name} meldt ${text}`),
        });
        sessions.get(tv.host).stop = started.stop;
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
