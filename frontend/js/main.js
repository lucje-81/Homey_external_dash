// Entry point: connects to Homey, picks the dashboard and keeps it live.

import { APP_ID, loadConfig, servedByHomey, writeStoredConfig } from './config.js';
import { isSaving, loadKeyScopes } from './dashboard-save.js';
import { initEditMode, setEditingLabel } from './edit-mode.js';
import { t } from './i18n.js';
import { dashboardMenuItems } from './edit-extra.js';
import { CAR_ICON, canUseCarApp, carMenuItem, drawCarSettings, isCarDashboard, loadCarDashboards, refreshCarHint, watchCarDashboards } from './car-app.js';
import { startDomTranslation } from './i18n-dom.js';
import { appUri } from './app-bridge.js';
import { canEditDashboards } from './dashboard-save.js';
import { initFit, isFit, setFit } from './fit.js';
import { getTheme, initTheme, setTheme } from './theme.js';
import { iconNode } from './drawn-icons.js';
import { dashboardIcon, getNav, initNav, loadDashboardIcons, saveDashboardOrder, setNav, sortDashboards, watchDashboardIcons } from './dashboard-icons.js';
import { enableIconDrag } from './nav-drag.js';
import { isAlignColumns, loadColumnsFree, setAlignColumns, watchColumnsFree } from './align-columns.js';
import { $, darkQuery, el } from './dom.js';
import { DASHBOARD_ICON } from './icons.js';
import { createClient } from './homey-api.js';
import { fetchHighlight, isHighlightOpen, showHighlight, watchHighlight } from './highlight.js';
import { showMessage } from './message-popup.js';
import { initKiosk, isKiosk, kioskHome, resetIdle, screenState, setKiosk, settleKioskHome } from './kiosk.js';
import { createPairing } from './pairing.js';
import { createRealtime, loadScript } from './realtime.js';
import { redrawWidgets, renderDashboard, updateBoard } from './render.js';
import { registerScreen, screenId, watchScreen } from './screen.js';
import { STORAGE_KEY, params, state } from './state.js';
import { checkForUpdate, watchUpdates } from './updates.js';
import { loadWidgetModes, watchWidgetModes } from './widget-modes.js';
import { loadWidgetLayout, watchWidgetLayout } from './widget-layout.js';
import { loadFloorplans, watchFloorplans } from './floorplan.js';
import { insightsMenuItem } from './insights-page.js';

