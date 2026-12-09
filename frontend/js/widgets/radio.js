// Web radio, from the dashboard's own server (radio.js there): the station with its logo and what it plays now, where it
// plays (a Homey speaker such as a Sonos, a player on the network, or this screen), play / stop, the volume, the
// previous / next favourite, and below two tabs of one fixed height: your favourites and searching (popular in Belgium
// when nothing is typed). Shown for a web frame whose address is this dashboard's /radio/widget, and as a page of its own.

const POLL = 4000;
const SCREEN = 'screen';
const TARGET_KEY = 'homey-web-dashboard:radio-target';
const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M16.5 6v12M6 6l9 6-9 6z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  previous: '<svg viewBox="0 0 24 24"><path d="M7.5 6v12M18 6l-9 6 9 6z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  heart: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>',
  heartOn: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>',
  speaker: '<svg viewBox="0 0 24 24"><rect x="6" y="3" width="12" height="18" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="14" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="7.2" r="1" fill="currentColor"/></svg>',
  volume: '<svg viewBox="0 0 24 24"><path d="M4 9.5h3l4-3.5v12l-4-3.5H4zM15 9a4.5 4.5 0 0 1 0 6M17.5 6.5a8 8 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15 15l5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  scan: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
// A radio, drawn, for stations without a logo
const RADIO_ART = '<svg viewBox="0 0 64 64"><rect x="8" y="20" width="48" height="32" rx="7" fill="currentColor" opacity=".18"/>'
  + '<path d="M20 20L44 9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" opacity=".6"/>'
  + '<circle cx="23" cy="36" r="9" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".7"/><circle cx="23" cy="36" r="3" fill="currentColor" opacity=".7"/>'
  + '<rect x="37" y="29" width="12" height="3" rx="1.5" fill="currentColor" opacity=".55"/><rect x="37" y="35" width="12" height="3" rx="1.5" fill="currentColor" opacity=".4"/><rect x="37" y="41" width="8" height="3" rx="1.5" fill="currentColor" opacity=".3"/></svg>';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function call(method, path, body) {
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

function readTarget() {
  try {
    return localStorage.getItem(TARGET_KEY) || '';
  } catch {
    return '';
  }
}
function writeTarget(id) {
  try {
    localStorage.setItem(TARGET_KEY, id);
  } catch {
    // no storage: chosen for this page only
  }
}

export function mountRadio({ body, setTitle, t = (s) => s }) {
  setTitle?.('Radio');
  const root = document.createElement('div');
  root.className = 'sp rd';
  body.append(root);
  const now = document.createElement('div');
  now.className = 'sp-now';
  const pane = document.createElement('div');
  pane.className = 'sp-pane';
  // the player list lies over the pane, and a message over the bottom: neither changes the widget's height
  const overlay = document.createElement('div');
  overlay.className = 'sp-overlay';
  overlay.hidden = true;
  const toast = document.createElement('div');
  toast.className = 'sp-toast';
  toast.hidden = true;
  root.append(now, pane, overlay, toast);
  let toastShown = '';
  let toastTimer = null;
  function drawOverlay(problem) {
    overlay.hidden = !showTargets;
    if (showTargets) {
      overlay.style.top = `${pane.offsetTop}px`;
      overlay.innerHTML = targetsHtml();
    }
    if (problem && problem !== toastShown) {
      toastShown = problem;
      toast.textContent = problem;
      toast.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toast.hidden = true; error = ''; }, 7000);
    } else if (!problem) {
      toast.hidden = true;
      toastShown = '';
    }
  }
  toast.addEventListener('click', () => { toast.hidden = true; error = ''; });
  const audio = new Audio();
  audio.preload = 'none';

  let info = null; // favourites, targets, the chosen target's state
  let targetId = readTarget();
  let showTargets = false;
  let tab = 'favorites';
  let query = '';
  let results = null;
  let searching = 0;
  let screen = { station: null, playing: false }; // this screen
  let title = { id: null, text: null, at: 0 };
  let error = '';
  let busy = false;
  let sliding = false;

  const favorites = () => info?.favorites ?? [];
  const isFavorite = (id) => favorites().some((f) => f.id === id);
  const targetOf = (id) => (id === SCREEN ? { id: SCREEN, kind: 'screen', name: t('This screen'), volume: true } : info?.targets.find((x) => x.id === id));
  const current = () => targetOf(targetId) || null;
  // what plays (or was started last) on the chosen target
  function nowState() {
    if (targetId === SCREEN) return { station: screen.station, playing: screen.playing, volume: Math.round(audio.volume * 100) };
    const s = info?.target?.id === targetId ? info.target : null;
    return { station: s?.station ?? null, playing: s?.playing === true, volume: s?.volume ?? null, title: s?.title ?? null, error: s?.error };
  }

  function chooseDefault() {
    if (targetOf(targetId)) return;
    targetId = info?.targets?.[0]?.id ?? SCREEN;
  }

  function draw() {
    if (!info) {
      now.innerHTML = `<div class="sp-note">${esc(t('Loading…'))}</div>`;
      return;
    }
    const target = current();
    const st = nowState();
    const s = st.station;
    const heard = title.id === s?.id ? title.text : null;
    let html = s?.logo ? `<div class="sp-bg" style="background-image:url('${esc(s.logo)}')"></div>` : '';
    html += '<div class="sp-top">'
      + `<div class="sp-art rd-art${st.playing ? ' is-live' : ''}">${s?.logo ? `<img src="${esc(s.logo)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'sp-art-empty',innerHTML:this.dataset.f}))" data-f="${esc(RADIO_ART)}">` : `<div class="sp-art-empty">${RADIO_ART}</div>`}`
      + (st.playing ? '<span class="rd-onair">LIVE</span>' : '') + '</div>'
      + '<div class="sp-info">'
      + `<div class="sp-track">${esc(s?.name || t('Choose a station'))}</div>`
      + `<div class="sp-artist">${esc(heard ? `♪ ${heard}` : st.title || (s ? [s.tags.join(' · ')].filter(Boolean).join('') : t('Favourites or search, below')))}</div>`
      + `<div class="sp-album">${esc(s ? [s.country, s.codec, s.bitrate ? `${s.bitrate} kbps` : ''].filter(Boolean).join(' · ') || '\u00a0' : '\u00a0')}</div>`
      + `<button class="sp-device" data-rd="targets">${ICONS.speaker}<span>${esc(target?.name || t('Choose a player'))}</span></button>`
      + '</div></div>';
    const favs = favorites();
    html += '<div class="sp-controls">'
      + `<button class="sp-ctl${s && isFavorite(s.id) ? ' is-on rd-fav' : ''}" data-rd="favorite" aria-label="${esc(t('Favourite'))}"${s ? '' : ' disabled'}>${s && isFavorite(s.id) ? ICONS.heartOn : ICONS.heart}</button>`
      + `<button class="sp-ctl" data-rd="previous" aria-label="${esc(t('Previous favourite'))}"${favs.length ? '' : ' disabled'}>${ICONS.previous}</button>`
      + `<button class="sp-ctl sp-play" data-rd="${st.playing ? 'stop' : 'play'}" aria-label="${esc(t(st.playing ? 'Stop' : 'Play'))}"${s || favs.length ? '' : ' disabled'}>${st.playing ? ICONS.stop : ICONS.play}</button>`
      + `<button class="sp-ctl" data-rd="next" aria-label="${esc(t('Next favourite'))}"${favs.length ? '' : ' disabled'}>${ICONS.next}</button>`
      + `<span class="sp-ctl rd-spacer"></span>`
      + '</div>';
    const canVolume = target && (target.kind === 'screen' || target.volume) && st.volume != null;
    html += `<div class="sp-volume${canVolume ? '' : ' is-off'}">${ICONS.volume}<input type="range" min="0" max="100" value="${st.volume ?? 0}" data-rd-volume aria-label="${esc(t('Volume'))}"${canVolume ? '' : ' disabled'}><span>${canVolume ? st.volume : ''}</span></div>`;
    now.innerHTML = html;
    drawOverlay(error || st.error);
    markPlaying();
  }

  function targetsHtml() {
    const homey = info.targets.filter((x) => x.kind === 'homey');
    const network = info.targets.filter((x) => x.kind === 'upnp');
    const row = (x) => `<button class="sp-dev${x.id === targetId ? ' is-active' : ''}" data-rd="target" data-id="${esc(x.id)}">`
      + `<span class="sp-dev-icon">${x.kind === 'screen' ? '🖥️' : x.kind === 'homey' ? '🏠' : '📡'}</span><span>${esc(x.name)}${x.model ? `<small>${esc(x.model)}</small>` : ''}</span>${x.id === targetId ? '<i>●</i>' : ''}</button>`;
    let html = '<div class="sp-devices rd-targets">';
    html += row(targetOf(SCREEN));
    if (homey.length) html += `<div class="rd-group">${esc(t('Via Homey'))}</div>${homey.map(row).join('')}`;
    html += `<div class="rd-group">${esc(t('On the network'))}</div>${network.map(row).join('')}`;
    html += `<button class="sp-dev rd-scan" data-rd="scan"${info.scanning ? ' disabled' : ''}>${ICONS.scan}<span>${esc(info.scanning ? t('Searching the network…') : t('Search the network for players'))}`
      + `${!info.scanning && info.scannedAt ? `<small>${esc(t('Last searched'))} ${new Date(info.scannedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${info.networks?.length ? ` · ${esc(info.networks.join(', '))}` : ''}</small>` : ''}</span></button>`;
    return `${html}</div>`;
  }

  // ----- the pane: Favourites · Search, always the same height -----

  const rowHtml = (s) => `<div class="sp-row" data-item="${esc(s.id)}">`
    + `<button class="sp-row-main" data-rd="station" data-id="${esc(s.id)}">`
    + (s.logo ? `<img class="sp-thumb rd-logo" src="${esc(s.logo)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : `<span class="sp-thumb rd-logo rd-nologo">${RADIO_ART}</span>`)
    + `<span class="sp-row-txt"><span class="sp-row-name">${esc(s.name)}</span><span class="sp-row-sub">${esc([s.tags.join(', '), s.bitrate ? `${s.bitrate} kbps` : ''].filter(Boolean).join(' · ') || s.country)}</span></span></button>`
    + `<button class="sp-add${isFavorite(s.id) ? ' is-done' : ''}" data-rd="fav" data-id="${esc(s.id)}" aria-label="${esc(t('Favourite'))}">${isFavorite(s.id) ? ICONS.heartOn : ICONS.heart}</button></div>`;
  const note = (text) => `<div class="sp-note sp-pane-note">${esc(text)}</div>`;

  function resultsHtml() {
    if (!results) return note(t('Loading…'));
    if (results.error) return note(results.error);
    const head = query.trim() ? '' : `<div class="sp-label">${esc(t('Popular in Belgium'))}</div>`;
    return results.list.length ? head + results.list.map(rowHtml).join('') : note(t('Nothing found'));
  }

  function drawPane() {
    const tabs = [['favorites', t('Favourites')], ['search', t('Search')]];
    let html = `<div class="sp-tabs">${tabs.map(([id, label]) => `<button class="sp-tab${tab === id ? ' is-on' : ''}" data-rd="tab" data-tab="${id}">${id === 'search' ? ICONS.search : ''}${esc(label)}</button>`).join('')}</div>`;
    html += '<div class="sp-body">';
    if (tab === 'favorites') {
      html += `<div class="sp-scroll">${info == null ? note(t('Loading…')) : favorites().length ? favorites().map(rowHtml).join('') : note(t('No favourites yet: search a station and tap its heart.'))}</div>`;
    } else {
      html += `<label class="sp-search">${ICONS.search}<input type="search" data-rd-query placeholder="${esc(t('Search a station'))}" value="${esc(query)}" enterkeyhint="search" autocomplete="off"></label>`
        + `<div class="sp-scroll" data-rd-results>${resultsHtml()}</div>`;
    }
    pane.innerHTML = `${html}</div>`;
    markPlaying();
  }

  function markPlaying() {
    const st = info ? nowState() : null;
    const id = st?.station?.id;
    pane.querySelectorAll('[data-item]').forEach((r) => r.classList.toggle('is-playing', r.dataset.item === id && st.playing));
  }

  // ----- talking to the server -----

  async function poll() {
    if (document.hidden || !document.contains(root)) return;
    try {
      const target = targetId && targetId !== SCREEN ? `?target=${encodeURIComponent(targetId)}` : '';
      const before = JSON.stringify(info?.favorites ?? null);
      info = await call('GET', `/local/radio/state${target}`);
      const had = targetId;
      chooseDefault();
      if (had !== targetId) return poll();
      if (JSON.stringify(info.favorites) !== before && !busy) drawPane();
    } catch (e) {
      if (!info) info = { favorites: [], targets: [], target: null };
      error = e.status === 401 ? t('Sign in again') : e.message;
    }
    loadTitle();
    if (!busy && !sliding) draw();
  }

  // what the station plays now, every 20 s while it plays
  async function loadTitle() {
    const st = nowState();
    if (!st.station || !st.playing) return;
    if (title.id === st.station.id && Date.now() - title.at < 20000) return;
    const id = st.station.id;
    title = { id, text: title.id === id ? title.text : null, at: Date.now() };
    try {
      const r = await call('GET', `/local/radio/now?id=${encodeURIComponent(id)}`);
      if (title.id === id) title.text = r.title;
      draw();
    } catch {
      // the station does not say
    }
  }

  async function act(fn) {
    busy = true;
    try {
      await fn();
      error = '';
    } catch (e) {
      error = e.message;
    } finally {
      busy = false;
    }
    setTimeout(poll, 600);
    draw();
  }

  function stationById(id) {
    return favorites().find((f) => f.id === id) || results?.list?.find((s) => s.id === id) || nowState().station;
  }

  function play(station) {
    if (!station) return null;
    title = { id: null, text: null, at: 0 };
    if (targetId === SCREEN) {
      return act(async () => {
        screen = { station, playing: true };
        audio.src = `/local/radio/stream/${encodeURIComponent(station.id)}`;
        draw();
        await audio.play().catch((e) => {
          screen.playing = false;
          throw new Error(station.hls ? t('This station (HLS) cannot play here') : e.message);
        });
      });
    }
    // shown at once; the poll confirms it
    if (info?.target) info.target = { ...info.target, station, playing: true };
    draw();
    return act(() => call('POST', '/local/radio/play', { target: targetId, id: station.id }));
  }

  function stop() {
    if (targetId === SCREEN) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      screen.playing = false;
      draw();
      markPlaying();
      return null;
    }
    if (info?.target) info.target = { ...info.target, playing: false };
    draw();
    return act(() => call('POST', '/local/radio/stop', { target: targetId }));
  }

  function step(dir) {
    const list = favorites();
    if (!list.length) return null;
    const i = list.findIndex((f) => f.id === nowState().station?.id);
    return play(list[(i + dir + list.length) % list.length] || list[0]);
  }

  async function toggleFavorite(id) {
    const station = stationById(id);
    if (!station) return;
    const on = !isFavorite(id);
    // shown at once
    info.favorites = on ? [...favorites(), station] : favorites().filter((f) => f.id !== id);
    draw();
    drawPane();
    try {
      info.favorites = await call('POST', '/local/radio/favorite', { id, on });
    } catch (e) {
      error = e.message;
    }
    draw();
  }

  let searchTimer = null;
  function runSearch(delay = 350) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = query.trim();
      const mine = ++searching;
      if (results?.q !== q) results = null;
      paintResults();
      try {
        const list = await call('GET', `/local/radio/search?q=${encodeURIComponent(q)}`);
        if (mine === searching) results = { q, list };
      } catch (e) {
        if (mine === searching) results = { q, error: e.message, list: [] };
      }
      if (mine === searching) paintResults();
    }, delay);
  }
  function paintResults() {
    const box = pane.querySelector('[data-rd-results]');
    if (!box) return;
    box.innerHTML = resultsHtml();
    box.scrollTop = 0;
    markPlaying();
  }

  root.addEventListener('click', (event) => {
    const button = event.target.closest('[data-rd]');
    if (!button || button.disabled) return;
    const action = button.dataset.rd;
    if (action === 'targets') {
      showTargets = !showTargets;
      return draw();
    }
    if (action === 'target') {
      if (targetId === SCREEN && button.dataset.id !== SCREEN && screen.playing) stop();
      targetId = button.dataset.id;
      writeTarget(targetId);
      showTargets = false;
      title = { id: null, text: null, at: 0 };
      draw();
      return poll();
    }
    if (action === 'scan') {
      info.scanning = true;
      draw();
      return call('POST', '/local/radio/scan', {}).then(() => {
        // the search takes a few seconds; then the list is asked again
        setTimeout(poll, 7000);
        setTimeout(poll, 15000);
      }).catch((e) => { error = e.message; draw(); });
    }
    if (action === 'tab') {
      tab = button.dataset.tab;
      drawPane();
      if (tab === 'search') {
        if (!results) runSearch(0);
        pane.querySelector('[data-rd-query]')?.focus({ preventScroll: true });
      }
      return null;
    }
    if (action === 'station') return play(stationById(button.dataset.id));
    if (action === 'fav') return toggleFavorite(button.dataset.id);
    if (action === 'favorite') return toggleFavorite(nowState().station?.id);
    if (action === 'play') return play(nowState().station || favorites()[0]);
    if (action === 'stop') return stop();
    if (action === 'next') return step(1);
    if (action === 'previous') return step(-1);
    return null;
  });
  root.addEventListener('input', (event) => {
    if (event.target.matches('[data-rd-query]')) {
      query = event.target.value;
      runSearch();
      return;
    }
    if (!event.target.matches('[data-rd-volume]')) return;
    sliding = true;
    event.target.nextElementSibling.textContent = event.target.value;
    if (targetId === SCREEN) audio.volume = Number(event.target.value) / 100;
  });
  root.addEventListener('change', (event) => {
    if (!event.target.matches('[data-rd-volume]')) return;
    sliding = false;
    const volume = Number(event.target.value);
    if (targetId === SCREEN) {
      audio.volume = volume / 100;
      return;
    }
    if (info?.target) info.target.volume = volume;
    act(() => call('POST', '/local/radio/volume', { target: targetId, volume }));
  });
  audio.addEventListener('pause', () => { if (screen.playing && !audio.src) { screen.playing = false; draw(); } });
  audio.addEventListener('error', () => {
    if (!screen.station || !audio.getAttribute('src')) return;
    screen.playing = false;
    error = t('This station does not play right now');
    draw();
  });
  const onVisible = () => {
    if (!document.hidden) poll();
  };
  document.addEventListener('visibilitychange', onVisible);

  draw();
  drawPane();
  poll().then(drawPane);
  const timer = setInterval(poll, POLL);
  return () => {
    clearInterval(timer);
    audio.pause();
    audio.removeAttribute('src');
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// A web frame pointing at this dashboard's /radio/widget is drawn as the widget itself
export function isRadioFrame(url) {
  // by its path only: the dashboard is opened at several addresses (at home by IP, outside by name), and the widget
  // always talks to the server it is shown by
  return /^https?:$/.test(url.protocol) && url.pathname.replace(/\/+$/, '') === '/radio/widget';
}
