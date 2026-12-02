// Dragging widgets in edit mode, as in the Homey app: press and hold a widget (or, with a mouse, press and move it),
// drag it to another place in any column and let go. A line shows where it will land. The move is saved like the
// menu's moves (edit-mode.js → dashboard-save.js) and shows straight away.
//
// Touch: holding still for HOLD ms picks the widget up; moving before that scrolls the page as usual. While dragging,
// the page scrolls by itself near the edges of the screen (and the board sideways near its sides).

import { locateWidget } from './dashboard-save.js';
import { el } from './dom.js';

const HOLD = 380; // ms to hold a widget still before it is picked up (touch)
const SLOP = 8; // px a finger may wander while holding
const MOUSE_START = 6; // px a mouse must move with the button down to start dragging
const EDGE = 60; // px from an edge where the page scrolls by itself
const SPEED = 14; // px per frame at the very edge

let drag = null; // the drag in progress

// After a drag, the click that ends it must not open the widget's menu.
let suppressClick = false;

export function dragJustEnded() {
  const was = suppressClick;
  suppressClick = false;
  return was;
}

function board() {
  return document.getElementById('board');
}

function columns() {
  return [...board().querySelectorAll(':scope > .column')];
}

// Where the widget would land: the column under the pointer (or the nearest one) and the widget before which it goes.
function dropTarget(x, y) {
  const all = columns();
  if (all.length === 0) return null;
  let column = all.find((node) => {
    const box = node.getBoundingClientRect();
    return x >= box.left && x <= box.right;
  });
  if (column == null) {
    column = all.reduce((best, node) => {
      const box = node.getBoundingClientRect();
      const distance = Math.min(Math.abs(x - box.left), Math.abs(x - box.right));
      return distance < best.distance ? { node, distance } : best;
    }, { node: all[0], distance: Infinity }).node;
  }
  const sections = [...column.querySelectorAll(':scope > section.widget')].filter((node) => node !== drag.section);
  const before = sections.find((node) => {
    const box = node.getBoundingClientRect();
    return y < box.top + box.height / 2;
  }) ?? null;
  return { column, columnIndex: all.indexOf(column), before, index: before ? sections.indexOf(before) : sections.length };
}

function placeMarker(target) {
  if (target == null) return;
  const { column, before } = target;
  // At the end of a column: before its "Add Widget" footer, which is kept last by CSS order.
  const anchor = before ?? column.querySelector(':scope > .column-edit');
  if (drag.marker.parentNode === column && drag.marker.nextSibling === anchor) return;
  column.insertBefore(drag.marker, anchor);
}

function moveGhost(x, y) {
  drag.ghost.style.transform = `translate(${x - drag.offsetX}px, ${y - drag.offsetY}px)`;
}

// Scrolling near the edges, while the pointer stays there.
function autoScroll() {
  if (drag == null || !drag.started) return;
  const { x, y } = drag.pointer;
  const step = (distance) => Math.round(SPEED * Math.max(0, 1 - distance / EDGE));
  let dy = 0;
  if (y < EDGE) dy = -step(y);
  else if (y > innerHeight - EDGE) dy = step(innerHeight - y);
  if (dy) scrollBy(0, dy);
  const node = board();
  const box = node.getBoundingClientRect();
  let dx = 0;
  if (x < box.left + EDGE) dx = -step(x - box.left);
  else if (x > box.right - EDGE) dx = step(box.right - x);
  if (dx) node.scrollLeft += dx;
  if (dx || dy) {
    drag.target = dropTarget(x, y);
    placeMarker(drag.target);
  }
  drag.frame = requestAnimationFrame(autoScroll);
}

function start() {
  const { section } = drag;
  const box = section.getBoundingClientRect();
  drag.started = true;
  drag.offsetX = drag.pointer.x - box.left;
  drag.offsetY = drag.pointer.y - box.top;
  // A light copy of the widget's outline follows the pointer (not the widget itself: frames would reload).
  drag.ghost = el('div', 'drag-ghost');
  drag.ghost.style.width = `${box.width}px`;
  drag.ghost.style.height = `${Math.min(box.height, 220)}px`;
  drag.ghost.append(el('span', 'drag-ghost-title', drag.widget.name ?? ''));
  document.body.append(drag.ghost);
  drag.marker = el('div', 'drop-marker');
  section.classList.add('is-dragging');
  document.documentElement.classList.add('is-dragging-widget');
  navigator.vibrate?.(15);
  moveGhost(drag.pointer.x, drag.pointer.y);
  drag.target = dropTarget(drag.pointer.x, drag.pointer.y);
  placeMarker(drag.target);
  drag.frame = requestAnimationFrame(autoScroll);
}