// The dashboard name is the switch: it lists the dashboards, the shown one highlighted. Not in kiosk mode.
function populateDashboardMenu() {
  // in the order dragged in the row of symbols, the rest by name
  const dashboards = sortDashboards(Object.values(state.dashboards));
  $('dashboard-menu').replaceChildren(...dashboards.map((dashboard) => {
    const item = el('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.innerHTML = DASHBOARD_ICON;
    item.append(el('span', null, dashboard.name));
    // A dashboard in the car app carries a small car after its name.
    if (isCarDashboard(dashboard.id)) item.insertAdjacentHTML('beforeend', CAR_ICON.replace('<svg ', '<svg class="car-mark" '));
    if (dashboard.id === state.dashboardId) item.setAttribute('aria-current', 'true');
    item.addEventListener('click', () => {
      toggleDashboardMenu(false);
      showDashboard(dashboard.id);
    });
    return item;
  }), ...(getNav() === 'icons' ? [] : fullscreenMenuItem(() => toggleDashboardMenu(false))), ...insightsMenuItem(() => toggleDashboardMenu(false)), ...carMenuItem(() => toggleDashboardMenu(false)),
  ...dashboardMenuItems(() => toggleDashboardMenu(false), showDashboard));
  $('dashboard-switch').toggleAttribute('data-single', dashboards.length < 2 && !canEditDashboards() && !canUseCarApp());
  refreshCarHint();
  populateDashboardIcons(dashboards);
}

// Full screen (a phone or tablet browser such as Vivaldi has no button for it): the page fills the screen, without the
// browser's bars, until the back gesture or this item again. Only where the browser allows it.
const FULLSCREEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>';
function fullscreenMenuItem(closeMenu) {
  const root = document.documentElement;
  const request = root.requestFullscreen ?? root.webkitRequestFullscreen;
  if (!request || document.fullscreenEnabled === false) return [];
  const on = Boolean(document.fullscreenElement ?? document.webkitFullscreenElement);
  const button = el('button', 'dashboard-menu-action');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.innerHTML = FULLSCREEN_ICON;
  button.append(el('span', null, t(on ? 'Leave full screen' : 'Full screen')));
  button.addEventListener('click', () => {
    closeMenu();
    if (on) (document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document);
    else request.call(root, { navigationUI: 'hide' })?.catch?.(() => {});
  });
  return [button];
}
const FULLSCREEN_EXIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"/></svg>';
// With the row of symbols, full screen is a button of its own right of ⋯ (the menu holds it with the name at the top)
function fullscreenButton() {
  const root = document.documentElement;
  const request = root.requestFullscreen ?? root.webkitRequestFullscreen;
  if (!request || document.fullscreenEnabled === false) return null;
  const button = el('button', 'dash-icon dash-more dash-fullscreen');
  button.type = 'button';
  button.id = 'dashboard-fullscreen';
  const sync = () => {
    const on = Boolean(document.fullscreenElement ?? document.webkitFullscreenElement);
    button.innerHTML = on ? FULLSCREEN_EXIT_ICON : FULLSCREEN_ICON;
    button.title = t(on ? 'Leave full screen' : 'Full screen');
    button.setAttribute('aria-label', button.title);
  };
  sync();
  button.addEventListener('click', () => {
    toggleDashboardMenu(false);
    if (document.fullscreenElement ?? document.webkitFullscreenElement) (document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document);
    else request.call(root, { navigationUI: 'hide' })?.catch?.(() => {});
  });
  return button;
}
// the menu and the button say the right one after entering or leaving it (also with the back gesture)
document.addEventListener('fullscreenchange', () => populateDashboardMenu());

// The row of symbols: one per dashboard (its symbol, else its first letter), the shown one lit; a last button opens the
// menu with New, Name and symbol, Delete and the car app, when there is anything in it.
function populateDashboardIcons(dashboards) {
  const items = dashboards.map((dashboard) => {
    const button = el('button', 'dash-icon');
    button.type = 'button';
    button.dataset.id = dashboard.id;
    const icon = dashboardIcon(dashboard.id);
    if (icon) button.append(iconNode(icon));
    else button.append(el('span', 'dash-letter', (dashboard.name || '?').trim().charAt(0).toUpperCase()));
    button.title = dashboard.name;
    button.setAttribute('aria-label', dashboard.name);
    if (dashboard.id === state.dashboardId) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', () => {
      toggleDashboardMenu(false);
      if (dashboard.id !== state.dashboardId) showDashboard(dashboard.id);
    });
    return button;
  });
  if ((canEditDashboards() || canUseCarApp()) && !isKiosk()) {
    const more = el('button', 'dash-icon dash-more', '⋯');
    more.type = 'button';
    more.id = 'dashboard-more';
    more.title = t('More');
    more.setAttribute('aria-label', t('More'));
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleDashboardMenu($('dashboard-menu').hidden, more);
    });
    items.push(more);
  }
  const full = fullscreenButton();
  if (full) items.push(full);
  $('dashboard-icons').replaceChildren(...items);
}

function toggleDashboardMenu(open = $('dashboard-menu').hidden, from = null) {
  const menu = $('dashboard-menu');
  const opener = from ?? (getNav() === 'icons' && $('dashboard-more') ? $('dashboard-more') : $('dashboard-switch'));
  const anchor = opener.getBoundingClientRect();
  menu.style.top = `${anchor.bottom + 8}px`;
  menu.style.left = `${Math.max(16, anchor.left)}px`;
  menu.hidden = !open;
  $('dashboard-switch').setAttribute('aria-expanded', String(open));
  if (open) (menu.querySelector('[aria-current="true"]') ?? menu.firstElementChild)?.focus();
}

function chooseDashboard() {
  const requested = params.get('dashboard');
  const dashboards = Object.values(state.dashboards);
  const match = (value) => dashboards.find((dashboard) => dashboard.id === value || dashboard.name === value);
  let remembered = null;
  try {
    remembered = localStorage.getItem(`${STORAGE_KEY}:dashboard`);
  } catch {
    // Ignore unavailable storage.
  }
  // The one showing stays (a reload of the dashboards after a reconnect must not switch); a kiosk tablet starts on its
  // own dashboard and only returns to it when left alone.
  state.dashboardId = (match(requested) ?? match(state.dashboardId) ?? match(kioskHome()) ?? match(remembered) ?? dashboards[0])?.id ?? null;
}

