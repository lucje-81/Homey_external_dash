// Columns that end together: when columns are nearly as long as the longest, an app widget in each grows by the
// difference (its own background runs on), so their bottoms line up. Which ones: from the longest down, until a clear
// jump (more than JUMP of the longest between one column and the next shorter one) or MAX short of the longest; a
// column after that stays as it is. The widget that grows is the lowest app widget of the column (an iframe that
// reports its own height); a column without one stays as it is too. Not in edit mode. Settings → Columns end together
// turns it off for this browser.

import { STORAGE_KEY } from './state.js';

const KEY = `${STORAGE_KEY}:align-columns`;
const JUMP = 0.08;
const MAX = 0.25;

let enabled = true;
let scheduled = false;
const observed = new WeakSet();
let observer = null;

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
  watch(columns);
  if (!enabled || columns.length < 2 || document.documentElement.classList.contains('editing')) return;
  const heights = columns.map((column) => column.offsetHeight);
  const tallest = Math.max(...heights);
  // the group that ends together: longest first, down to the first clear jump
  const sorted = [...heights].sort((a, b) => b - a);
  let floor = tallest;
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i - 1] - sorted[i] > tallest * JUMP || tallest - sorted[i] > tallest * MAX) break;
    floor = sorted[i];
  }
  columns.forEach((column, i) => {
    const gap = tallest - heights[i];
    if (gap < 1 || heights[i] < floor) return;
    const frame = absorber(column);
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
