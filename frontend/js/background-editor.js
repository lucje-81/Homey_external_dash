// Backgrounds of dashboards and widgets (only with the Docker proxy, kept in widget-layout.js): a picture dropped on,
// chosen or given by its web address, how visible it is, how blurred and (dashboards) how it fills the screen.
// backgroundEditor() fills a settings section and changes `layout` (bg, bgOpacity, bgBlur, bgFit) in place.

import { el, toast } from './dom.js';
import { t } from './i18n.js';
import { state } from './state.js';

export const BACKGROUND_DEFAULTS = { bg: '', bgOpacity: 40, bgBlur: 0, bgFit: 'cover' };
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// where the picture is served: an uploaded one by the proxy, else its own address
export const backgroundUrl = (bg) => (/^[a-f0-9]{20}\.(?:jpg|png|webp|gif|svg)$/.test(bg ?? '') ? `/backgrounds/${bg}` : (bg || ''));

// A widget's picture: its body's ::before (css), from custom properties, so the widget may redraw its body freely
export function applyWidgetBackground(body, layout) {
  body.classList.toggle('has-bg', Boolean(layout?.bg));
  if (!layout?.bg) return;
  const fit = layout.bgFit ?? 'cover';
  body.style.setProperty('--bg-image', `url("${backgroundUrl(layout.bg)}")`);
  body.style.setProperty('--bg-opacity', String((layout.bgOpacity ?? 40) / 100));
  body.style.setProperty('--bg-blur', `${layout.bgBlur ?? 0}px`);
  body.style.setProperty('--bg-size', fit === 'tile' ? 'auto' : fit);
  body.style.setProperty('--bg-repeat', fit === 'tile' ? 'repeat' : 'no-repeat');
}

// A layer with the picture, behind what `host` shows (removed when there is none)
export function applyBackground(host, layout, className) {
  let layer = host.querySelector(`:scope > .${className}`);
  if (!layout?.bg) {
    layer?.remove();
    host.classList.remove('has-bg');
    return;
  }
  if (!layer) {
    layer = el('div', className);
    layer.setAttribute('aria-hidden', 'true');
    host.prepend(layer);
  }
  host.classList.add('has-bg');
  const fit = layout.bgFit ?? 'cover';
  layer.style.backgroundImage = `url("${backgroundUrl(layout.bg)}")`;
  layer.style.backgroundSize = fit === 'tile' ? 'auto' : fit;
  layer.style.backgroundRepeat = fit === 'tile' ? 'repeat' : 'no-repeat';
  layer.style.opacity = String((layout.bgOpacity ?? 40) / 100);
  layer.style.filter = layout.bgBlur > 0 ? `blur(${layout.bgBlur}px)` : '';
  // blurred edges fade to nothing: the layer reaches a little further than its host
  layer.style.inset = layout.bgBlur > 0 ? `-${layout.bgBlur * 2}px` : '0';
}