async function refreshAll() {
  const [dashboards, me] = await Promise.all([
    state.client.api('GET', '/api/manager/dashboards/dashboard'),
    state.client.api('GET', '/api/manager/users/user/me').catch(() => null),
  ]);
  state.dashboards = dashboards ?? {};
  state.me = me;
  chooseDashboard();
  populateDashboardMenu();
  await renderDashboard();
  showHighlight();
}

function setStatus(stateName, text) {
  const status = $('status');
  status.dataset.state = stateName;
  status.textContent = text;
}

// Re-render when the shown dashboard changes, or one it has a shortcut to (its name may have changed).
const isShownOrLinked = (id) => id === state.dashboardId
  || (state.dashboards[state.dashboardId]?.columns ?? []).some((column) => column.widgets
    .some((widget) => widget.type === 'dashboards_shortcuts' && widget.data?.dashboardIds?.includes(id)));

// From Homey, or saved here (edit mode), which Homey then announces too. Only what changed is drawn again.
function onDashboardChange(dashboard) {
  if (dashboard?.id == null) return;
  state.dashboards[dashboard.id] = dashboard;
  chooseDashboard();
  populateDashboardMenu();
  if (dashboard.id === state.dashboardId) updateBoard();
  else if (isShownOrLinked(dashboard.id)) renderDashboard();
  showHighlight();
}
document.addEventListener('dashboard-saved', (event) => onDashboardChange(event.detail));

function watchHomey() {
  state.realtime.on('homey:manager:dashboards', 'dashboard.create', onDashboardChange);
  state.realtime.on('homey:manager:dashboards', 'dashboard.update', (dashboard) => {
    if (!isSaving(dashboard?.id)) onDashboardChange(dashboard);
  });
  state.realtime.on('homey:manager:dashboards', 'dashboard.delete', ({ id }) => {
    delete state.dashboards[id];
    const wasShownOrLinked = isShownOrLinked(id);
    chooseDashboard();
    populateDashboardMenu();
    if (wasShownOrLinked) renderDashboard();
    showHighlight();
  });
  // The "Show a dashboard" flow card, for every screen or this one. A kiosk tablet counts it as a touch, so it stays
  // two minutes before going home.
  if (servedByHomey || state.config?.proxy === true) {
    state.realtime.on(appUri(), 'show-dashboard', (data) => {
      if (data?.screenId !== 'all' && data?.screenId !== screenId()) return;
      resetIdle();
      showDashboard(data?.dashboardId);
    });
    // A message from a flow (message-popup.js), with the dashboard it names
    state.realtime.on(appUri(), 'message', (data) => {
      if (data?.screenId !== 'all' && data?.screenId !== screenId()) return;
      if (!data.text) return;
      resetIdle();
      if (data.dashboardId && state.dashboards[data.dashboardId]) showDashboard(data.dashboardId);
      showMessage(data);
    });
  }
  // A widget on this dashboard that is to run another way (sandboxed, with storage or trusted) is loaded again.
  watchWidgetModes(redrawWidgets);
  watchWidgetLayout(redrawWidgets);
  watchFloorplans(() => renderDashboard());
  watchDashboardIcons(populateDashboardMenu);
  watchColumnsFree(() => { if (document.documentElement.classList.contains('editing')) renderDashboard(); });
  watchCarDashboards(populateDashboardMenu);
  // Favorites live on the user, so re-render when they change in the mobile app.
  state.realtime.on('homey:manager:users', 'user.update', async (user) => {
    if (user?.id !== state.me?.id) return;
    state.me = await state.client.api('GET', '/api/manager/users/user/me').catch(() => state.me);
    renderDashboard();
  });
}

const pairing = createPairing({
  onApproved(token, purpose) {
    if (purpose === 'unlock') {
      resetIdle();
      openSetup();
      return;
    }
    writeStoredConfig({ token });
    location.reload();
  },
});

// The setup dialog shows one of: 'pairing' (served by the Homey app, a browser without a key shows a code that you
// approve in the app's settings), 'unlock' (a kiosk tablet asking the same way to open its settings) or 'key'.
let setupMode = 'key';
function showSetupMode(mode) {
  setupMode = mode;
  const asking = mode === 'pairing' || mode === 'unlock';
  $('setup-pairing').hidden = !asking;
  $('setup-key').hidden = asking;
  $('pairing-intro').hidden = mode !== 'pairing';
  $('unlock-intro').hidden = mode !== 'unlock';
  // Unlocking must not offer a way around the approval.
  $('pairing-use-key').hidden = mode !== 'pairing';
  $('pairing-cancel').hidden = mode !== 'unlock';
  if (asking) pairing.start({ purpose: mode === 'unlock' ? 'unlock' : 'pair' });
  else pairing.stop();
}

