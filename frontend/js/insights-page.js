// Insights page: Homey's Insights in the dashboard. Pick any logs (all devices, apps and Homey itself), each gets its
// own chart, all over the same period, so lines can be compared under each other. The choice is kept per browser.

import { RESOLUTION_LABELS, drawAreaChart, formatLogValue, niceScale, timeTicks } from './charts.js';
import { el, note } from './dom.js';
import { t } from './i18n.js';
import { CHECK_ICON } from './icons.js';
import { state } from './state.js';

const STORE = 'insights-page';
const PERIODS = ['lastHour', 'last6Hours', 'last24Hours', 'last7Days', 'last14Days', 'last31Days', 'thisYear', 'last2Years'];
const SHORT = {
  lastHour: '1 h', last6Hours: '6 h', last24Hours: '24 h', last7Days: '7 d', last14Days: '14 d', last31Days: '31 d',
  thisYear: 'This year', last2Years: '2 y',
};
// Boolean logs come without start and end: the period then follows from the chosen resolution
const SPAN = { lastHour: 1, last6Hours: 6, last24Hours: 24, last7Days: 168, last14Days: 336, last31Days: 744, last2Years: 17520 };
function periodOf(entries, resolution) {
  const end = entries.end ? new Date(entries.end).getTime() : Date.now();
  if (entries.start) return { start: new Date(entries.start).getTime(), end };
  if (resolution === 'thisYear') return { start: new Date(new Date(end).getFullYear(), 0, 1).getTime(), end };
  return { start: end - (SPAN[resolution] ?? 24) * 3_600_000, end };
}
const COLORS = ['#b347ea', '#3987e5', '#e0952a', '#2ea05a', '#e0433f', '#16a3b8', '#d94f9c', '#8a8f98'];
export const INSIGHTS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 5-7"/></svg>';

function loadChoice() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    return {
      logs: Array.isArray(saved.logs) ? saved.logs.filter((id) => typeof id === 'string') : [],
      resolution: PERIODS.includes(saved.resolution) ? saved.resolution : 'last24Hours',
      columns: [1, 2, 3, 4].includes(saved.columns) ? saved.columns : 1,
    };
  } catch {
    return { logs: [], resolution: 'last24Hours', columns: 1 };
  }
}
function saveChoice(choice) {
  try {
    localStorage.setItem(STORE, JSON.stringify(choice));
  } catch {
    // private mode or full: the choice lasts until the page closes
  }
}

const api = (path) => state.client.api('GET', path);

export function insightsMenuItem(closeMenu) {
  const button = el('button', 'dashboard-menu-action');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.innerHTML = INSIGHTS_ICON;
  button.append(el('span', null, t('Insights')));
  button.addEventListener('click', () => {
    closeMenu();
    openInsights();
  });
  return [button];
}

