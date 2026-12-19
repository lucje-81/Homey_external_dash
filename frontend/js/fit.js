// Fit to width: instead of scrolling sideways, the board shrinks until all columns fit the window. Columns keep their
// full-size layout and are zoomed as a whole, so widgets look the same, only smaller. Never zooms in.
// Turned on per browser in Settings, or for one address with ?fit.

import { $ } from './dom.js';
import { STORAGE_KEY, params } from './state.js';

const FIT_KEY = `${STORAGE_KEY}:fit`;

let fit = false;

function readStored() {
  try {
    return localStorage.getItem(FIT_KEY) === 'true';
  } catch {
    return false;
  }
}

function store() {
  try {
    if (fit) localStorage.setItem(FIT_KEY, 'true');
    else localStorage.removeItem(FIT_KEY);
  } catch {
    // Storage can be unavailable (private mode); fitting then lasts for this visit.
  }
}

// Apple's WebKit (Safari, and every browser on an iPad or iPhone) applies CSS zoom to a widget's frame and again to
// what is in it: app widgets came out too small with a white space under them. There the board is scaled with a
// transform instead, made wider by as much as it shrinks, its height given back with a negative margin.
const appleWebKit = (() => {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios || (/AppleWebKit/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/.test(ua));
})();
let scaled = 1;
let heightWatch = null;

const giveBackHeight = () => {
  const board = $('board');
  board.style.marginBottom = scaled < 1 ? `${-(board.offsetHeight * (1 - scaled)).toFixed(1)}px` : '';
};

// The board's CSS zoom, which a widget shown on top (highlight.js) inherits; a transform it doesn't (the top layer)
export const boardZoom = () => (appleWebKit ? 1 : scaled);

// Call after the board's columns change. Measures the board at full size, then zooms it to the window's width.
export function fitBoard() {
  const board = $('board');
  board.style.zoom = '';
  board.style.transform = '';
  board.style.width = '';
  board.style.marginBottom = '';
  document.documentElement.classList.remove('fit-scaled');
  scaled = 1;
  if (!fit || document.documentElement.classList.contains('floorplan')) return;
  const scale = Math.min(1, board.clientWidth / board.scrollWidth);
  if (scale >= 1) return;
  scaled = scale;
  if (!appleWebKit) {
    board.style.zoom = String(scale);
    return;
  }
  document.documentElement.classList.add('fit-scaled');
  board.style.width = `${(board.clientWidth / scale).toFixed(1)}px`;
  board.style.transform = `scale(${scale})`;
  giveBackHeight();
  if (!heightWatch && window.ResizeObserver) {
    heightWatch = new ResizeObserver(() => giveBackHeight());
    heightWatch.observe(board);
  }
}

export function isFit() {
  return fit;
}

export function setFit(on) {
  fit = on;
  store();
  document.documentElement.classList.toggle('fit', fit);
  fitBoard();
}

export function initFit() {
  fit = readStored() || params.has('fit');
  document.documentElement.classList.toggle('fit', fit);
  addEventListener('resize', fitBoard);
}