// A kiosk tablet opens its settings only after someone approves a code in the Homey app. Served from elsewhere
// (developing) there is no app to ask, so holding the name opens them directly.
function openUnlock() {
  if (!servedByHomey) return openSetup();
  $('setup-title').textContent = 'Unlock';
  $('setup-error').hidden = true;
  showSetupMode('unlock');
  if (!$('setup').open) $('setup').showModal();
}

// A kiosk tablet left alone: close sheets and settings (not a pairing in progress, it is needed to get going) and go
// back to its dashboard. Not while a flow highlights a widget, which it put there for this tablet to show: the tablet
// goes back at the next idle check after that closes.
function kioskIdle() {
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (dialog.id !== 'setup' || setupMode !== 'pairing') dialog.close();
  }
  const home = kioskHome();
  if (home && home !== state.dashboardId && state.dashboards[home] && !isHighlightOpen()) showDashboard(home);
}

function openSetup(errorText) {
  const config = state.config ?? {};
  showSetupMode(servedByHomey && !config.token ? 'pairing' : 'key');
  // Once dashboards are showing, this is the browser's settings rather than a connection form.
  const connected = state.dashboardId != null && Boolean(config.token);
  $('setup-title').textContent = connected ? 'Settings' : 'Connect to Homey';
  $('setup-layout').hidden = !connected;
  $('setup-screen').hidden = !connected || !state.screenName;
  $('screen-name').textContent = state.screenName ?? '';
  $('setup-kiosk').hidden = !connected;
  $('setup-done').hidden = !connected;
  $('fit-toggle').checked = isFit();
  $('theme-select').value = getTheme();
  $('nav-select').value = getNav();
  $('align-toggle').checked = isAlignColumns();
  $('kiosk-toggle').checked = isKiosk();
  $('kiosk-screen').hidden = !isKiosk();
  $('kiosk-screen').textContent = {
    on: 'The screen is being kept on.',
    off: "The browser isn't keeping the screen on right now (it may need a tap first, or power saving refuses it).",
    insecure: "Opened over plain HTTP, the browser can't keep the screen on; use the https address.",
    unsupported: "This browser can't keep the screen on.",
  }[screenState()];
  // in the order dragged in the row of symbols, the rest by name
  const dashboards = sortDashboards(Object.values(state.dashboards));
  $('kiosk-dashboard').replaceChildren(...dashboards.map((dashboard) => {
    const option = el('option', null, dashboard.name);
    option.value = dashboard.id;
    return option;
  }));
  $('kiosk-dashboard').value = kioskHome() ?? state.dashboardId ?? '';
  $('setup-url').value = config.homeyUrl ?? '';
  // Served by the Homey app, the address is known; only the API key is asked for.
  $('setup-url-group').hidden = servedByHomey;
  $('setup-url').required = !servedByHomey;
  $('setup-token').value = config.token ?? '';
  $('setup-error').hidden = !errorText;
  $('setup-error').textContent = errorText ?? '';
  // Behind the Docker proxy the server holds the key: this is only the browser's own settings.
  const proxy = config.proxy === true;
  $('setup-token-group').hidden = proxy;
  $('setup-token').required = !proxy;
  // Not used behind the proxy: empty and switched off, so the browser's password manager doesn't take the closing of
  // Settings for a sign-in and offer to save a "password"
  $('setup-token').disabled = proxy;
  if (proxy) $('setup-token').value = '';
  if (proxy) {
    $('setup-url-group').hidden = true;
    $('setup-url').required = false;
    $('setup-title').textContent = 'Settings';
    $('setup-done').hidden = false;
    $('setup-forget').hidden = true;
    $('setup-form').querySelector('button[type="submit"]').hidden = true;
    $('setup-signout').hidden = config.signIn !== true;
    $('screen-app-hint').hidden = true;
    $('screen-proxy-hint').hidden = false;
    $('screen-rename').hidden = false;
    $('screen-rename').value = state.screenName ?? '';
    $('setup-screen').hidden = !connected || screenId() == null;
    if (connected) drawCarSettings();
    if (connected && screenId() != null) drawOtherScreens();
  }
  if (location.protocol === 'https:' && config.homeyUrl?.startsWith('http:')) {
    $('setup-error').hidden = false;
    $('setup-error').textContent = 'This page is served over HTTPS, so the Homey address must use HTTPS too.';
  }
  if (!$('setup').open) $('setup').showModal();
}