export async function uploadPicture(file) {
  if (!TYPES.includes(file.type)) throw new Error(t('Only JPEG, PNG, WebP or GIF pictures'));
  if (file.size > 12 * 1024 * 1024) throw new Error(t('The picture is larger than 12 MB'));
  const response = await fetch('/local/background-image', {
    method: 'POST',
    headers: { 'Content-Type': file.type, Authorization: 'Bearer proxy' },
    credentials: 'same-origin',
    body: file,
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok || !answer.file) throw new Error(answer.error || `${response.status}`);
  return answer.file;
}

export function backgroundEditor(group, layout, { fit = false } = {}) {
  Object.keys(BACKGROUND_DEFAULTS).forEach((key) => { if (layout[key] == null) layout[key] = BACKGROUND_DEFAULTS[key]; });

  // the picture: drop it here, or tap to choose one
  const drop = el('div', 'bg-drop');
  drop.tabIndex = 0;
  drop.setAttribute('role', 'button');
  const preview = el('div', 'bg-drop-preview');
  const label = el('span', 'bg-drop-label');
  drop.append(preview, label);
  const chooser = el('input');
  chooser.type = 'file';
  chooser.accept = TYPES.join(',');
  chooser.hidden = true;

  const actions = el('div', 'bg-actions');
  const none = el('button', 'bg-none', t('No picture'));
  none.type = 'button';
  const address = el('input', 'ws-input bg-url');
  address.type = 'url';
  address.placeholder = t('Or the address of a picture (https://…)');
  address.autocomplete = 'off';
  actions.append(none);

  const slider = (name, key, min, max, unit) => {
    const row = el('label', 'ws-row bg-slider');
    const input = el('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = 1;
    input.value = layout[key];
    const value = el('span', 'ws-value', `${layout[key]}${unit}`);
    input.addEventListener('input', () => {
      layout[key] = Number(input.value);
      value.textContent = `${input.value}${unit}`;
      show();
    });
    row.append(el('span', 'ws-label', t(name)), input, value);
    return row;
  };
  const visible = slider('Visible', 'bgOpacity', 5, 100, ' %');
  const blur = slider('Blur', 'bgBlur', 0, 30, ' px');
  const fitRow = el('label', 'ws-row');
  if (fit) {
    const select = el('select', 'bg-fit');
    for (const [id, name] of [['cover', 'Fill the screen'], ['contain', 'Whole picture'], ['tile', 'Tiled']]) {
      const option = el('option', null, t(name));
      option.value = id;
      option.selected = layout.bgFit === id;
      select.append(option);
    }
    select.addEventListener('change', () => { layout.bgFit = select.value; show(); });
    fitRow.append(el('span', 'ws-label', t('Show')), select);
  }

  const show = () => {
    const has = Boolean(layout.bg);
    preview.style.backgroundImage = has ? `url("${backgroundUrl(layout.bg)}")` : '';
    preview.style.opacity = has ? String(layout.bgOpacity / 100) : '';
    preview.style.filter = has && layout.bgBlur > 0 ? `blur(${Math.min(layout.bgBlur, 8)}px)` : '';
    label.textContent = has ? t('Drop another picture here, or tap to choose one') : t('Drop a picture here, or tap to choose one');
    drop.classList.toggle('has-picture', has);
    none.hidden = !has;
    [visible, blur, fitRow].forEach((row) => { row.hidden = !has; });
    if (document.activeElement !== address) address.value = has && !backgroundUrl(layout.bg).startsWith('/backgrounds/') ? layout.bg : '';
  };
  const take = async (file) => {
    if (!file) return;
    drop.classList.add('is-busy');
    label.textContent = t('Uploading…');
    try {
      layout.bg = await uploadPicture(file);
    } catch (error) {
      toast(error.message);
    } finally {
      drop.classList.remove('is-busy');
      show();
    }
  };

  drop.addEventListener('click', () => chooser.click());
  drop.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooser.click(); } });
  chooser.addEventListener('change', () => take(chooser.files?.[0]));
  drop.addEventListener('dragover', (event) => { event.preventDefault(); drop.classList.add('is-over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('is-over');
    const file = [...(event.dataTransfer?.files ?? [])].find((f) => TYPES.includes(f.type));
    if (file) return take(file);
    // a picture dragged from another web page: its address
    const url = event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain') || '';
    if (/^https?:\/\//.test(url.trim())) { layout.bg = url.trim().split('\n')[0]; show(); } else toast(t('Only JPEG, PNG, WebP or GIF pictures'));
  });
  none.addEventListener('click', () => { layout.bg = ''; show(); });
  address.addEventListener('change', () => {
    const url = address.value.trim();
    if (!url) return;
    if (!/^https?:\/\/[^\s"'()<>\\]+$/.test(url)) return toast(t('That is not a web address'));
    layout.bg = url;
    show();
  });

  group.append(drop, chooser, actions, address, visible, blur);
  if (fit) group.append(fitRow);
  show();
  // the state of a session without the proxy: nothing to keep it, so nothing to show
  if (state.config?.proxy !== true) group.hidden = true;
}