export function openInsights() {
  const choice = loadChoice();
  let logs = null; // all logs by id, loaded once per opening
  const cards = new Map(); // log id -> { card, wrap, log, entries, timer }

  const dialog = el('dialog', 'widget-settings insights-page');
  const header = el('div', 'ws-header');
  const close = el('button', 'sheet-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('Close'));
  close.addEventListener('click', () => dialog.close());
  const add = el('button', 'ws-action insights-add', '+');
  add.type = 'button';
  add.title = t('Add a log');
  add.setAttribute('aria-label', t('Add a log'));
  header.append(close, el('h2', 'ws-title', t('Insights')), add);

  const periods = el('div', 'insights-periods');
  for (const id of PERIODS) {
    const chip = el('button', 'insights-period', t(SHORT[id]));
    chip.type = 'button';
    chip.title = t(RESOLUTION_LABELS[id]);
    chip.dataset.id = id;
    chip.addEventListener('click', () => {
      choice.resolution = id;
      saveChoice(choice);
      drawPeriods();
      for (const id2 of cards.keys()) loadEntries(id2);
    });
    periods.append(chip);
  }
  const drawPeriods = () => {
    for (const chip of periods.querySelectorAll('.insights-period')) chip.classList.toggle('is-on', chip.dataset.id === choice.resolution);
  };
  drawPeriods();

  // how many charts side by side, at the right of the period chips
  const list = el('div', 'insights-list');
  const columns = el('div', 'insights-columns');
  columns.title = t('Columns');
  columns.append(el('span', 'insights-columns-label', t('Columns')));
  const drawColumns = () => {
    list.style.setProperty('--columns', choice.columns);
    for (const b of columns.querySelectorAll('button')) b.classList.toggle('is-on', Number(b.dataset.n) === choice.columns);
  };
  for (const n of [1, 2, 3, 4]) {
    const b = el('button', 'insights-period', String(n));
    b.type = 'button';
    b.dataset.n = n;
    b.setAttribute('aria-label', `${n} ${t('Columns').toLowerCase()}`);
    b.addEventListener('click', () => {
      choice.columns = n;
      saveChoice(choice);
      drawColumns();
    });
    columns.append(b);
  }
  periods.append(columns);
  drawColumns();

  const content = el('div', 'ws-content');
  content.append(periods, list);
  dialog.append(header, content);

  const resize = new ResizeObserver(() => { for (const id of cards.keys()) draw(id); });
  dialog.addEventListener('close', () => {
    resize.disconnect();
    for (const entry of cards.values()) clearTimeout(entry.timer);
    dialog.remove();
  });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  add.addEventListener('click', () => pickLogs());

  const color = (id) => COLORS[Math.max(0, choice.logs.indexOf(id)) % COLORS.length];

  function drawEmpty() {
    list.querySelector('.insights-empty')?.remove();
    if (choice.logs.length) return;
    const empty = el('div', 'insights-empty');
    empty.append(el('p', null, t('No logs chosen yet.')));
    const button = el('button', 'round-button primary', t('Add a log'));
    button.type = 'button';
    button.addEventListener('click', () => pickLogs());
    empty.append(button);
    list.append(empty);
  }

  function makeCard(id) {
    const log = logs?.[id];
    const card = el('div', 'panel insights-card');
    const head = el('div', 'insights-card-head');
    const titles = el('div', 'insights-card-titles');
    const name = el('div', 'chart-title', log ? log.ownerName : id);
    const sub = el('div', 'chart-sub');
    const series = el('span', 'series-name', log ? log.title : t('Log not found'));
    series.style.color = color(id);
    sub.append(series);
    const now = el('span', 'insights-now');
    sub.append(now);
    titles.append(name, sub);
    const remove = el('button', 'insights-remove', '×');
    remove.type = 'button';
    remove.title = t('Remove');
    remove.setAttribute('aria-label', t('Remove'));
    remove.addEventListener('click', () => {
      choice.logs = choice.logs.filter((x) => x !== id);
      saveChoice(choice);
      const entry = cards.get(id);
      if (entry) clearTimeout(entry.timer);
      cards.delete(id);
      card.remove();
      drawEmpty();
    });
    head.append(titles, remove);
    const wrap = el('div', 'chart-wrap');
    card.append(head, wrap);
    cards.set(id, { card, wrap, now, log, entries: null, timer: null });
    resize.observe(wrap);
    return card;
  }

  function draw(id) {
    const entry = cards.get(id);
    if (!entry?.log || !entry.entries) return;
    const { log, entries, wrap, now } = entry;
    const isBoolean = log.type === 'boolean';
    const points = (entries.values ?? []).map((value) => ({
      t: new Date(value.t).getTime(),
      v: value.v == null ? null : isBoolean ? (value.v ? 1 : 0) : value.v,
    }));
    // a switch logs only its changes: hold the last state until now, so one change still draws a line
    const { start, end } = periodOf(entries, entry.resolution);
    // a switch's log starts with its state from before the period: that one starts at the left edge
    for (const point of points) if (point.t < start) point.t = start;
    const lastPoint = [...points].reverse().find((point) => point.v != null);
    if (isBoolean && lastPoint) points.push({ t: end, v: lastPoint.v });
    const values = points.map((point) => point.v).filter((value) => value != null);
    const scale = isBoolean || values.length === 0
      ? { min: 0, max: 1, ticks: [0, 1] }
      : niceScale(Math.min(...values), Math.max(...values));
    const describe = (value) => (isBoolean ? formatLogValue(log, value === 1) : formatLogValue(log, value));
    const unit = log.units && !isBoolean ? ` ${log.units}` : '';
    const last = values.at(-1);
    now.textContent = last == null ? '' : ` • ${describe(last)}${unit}`;
    drawAreaChart(wrap, {
      points,
      start,
      end,
      min: scale.min,
      max: scale.max,
      yTicks: scale.ticks,
      // the axis of a switch says on/off: its own words are too long beside the chart
      formatTick: isBoolean ? (value) => t(value === 1 ? 'On' : 'Off') : String,
      units: isBoolean ? null : log.units,
      xTicks: timeTicks(start, end),
      stepped: isBoolean,
      color: color(id),
      height: isBoolean ? 130 : 260,
      formatValue: (value) => `${describe(value)}${unit}`,
      ariaLabel: `${log.title}, ${log.ownerName}`,
    });
  }

  async function loadEntries(id) {
    const entry = cards.get(id);
    if (!entry?.log) return;
    clearTimeout(entry.timer);
    const resolution = choice.resolution;
    try {
      const entries = await api(`/api/manager/insights/log/${encodeURIComponent(entry.log.ownerUri)}/${encodeURIComponent(id)}/entry?resolution=${encodeURIComponent(resolution)}`);
      if (cards.get(id) !== entry || choice.resolution !== resolution) return;
      entry.entries = entries;
      entry.resolution = resolution;
      draw(id);
      const delay = Math.min(Math.max(entries?.updatesIn ?? 60_000, 10_000), 600_000);
      entry.timer = setTimeout(() => loadEntries(id), delay);
    } catch (error) {
      if (cards.get(id) !== entry) return;
      entry.wrap.replaceChildren();
      note(entry.wrap, error.message, true);
    }
  }

  function showChosen() {
    for (const id of choice.logs) {
      if (cards.has(id)) continue;
      list.append(makeCard(id));
      if (cards.get(id).log) loadEntries(id);
      else note(cards.get(id).wrap, t('This log no longer exists.'), true);
    }
    drawEmpty();
  }

  // ---- Picker: every log, grouped by its device or app, searchable; tap several, then ✓
  function pickLogs() {
    if (!logs) return;
    const picker = el('dialog', 'widget-settings fp-picker insights-picker');
    const head = el('div', 'ws-header');
    const cancel = el('button', 'sheet-close', '×');
    cancel.type = 'button';
    cancel.addEventListener('click', () => picker.close());
    const title = el('h2', 'ws-title', t('Add a log'));
    const done = el('button', 'ws-action');
    done.type = 'button';
    done.innerHTML = CHECK_ICON;
    done.disabled = true;
    head.append(cancel, title, done);
    const body = el('div', 'ws-content');
    const search = el('input', 'ws-input');
    search.type = 'search';
    search.placeholder = t('Search');
    const rows = el('div', 'ws-group fp-list');
    body.append(search, rows);
    picker.append(head, body);
    picker.addEventListener('close', () => picker.remove());
    picker.addEventListener('click', (event) => { if (event.target === picker) picker.close(); });

    const selected = new Set();
    const update = () => {
      done.disabled = !selected.size;
      title.textContent = selected.size ? t('{count} selected', { count: selected.size }) : t('Add a log');
    };
    done.addEventListener('click', () => {
      for (const id of selected) if (!choice.logs.includes(id)) choice.logs.push(id);
      saveChoice(choice);
      picker.close();
      showChosen();
      list.lastElementChild?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    });

    const all = Object.values(logs)
      .filter((log) => !choice.logs.includes(log.id))
      .sort((a, b) => (a.ownerName ?? '').localeCompare(b.ownerName ?? '') || (a.title ?? '').localeCompare(b.title ?? ''));
    const drawRows = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((log) => !q || `${log.ownerName} ${log.title}`.toLowerCase().includes(q));
      rows.replaceChildren();
      let owner = null;
      for (const log of shown) {
        if (log.ownerName !== owner) {
          owner = log.ownerName;
          rows.append(el('div', 'insights-owner', owner ?? ''));
        }
        const row = el('button', 'ws-row ws-item');
        row.type = 'button';
        row.append(el('span', 'ws-label', log.title ?? log.id), el('span', 'ws-value', log.units ?? ''));
        row.classList.toggle('is-selected', selected.has(log.id));
        row.addEventListener('click', () => {
          if (selected.has(log.id)) selected.delete(log.id); else selected.add(log.id);
          row.classList.toggle('is-selected', selected.has(log.id));
          update();
        });
        rows.append(row);
      }
      if (!shown.length) rows.append(el('div', 'ws-hint', t('Nothing found')));
    };
    search.addEventListener('input', drawRows);
    drawRows();
    document.body.append(picker);
    picker.showModal();
  }

  document.body.append(dialog);
  dialog.showModal();
  api('/api/manager/insights/log')
    .then((result) => {
      // an array (or an object keyed by id, depending on the Homey): by log id either way
      logs = Object.fromEntries(Object.values(result ?? {}).filter((log) => log?.id).map((log) => [log.id, log]));
      for (const [id, entry] of cards) entry.log = logs[id];
      showChosen();
      if (!choice.logs.length) pickLogs();
    })
    .catch((error) => {
      list.replaceChildren();
      note(list, error.message, true);
    });
  return dialog;
}