// The other screens (Docker proxy), each with when it was last seen and a button to forget it
async function drawOtherScreens() {
  const list = $('screen-list');
  let screens = [];
  try {
    screens = await state.client.api('GET', '/local/screens');
  } catch {
    $('screen-others').hidden = true;
    return;
  }
  const others = (Array.isArray(screens) ? screens : []).filter((screen) => screen.id !== screenId())
    .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
  $('screen-others').hidden = others.length === 0;
  const ago = (time) => {
    const days = Math.floor((Date.now() - (time ?? 0)) / 86400000);
    return days < 1 ? t('today') : days === 1 ? t('yesterday') : t('{n} days ago').replace('{n}', days);
  };
  list.replaceChildren(...others.map((screen) => {
    const row = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'screen-list-name';
    name.textContent = screen.name;
    const seen = document.createElement('small');
    seen.textContent = `${t('last seen')} ${ago(screen.lastSeen)}`;
    name.append(seen);
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.textContent = t('Forget');
    forget.addEventListener('click', async () => {
      forget.disabled = true;
      try {
        await state.client.api('DELETE', `/local/screens/${screen.id}`);
        row.remove();
        if (!list.children.length) $('screen-others').hidden = true;
      } catch (error) {
        forget.disabled = false;
        console.info(`Screen: ${error.message}`);
      }
    });
    row.append(name, forget);
    return row;
  }));
}

$('setup').addEventListener('close', () => {
  pairing.stop();
  // A new name for this screen (Docker proxy), saved on the server.
  const name = $('screen-rename').value.trim();
  if (state.config?.proxy !== true || $('screen-rename').hidden || !name || name === state.screenName || screenId() == null) return;
  state.client.api('PUT', `/local/screens/${screenId()}`, { name })
    .then(() => {
      state.screenName = name;
    })
    .catch((error) => console.info(`Screen: ${error.message}`));
});
$('setup-done').addEventListener('click', () => $('setup').close());
$('fit-toggle').addEventListener('change', (event) => setFit(event.target.checked));
// Hold and drag a symbol to put the dashboards in another order (not in kiosk mode)
enableIconDrag($('dashboard-icons'), {
  enabled: () => !isKiosk(),
  onDrop: (ids) => saveDashboardOrder(ids).catch((error) => console.error(error)),
});
$('align-toggle').addEventListener('change', (event) => setAlignColumns(event.target.checked));
// Name with a menu, or a row of symbols at the top
$('nav-select').addEventListener('change', (event) => {
  setNav(event.target.value);
  setEditingLabel();
  populateDashboardMenu();
});
// Light or dark: the board redraws, so app widgets load again with the new theme
$('theme-select').addEventListener('change', (event) => {
  setTheme(event.target.value);
  renderDashboard();
});
// Kiosk mode: this browser always shows the chosen dashboard. Turning it on shows the result straight away;
// holding the dashboard name brings Settings back.
$('kiosk-toggle').addEventListener('change', (event) => {
  const home = $('kiosk-dashboard').value;
  setKiosk(event.target.checked, home);
  populateDashboardMenu();
  if (!event.target.checked) return;
  showDashboard(home);
  $('setup').close();
});
$('kiosk-dashboard').addEventListener('change', (event) => {
  if (!isKiosk()) return;
  setKiosk(true, event.target.value);
  showDashboard(event.target.value);
});
$('pairing-retry').addEventListener('click', () => pairing.start());
$('pairing-cancel').addEventListener('click', () => $('setup').close());
$('pairing-use-key').addEventListener('click', () => {
  $('setup-error').hidden = true;
  showSetupMode('key');
});

$('setup-form').addEventListener('submit', () => {
  // Behind the proxy there is nothing to connect: Enter in a field only closes Settings
  if (state.config?.proxy === true) return;
  const token = $('setup-token').value.trim();
  writeStoredConfig(servedByHomey ? { token } : { homeyUrl: $('setup-url').value.trim(), token });
  location.reload();
});

$('setup-forget').addEventListener('click', () => {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(`${STORAGE_KEY}:dashboard`);
  } catch {
    // Ignore unavailable storage.
  }
  location.reload();
});

