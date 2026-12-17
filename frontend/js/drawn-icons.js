// Symbols that have no emoji (a washing machine, a dryer …), drawn here in the colourful emoji style. A dashboard's
// symbol is then "@" and the drawing's name, e.g. "@washer"; everywhere a symbol is shown, iconNode() gives the
// drawing for such a name and the emoji itself for any other.

const BODY = '<rect x="5" y="3" width="22" height="26" rx="3.5" fill="#eef0f4" stroke="#b9bfca" stroke-width="1"/>'
  + '<path d="M5 9.5h22" stroke="#c9ced7" stroke-width="1"/><rect x="7.5" y="5.3" width="7" height="2.4" rx="1.2" fill="#9aa3b2"/>';

export const DRAWN_ICONS = {
  // washing machine: water and laundry behind the round door
  washer: BODY + '<circle cx="23" cy="6.5" r="1.5" fill="#4aa3ff"/>'
    + '<circle cx="16" cy="19" r="7.2" fill="#5b6576"/><circle cx="16" cy="19" r="5.6" fill="#bfe3ff"/>'
    + '<path d="M10.5 20c1.8-1.4 3.6-1.4 5.5 0s3.7 1.4 5.5 0v1.2a5.6 5.6 0 0 1-11 0z" fill="#2f8fdd"/>'
    + '<circle cx="14" cy="17" r="1.3" fill="#fff" fill-opacity=".85"/><circle cx="17.6" cy="15.8" r=".8" fill="#fff" fill-opacity=".85"/>',
  // dryer: warm air behind the door
  dryer: BODY + '<circle cx="23" cy="6.5" r="1.5" fill="#ff8a3d"/>'
    + '<circle cx="16" cy="19" r="7.2" fill="#5b6576"/><circle cx="16" cy="19" r="5.6" fill="#ffe2c6"/>'
    + '<path d="M13 22.5c-1-1.2 1-2.3 0-3.6s1-2.4 0-3.6M16 22.5c-1-1.2 1-2.3 0-3.6s1-2.4 0-3.6M19 22.5c-1-1.2 1-2.3 0-3.6s1-2.4 0-3.6" fill="none" stroke="#f0643c" stroke-width="1.3" stroke-linecap="round"/>',
  // dishwasher: the door open a little, plates in the rack
  dishwasher: '<rect x="5" y="3" width="22" height="26" rx="3.5" fill="#eef0f4" stroke="#b9bfca" stroke-width="1"/>'
    + '<rect x="5" y="3" width="22" height="5.5" rx="3" fill="#5b6576"/><circle cx="23" cy="5.8" r="1.2" fill="#3ecf8e"/><rect x="8" y="5" width="8" height="1.6" rx=".8" fill="#9aa3b2"/>'
    + '<rect x="8" y="11" width="16" height="15" rx="2" fill="#d7ecff"/>'
    + '<circle cx="12" cy="18" r="3.4" fill="#fff" stroke="#9aa3b2" stroke-width=".8"/><circle cx="12" cy="18" r="1.6" fill="none" stroke="#c9ced7" stroke-width=".7"/>'
    + '<circle cx="20" cy="18" r="3.4" fill="#fff" stroke="#9aa3b2" stroke-width=".8"/><circle cx="20" cy="18" r="1.6" fill="none" stroke="#c9ced7" stroke-width=".7"/>'
    + '<path d="M8.5 23.5h15" stroke="#7d8796" stroke-width="1.2" stroke-linecap="round"/><circle cx="17" cy="13" r=".9" fill="#7fc4ff"/><circle cx="14" cy="12.6" r=".6" fill="#7fc4ff"/>',
  // stick vacuum
  vacuum: '<path d="M19.5 3.5l-6.3 20" stroke="#9aa3b2" stroke-width="2.4" stroke-linecap="round"/>'
    + '<rect x="17" y="2" width="6" height="4" rx="2" transform="rotate(18 20 4)" fill="#5b6576"/>'
    + '<rect x="16.5" y="9" width="6.5" height="9" rx="3" transform="rotate(18 19.7 13.5)" fill="#7b5cff"/>'
    + '<rect x="17.4" y="11" width="2.6" height="5" rx="1.3" transform="rotate(18 18.7 13.5)" fill="#cfc4ff"/>'
    + '<path d="M6.5 27.5h12.5a2 2 0 0 0 0-4H9.5c-1.7 0-3 1.3-3 3z" fill="#5b6576"/><path d="M8 27.6h10.5" stroke="#7b5cff" stroke-width="1" stroke-linecap="round"/>',
  // solar panel: a tilted blue panel with its cells, the sun behind it
  solar: '<circle cx="23" cy="8" r="4.6" fill="#ffc83d"/>'
    + '<path d="M23 1.2v1.6M23 13.2v1.6M16.2 8h1.6M28.2 8h1.6M18.2 3.2l1.1 1.1M26.7 11.7l1.1 1.1M27.8 3.2l-1.1 1.1" stroke="#ffb020" stroke-width="1.3" stroke-linecap="round"/>'
    + '<path d="M15.5 25.5v4M10.5 29.5h10" stroke="#7d8796" stroke-width="1.8" stroke-linecap="round"/>'
    + '<path d="M7 12h17l4 13.5H3z" fill="#1f4f9a" stroke="#c9d6ea" stroke-width="1" stroke-linejoin="round"/>'
    + '<path d="M5.3 16.5h20M4.1 21h22.6M12.7 12l-1.6 13.5M18.3 12l1.6 13.5" stroke="#8fb4ea" stroke-width=".9"/>'
    + '<path d="M8 13.2h4" stroke="#fff" stroke-opacity=".5" stroke-width="1" stroke-linecap="round"/>',
};

const NAMES = Object.keys(DRAWN_ICONS);
export const DRAWN_SYMBOLS = NAMES.map((name) => `@${name}`);

export function isDrawn(icon) {
  return typeof icon === 'string' && icon.startsWith('@') && NAMES.includes(icon.slice(1));
}

// The symbol as something to put in a button: the drawing, or the emoji as text
export function iconNode(icon) {
  if (!isDrawn(icon)) return document.createTextNode(icon || '');
  const span = document.createElement('span');
  span.className = 'drawn-icon';
  span.innerHTML = `<svg viewBox="0 0 32 32" aria-hidden="true">${DRAWN_ICONS[icon.slice(1)]}</svg>`;
  return span;
}

// As plain text (a list of names): an emoji stays, a drawing has none
export function iconText(icon) {
  return isDrawn(icon) ? '' : icon || '';
}
