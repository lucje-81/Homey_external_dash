// A symbol per dashboard and the row of symbols at the top.
//
// Each dashboard can carry a symbol (an emoji such as 🏠 or 💡), chosen when it is made or renamed. With the Docker
// proxy (config.json `proxy: true`) the proxy keeps them, so every browser shows the same; otherwise this browser does.
// Settings → Dashboards at the top picks, per browser, the name with its menu (the default) or a row of symbols: one
// per dashboard, tap to switch, and symbols for editing and Settings. ?nav=icons or ?nav=name for one address.

import { subscribe } from './realtime.js';
import { STORAGE_KEY, params, state } from './state.js';
import { DRAWN_SYMBOLS } from './drawn-icons.js';

const ICONS_KEY = `${STORAGE_KEY}:dashboard-icons`;
const NAV_KEY = `${STORAGE_KEY}:nav`;
const ORDER_KEY = `${STORAGE_KEY}:dashboard-order`;
const LOCAL_URI = 'homey:local:webdashboard';

// Offered in the picker; any other emoji can be typed or pasted
export const SUGGESTED_ICONS = ['🏠', '🛋️', '🛏️', '🍳', '🚿', '💡', '🌡️', '🔥', '❄️', '⚡', '☀️', '🔋', '🚗', '🔌', '🔒', '📷',
  '🚪', '🌿', '🌳', '🏊', '🎵', '📺', '🧺', '🧹', '🐾', '👶', '🏢', '🛠️', '📊', '⭐', '🎄', '🏚️',
  // drawn here (no emoji exists for these): washing machine, dryer, dishwasher, vacuum, solar panel
  ...DRAWN_SYMBOLS];

let icons = {};
let order = [];
let onChange = () => {};
let nav = 'name';

const proxied = () => state.config?.proxy === true;

function readLocal() {
  try {
    return JSON.parse(localStorage.getItem(ICONS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function apply(next) {
  icons = next ?? {};
  onChange();
}

export function dashboardIcon(id) {
  return icons[id] || '';
}

export async function loadDashboardIcons() {
  if (!proxied()) {
    icons = readLocal();
    try {
      order = JSON.parse(localStorage.getItem(ORDER_KEY) || '[]') || [];
    } catch {
      order = [];
    }
    return;
  }
  const [loadedIcons, loadedOrder] = await Promise.all([
    state.client.api('GET', '/local/dashboard-icons').catch(() => null),
    state.client.api('GET', '/local/dashboard-order').catch(() => null),
  ]);
  icons = loadedIcons ?? icons;
  order = Array.isArray(loadedOrder) ? loadedOrder : order;
}

export function watchDashboardIcons(handler) {
  onChange = handler;
  if (!proxied()) return;
  subscribe(LOCAL_URI, 'dashboard-icons', apply);
  subscribe(LOCAL_URI, 'dashboard-order', (next) => {
    order = Array.isArray(next) ? next : [];
    onChange();
  });
}

// ----- The order of the dashboards: as dragged in the row of symbols, the rest after them by name -----

export function sortDashboards(dashboards) {
  const rank = (id) => {
    const i = order.indexOf(id);
    return i < 0 ? Infinity : i;
  };
  return [...dashboards].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
}

export async function saveDashboardOrder(ids) {
  order = ids.slice();
  onChange();
  if (!proxied()) {
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    } catch {
      // Storage can be unavailable; the order then lasts for this visit.
    }
    return;
  }
  order = (await state.client.api('PUT', '/local/dashboard-order', { order })) ?? order;
}

export async function saveDashboardIcon(id, icon) {
  const clean = String(icon || '').trim();
  if (!proxied()) {
    const next = { ...icons };
    if (clean) next[id] = clean;
    else delete next[id];
    try {
      localStorage.setItem(ICONS_KEY, JSON.stringify(next));
    } catch {
      // Storage can be unavailable (private mode); the symbol then lasts for this visit.
    }
    return apply(next);
  }
  if ((icons[id] || '') === clean) return undefined;
  return apply(await state.client.api('PUT', `/local/dashboard-icons/${encodeURIComponent(id)}`, { icon: clean }));
}

// ----- Name with menu, or a row of symbols -----

export function getNav() {
  return nav;
}

function applyNav() {
  document.documentElement.classList.toggle('nav-icons', nav === 'icons');
}

export function setNav(value) {
  nav = value === 'icons' ? 'icons' : 'name';
  try {
    if (nav === 'name') localStorage.removeItem(NAV_KEY);
    else localStorage.setItem(NAV_KEY, nav);
  } catch {
    // Storage can be unavailable; the choice then lasts for this visit.
  }
  applyNav();
}

export function initNav() {
  const asked = params.get('nav');
  let stored = null;
  try {
    stored = localStorage.getItem(NAV_KEY);
  } catch {
    // Ignore unavailable storage.
  }
  nav = asked === 'icons' || asked === 'name' ? asked : stored === 'icons' ? 'icons' : 'name';
  applyNav();
}
