// Messages from Homey flows (the Compact Widgets card "Show a message on the web dashboard", or /flow/message): a
// card on top of the dashboard, coloured by kind, with an optional sound. Gone after its seconds (0: until tapped),
// or with a tap. A newer one comes on top; at most three at once.

import { el } from './dom.js';
import { t } from './i18n.js';

const ICONS = {
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17v.4"/></svg>',
  alarm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0-6 6v4.5L4.5 16.5h15L18 13.5V9a6 6 0 0 0-6-6z"/><path d="M10 19.5a2 2 0 0 0 4 0"/></svg>',
};

let audio = null;
// A short chime (an alarm repeats it); browsers only allow sound once the page was touched
function chime(kind) {
  try {
    audio = audio ?? new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    const notes = kind === 'alarm' ? [880, 660, 880, 660] : kind === 'warning' ? [740, 554] : [660, 880];
    notes.forEach((frequency, i) => {
      const start = audio.currentTime + i * 0.18;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
      osc.connect(gain).connect(audio.destination);
      osc.start(start);
      osc.stop(start + 0.17);
    });
  } catch {
    // no sound in this browser
  }
}
// unlocked by the first touch, so a later message may sound
addEventListener('pointerdown', () => {
  try {
    audio = audio ?? new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch {
    // no sound in this browser
  }
}, { once: true, capture: true });

function stack() {
  let host = document.getElementById('messages');
  if (!host) {
    host = el('div', 'messages');
    host.id = 'messages';
    host.setAttribute('aria-live', 'assertive');
    document.body.append(host);
  }
  return host;
}

export function showMessage(message) {
  const host = stack();
  const kind = ICONS[message.kind] ? message.kind : 'info';
  const card = el('button', `message is-${kind}`);
  card.type = 'button';
  card.setAttribute('aria-label', `${message.text}. ${t('Tap to close')}`);
  const icon = el('span', 'message-icon');
  icon.innerHTML = ICONS[kind];
  const text = el('span', 'message-text', message.text);
  const hint = el('span', 'message-hint', t('Tap to close'));
  card.append(icon, text, hint);
  // the time left, as a bar along the bottom
  if (message.seconds > 0) {
    const bar = el('i', 'message-time');
    bar.style.animationDuration = `${message.seconds}s`;
    card.append(bar);
  }
  let timer = null;
  const close = () => {
    clearTimeout(timer);
    card.classList.add('is-gone');
    setTimeout(() => card.remove(), 250);
  };
  card.addEventListener('click', close);
  if (message.seconds > 0) timer = setTimeout(close, message.seconds * 1000);
  host.prepend(card);
  while (host.children.length > 3) host.lastElementChild.remove();
  if (message.sound) chime(kind);
}
