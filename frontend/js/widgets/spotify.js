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
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15 15l5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  add: '<svg viewBox="0 0 24 24"><path d="M12 6v12M6 12h12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  done: '<svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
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
  // two parts: what plays (drawn again on every poll) and the pane with the tabs (drawn only when it changes, so the
  // search field keeps its text and focus, and a list keeps its scroll position)
  const now = document.createElement('div');
  now.className = 'sp-now';
  const pane = document.createElement('div');
  pane.className = 'sp-pane';
  // the device list lies over the pane, and a message over the bottom: neither changes the widget's height
  const overlay = document.createElement('div');
  overlay.className = 'sp-overlay';
  overlay.hidden = true;
  const toast = document.createElement('div');
  toast.className = 'sp-toast';
  toast.hidden = true;
  let toastShown = '';
  let toastTimer = null;
  function drawOverlay() {
    overlay.hidden = !showDevices;
    if (showDevices) {
      overlay.style.top = `${pane.offsetTop}px`;
      overlay.innerHTML = devicesHtml();
    }
    if (error && error !== toastShown) {
      toastShown = error;
      toast.textContent = error;
      toast.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toast.hidden = true; error = ''; toastShown = ''; }, 7000);
    } else if (!error && !toast.hidden) {
      toast.hidden = true;
      toastShown = '';
    }
  }
  toast.addEventListener('click', () => { toast.hidden = true; error = ''; toastShown = ''; });
  let tab = 'playlists';
  let stack = []; // opened playlists, albums and artists: { uri, name, image, sub, data }
  let query = '';
  let results = null;
  let searching = 0;
  let queueData = null;
  let added = new Set();
  let resuming = false;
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
    if (!status.configured || !status.connected) {
      root.replaceChildren();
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
    // nothing plays: what played last stays, dimmed, and ▶ goes on with it (on its device, or the TV started again)
    const resting = !player?.active && player?.last?.item ? player.last : null;
    const item = player?.item || resting?.item;
    const art = item?.imageLarge || item?.image;
    const progress = resting ? resting.progress || 0 : progressNow();
    const pct = item?.duration ? Math.min(100, (progress / item.duration) * 100) : 0;
    const device = player?.device;
    const lastOn = resting ? resting.tv?.name || resting.device?.name : null;
    root.classList.toggle('is-resting', !!resting);
    let html = art ? `<div class="sp-bg" style="background-image:url('${esc(art)}')"></div>` : '';
    html += '<div class="sp-top">'
      + `<div class="sp-art">${art ? `<img src="${esc(art)}" alt="">` : `<div class="sp-art-empty">${ICONS.speaker}</div>`}</div>`
      + '<div class="sp-info">'
      + `<div class="sp-track">${esc(item?.name || (player?.active ? t('Nothing playing') : t('Nothing playing')))}</div>`
      + `<div class="sp-artist">${esc(item?.artists || '')}</div>`
      + `<div class="sp-album">${esc(item?.album || '\u00a0')}</div>`
      + `<button class="sp-device" data-sp="devices">${ICONS.speaker}<span>${esc(device?.name || (lastOn ? (resuming ? t('Starting…') : `${t('Last played on')} ${lastOn}`) : t('Choose a device')))}</span></button>`
      + '</div></div>';
    // the progress always (empty without a song), so the widget keeps its height
    html += `<div class="sp-progress${item ? '' : ' is-off'}"><div class="sp-bar"><i style="width:${pct.toFixed(2)}%"></i></div>`
      + `<div class="sp-times"><span data-sp-pos>${item ? mmss(progress) : ''}</span><span>${item ? mmss(item.duration) : ''}</span></div></div>`;
    const playing = player?.playing === true;
    html += '<div class="sp-controls">'
      + `<button class="sp-ctl${player?.shuffle ? ' is-on' : ''}" data-sp="shuffle" aria-label="${esc(t('Shuffle'))}">${ICONS.shuffle}</button>`
      + `<button class="sp-ctl" data-sp="previous" aria-label="${esc(t('Previous'))}">${ICONS.previous}</button>`
      + `<button class="sp-ctl sp-play" data-sp="${resting ? 'resume' : playing ? 'pause' : 'play'}" aria-label="${esc(resting ? `${t('Go on playing on')} ${lastOn}` : t(playing ? 'Pause' : 'Play'))}"${resuming ? ' disabled' : ''}>${playing ? ICONS.pause : ICONS.play}</button>`
      + `<button class="sp-ctl" data-sp="next" aria-label="${esc(t('Next'))}">${ICONS.next}</button>`
      + `<button class="sp-ctl${player?.repeat && player.repeat !== 'off' ? ' is-on' : ''}" data-sp="repeat" aria-label="${esc(t('Repeat'))}">${ICONS.repeat}${player?.repeat === 'track' ? '<b>1</b>' : ''}</button>`
      + '</div>';
    if (device && device.canVolume && device.volume != null) {
      html += `<div class="sp-volume">${ICONS.volume}<input type="range" min="0" max="100" value="${device.volume}" data-sp-volume aria-label="${esc(t('Volume'))}"><span>${device.volume}</span></div>`;
    } else {
      // the volume row stays (dimmed) when the device has none, so the widget keeps its height
      html += `<div class="sp-volume is-off">${ICONS.volume}<input type="range" min="0" max="100" value="0" disabled aria-label="${esc(t('Volume'))}"><span></span></div>`;
    }
    now.innerHTML = html;
    if (now.parentNode !== root || pane.parentNode !== root) {
      root.replaceChildren(now, pane, overlay, toast);
      drawPane();
    }
    drawOverlay();
    markPlaying();
  }

  // ----- the pane: Playlists · Search · Queue, always the same height -----

  const coverHtml = (image, round) => `<span class="sp-cover${round ? ' is-round' : ''}">${image ? `<img src="${esc(image)}" alt="" loading="lazy">` : ''}</span>`;
  const tileHtml = (x, round) => `<button class="sp-list" data-sp="open" data-uri="${esc(x.uri)}" title="${esc(x.name)}">${coverHtml(x.image, round)}`
    + `<span class="sp-list-name">${esc(x.name)}</span>${x.sub ? `<span class="sp-list-sub">${esc(x.sub)}</span>` : ''}</button>`;
  // a song row: tap to play (in its playlist or album when there is one), + to put it in the queue
  const rowHtml = (x, i, context) => `<div class="sp-row" data-item="${esc(x.uri)}">`
    + `<button class="sp-row-main" data-sp="item" data-uri="${esc(x.uri)}"${context ? ` data-context="${esc(context)}"` : x.album ? ` data-context="${esc(x.album)}"` : ''}>`
    + (x.image ? `<img class="sp-thumb" src="${esc(x.image)}" alt="" loading="lazy">` : `<span class="sp-num">${i + 1}</span>`)
    + `<span class="sp-row-txt"><span class="sp-row-name">${esc(x.name)}</span><span class="sp-row-sub">${esc(x.artists)}</span></span>`
    + `<span class="sp-row-time">${mmss(x.duration)}</span></button>`
    + `<button class="sp-add${added.has(x.uri) ? ' is-done' : ''}" data-sp="queue" data-uri="${esc(x.uri)}" aria-label="${esc(t('Add to queue'))}" title="${esc(t('Add to queue'))}">${added.has(x.uri) ? ICONS.done : ICONS.add}</button></div>`;
  const note = (text) => `<div class="sp-note sp-pane-note">${esc(text)}</div>`;

  function openHtml(entry) {
    const d = entry.data;
    const round = entry.uri.startsWith('spotify:artist:');
    let html = `<div class="sp-head"><button class="sp-ctl sp-back" data-sp="back" aria-label="${esc(t('Back'))}">${ICONS.back}</button>`
      + coverHtml(entry.image, round)
      + `<span class="sp-head-txt"><span class="sp-row-name">${esc(entry.name)}</span><span class="sp-row-sub">${esc(d?.sub || entry.sub || '')}</span></span>`
      + `<button class="sp-btn sp-primary sp-playall" data-sp="playall" data-uri="${esc(entry.uri)}">${ICONS.play}<span>${esc(t('Play all'))}</span></button></div>`;
    html += '<div class="sp-scroll">';
    if (!d) html += note(t('Loading…'));
    else if (d.error) html += note(d.error);
    else if (d.restricted) html += note(t('Spotify only shows the songs of your own playlists. You can play this one as a whole.'));
    else if (d.albums) html += d.albums.length ? `<div class="sp-tiles">${d.albums.map((a) => tileHtml(a)).join('')}</div>` : note(t('Nothing found'));
    else html += d.items.length ? d.items.map((x, i) => rowHtml(x, i, entry.uri.startsWith('spotify:artist:') ? null : entry.uri)).join('') : note(t('Nothing found'));
    return `${html}</div>`;
  }

  function resultsHtml() {
    if (query.trim().length < 2) return note(t('Search for a song, artist, album or playlist.'));
    if (!results) return note(t('Loading…'));
    if (results.error) return note(results.error);
    const { tracks, artists, albums, playlists: lists } = results;
    if (!tracks.length && !artists.length && !albums.length && !lists.length) return note(t('Nothing found'));
    let html = '';
    if (tracks.length) html += `<div class="sp-label">${esc(t('Songs'))}</div>${tracks.map((x, i) => rowHtml(x, i)).join('')}`;
    if (artists.length) html += `<div class="sp-label">${esc(t('Artists'))}</div><div class="sp-strip">${artists.map((a) => tileHtml(a, true)).join('')}</div>`;
    if (albums.length) html += `<div class="sp-label">${esc(t('Albums'))}</div><div class="sp-strip">${albums.map((a) => tileHtml(a)).join('')}</div>`;
    if (lists.length) html += `<div class="sp-label">${esc(t('Playlists'))}</div><div class="sp-strip">${lists.map((a) => tileHtml(a)).join('')}</div>`;
    return html;
  }

  function drawPane() {
    const tabs = [['playlists', t('Playlists')], ['search', t('Search')], ['queue', t('Queue')]];
    let html = `<div class="sp-tabs">${tabs.map(([id, label]) => `<button class="sp-tab${tab === id ? ' is-on' : ''}" data-sp="tab" data-tab="${id}">${id === 'search' ? ICONS.search : ''}${esc(label)}</button>`).join('')}</div>`;
    html += '<div class="sp-body">';
    const top = stack[stack.length - 1];
    if (top) html += openHtml(top);
    else if (tab === 'playlists') {
      html += '<div class="sp-scroll">' + (playlists == null ? note(t('Loading…')) : playlists.length
        ? `<div class="sp-tiles">${playlists.map((p) => tileHtml(p)).join('')}</div>` : note(t('No playlists found'))) + '</div>';
    } else if (tab === 'search') {
      html += `<label class="sp-search">${ICONS.search}<input type="search" data-sp-query placeholder="${esc(t('Search Spotify'))}" value="${esc(query)}" enterkeyhint="search" autocomplete="off"></label>`
        + `<div class="sp-scroll" data-sp-results>${resultsHtml()}</div>`;
    } else {
      html += '<div class="sp-scroll">' + (queueData == null ? note(t('Loading…')) : queueData.error ? note(queueData.error)
        : (queueData.current ? `<div class="sp-label">${esc(t('Now playing'))}</div>${rowHtml(queueData.current, 0)}` : '')
          + `<div class="sp-label">${esc(t('Up next'))}</div>`
          + (queueData.items.length ? queueData.items.map((x, i) => rowHtml(x, i)).join('') : note(t('The queue is empty')))) + '</div>';
    }
    pane.innerHTML = `${html}</div>`;
    markPlaying();
  }

  // the song and the list that play are lit, without drawing the pane again
  function markPlaying() {
    const item = player?.item?.uri;
    const context = player?.context?.uri;
    pane.querySelectorAll('[data-item]').forEach((r) => r.classList.toggle('is-playing', r.dataset.item === item));
    pane.querySelectorAll('.sp-list[data-uri]').forEach((b) => b.classList.toggle('is-playing', b.dataset.uri === context));
  }

  async function openList(uri, name, image, sub) {
    const entry = { uri, name, image, sub, data: null };
    stack.push(entry);
    drawPane();
    pane.querySelector('.sp-scroll')?.scrollTo(0, 0);
    try {
      entry.data = await call('GET', `/local/spotify/contents?uri=${encodeURIComponent(uri)}`);
    } catch (e) {
      entry.data = { error: e.message };
    }
    if (stack.includes(entry)) drawPane();
  }

  let searchTimer = null;
  function runSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = query.trim();
      const mine = ++searching;
      results = q.length < 2 ? null : results && results.q === q ? results : null;
      paintResults();
      if (q.length < 2) return;
      try {
        const data = await call('GET', `/local/spotify/search?q=${encodeURIComponent(q)}`);
        if (mine === searching) results = { ...data, q };
      } catch (e) {
        if (mine === searching) results = { error: e.message, q };
      }
      if (mine === searching) paintResults();
    }, 350);
  }
  // only the results change while typing: the field keeps its focus
  function paintResults() {
    const box = pane.querySelector('[data-sp-results]');
    if (!box) return;
    box.innerHTML = resultsHtml();
    box.scrollTop = 0;
    markPlaying();
  }

  async function loadQueue() {
    try {
      queueData = await call('GET', '/local/spotify/queue');
    } catch (e) {
      queueData = { error: e.data?.noDevice ? t('Nothing playing') : e.message };
    }
    if (tab === 'queue' && !stack.length) {
      const box = pane.querySelector('.sp-scroll');
      const top = box ? box.scrollTop : 0;
      drawPane();
      const again = pane.querySelector('.sp-scroll');
      if (again) again.scrollTop = top;
    }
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
        const before = player?.item?.uri;
        player = await call('GET', '/local/spotify/player');
        if (tab === 'queue' && player?.item?.uri !== before) loadQueue();
        if (playlists == null) {
          playlists = await call('GET', '/local/spotify/playlists').catch(() => []);
          if (pane.parentNode) drawPane();
        }
        error = '';
      }
    } catch (e) {
      if (e.status === 409 && e.data && 'connected' in e.data) status = { configured: e.data.configured, connected: e.data.connected };
      else error = e.message;
    }
    if (!sliding && !busy) draw();
  }

  // The device list: what Spotify gives (asked again every few seconds while the list is open, as a TV or phone that
  // just opened Spotify shows up a little later), and the TVs that can start Spotify themselves (through Homey)
  function devicesHtml() {
    let html = '<div class="sp-devices">';
    if (devices == null) html += `<div class="sp-note">${esc(t('Loading…'))}</div>`;
    else if (devices.length === 0) html += `<div class="sp-note">${esc(t('No Spotify device found. Open Spotify on a speaker, phone or computer first.'))}</div>`;
    else {
      html += devices.map((d) => `<button class="sp-dev${d.active ? ' is-active' : ''}" data-sp="transfer" data-id="${esc(d.id)}"${d.restricted ? ' disabled' : ''}>`
        + `<span class="sp-dev-icon">${TYPE_ICON[d.type] || '🔈'}</span><span>${esc(d.name)}${d.restricted ? `<small>${esc(t('Spotify does not allow control of this device'))}</small>` : ''}</span>${d.active ? '<i>●</i>' : ''}</button>`).join('');
    }
    if (tvList?.length) {
      html += `<div class="rd-group">${esc(t('Start Spotify on a TV'))}</div>`
        + tvList.map((tv) => `<button class="sp-dev" data-sp="tv" data-id="${esc(tv.id)}"${starting ? ' disabled' : ''}><span class="sp-dev-icon">📺</span>`
          + `<span>${esc(tv.name)}${starting === tv.id ? `<small>${esc(t('Starting Spotify on the TV…'))}</small>` : ''}</span></button>`).join('');
    }
    html += `<div class="sp-dev-hint">${esc(t('Google speakers (Cast) only show up here once something plays on them: Spotify does not list them otherwise.'))}</div>`;
    return `${html}</div>`;
  }

  let devicesTimer = null;
  let tvList = null;
  let starting = null;
  async function loadDevices(quiet) {
    if (!quiet) {
      devices = null;
      draw();
      call('GET', '/local/spotify/tvs').then((list) => { tvList = list; if (showDevices) draw(); }).catch(() => {});
    }
    const next = await call('GET', '/local/spotify/devices').catch(() => devices || []);
    if (!showDevices) return;
    if (JSON.stringify(next) !== JSON.stringify(devices)) {
      devices = next;
      draw();
    }
    clearTimeout(devicesTimer);
    devicesTimer = setTimeout(() => { if (showDevices && document.contains(root)) loadDevices(true); }, 3000);
  }

  // go on with what played last: on the device picked in the list, or (none picked) where it played last
  async function resume(payload = {}) {
    resuming = true;
    error = '';
    showDevices = false;
    draw();
    try {
      await call('POST', '/local/spotify/resume', payload);
    } catch (e) {
      error = e.message;
      if (e.data?.noDevice) {
        showDevices = true;
        loadDevices();
      }
    } finally {
      resuming = false;
    }
    draw();
    setTimeout(poll, 600);
  }

  async function startTv(id) {
    if (!player?.active && player?.last?.item) return resume({ tvId: id });
    starting = id;
    error = '';
    draw();
    try {
      await call('POST', '/local/spotify/tv', { deviceId: id });
      showDevices = false;
    } catch (e) {
      error = e.message;
    } finally {
      starting = null;
    }
    draw();
    setTimeout(poll, 500);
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
    if (action === 'tv') return startTv(button.dataset.id);
    if (action === 'resume') return resume();
    if (action === 'transfer' && !player?.active && player?.last?.item) return resume({ deviceId: button.dataset.id });
    if (action === 'transfer') {
      showDevices = false;
      return command({ action: 'transfer', deviceId: button.dataset.id, play: true });
    }
    if (action === 'tab') {
      tab = button.dataset.tab;
      stack = [];
      drawPane();
      if (tab === 'queue') loadQueue();
      if (tab === 'search') pane.querySelector('[data-sp-query]')?.focus({ preventScroll: true });
      return;
    }
    if (action === 'open') {
      const tile = button;
      return openList(tile.dataset.uri, tile.querySelector('.sp-list-name')?.textContent || '', tile.querySelector('img')?.getAttribute('src') || null,
        tile.querySelector('.sp-list-sub')?.textContent || '');
    }
    if (action === 'back') {
      stack.pop();
      drawPane();
      return;
    }
    if (action === 'playall') return command({ action: 'playContext', uri: button.dataset.uri });
    if (action === 'item') {
      const context = button.dataset.context;
      const next = context ? command({ action: 'playContext', uri: context, offset: button.dataset.uri }) : command({ action: 'playItem', uri: button.dataset.uri });
      if (tab === 'queue') next.then(() => setTimeout(loadQueue, 600));
      return next;
    }
    if (action === 'queue') {
      const uri = button.dataset.uri;
      return command({ action: 'queue', uri }).then(() => {
        if (error) return;
        added.add(uri);
        button.classList.add('is-done');
        button.innerHTML = ICONS.done;
        if (tab === 'queue') setTimeout(loadQueue, 400);
      });
    }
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
    if (event.target.matches('[data-sp-query]')) {
      query = event.target.value;
      runSearch();
      return;
    }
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
  // by its path only: the dashboard is opened at several addresses (at home by IP, outside by name), and the widget
  // always talks to the server it is shown by
  return /^https?:$/.test(url.protocol) && url.pathname.replace(/\/+$/, '') === '/spotify/widget';
}
