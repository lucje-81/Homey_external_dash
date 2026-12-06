// Dragging the symbols at the top into another order (dashboard-icons.js). With a mouse the drag starts after a few
// pixels of movement; on touch after holding a symbol for a moment, so a tap still switches and a swipe still scrolls
// the row. The others make way while it moves; on release the new order is handed to onDrop. Not in kiosk mode, where
// holding the lit symbol unlocks Settings.

const HOLD = 380;
const MOUSE_START = 6;
const TOUCH_SLOP = 8;

export function enableIconDrag(row, { onDrop, enabled }) {
  let pending = null; // { button, x, y, timer, touch }
  let drag = null; // { button }
  let suppressClickUntil = 0;

  const items = () => [...row.querySelectorAll('.dash-icon[data-id]')];

  function start(button) {
    drag = { button };
    button.classList.add('is-dragging');
    row.classList.add('is-sorting');
    navigator.vibrate?.(10);
  }

  // The dragged symbol goes before the first one whose middle lies right of the pointer
  function move(x) {
    const others = items().filter((b) => b !== drag.button);
    const before = others.find((b) => {
      const r = b.getBoundingClientRect();
      return x < r.left + r.width / 2;
    });
    if (before) {
      if (drag.button.nextElementSibling !== before) row.insertBefore(drag.button, before);
    } else {
      const last = others[others.length - 1];
      if (last && last.nextElementSibling !== drag.button) last.after(drag.button);
    }
    // keep the row scrolled so the dragged symbol stays in view
    const r = row.getBoundingClientRect();
    if (x < r.left + 24) row.scrollLeft -= 12;
    else if (x > r.right - 24) row.scrollLeft += 12;
  }

  function finish(cancelled) {
    clearTimeout(pending?.timer);
    pending = null;
    if (!drag) return;
    drag.button.classList.remove('is-dragging');
    row.classList.remove('is-sorting');
    drag = null;
    suppressClickUntil = Date.now() + 400;
    if (!cancelled) onDrop(items().map((b) => b.dataset.id));
  }

  // ----- mouse (and pen) -----
  row.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' || event.button !== 0 || !enabled()) return;
    const button = event.target.closest('.dash-icon[data-id]');
    if (!button) return;
    pending = { button, x: event.clientX, y: event.clientY, touch: false };
  });
  addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    if (pending && !drag && Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > MOUSE_START) start(pending.button);
    if (drag) move(event.clientX);
  });
  addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'touch') finish(false);
  });

  // ----- touch: hold, then drag; the page must not scroll meanwhile -----
  row.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1 || !enabled()) return;
    const button = event.target.closest('.dash-icon[data-id]');
    if (!button) return;
    const t = event.touches[0];
    pending = { button, x: t.clientX, y: t.clientY, touch: true, timer: setTimeout(() => start(button), HOLD) };
  }, { passive: true });
  // registered for good and not passive, so a drag can stop the row and the page from scrolling
  addEventListener('touchmove', (event) => {
    const t = event.touches[0];
    if (!t) return;
    if (drag) {
      event.preventDefault();
      move(t.clientX);
    } else if (pending && Math.hypot(t.clientX - pending.x, t.clientY - pending.y) > TOUCH_SLOP) {
      clearTimeout(pending.timer);
      pending = null;
    }
  }, { passive: false });
  addEventListener('touchend', () => finish(false));
  addEventListener('touchcancel', () => finish(true));
  // a long press would open the context menu on Android
  row.addEventListener('contextmenu', (event) => {
    if (drag || pending) event.preventDefault();
  });

  // the click that ends a drag must not switch dashboards
  row.addEventListener('click', (event) => {
    if (Date.now() < suppressClickUntil) {
      event.stopPropagation();
      event.preventDefault();
    }
  }, true);
}