$('settings-button').addEventListener('click', () => openSetup());

// From the dashboard menu under the title or a dashboard shortcut widget. Each browser remembers its choice; an address that names a
// dashboard is updated too, so a reload or a later dashboard edit doesn't jump back to it.
function showDashboard(id) {
  if (state.dashboards[id] == null) return;
  state.dashboardId = id;
  try {
    localStorage.setItem(`${STORAGE_KEY}:dashboard`, id);
  } catch {
    // Ignore unavailable storage.
  }
  if (params.has('dashboard')) {
    params.set('dashboard', id);
    history.replaceState(null, '', `${location.pathname}?${params}`);
  }
  populateDashboardMenu();
  renderDashboard();
  window.scrollTo({ top: 0 });
  $('board').scrollLeft = 0;
}

$('dashboard-switch').addEventListener('click', () => {
  if (isKiosk() || (Object.keys(state.dashboards).length < 2 && !canEditDashboards() && !canUseCarApp())) return;
  toggleDashboardMenu();
});
document.addEventListener('click', (event) => {
  if (!$('dashboard-menu').hidden && !event.target.closest('#dashboard-menu, #dashboard-switch, #dashboard-more')) toggleDashboardMenu(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('dashboard-menu').hidden) toggleDashboardMenu(false);
});
document.addEventListener('show-dashboard', (event) => showDashboard(event.detail));

darkQuery.addEventListener('change', () => renderDashboard());

// A paired browser holds the app's key; once that key is deleted in my.homey.app, it pairs again.
function isRevokedKey(error) {
  return servedByHomey && error.status === 401;
}

// Behind the Docker proxy a 401 means this browser's session ran out: sign in again.
function signInAgain(error) {
  if (state.config?.proxy !== true || error?.status !== 401) return false;
  location.assign('/login');
  return true;
}

function pairAgain() {
  writeStoredConfig({});
  state.config = { ...state.config, token: undefined };
  setStatus('offline', 'Not connected');
  openSetup('Homey no longer accepts the key this browser had. Pair it again.');
}

async function boot() {
  state.config = await loadConfig();
  // A language set on the server (DASHBOARD_LANGUAGE) applies straight away; otherwise the Homey's, once known.
  if (state.config?.language) startDomTranslation();
  if (!state.config.homeyUrl || !state.config.token) {
    setStatus('offline', 'Not connected');
    openSetup();
    return;
  }

  try {
    state.client = createClient(state.config);
  } catch (error) {
    openSetup(`Invalid Homey address: ${error.message}`);
    return;
  }

  try {
    // Homey serves the socket.io client matching its own server version.
    await loadScript(`${state.client.base}/socket.io/socket.io.js`);
    const onReconnect = () => {
      // Homey may have restarted with an updated app while the connection was down.
      checkForUpdate('reconnected');
      registerScreen();
      fetchHighlight();
      Promise.all([loadWidgetModes(), loadWidgetLayout(), loadFloorplans(), loadDashboardIcons(), loadColumnsFree()]).then(refreshAll).catch((error) => {
        if (isRevokedKey(error)) pairAgain();
        else console.error(error);
      });
    };
    // Once pairAgain() dropped the key, the old connection's handshake errors are only noise.
    const onStatus = (name, text) => {
      if (state.config.token) setStatus(name, text);
    };
    state.realtime = createRealtime(state.client, { onStatus, onReconnect });
    watchHomey();
    watchUpdates();
    watchScreen();
    watchHighlight();
  } catch (error) {
    setStatus('error', 'No live updates');
    console.error(error);
  }

  try {
    const [system] = await Promise.all([
      state.client.api('GET', '/api/manager/system/').catch(() => ({})),
      loadKeyScopes(),
      loadWidgetModes(),
      loadWidgetLayout(),
      loadFloorplans(),
      loadDashboardIcons(),
      loadColumnsFree(),
      loadCarDashboards(),
    ]);
    state.system = system;
    startDomTranslation();
    setEditingLabel();
    await refreshAll();
    settleKioskHome();
    $('edit-button').hidden = false;
  } catch (error) {
    if (signInAgain(error)) return;
    if (isRevokedKey(error)) return pairAgain();
    setStatus('error', 'Not connected');
    openSetup(`Could not reach Homey: ${error.message}`);
  }
}

initKiosk({ onHold: openUnlock, onIdle: kioskIdle });
initTheme();
initNav();
setEditingLabel();
initFit();
initEditMode();
boot();
