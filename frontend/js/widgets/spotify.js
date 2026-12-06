// Spotify, straight from the dashboard's own server (spotify.js there): what plays with its cover, the controls, the
// volume, the Spotify Connect device it plays on (tap to move it), and your playlists to start with one tap. Shown for a
// web frame whose address is this dashboard's /spotify/widget (so Homey keeps it like any web frame), and as a page of
// its own at that address. Only behind the Docker proxy, which holds the Spotify keys.

const POLL = 3000;
const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M16.5 6v12M6 6l9 6-9 6z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  previous: '<svg viewBox="0 0 24 24"><path d="M7.5 6v12M18 6l-9 6 9 6z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M4 7h3.5c4 0 5 10 9 10H20M4 17h3.5c1.5 0 2.5-1.4 3.3-3.2M13.2 10.2C14 8.4 15 7 16.5 7H20M17.5 4.5 20 7l-2.5 2.5M17.5 14.5 20 17l-2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M5 11V9.5A2.5 2.5 0 0 1 7.5 7H19M16.5 4.5 19 7l-2.5 2.5M19 13v1.5a2.5 2.5 0 0 1-2.5 2.5H5M7.5 19.5 5 17l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  speaker: '<svg viewBox="0 0 24 24"><rect x="6" y="3" width="12" height="18" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="14" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="7.2" r="1" fill="currentColor"/></svg>',
  volume: '<svg viewBox="0 0 24 24"><path d="M4 9.5h3l4-3.5v12l-4-3.5H4zM15 9a4.5 4.5 0 0 1 0 6M17.5 6.5a8 8 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const TYPE_ICON = { Computer: '💻', Smartphone: '📱', Speaker: '🔈', TV: '📺', AVR: '🎛️', STB: '📺', AudioDongle: '🔌', GameConsole: '🎮', CastVideo: '📺', CastAudio: '🔈', Automobile: '🚗', Tablet: '📱' };

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mmss = (ms) => {
  if (!(ms >= 0)) return '';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

async function call(method, path, body, t) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { Authorization: 'Bearer proxy', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error || `${response.status}`), { status: response.status, data });
  return data;
}