function finish(commit) {
  const current = drag;
  drag = null;
  clearTimeout(current.timer);
  removeEventListener('pointermove', onMove);
  removeEventListener('pointerup', onUp);
  removeEventListener('pointercancel', onCancel);
  removeEventListener('keydown', onKey);
  if (!current.started) return;
  suppressClick = true;
  setTimeout(() => {
    suppressClick = false;
  }, 400);
  cancelAnimationFrame(current.frame);
  current.ghost.remove();
  current.marker.remove();
  current.section.classList.remove('is-dragging');
  document.documentElement.classList.remove('is-dragging-widget');
  const target = current.target;
  if (!commit || target == null) return;
  const { dashboardId, widgetId } = current.widget;
  current.save(dashboardId, (all) => {
    const from = locateWidget(all, widgetId);
    const into = all[target.columnIndex];
    if (into == null) return;
    // target.index counts the column's widgets without the dragged one, which is what is left after taking it out.
    all[from.column].widgets.splice(from.index, 1);
    into.widgets.splice(Math.min(target.index, into.widgets.length), 0, from.widget);
  }, { unchanged: (all) => {
    const from = locateWidget(all, widgetId);
    return from.column === target.columnIndex && from.index === target.index;
  } });
}

function onMove(event) {
  if (drag == null || event.pointerId !== drag.pointerId) return;
  const moved = Math.hypot(event.clientX - drag.down.x, event.clientY - drag.down.y);
  drag.pointer = { x: event.clientX, y: event.clientY };
  if (!drag.started) {
    if (drag.mouse && moved > MOUSE_START) start();
    // A finger that moves before the hold is up is scrolling, not dragging.
    else if (!drag.mouse && moved > SLOP) finish(false);
    return;
  }
  event.preventDefault();
  follow(event.clientX, event.clientY);
}

function follow(x, y) {
  drag.pointer = { x, y };
  moveGhost(x, y);
  drag.target = dropTarget(x, y);
  placeMarker(drag.target);
}

function onUp(event) {
  if (drag == null || event.pointerId !== drag.pointerId) return;
  finish(true);
}

function onCancel(event) {
  if (drag == null || event.pointerId !== drag.pointerId) return;
  // A widget held by a finger stays picked up: the touch events take over (onTouchMove).
  if (drag.started && !drag.mouse) {
    drag.pointerLost = true;
    return;
  }
  finish(false);
}

// Once a widget is picked up, the finger moves it instead of scrolling the page. Browsers decide whether a touch may
// scroll when it starts, from the listeners there are at that moment, so these are there from the start (not added
// when a widget is pressed) and not passive. Until a widget is picked up they let everything through.
function onTouchMove(event) {
  if (!drag?.started) return;
  if (event.cancelable) event.preventDefault();
  // Some browsers stop sending pointer events once they have decided about scrolling; follow the finger anyway.
  if (drag.pointerLost && event.touches[0]) follow(event.touches[0].clientX, event.touches[0].clientY);
}
addEventListener('touchend', () => {
  if (drag?.started && drag.pointerLost) finish(true);
});
addEventListener('touchcancel', () => {
  if (drag?.pointerLost) finish(false);
});
addEventListener('touchmove', onTouchMove, { passive: false });

function onKey(event) {
  if (event.key === 'Escape') finish(false);
}

// layer: the widget's edit layer (edit-mode.js); section: the widget; widget: { dashboardId, widgetId, name };
// save(dashboardId, mutate, { unchanged }): saves a move.
export function enableDrag(layer, section, widget, save) {
  layer.addEventListener('pointerdown', (event) => {
    if (drag != null || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (event.target.closest('.widget-edit-more')) return; // the ••• button only opens the menu
    drag = {
      layer, section, widget, save,
      pointerId: event.pointerId,
      mouse: event.pointerType === 'mouse',
      down: { x: event.clientX, y: event.clientY },
      pointer: { x: event.clientX, y: event.clientY },
      started: false,
    };
    if (!drag.mouse) drag.timer = setTimeout(() => drag && !drag.started && start(), HOLD);
    addEventListener('pointermove', onMove, { passive: false });
    addEventListener('pointerup', onUp);
    addEventListener('pointercancel', onCancel);
    addEventListener('keydown', onKey);
  });
  // No long-press menu or text selection on the widget while holding it.
  layer.addEventListener('contextmenu', (event) => {
    if (drag != null || event.pointerType !== 'mouse') event.preventDefault();
  });
}
