// Columns that end together: when columns are nearly as long as the longest, their bottoms line up. The last widget of
// a column grows when it is an app widget (so the room between widgets stays the same everywhere); otherwise, in a
// column with two or more widgets, the difference goes between the widgets (the first stays at the top, the last moves
// down to the common bottom); a column with one widget lets that one grow, when it is an app widget (an iframe that reports its
// own height; its own background runs on, and Compact Widgets spread the room between their cards). A column can be set to keep its own height (in
// edit mode, ⇕ under the column; kept per dashboard, by the proxy when there is one). Which ones: from the longest down, until a clear
// jump (more than JUMP of the longest between one column and the next shorter one) or MAX short of the longest; a
// column after that stays as it is. The widget that grows is the lowest app widget of the column (an iframe that
// reports its own height); a column without one stays as it is too. Not in edit mode. Settings → Columns end together
// turns it off for this browser.

import { subscribe } from './realtime.js';
import { STORAGE_KEY, state } from './state.js';

const KEY = `${STORAGE_KEY}:align-columns`;
const JUMP = 0.08;
const MAX = 0.25;

let enabled = true;
let scheduled = false;
const observed = new WeakSet();
let observer = null;
let free = {}; // { dashboardId: [column indexes that keep their own height] }
const FREE_KEY = `${STORAGE_KEY}:columns-free`;
const LOCAL_URI = 'homey:local:webdashboard';
const proxied = () => state.config?.proxy === true;

try {
  enabled = localStorage.getItem(KEY) !== 'off';
} catch {
  // Ignore unavailable storage.
}

export function isAlignColumns() {
  return enabled;
}

export function setAlignColumns(on) {
  enabled = on;
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
  } catch {
    // Ignore unavailable storage.
  }
  alignColumns();
}

export function isColumnFree(dashboardId, index) {
  return (free[dashboardId] ?? []).includes(index);
}

export async function loadColumnsFree() {
  if (!proxied()) {
    try {
      free = JSON.parse(localStorage.getItem(FREE_KEY) || '{}') || {};
    } catch {
      free = {};
    }
    return;
  }
  free = (await state.client.api('GET', '/local/columns-free').catch(() => null)) ?? free;
}

export function watchColumnsFree(onChange) {
  if (!proxied()) return;
  subscribe(LOCAL_URI, 'columns-free', (next) => {
    free = next ?? {};
    alignColumns();
    onChange?.();
  });
}

export async function setColumnFree(dashboardId, index, on) {
  const list = new Set(free[dashboardId] ?? []);
  if (on) list.add(index);
  else list.delete(index);
  free = { ...free, [dashboardId]: [...list].sort((a, b) => a - b) };
  alignColumns();
  if (!proxied()) {
    try {
      localStorage.setItem(FREE_KEY, JSON.stringify(free));
    } catch {
      // Ignore unavailable storage.
    }
    return;
  }
  free = (await state.client.api('PUT', `/local/columns-free/${encodeURIComponent(dashboardId)}`, { free: free[dashboardId] })) ?? free;
}

// The height an app widget asked for (crossframe-host.js); what the alignment adds comes on top
export function baseHeight(frame) {
  return Number(frame.dataset.baseHeight) || 0;
}

export function alignColumns() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    run();
  });
}

function absorber(column) {
  const frames = [...column.querySelectorAll('.widget:not(.is-transparent) .widget-frame')]
    .filter((frame) => baseHeight(frame) > 0 && !frame.style.aspectRatio);
  return frames[frames.length - 1] ?? null;
}

function run() {
  const board = document.getElementById('board');
  if (!board) return;
  const columns = [...board.querySelectorAll(':scope > .column')];
  // what was added before goes first, so each column is measured as its widgets make it
  for (const frame of board.querySelectorAll('.widget-frame[data-align-extra]')) {
    frame.style.height = `${baseHeight(frame)}px`;
    delete frame.dataset.alignExtra;
  }
  for (const column of columns) {
    column.style.minHeight = '';
    column.style.justifyContent = '';
  }
  watch(columns);
  if (!enabled || columns.length < 2 || document.documentElement.classList.contains('editing')) return;
  // columns set to keep their own height take no part: not measured, not stretched
  const dashboardId = state.dashboardId;
  const heights = columns.map((column, i) => (isColumnFree(dashboardId, i) ? -1 : column.offsetHeight));
  if (heights.filter((h) => h >= 0).length < 2) return;
  const tallest = Math.max(...heights);
  // the group that ends together: longest first, down to the first clear jump
  const sorted = heights.filter((h) => h >= 0).sort((a, b) => b - a);
  let floor = tallest;
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i - 1] - sorted[i] > tallest * JUMP || tallest - sorted[i] > tallest * MAX) break;
    floor = sorted[i];
  }
  columns.forEach((column, i) => {
    const gap = tallest - heights[i];
    if (heights[i] < 0 || gap < 1 || heights[i] < floor) return;
    // the last widget an app widget (an iframe that fills what it gets; Compact Widgets stretch their cards): it grows,
    // so the room between the widgets stays the same in every column; else the room goes between the widgets
    const widgets = [...column.querySelectorAll(':scope > .widget')].filter((w) => w.offsetHeight > 0);
    const last = absorber(column);
    if (widgets.length >= 2 && !(last && widgets[widgets.length - 1].contains(last))) {
      column.style.minHeight = `${tallest}px`;
      column.style.justifyContent = 'space-between';
      return;
    }
    const frame = last;
    if (!frame) return;
    frame.style.height = `${baseHeight(frame) + gap}px`;
    frame.dataset.alignExtra = String(gap);
  });
}

// A widget that grows or shrinks by itself (a card that opens, an image that loads) aligns them again
function watch(columns) {
  if (!window.ResizeObserver) return;
  observer ??= new ResizeObserver(() => alignColumns());
  for (const column of columns) {
    if (observed.has(column)) continue;
    observed.add(column);
    observer.observe(column);
  }
}

addEventListener('resize', () => alignColumns());