// t: the dashboard's translate function (Dutch strings below are its keys' translations)
export function mountSpotify({ body, setTitle, t = (s) => s }) {
  setTitle?.('Spotify');
  const root = document.createElement('div');
  root.className = 'sp';
  body.append(root);
  let status = null;
  let player = null;
  let playlists = null;
  let devices = null;
  let showDevices = false;
  let sliding = false;
  let error = '';
  let timer = null;
  let tick = null;
  let busy = false;

  function progressNow() {
    if (!player?.item || player.progress == null) return null;
    const run = player.playing ? Date.now() - player.at : 0;
    return Math.min(player.item.duration ?? Infinity, player.progress + run);
  }

  function draw() {
    if (!status) {
      root.innerHTML = `<div class="sp-note">${esc(t('Loading…'))}</div>`;
      return;
    }
    if (!status.configured) {
      root.innerHTML = `<div class="sp-note">${esc(t('Spotify is not set up: put SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in the .env of the container and start it again (see the README).'))}</div>`;
      return;
    }
    if (!status.connected) {
      root.innerHTML = `<div class="sp-connect"><div class="sp-note">${esc(t('Connect your Spotify account once, to show what plays and operate it here.'))}</div>`
        + `<a class="sp-btn sp-primary" href="/spotify/login">${esc(t('Connect Spotify'))}</a></div>`;
      return;
    }
    const item = player?.item;
    const art = item?.imageLarge || item?.image;
    const progress = progressNow();
    const pct = item?.duration ? Math.min(100, (progress / item.duration) * 100) : 0;
    const device = player?.device;
    let html = art ? `<div class="sp-bg" style="background-image:url('${esc(art)}')"></div>` : '';
    html += '<div class="sp-top">'
      + `<div class="sp-art">${art ? `<img src="${esc(art)}" alt="">` : `<div class="sp-art-empty">${ICONS.speaker}</div>`}</div>`
      + '<div class="sp-info">'
      + `<div class="sp-track">${esc(item?.name || (player?.active ? t('Nothing playing') : t('Nothing playing')))}</div>`
      + `<div class="sp-artist">${esc(item?.artists || '')}</div>`
      + (item?.album ? `<div class="sp-album">${esc(item.album)}</div>` : '')
      + `<button class="sp-device" data-sp="devices">${ICONS.speaker}<span>${esc(device?.name || t('Choose a device'))}</span></button>`
      + '</div></div>';
    if (showDevices) {
      html += '<div class="sp-devices">' + (devices == null ? `<div class="sp-note">${esc(t('Loading…'))}</div>`
        : devices.length === 0 ? `<div class="sp-note">${esc(t('No Spotify device found. Open Spotify on a speaker, phone or computer first.'))}</div>`
          : devices.map((d) => `<button class="sp-dev${d.active ? ' is-active' : ''}" data-sp="transfer" data-id="${esc(d.id)}"${d.restricted ? ' disabled' : ''}>`
            + `<span class="sp-dev-icon">${TYPE_ICON[d.type] || '🔈'}</span><span>${esc(d.name)}</span>${d.active ? '<i>●</i>' : ''}</button>`).join('')) + '</div>';
    }
    if (item) {
      html += `<div class="sp-progress"><div class="sp-bar"><i style="width:${pct.toFixed(2)}%"></i></div>`
        + `<div class="sp-times"><span data-sp-pos>${mmss(progress)}</span><span>${mmss(item.duration)}</span></div></div>`;
    }
    const playing = player?.playing === true;
    html += '<div class="sp-controls">'
      + `<button class="sp-ctl${player?.shuffle ? ' is-on' : ''}" data-sp="shuffle" aria-label="${esc(t('Shuffle'))}">${ICONS.shuffle}</button>`
      + `<button class="sp-ctl" data-sp="previous" aria-label="${esc(t('Previous'))}">${ICONS.previous}</button>`
      + `<button class="sp-ctl sp-play" data-sp="${playing ? 'pause' : 'play'}" aria-label="${esc(t(playing ? 'Pause' : 'Play'))}">${playing ? ICONS.pause : ICONS.play}</button>`
      + `<button class="sp-ctl" data-sp="next" aria-label="${esc(t('Next'))}">${ICONS.next}</button>`
      + `<button class="sp-ctl${player?.repeat && player.repeat !== 'off' ? ' is-on' : ''}" data-sp="repeat" aria-label="${esc(t('Repeat'))}">${ICONS.repeat}${player?.repeat === 'track' ? '<b>1</b>' : ''}</button>`
      + '</div>';
    if (device && device.canVolume && device.volume != null) {
      html += `<div class="sp-volume">${ICONS.volume}<input type="range" min="0" max="100" value="${device.volume}" data-sp-volume aria-label="${esc(t('Volume'))}"><span>${device.volume}</span></div>`;
    }
    if (error) html += `<div class="sp-error">${esc(error)}</div>`;
    if (playlists?.length) {
      html += `<div class="sp-label">${esc(t('Your playlists'))}</div><div class="sp-lists">`
        + playlists.map((p) => `<button class="sp-list${player?.context?.uri === p.uri ? ' is-playing' : ''}" data-sp="playlist" data-uri="${esc(p.uri)}" title="${esc(p.name)}">`
          + `<span class="sp-cover">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : ''}</span><span class="sp-list-name">${esc(p.name)}</span></button>`).join('')
        + '</div>';
    }
    root.innerHTML = html;
  }

  // the time runs on between two polls
  function runClock() {
    clearInterval(tick);
    tick = setInterval(() => {
      if (!player?.playing || !player.item || sliding) return;
      const pos = root.querySelector('[data-sp-pos]');
      const bar = root.querySelector('.sp-bar i');
      const now = progressNow();
      if (pos) pos.textContent = mmss(now);
      if (bar && player.item.duration) bar.style.width = `${Math.min(100, (now / player.item.duration) * 100).toFixed(2)}%`;
    }, 1000);
  }

  async function poll() {
    if (document.hidden || !document.contains(root)) return;
    try {
      if (!status?.connected) status = await call('GET', '/local/spotify/status');
      if (status.connected) {
        player = await call('GET', '/local/spotify/player');
        if (playlists == null) playlists = await call('GET', '/local/spotify/playlists').catch(() => []);
        error = '';
      }
    } catch (e) {
      if (e.status === 409 && e.data && 'connected' in e.data) status = { configured: e.data.configured, connected: e.data.connected };
      else error = e.message;
    }
    if (!sliding && !busy) draw();
  }

  async function loadDevices() {
    devices = null;
    draw();
    devices = await call('GET', '/local/spotify/devices').catch(() => []);
    draw();
  }

  async function command(payload) {
    busy = true;
    try {
      await call('POST', '/local/spotify/command', payload);
      error = '';
    } catch (e) {
      if (e.data?.noDevice) {
        error = t('No active Spotify device: choose one.');
        showDevices = true;
        loadDevices();
      } else {
        error = e.status === 403 ? t('Spotify refused this (it needs Premium, or this device does not allow it).') : e.message;
      }
    } finally {
      busy = false;
    }
    setTimeout(poll, 350);
  }

  root.addEventListener('click', (event) => {
    const button = event.target.closest('[data-sp]');
    if (!button || button.disabled) return;
    const action = button.dataset.sp;
    if (action === 'devices') {
      showDevices = !showDevices;
      if (showDevices) loadDevices();
      else draw();
      return;
    }
    if (action === 'transfer') {
      showDevices = false;
      return command({ action: 'transfer', deviceId: button.dataset.id, play: true });
    }
    if (action === 'playlist') return command({ action: 'playContext', uri: button.dataset.uri });
    if (action === 'shuffle') return command({ action: 'shuffle', state: !player?.shuffle });
    if (action === 'repeat') {
      const next = { off: 'context', context: 'track', track: 'off' }[player?.repeat || 'off'];
      return command({ action: 'repeat', state: next });
    }
    if (action === 'play' || action === 'pause') {
      // shown at once; the poll after the command confirms it
      if (player) {
        player.progress = progressNow();
        player.at = Date.now();
        player.playing = action === 'play';
        draw();
      }
    }
    return command({ action });
  });
  root.addEventListener('input', (event) => {
    if (!event.target.matches('[data-sp-volume]')) return;
    sliding = true;
    event.target.nextElementSibling.textContent = event.target.value;
  });
  root.addEventListener('change', (event) => {
    if (!event.target.matches('[data-sp-volume]')) return;
    sliding = false;
    if (player?.device) player.device.volume = Number(event.target.value);
    command({ action: 'volume', percent: Number(event.target.value) });
  });
  const onVisible = () => {
    if (!document.hidden) poll();
  };
  document.addEventListener('visibilitychange', onVisible);

  draw();
  poll();
  timer = setInterval(poll, POLL);
  runClock();
  return () => {
    clearInterval(timer);
    clearInterval(tick);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// A web frame pointing at this dashboard's /spotify/widget is drawn as the widget itself
export function isSpotifyFrame(url) {
  return url.origin === location.origin && url.pathname.replace(/\/+$/, '') === '/spotify/widget';
}
