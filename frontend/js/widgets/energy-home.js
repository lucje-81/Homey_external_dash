// Homey Energy on the dashboard: what Homey's own Energy screen shows, from the same data (the server's energy.js).
// Tabs: Now (the flows between sun, grid, battery and home, animated, and what uses the most now, per zone and on to
// its devices), Day, Week, Month and Year (totals, the hours / days / months as bars, the devices that used the most,
// and the costs when Homey Energy has a price). Shown for a web frame whose address is this dashboard's /energy/widget,
// and as a page of its own. Its height does not change between tabs or as values change.

const POLL = 5000;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function get(path) {
  const response = await fetch(path, { credentials: 'same-origin', headers: { Authorization: 'Bearer proxy' } });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error || `${response.status}`), { status: response.status });
  return data;
}

const ICON = {
  sun: '<path d="M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4"/><circle cx="12" cy="12" r="4.5"/>',
  grid: '<path d="M12 3l-5 18M12 3l5 18M8 8h8M6.5 14h11"/>',
  battery: '<rect x="4" y="7" width="15" height="10" rx="2"/><path d="M21 10.5v3M8 10.5v3M11 10.5v3"/>',
  home: '<path d="M4 11.5L12 5l8 6.5M6.5 10v9h11v-9"/>',
  gas: '<path d="M12 2.5c.5 3.2 4.8 5.3 4.8 10.2a4.8 4.8 0 0 1-9.6 0c0-2.3 1.1-3.6 2.3-4.9.3 1.6 1 2.6 2 3 .1-3.2-.1-5.6.5-8.3z"/>',
  water: '<path d="M12 3s-6 6.5-6 10.5a6 6 0 0 0 12 0C18 9.5 12 3 12 3z"/>',
  bolt: '<path d="M13 2L5 13h6l-1 9 8-11h-6z"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  next: '<path d="M9 6l6 6-6 6"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;

// ---- dates of the periods ----
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${pad(Math.ceil(((t - start) / 86400000 + 1) / 7))}`;
}
function keyOf(period, d) {
  if (period === 'day') return ymd(d);
  if (period === 'week') return isoWeek(d);
  if (period === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  return String(d.getFullYear());
}
function shift(period, d, step) {
  const n = new Date(d);
  if (period === 'day') n.setDate(n.getDate() + step);
  else if (period === 'week') n.setDate(n.getDate() + 7 * step);
  else if (period === 'month') { n.setDate(1); n.setMonth(n.getMonth() + step); } else n.setFullYear(n.getFullYear() + step);
  return n;
}

export function mountEnergyHome({ body, setTitle, t = (s) => s }) {
  setTitle?.(t('Energy'));
  const lang = document.documentElement.lang || navigator.language || undefined;
  const fmt = (v, dec) => Number(v).toLocaleString(lang, { minimumFractionDigits: dec, maximumFractionDigits: dec });
  const kwh = (v) => (v == null ? '–' : `${fmt(v, Math.abs(v) < 10 ? 2 : Math.abs(v) < 100 ? 1 : 0)} kWh`);
  const gasRate = (v) => `${fmt(v, v >= 10 ? 1 : 2)} m³/h`;
  const watt = (w) => (w == null ? '–' : Math.abs(w) >= 1000 ? `${fmt(w / 1000, Math.abs(w) >= 10000 ? 1 : 2)} kW` : `${fmt(w, 0)} W`);
  let currency = 'EUR';
  const money = (v) => (v == null ? null : Number(v).toLocaleString(lang, { style: 'currency', currency }));

  const root = document.createElement('div');
  root.className = 'en';
  body.append(root);
  const state = { tab: 'now', zone: null, zonePath: [], period: 'day', at: new Date(), metric: 'imported', live: null, report: null, error: '', available: null };
  let timer = null;
  let gone = false;

  // ---- the parts ----
  const tabs = [['now', t('Now')], ['day', t('Day')], ['week', t('Week')], ['month', t('Month')], ['year', t('Year')]];
  function tabsHtml() {
    return `<div class="en-tabs" role="tablist">${tabs.map(([id, label]) => `<button type="button" role="tab" data-tab="${id}" class="${state.tab === id ? 'is-on' : ''}" aria-selected="${state.tab === id}">${esc(label)}</button>`).join('')}</div>`;
  }

  // The flows: sun top left, grid bottom left, home in the middle, battery top right, gas bottom right; dots run along
  // the lines in the direction of the flow, faster the more it is
  function flowHtml(live) {
    const sun = Math.max(0, live?.totalGenerated?.W ?? 0);
    const grid = live?.totalCumulative?.W ?? null; // + taken from the grid, - delivered to it
    const battery = live?.batteryW ?? null; // + charging, - discharging
    // what the house uses now: what comes in (grid + sun) minus what goes into the battery; Homey's own total adds up
    // what every device reports or estimates, which can be far off (a thermostat that estimates kilowatts)
    const gas = live?.gasM3h ?? null; // m³ per hour, worked out by the server from the meter's readings
    const home = grid != null ? Math.max(0, grid + sun - (battery ?? 0)) : live?.totalConsumed?.W ?? null;
    // the home is drawn as a house, roomy enough for power and gas; the others are circles with their symbol
    const node = (x, y, kind, label, value, cls = '', second = null) => (kind === 'home'
      ? `<g class="en-node ${cls}" transform="translate(${x} ${y})"><path class="en-shape" d="M0 -48 L46 -10 V38 H-46 V-10 Z"/>`
        + `<text y="${second ? 10 : 17}" class="en-node-v is-big">${esc(value)}</text>${second ? `<text y="28" class="en-node-v2">${esc(second)}</text>` : ''}<text y="54" class="en-node-l">${esc(label)}</text></g>`
      : `<g class="en-node ${cls}" transform="translate(${x} ${y})"><circle r="35"/><g class="en-node-icon" transform="translate(-11 ${second ? -30 : -26}) scale(.92)">${ICON[kind]}</g>`
        + `<text y="${second ? 8 : 15}" class="en-node-v">${esc(value)}</text>${second ? `<text y="24" class="en-node-v2">${esc(second)}</text>` : ''}<text y="52" class="en-node-l">${esc(label)}</text></g>`);
    // a line ends where the home's circle begins
    const flow = (watts, rate) => watts ?? (rate == null ? null : rate * 10_000); // m³/h as if watts, for the dots' speed
    const line = (id, d, watts, reverse, cls) => {
      const on = watts != null && Math.abs(watts) >= 5;
      // the speed in steps of a quarter second, so a small change keeps the dots running (see render)
      const dur = on ? (Math.round(Math.max(0.7, 3.6 - Math.log10(Math.abs(watts)) * 0.8) * 4) / 4).toFixed(2) : 0;
      let dots = '';
      if (on) {
        for (let i = 0; i < 3; i += 1) {
          dots += `<circle r="3.4" class="en-dot ${cls}"><animateMotion dur="${dur}s" begin="${(-i * dur / 3).toFixed(2)}s" repeatCount="indefinite" keyPoints="${reverse ? '1;0' : '0;1'}" keyTimes="0;1" calcMode="linear"><mpath href="#${id}"/></animateMotion></circle>`;
        }
      }
      return `<g class="en-l" data-key="${id}" data-sig="${on ? `${dur}|${reverse ? 1 : 0}` : 'off'}|${cls}"><path id="${id}" d="${d}" class="en-line ${on ? 'is-on' : ''} ${cls}"/>${dots}</g>`;
    };
    return `<svg class="en-flow" viewBox="0 0 360 222" role="img" aria-label="${esc(t('Energy flows'))}"><g class="en-lines">`
      + line(`${uid}s`, 'M77 46 C110 46 106 112 134 112', sun, false, 'is-sun')
      + line(`${uid}g`, 'M77 166 C110 166 106 112 134 112', grid, grid != null && grid < 0, grid != null && grid < 0 ? 'is-out' : 'is-grid')
      + (battery != null ? line(`${uid}b`, 'M226 104 C254 104 250 46 283 46', battery, battery < 0, 'is-battery') : '')
      + (gas != null ? line(`${uid}h`, 'M283 166 C250 166 254 124 226 124', flow(null, gas), false, 'is-gas') : '')
      + '</g><g class="en-nodes">'
      + node(42, 46, 'sun', t('Sun'), watt(sun), sun >= 5 ? 'is-sun' : 'is-idle')
      + node(42, 166, 'grid', grid != null && grid < 0 ? t('To the grid') : t('Grid'), watt(grid == null ? null : Math.abs(grid)), grid != null && grid < 0 ? 'is-out' : 'is-grid')
      + node(180, 106, 'home', t('Home'), watt(home), 'is-home', gas != null ? gasRate(gas) : null)
      + (battery != null ? node(318, 46, 'battery', battery >= 5 ? t('Charging') : battery <= -5 ? t('Discharging') : t('Battery'), watt(Math.abs(battery)), 'is-battery') : '')
      + (gas != null ? node(318, 166, 'gas', t('Gas'), fmt(gas, gas >= 10 ? 1 : 2), gas >= 0.005 ? 'is-gas' : 'is-idle', 'm³/h') : '')
      + '</g></svg>';
  }

  // What uses the most now: the zones of Homey (and in a zone its devices), largest first
  function consumersHtml(live) {
    const items = (live?.items ?? []).filter((i) => typeof i.values?.W === 'number' && i.values.W > 0).sort((a, b) => b.values.W - a.values.W).slice(0, 8);
    const max = items[0]?.values.W || 1;
    const head = state.zone
      ? `<button type="button" class="en-crumb" data-up="1">${svg('back')}<span>${esc(live?.zoneName ?? '')}</span></button>`
      : `<div class="en-sub">${esc(t('Using the most now'))}</div>`;
    const rows = items.length ? items.map((i) => `<button type="button" class="en-rank${i.type === 'zone' ? ' is-zone' : ''}" ${i.type === 'zone' ? `data-zone="${esc(i.id)}"` : 'disabled'}>`
      + `<span class="en-rank-name">${esc(i.name)}</span><span class="en-rank-v">${esc(watt(i.values.W))}</span>`
      + `<i style="width:${Math.max(2, Math.round((i.values.W / max) * 100))}%"></i>${i.type === 'zone' ? svg('next') : ''}</button>`).join('')
      : `<div class="en-empty">${esc(t('Nothing uses power right now'))}</div>`;
    return `${head}<div class="en-list">${rows}</div>`;
  }

  // ---- a period ----
  const METRICS = [
    ['imported', t('From the grid'), (r) => r.electricity?.importedPeriod, 'kWh', 'is-grid'],
    ['consumed', t('Used'), (r) => r.electricity?.consumedPeriod, 'kWh', 'is-home'],
    ['generated', t('Solar'), (r) => r.electricity?.generatedPeriod, 'kWh', 'is-sun'],
    ['exported', t('To the grid'), (r) => r.electricity?.exportedPeriod, 'kWh', 'is-out'],
    ['gas', t('Gas'), (r) => r.gas?.importedPeriod, 'm³', 'is-gas'],
    ['water', t('Water'), (r) => r.water?.importedPeriod, 'm³', 'is-water'],
  ];
  function periodLabel() {
    const d = state.at;
    if (state.period === 'day') {
      const today = ymd(new Date());
      if (ymd(d) === today) return t('Today');
      if (ymd(shift('day', new Date(), -1)) === ymd(d)) return t('Yesterday');
      return d.toLocaleDateString(lang, { weekday: 'short', day: 'numeric', month: 'short' });
    }
    if (state.period === 'week') return `${t('Week')} ${isoWeek(d).split('-W')[1]}`;
    if (state.period === 'month') return d.toLocaleDateString(lang, { month: 'long', year: 'numeric' });
    return String(d.getFullYear());
  }
  function barLabel(key) {
    if (state.period === 'day') return String(new Date(key).getHours());
    if (state.period === 'week') return new Date(`${key}T12:00:00`).toLocaleDateString(lang, { weekday: 'narrow' });
    if (state.period === 'month') return String(Number(key.slice(8, 10)));
    return new Date(`${key.slice(0, 7)}-15T12:00:00`).toLocaleDateString(lang, { month: 'narrow' });
  }

  function periodHtml(report) {
    const can = (step) => {
      const key = keyOf(state.period, shift(state.period, state.at, step));
      if (step > 0) return key <= keyOf(state.period, new Date());
      const list = state.available?.[{ day: 'availableDays', week: 'availableWeeks', month: 'availableMonths', year: 'availableYears' }[state.period]];
      return !Array.isArray(list) || !list.length || key >= list[0];
    };
    let html = `<div class="en-nav"><button type="button" data-step="-1" ${can(-1) ? '' : 'disabled'} aria-label="${esc(t('Previous'))}">${svg('back')}</button>`
      + `<b>${esc(periodLabel())}</b><button type="button" data-step="1" ${can(1) ? '' : 'disabled'} aria-label="${esc(t('Next'))}">${svg('next')}</button></div>`;
    if (!report) return `${html}<div class="en-empty en-fill">${esc(state.error || t('Loading…'))}</div>`;
    // totals: one tile each, the chosen one lit; the bars below show it
    html += '<div class="en-totals">';
    for (const [id, label, pick, unit, cls] of METRICS) {
      const v = pick(report);
      const shown = v == null ? '–' : unit === 'kWh' ? kwh(v) : id === 'water' ? `${fmt(v * 1000, 0)} L` : `${fmt(v, v < 10 ? 2 : 1)} m³`;
      html += `<button type="button" class="en-total ${cls}${state.metric === id ? ' is-on' : ''}" data-metric="${id}"><span>${esc(label)}</span><b>${esc(shown)}</b></button>`;
    }
    html += '</div>';
    // the bars of the hours / days / months
    const metric = METRICS.find((m) => m[0] === state.metric) ?? METRICS[0];
    const subs = Object.entries(report.subReports ?? {});
    const values = subs.map(([, r]) => metric[2](r));
    const max = Math.max(0, ...values.filter((v) => typeof v === 'number'));
    html += `<div class="en-bars ${metric[4]}">${subs.map(([key], i) => {
      const v = values[i];
      const h = v == null || !max ? 0 : Math.max(3, Math.round((v / max) * 100));
      return `<span title="${esc(`${barLabel(key)}: ${v == null ? '–' : fmt(v, 2)} ${metric[3]}`)}"><i style="height:${h}%"></i><em>${esc(barLabel(key))}</em></span>`;
    }).join('')}</div>`;
    // costs, when Homey Energy has a price
    const imported = money(report.electricity?.importedPrice);
    const exported = money(report.electricity?.exportedPrice);
    const gasCost = money(report.gas?.importedPrice);
    const waterCost = money(report.water?.importedPrice);
    const costs = [[t('Electricity'), imported], [t('Returned'), exported], [t('Gas'), gasCost], [t('Water'), waterCost]].filter(([, v]) => v != null);
    html += costs.length
      ? `<div class="en-costs">${costs.map(([l, v]) => `<span>${esc(l)} <b>${esc(v)}</b></span>`).join('')}</div>`
      : `<div class="en-costs is-none">${esc(t('Set a price in Homey Energy to see the costs'))}</div>`;
    // the devices that used the most in this period
    const used = Object.values(report.electricity?.devices?.consumed ?? {}).filter((d) => typeof d.period === 'number' && d.period > 0).sort((a, b) => b.period - a.period).slice(0, 6);
    const top = used[0]?.period || 1;
    html += `<div class="en-sub">${esc(t('Used the most'))}</div><div class="en-list">${used.length ? used.map((d) => `<div class="en-rank"><span class="en-rank-name">${esc(d.name)}${d.approximatedEnergy ? ' ≈' : ''}</span>`
      + `<span class="en-rank-v">${esc(kwh(d.period))}${d.price != null ? ` · ${esc(money(d.price))}` : ''}</span><i style="width:${Math.max(2, Math.round((d.period / top) * 100))}%"></i></div>`).join('')
      : `<div class="en-empty">${esc(t('No use measured'))}</div>`}</div>`;
    return html;
  }

  // one id per widget, so the dots' paths keep their names from one refresh to the next
  const uid = `en${Math.random().toString(36).slice(2, 8)}`;

  function render() {
    if (gone) return;
    // Now, refreshed: the values and the list change, but a line whose dots run the same way at the same speed is
    // kept, so they do not stop and start again
    const oldFlow = root.querySelector('.en-flow');
    if (state.tab === 'now' && state.live && oldFlow && root.dataset.view === `now|${state.zone ?? ''}`) {
      const page = document.createElement('div');
      page.innerHTML = flowHtml(state.live) + consumersHtml(state.live);
      const newFlow = page.querySelector('.en-flow');
      // changed in place, never taken out and put back: that would restart the kept dots too
      const fresh = new Map([...newFlow.querySelectorAll('.en-l')].map((g) => [g.dataset.key, g]));
      for (const g of [...oldFlow.querySelectorAll('.en-l')]) {
        const next = fresh.get(g.dataset.key);
        if (!next) g.remove();
        else if (next.dataset.sig !== g.dataset.sig) g.replaceWith(next);
        fresh.delete(g.dataset.key);
      }
      oldFlow.querySelector('.en-lines').append(...fresh.values());
      oldFlow.querySelector('.en-nodes').replaceWith(newFlow.querySelector('.en-nodes'));
      newFlow.remove();
      const host = oldFlow.parentElement;
      while (oldFlow.nextSibling) oldFlow.nextSibling.remove();
      host.append(...page.childNodes);
      return;
    }
    root.dataset.view = state.tab === 'now' ? `now|${state.zone ?? ''}` : state.tab;
    let html = tabsHtml();
    html += '<div class="en-page">';
    if (state.tab === 'now') html += state.live ? flowHtml(state.live) + consumersHtml(state.live) : `<div class="en-empty en-fill">${esc(state.error || t('Loading…'))}</div>`;
    else html += periodHtml(state.report);
    root.innerHTML = `${html}</div>`;
  }

  // ---- data ----
  async function loadLive() {
    try {
      state.live = await get(`/local/energy/live${state.zone ? `?zone=${encodeURIComponent(state.zone)}` : ''}`);
      state.error = '';
    } catch (error) {
      state.error = error.status === 401 ? t('Sign in again') : `${t('Homey Energy did not answer')}: ${error.message}`;
    }
    if (state.tab === 'now') render();
  }
  async function loadReport() {
    const wanted = `${state.period}|${keyOf(state.period, state.at)}`;
    state.report = null;
    render();
    try {
      const report = await get(`/local/energy/report?period=${state.period}&at=${encodeURIComponent(keyOf(state.period, state.at))}`);
      if (`${state.period}|${keyOf(state.period, state.at)}` !== wanted) return;
      state.report = report;
      if (report?.currency) currency = report.currency;
      state.error = '';
    } catch (error) {
      state.error = `${t('Homey Energy did not answer')}: ${error.message}`;
    }
    render();
  }
  function poll() {
    clearTimeout(timer);
    if (gone) return;
    if (state.tab === 'now' && document.visibilityState !== 'hidden') loadLive();
    // the period of now keeps up too, more slowly
    else if (state.tab !== 'now' && keyOf(state.period, state.at) === keyOf(state.period, new Date()) && document.visibilityState !== 'hidden') loadReport();
    timer = setTimeout(poll, state.tab === 'now' ? POLL : 5 * 60_000);
  }

  root.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {
      state.tab = tab.dataset.tab;
      if (state.tab === 'now') { render(); poll(); return; }
      if (state.period !== state.tab) { state.period = state.tab; state.at = new Date(); }
      loadReport();
      poll();
      return;
    }
    const zone = event.target.closest('[data-zone]');
    if (zone) { state.zonePath.push(state.zone); state.zone = zone.dataset.zone; loadLive(); return; }
    if (event.target.closest('[data-up]')) { state.zone = state.zonePath.pop() ?? null; loadLive(); return; }
    const step = event.target.closest('[data-step]');
    if (step && !step.disabled) { state.at = shift(state.period, state.at, Number(step.dataset.step)); loadReport(); return; }
    const metric = event.target.closest('[data-metric]');
    if (metric) { state.metric = metric.dataset.metric; render(); }
  });

  get('/local/energy/info').then((info) => {
    state.available = info?.available ?? null;
    if (typeof info?.currency === 'string') currency = info.currency;
    if (state.tab !== 'now') render();
  }).catch(() => {});
  render();
  poll();
  return () => { gone = true; clearTimeout(timer); };
}

// A web frame pointing at this dashboard's /energy/widget is drawn as the widget itself
export function isEnergyFrame(url) {
  return /^https?:$/.test(url.protocol) && url.pathname.replace(/\/+$/, '') === '/energy/widget';
}
