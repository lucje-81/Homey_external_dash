// The Android Auto app ("Homey Auto"), behind the Docker proxy only (server.js and car-app.js there):
//   - in the dashboard menu, whether the shown dashboard is offered in the car;
//   - in edit mode, above such a dashboard, what the car shows of it and which widgets it leaves out;
//   - in Settings, the linked phones: link one (a link that opens the app with its address and token), or unlink one.

import { $, el, toast } from './dom.js';
import { CHECK_ICON } from './icons.js';
import { t } from './i18n.js';
import { subscribe } from './realtime.js';
import { state } from './state.js';

export const CAR_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11H5z"/></svg>';

let carIds = new Set();
let onChange = () => {};

export const canUseCarApp = () => state.config?.proxy === true;
export const isCarDashboard = (id) => carIds.has(id);

export async function loadCarDashboards() {
  if (!canUseCarApp()) return;
  const ids = await state.client.api('GET', '/local/car-dashboards').catch(() => null);
  if (Array.isArray(ids)) carIds = new Set(ids);
}

export function watchCarDashboards(handler) {
  if (!canUseCarApp()) return;
  onChange = handler;
  subscribe('homey:local:webdashboard', 'car-dashboards', (ids) => {
    carIds = new Set(Array.isArray(ids) ? ids : []);
    onChange();
    refreshCarHint();
  });
}

async function setCarDashboard(id, enabled) {
  try {
    carIds = new Set(await state.client.api('PUT', `/local/car-dashboards/${encodeURIComponent(id)}`, { enabled }));
    onChange();
    refreshCarHint();
    toast(enabled ? t('Shown in the car app.') : t('No longer in the car app.'));
  } catch (error) {
    toast(error.message);
  }
}

// ----- Dashboard menu -----

export function carMenuItem(closeMenu) {
  if (!canUseCarApp()) return [];
  const id = state.dashboardId;
  if (id == null || state.dashboards[id] == null) return [];
  const on = isCarDashboard(id);
  const button = el('button', 'dashboard-menu-action car-menu-item');
  button.type = 'button';
  button.setAttribute('role', 'menuitemcheckbox');
  button.setAttribute('aria-checked', String(on));
  button.innerHTML = CAR_ICON;
  button.append(el('span', null, t('Show in the car app')));
  if (on) button.insertAdjacentHTML('beforeend', CHECK_ICON);
  button.addEventListener('click', () => {
    closeMenu();
    setCarDashboard(id, !on);
  });
  return [button];
}

// ----- Edit mode: what the car shows -----

let hintTimer = null;

export function refreshCarHint() {
  clearTimeout(hintTimer);
  hintTimer = setTimeout(drawCarHint, 400);
}

async function drawCarHint() {
  let hint = $('car-hint');
  const id = state.dashboardId;
  const editing = document.documentElement.classList.contains('editing');
  if (!canUseCarApp() || !editing || id == null || !isCarDashboard(id)) {
    hint?.remove();
    return;
  }
  const preview = await state.client.api('GET', `/local/car-preview/${encodeURIComponent(id)}`).catch(() => null);
  if (preview == null || state.dashboardId !== id) return;
  if (hint == null) {
    hint = el('div', 'car-hint');
    hint.id = 'car-hint';
    $('board').before(hint);
  }
  hint.innerHTML = CAR_ICON;
  const text = el('div', 'car-hint-text');
  const items = preview.columns.reduce((sum, column) => sum + column.items, 0);
  text.append(el('strong', null, t('In the car app')), el('span', null, ` · ${preview.columns.length === 1
    ? t('1 tab, {n} items', { n: items }) : t('{tabs} tabs, {n} items', { tabs: preview.columns.length, n: items })}`));
  if (preview.columns.length > 4) text.append(el('div', null, t('The car shows at most 4 tabs; the other columns join the last one.')));
  if (preview.columns.some((column) => column.items > 6)) {
    text.append(el('div', null, t('While driving the car may show only about 6 rows per tab.')));
  }
  if (preview.hidden.length) text.append(el('div', 'car-hint-hidden', t('Not shown in the car: {names}', { names: preview.hidden.join(', ') })));
  hint.append(text);
}

