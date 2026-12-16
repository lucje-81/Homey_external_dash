// An LG webOS TV, straight from this server (lgtv2: the TV's own remote-control connection, port 3001/3000): which app
// it shows, open its browser on a page, and start an app again. The first time the TV asks to allow the connection
// (confirm with the remote); its key is then kept in DATA_DIR, per TV.

'use strict';

const path = require('node:path');

let LGTV = null;
function lgtvModule() {
  if (!LGTV) {
    const loaded = require('lgtv2');
    LGTV = loaded.default ?? loaded;
  }
  return LGTV;
}

// One connection, for one errand: resolves once the TV accepts it (after a prompt the first time, up to 60 s)
function connectTv(host, dataDir, log) {
  return new Promise((resolve, reject) => {
    const Lg = lgtvModule();
    const tv = new Lg({
      host,
      keyFile: path.join(dataDir, `lg-key-${host.replace(/[^\w.-]/g, '_')}`),
      reconnect: false,
      timeout: 15000,
    });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { tv.disconnect(); } catch { /* gone already */ }
        reject(error);
      } else {
        resolve(tv);
      }
    };
    const timer = setTimeout(() => finish(new Error('de tv antwoordde niet (koppeling niet bevestigd?)')), 60000);
    tv.on('prompt', () => log(`Deurbel naar tv: ${host} vraagt om de koppeling: bevestig ze op de tv met de afstandsbediening`));
    tv.on('connect', () => finish(null));
    tv.on('error', (error) => finish(error));
  });
}

async function withTv(host, dataDir, log, errand) {
  const tv = await connectTv(host, dataDir, log);
  try {
    return await errand({
      foreground: async () => (await tv.request('ssap://com.webos.applicationManager/getForegroundAppInfo'))?.appId ?? '',
      open: (url) => tv.request('ssap://system.launcher/open', { target: url }),
      launch: (id) => tv.request('ssap://system.launcher/launch', { id }),
      close: (id) => tv.request('ssap://system.launcher/close', { id }),
    });
  } finally {
    try { tv.disconnect(); } catch { /* gone already */ }
  }
}

module.exports = { withTv };