new MutationObserver(refreshCarHint).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
document.addEventListener('dashboard-saved', refreshCarHint);

// ----- Settings: linked phones -----

const date = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null);

export async function drawCarSettings() {
  const root = $('setup-car');
  if (root == null) return;
  root.hidden = !canUseCarApp();
  if (root.hidden) return;
  root.replaceChildren();
  root.append(el('label', null, t('Car app (Android Auto)')));
  root.append(el('p', null, t('Shows the dashboards marked "Show in the car app" (in the dashboard menu) in the car. Each phone gets its own key, which you can withdraw here.')));

  const list = el('div', 'car-phones');
  root.append(list);
  const drawPhones = (phones) => {
    list.replaceChildren();
    for (const phone of phones) {
      const row = el('div', 'car-phone');
      const used = date(phone.lastUsed);
      const text = el('div', 'car-phone-text');
      text.append(el('strong', null, phone.name), el('span', null, used ? t('last used {date}', { date: used }) : t('not used yet')));
      const remove = el('button', 'round-button', t('Unlink'));
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        if (!remove.classList.contains('is-confirming')) {
          remove.classList.add('is-confirming');
          remove.textContent = t('Sure?');
          return;
        }
        try {
          drawPhones(await state.client.api('DELETE', `/local/app-tokens/${phone.id}`));
        } catch (error) {
          toast(error.message);
        }
      });
      row.append(text, remove);
      list.append(row);
    }
  };
  drawPhones(await state.client.api('GET', '/local/app-tokens').catch(() => []));

  const nameLabel = el('label', null, t('Name of the phone'));
  const name = el('input');
  name.type = 'text';
  name.maxLength = 60;
  name.placeholder = t('e.g. Phone Luc');
  name.dataset.noI18n = '';
  const addressLabel = el('label', null, t('Address the app uses'));
  const address = el('input');
  address.type = 'url';
  address.value = location.origin;
  address.dataset.noI18n = '';
  const addressHint = el('p', null, t('Use the address that also works away from home (your https address through Caddy), not the one on your home network.'));
  const homeyLabel = el('label', null, t('Name of this Homey in the app'));
  const homeyName = el('input');
  homeyName.type = 'text';
  homeyName.maxLength = 40;
  homeyName.value = location.hostname.split('.')[0];
  homeyName.dataset.noI18n = '';
  const pair = el('button', 'round-button primary car-pair', t('Link a phone'));
  pair.type = 'button';
  const result = el('div', 'car-pair-result');
  result.hidden = true;
  root.append(nameLabel, name, addressLabel, address, addressHint, homeyLabel, homeyName, pair, result);

  pair.addEventListener('click', async () => {
    let origin;
    try {
      origin = new URL(address.value.trim()).origin;
    } catch {
      return address.focus();
    }
    pair.disabled = true;
    try {
      const created = await state.client.api('POST', '/local/app-tokens', { name: name.value.trim() || t('Phone') });
      const link = `homeyauto://pair?${new URLSearchParams({ url: origin, token: created.token, name: homeyName.value.trim() || 'Homey' })}`;
      result.hidden = false;
      result.replaceChildren();
      const open = el('a', 'round-button primary', t('Open in the Homey Auto app'));
      open.href = link;
      result.append(
        el('p', null, t('On the phone itself: tap the button below. On another device: open this page on the phone, or copy the address and key into the app by hand.')),
        open,
      );
      for (const [label, value] of [[t('Address'), origin], [t('Key'), created.token]]) {
        const field = el('input', 'car-copy');
        field.readOnly = true;
        field.value = value;
        field.dataset.noI18n = '';
        field.addEventListener('focus', () => field.select());
        result.append(el('label', null, label), field);
      }
      result.append(el('p', null, t('The key is shown only now. Lost it? Unlink the phone and link it again.')));
      name.value = '';
      drawPhones(await state.client.api('GET', '/local/app-tokens').catch(() => []));
    } catch (error) {
      toast(error.message);
    } finally {
      pair.disabled = false;
    }
  });
}
