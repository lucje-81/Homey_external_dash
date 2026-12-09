'use strict';

// Android Auto app ("Homey Auto", github.com/lucje-81/homey_android_auto)
//
// Dashboards marked "Show in the car app" (in the dashboard menu, kept in /data/car-dashboards.json) are offered to the
// app in a simple form it can show with Android Auto's templates: per column a list of sections (one per widget) with
// rows for devices, light groups, sensors, flows, moods and variables. Widgets Android Auto can't show (cameras, charts,
// web pages, app widgets, …) are left out and named in `hidden`, so the editor can say so.
//
// The app signs in with its own token (one per phone, made in the dashboard's Settings, kept hashed in
// /data/app-tokens.json, revocable there). A token can only read the car dashboards and only operate what is on them:
// the devices, flows, moods and variables those dashboards show. The Homey API key stays on this server.
//
//   GET  /app/v1/info                  name and the car dashboards
//   GET  /app/v1/dashboard/<id>        a car dashboard, resolved
//   GET  /app/v1/events/<id>           Server-Sent Events: `dashboard` (the dashboard again, after every change), `gone`
//   POST /app/v1/action                { type: capability|flow|mood|variable, … }

const crypto = require('node:crypto');

const TOKEN_PREFIX = 'hac_';
const DATA_MAX_AGE = 30000; // a full refresh from Homey at least this often while it is used
const PUSH_DELAY = 300; // collects quick changes (a dimmer moving) into one update to the app

module.exports = function createCarApp(ctx) {
  const {
    homeyGet, homeyRequest, homey, readJson, writeJson, send, readBody, safeEqual, log, clientAddress, announce,
  } = ctx;

  // ---------------------------------------------------------------------------------------------------------------
  // What is kept in /data

  let carDashboards = new Set(readJson('car-dashboards.json', []).filter((id) => typeof id === 'string'));
  let tokens = readJson('app-tokens.json', []).filter((token) => token?.id && token?.hash);

  const saveCarDashboards = () => {
    writeJson('car-dashboards.json', [...carDashboards]);
    announce('car-dashboards', [...carDashboards]);
    for (const client of clients) client.refresh(true);
  };
  const saveTokens = () => writeJson('app-tokens.json', tokens);
  const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
  const publicToken = ({ id, name, created, lastUsed }) => ({ id, name, created, lastUsed: lastUsed ?? null });

  // ---------------------------------------------------------------------------------------------------------------
  // Homey data, shared by every request and kept current by the realtime events this server receives anyway

  let data = null;
  let loading = null;

  async function getData(maxAge = DATA_MAX_AGE) {
    if (data && Date.now() - data.at < maxAge) return data;
    if (loading) return loading;
    const get = (pathname, fallback = {}) => homeyGet(pathname).catch(() => fallback);
    loading = Promise.all([
      homeyGet('/api/manager/dashboards/dashboard'),
      homeyGet('/api/manager/devices/device'),
      get('/api/manager/zones/zone'),
      get('/api/manager/flow/flow'),
      get('/api/manager/flow/advancedflow'),
      get('/api/manager/moods/mood'),
      get('/api/manager/logic/variable'),
      get('/api/manager/users/user/me', null),
    ]).then(([dashboards, devices, zones, flows, advancedFlows, moods, variables, me]) => {
      data = { at: Date.now(), dashboards, devices, zones, flows, advancedFlows, moods, variables, me };
      return data;
    }).finally(() => {
      loading = null;
    });
    return loading;
  }

  homey.on('event', (uri, event, payload) => {
    if (data == null) return;
    if (event === 'capability' && uri.startsWith('homey:device:')) {
      const capability = data.devices?.[uri.slice('homey:device:'.length)]?.capabilitiesObj?.[payload?.capabilityId];
      if (capability) capability.value = payload.value;
    } else if (uri === 'homey:manager:logic' && event === 'variable.update' && payload?.id && data.variables?.[payload.id]) {
      data.variables[payload.id] = { ...data.variables[payload.id], ...payload };
    } else if (uri === 'homey:manager:dashboards' && payload?.id) {
      if (event === 'dashboard.delete') delete data.dashboards[payload.id];
      else data.dashboards[payload.id] = payload;
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Text, in Dutch (the app's language)

  const numberFormat = (decimals) => new Intl.NumberFormat('nl-BE', { maximumFractionDigits: Math.min(decimals ?? 1, 2) });
  const isPercent = (capability) => capability.max === 1 && (capability.min === 0 || capability.min == null)
    && (capability.units == null || capability.units === '%');

  function formatCapability(capability) {
    if (capability == null || capability.value == null) return '–';
    const { value } = capability;
    if (typeof value === 'boolean') return value ? 'Ja' : 'Nee';
    if (capability.type === 'enum') return capability.values?.find((option) => option.id === value)?.title ?? String(value);
    if (typeof value === 'number') {
      if (isPercent(capability)) return `${Math.round(value * 100)} %`;
      const text = numberFormat(capability.decimals).format(value);
      return capability.units ? `${text} ${capability.units}` : text;
    }
    return String(value);
  }

  // Booleans that mean something else than on/off.
  const BOOLEAN_TEXT = {
    onoff: ['Aan', 'Uit'],
    locked: ['Vergrendeld', 'Ontgrendeld'],
    garagedoor_closed: ['Dicht', 'Open'],
    alarm_contact: ['Open', 'Dicht'],
    alarm_motion: ['Beweging', 'Geen beweging'],
  };

  function capabilityText(capabilityId, capability) {
    const words = BOOLEAN_TEXT[capabilityId.split('.')[0]];
    if (words && typeof capability?.value === 'boolean') return capability.value ? words[0] : words[1];
    return formatCapability(capability);
  }

  const deviceClass = (device) => device.virtualClass ?? device.class;
  const isClass = (device, ...classes) => classes.includes(deviceClass(device));

  // Gates as the Compact Widgets app works them out from their end switches (its app settings, Gates tab): the same
  // state as its gate widget. Asked of the app at most every few seconds; without the app (or that API), nothing.
  const GATE_TEXT = { closed: 'Dicht', opening: 'Gaat open', open: 'Open', closing: 'Gaat dicht', stopped: 'Halverwege gestopt' };
  let gates = { at: 0, map: {} };
  async function loadGates() {
    if (Date.now() - gates.at < 3000) return;
    try {
      const result = await homeyGet('/api/app/compact.widgets/gates');
      gates = { at: Date.now(), map: result?.gates || {} };
    } catch {
      gates = { at: Date.now() + 57000, map: {} }; // the app is not there: ask again in a minute
    }
  }
  const gateOf = (device) => gates.map[device.id] || null;

  // As the dashboard's tiles (devices.js, deviceStatus).
  function deviceStatus(device) {
    if (device.available === false) return 'Reageert niet';
    const gate = gateOf(device);
    if (gate) return GATE_TEXT[gate.state] || gate.text || '';
    const caps = device.capabilitiesObj ?? {};
    const temperature = caps.measure_temperature ?? caps.target_temperature;
    if (temperature?.value != null && isClass(device, 'airconditioning', 'thermostat', 'heater')) return formatCapability(temperature);
    if (caps.garagedoor_closed?.value != null) return capabilityText('garagedoor_closed', caps.garagedoor_closed);
    if (device.ui?.quickAction === 'onoff' && caps.onoff) {
      if (!caps.onoff.value) return 'Uit';
      return caps.dim?.value != null ? `Aan • ${Math.round(caps.dim.value * 100)} %` : 'Aan';
    }
    if (caps.locked?.value != null && (!device.uiIndicator || device.uiIndicator === 'locked')) return capabilityText('locked', caps.locked);
    if (device.uiIndicator && caps[device.uiIndicator]) return capabilityText(device.uiIndicator, caps[device.uiIndicator]);
    if (caps.windowcoverings_set?.value != null) return `${Math.round(caps.windowcoverings_set.value * 100)} % open`;
    if (caps.windowcoverings_state?.value != null) return formatCapability(caps.windowcoverings_state);
    if (caps.onoff?.value != null) return capabilityText('onoff', caps.onoff);
    return '';
  }

  // An icon name the app knows (it draws its own icons; Homey's are SVGs the car can't show).
  function iconFor(device) {
    const kind = deviceClass(device);
    const caps = device.capabilitiesObj ?? {};
    if (caps.garagedoor_closed || gateOf(device)) return 'garage';
    if (caps.locked) return 'lock';
    if (kind === 'homealarm' || caps.homealarm_state) return 'alarm';
    if (['light', 'socket', 'thermostat', 'heater', 'fan', 'curtain', 'blinds', 'sunshade', 'windowcoverings', 'car', 'evcharger', 'sensor', 'speaker', 'tv', 'camera', 'doorbell', 'vacuumcleaner', 'airconditioning', 'kettle', 'coffeemachine', 'button'].includes(kind)) return kind;
    if (caps.windowcoverings_set || caps.windowcoverings_state) return 'blinds';
    return 'device';
  }

  // ---------------------------------------------------------------------------------------------------------------
  // What a device offers in the car: its controls (the detail screen) and its quick toggle (the row)

  const SKIP = new Set(['light_hue', 'light_saturation', 'light_temperature', 'light_mode', 'speaker_track', 'speaker_artist',
    'speaker_album', 'speaker_duration', 'speaker_position', 'speaker_shuffle', 'speaker_repeat', 'speaker_next', 'speaker_prev']);

  function deviceControls(device) {
    const caps = device.capabilitiesObj ?? {};
    const order = [...(device.capabilities ?? Object.keys(caps))];
    const quick = device.ui?.quickAction;
    if (quick && order.includes(quick)) order.splice(order.indexOf(quick), 1), order.unshift(quick);
    const controls = [];
    // a gate (Compact Widgets, or a garage door): no tilting, and its up / stop / down said as a gate's
    const gate = !!gateOf(device) || isClass(device, 'garagedoor');
    for (const id of order) {
      const cap = caps[id];
      const base = id.split('.')[0];
      if (cap == null || SKIP.has(base)) continue;
      if (gate && /^windowcoverings_tilt/.test(base)) continue;
      if (gate && base === 'windowcoverings_state' && cap.setable && Array.isArray(cap.values)) {
        const words = { up: 'Openen', idle: 'Stop', down: 'Sluiten' };
        const state = gateOf(device);
        controls.push({
          kind: 'enum', capability: id, title: 'Poort', value: cap.value ?? null,
          text: state ? GATE_TEXT[state.state] || state.text || '' : formatCapability(cap),
          options: cap.values.map((option) => ({ id: String(option.id), title: words[option.id] ?? option.title ?? String(option.id) })),
        });
        continue;
      }
      const title = cap.title ?? id;
      const value = cap.value ?? null;
      if (cap.setable) {
        if (cap.type === 'boolean' && cap.getable === false) {
          controls.push({ kind: 'button', capability: id, title });
        } else if (cap.type === 'boolean') {
          controls.push({
            kind: 'toggle', capability: id, title, value: value === true, text: capabilityText(id, cap),
            // Unlocking a door needs a second tap.
            ...(base === 'locked' ? { confirmOff: `${device.name} ontgrendelen?` } : {}),
          });
        } else if (cap.type === 'number' && (base === 'dim' || base === 'windowcoverings_set' || base === 'volume_set' || isPercent(cap))) {
          controls.push({ kind: 'percent', capability: id, title, value, text: formatCapability(cap) });
        } else if (cap.type === 'number') {
          controls.push({
            kind: 'stepper', capability: id, title, value, text: formatCapability(cap),
            min: cap.min ?? null, max: cap.max ?? null, step: cap.step ?? (base === 'target_temperature' ? 0.5 : 1),
            units: cap.units ?? null, decimals: Math.min(cap.decimals ?? 1, 2),
          });
        } else if (cap.type === 'enum' && Array.isArray(cap.values)) {
          controls.push({
            kind: 'enum', capability: id, title, value, text: formatCapability(cap),
            options: cap.values.map((option) => ({ id: String(option.id), title: option.title ?? String(option.id) })),
            ...(base === 'homealarm_state' ? { confirm: { disarmed: 'Alarm uitschakelen?' } } : {}),
          });
        }
      } else if (cap.getable !== false && value != null && cap.type !== 'string') {
        controls.push({ kind: 'value', capability: id, title, text: capabilityText(id, cap) });
      }
    }
    return controls;
  }

  function quickToggle(device) {
    const caps = device.capabilitiesObj ?? {};
    // A gate driven up and down (a Somfy gate, via Homey Link): a switch on its row, on = open; one tap opens or closes
    // it (act() turns the switch into up or down)
    const gate = gateOf(device);
    if ((gate || isClass(device, 'garagedoor')) && caps.windowcoverings_state?.setable) {
      const open = gate ? gate.state === 'open' || gate.state === 'opening' : caps.windowcoverings_state.value === 'up';
      return { capability: 'windowcoverings_state', value: open };
    }
    // A garage door gets its own toggle, whatever its quick action.
    for (const id of [device.ui?.quickAction, 'garagedoor_closed']) {
      const cap = caps[id];
      if (cap?.type === 'boolean' && cap.setable && cap.getable !== false) {
        return { capability: id, value: cap.value === true, ...(id === 'locked' ? { confirmOff: `${device.name} ontgrendelen?` } : {}) };
      }
    }
    return null;
  }

  function deviceItem(key, device, name = device.name) {
    const controls = deviceControls(device);
    const toggle = quickToggle(device);
    const interactive = controls.filter((control) => control.kind !== 'value');
    return {
      type: 'device', key, name, deviceIds: [device.id], icon: iconFor(device), status: deviceStatus(device),
      available: device.available !== false, toggle,
      // A device with just its toggle needs no screen of its own; one with more, or only readings, gets one.
      controls: interactive.length > (toggle ? 1 : 0) || (!toggle && controls.length > 0) ? controls : [],
    };
  }

  // Several lights behind one switch (a light group widget, or a zone's lights).
  function lightsItem(key, devices, name) {
    if (devices.length === 1) return deviceItem(key, devices[0], name ?? devices[0].name);
    const switchable = devices.filter((device) => device.capabilitiesObj?.onoff?.setable);
    const dimmable = devices.filter((device) => device.capabilitiesObj?.dim?.setable);
    const on = switchable.filter((device) => device.capabilitiesObj.onoff.value === true);
    const dim = dimmable.length ? dimmable.reduce((sum, device) => sum + (device.capabilitiesObj.dim.value ?? 0), 0) / dimmable.length : null;
    const controls = [];
    if (switchable.length) controls.push({ kind: 'toggle', capability: 'onoff', title: 'Aan/uit', value: on.length > 0, text: on.length ? `${on.length} van ${switchable.length} aan` : 'Uit' });
    if (dimmable.length) controls.push({ kind: 'percent', capability: 'dim', title: 'Helderheid', value: dim, text: `${Math.round(dim * 100)} %` });
    return {
      type: 'device', key, name: name ?? `${devices[0].name} +${devices.length - 1}`, deviceIds: devices.map((device) => device.id),
      icon: 'light', status: on.length ? `Aan • ${on.length} van ${switchable.length}` : 'Uit',
      available: devices.some((device) => device.available !== false),
      toggle: switchable.length ? { capability: 'onoff', value: on.length > 0 } : null,
      controls: dimmable.length ? controls : [],
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // A dashboard, resolved for the car

  const TYPE_NAMES = {
    app_webview: 'App-widget', dashboards_shortcuts: 'Dashboards', devices_favorites: 'Favoriete apparaten',
    flows_favorites: 'Favoriete flows', moods_favorites: 'Favoriete moods', devices_custom: 'Apparaten', flows_custom: 'Flows',
    moods_custom: 'Moods', devices_zone: 'Apparaten', moods_zone: 'Moods', light_zones: 'Lichten', insights_chart_line: 'Grafiek',
    light_device: 'Licht', light_group: 'Lichten', device_speaker_large: 'Speaker', device_speaker_small: 'Speaker',
    energy_usage: 'Energie', thermostat: 'Thermostaat', notifications_timeline_large: 'Tijdlijn',
    notifications_timeline_small: 'Tijdlijn', device_camera_snapshot: 'Camera', device_camera_live: 'Camera',
    web_frame: 'Webpagina', energy_dynamic_prices: 'Stroomprijzen', logic_variables: 'Variabelen', note: 'Notitie',
    sensors_selection: 'Sensoren', zone_controls: 'Zonebediening', users_avatars: 'Gebruikers', batteries_devices: 'Batterijen',
    batteries_device_low: 'Lege batterijen', weather_forecast: 'Weersverwachting', weather: 'Weer',
  };

  const byName = (a, b) => String(a.name).localeCompare(String(b.name));

  function zoneSubtree(zones, zoneId) {
    const ids = new Set([zoneId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const zone of Object.values(zones ?? {})) {
        if (zone.parent && ids.has(zone.parent) && !ids.has(zone.id)) {
          ids.add(zone.id);
          grew = true;
        }
      }
    }
    return ids;
  }

  function zoneDevices(d, zoneId, recursive = true) {
    const zones = recursive ? zoneSubtree(d.zones, zoneId) : new Set([zoneId]);
    return Object.values(d.devices).filter((device) => zones.has(device.zone) && !device.group);
  }

  const pick = (ids, ...collections) => (Array.isArray(ids) ? ids : [])
    .map((id) => collections.map((collection) => collection?.[id]).find(Boolean)).filter(Boolean);

  const flowItem = (key, d, flow) => ({
    type: 'flow', key, id: flow.id, advanced: Boolean(d.advancedFlows?.[flow.id]), name: flow.name, icon: 'flow',
    available: flow.enabled !== false && flow.triggerable !== false && flow.broken !== true,
  });

  const moodItem = (key, d, mood, subtitle) => ({
    type: 'mood', key, id: mood.id, name: mood.name, icon: 'mood', available: true,
    status: subtitle ?? d.zones?.[mood.zone]?.name ?? '',
  });

  function variableItem(key, variable) {
    if (variable.type === 'boolean') {
      return {
        type: 'variable', key, id: variable.id, name: variable.name, icon: 'variable', available: true,
        status: variable.value ? 'Ja' : 'Nee', toggle: { capability: 'value', value: variable.value === true },
      };
    }
    const text = typeof variable.value === 'number' ? numberFormat(2).format(variable.value) : String(variable.value ?? '');
    return { type: 'value', key, name: variable.name, status: text, icon: 'variable' };
  }

  // One widget → a section with rows, or null when the car can't show it.
  function widgetSection(widget, d) {
    const w = widget.data ?? {};
    const key = (n) => `${widget.id}:${n}`;
    const custom = w.nameHidden !== true && typeof w.name === 'string' && w.name.trim() ? w.name.trim() : null;
    let title = widget.titleHidden ? null : (widget.title || TYPE_NAMES[widget.type] || widget.type);
    let items = null;
    const devices = d.devices ?? {};

    switch (widget.type) {
      case 'devices_favorites':
      case 'devices_custom': {
        const ids = widget.type === 'devices_favorites' ? d.me?.properties?.favoriteDevices : w.deviceIds;
        items = pick(ids, devices).map((device, n) => deviceItem(key(n), device));
        break;
      }
      case 'devices_zone': {
        const zone = d.zones?.[w.zoneId];
        if (zone == null) break;
        if (!widget.title) title = widget.titleHidden ? null : zone.name;
        items = zoneDevices(d, zone.id, w.subzones !== false)
          .filter((device) => !w.deviceClasses?.length || w.deviceClasses.includes(deviceClass(device)))
          .filter((device) => !(w.hideHiddenDevices && device.hidden))
          .sort(byName)
          .map((device, n) => deviceItem(key(n), device));
        break;
      }
      case 'light_device': {
        const device = devices[w.lightId];
        if (device) items = [deviceItem(key(0), device, custom ?? device.name)];
        break;
      }
      case 'light_group': {
        const lights = pick(w.lightIds, devices);
        if (lights.length) items = [lightsItem(key(0), lights, custom)];
        break;
      }
      case 'light_zones': {
        const zone = d.zones?.[w.zoneId];
        if (zone == null) break;
        if (!widget.title) title = widget.titleHidden ? null : zone.name;
        const lights = zoneDevices(d, zone.id).filter((device) => isClass(device, 'light') && device.capabilitiesObj?.onoff);
        if (lights.length) items = [lightsItem(key(0), lights, `Lichten ${zone.name}`)];
        break;
      }
      case 'thermostat':
      case 'energy_usage': {
        const device = devices[w.deviceId];
        if (device) items = [deviceItem(key(0), device, widget.title || device.name)];
        break;
      }
      case 'sensors_selection': {
        items = (w.capabilitiesIds ?? []).map((entry, n) => {
          const separator = String(entry).indexOf(':');
          const device = devices[String(entry).slice(0, separator)];
          const capabilityId = String(entry).slice(separator + 1);
          const cap = device?.capabilitiesObj?.[capabilityId];
          if (cap == null) return null;
          return { type: 'value', key: key(n), name: cap.title ?? capabilityId, subtitle: device.name, status: capabilityText(capabilityId, cap), icon: 'sensor', deviceIds: [device.id] };
        }).filter(Boolean);
        break;
      }
      case 'flows_favorites':
      case 'flows_custom': {
        const ids = widget.type === 'flows_favorites' ? d.me?.properties?.favoriteFlows : w.flowIds;
        items = pick(ids, d.flows, d.advancedFlows).map((flow, n) => flowItem(key(n), d, flow));
        break;
      }
      case 'moods_favorites':
      case 'moods_custom': {
        const ids = widget.type === 'moods_favorites' ? d.me?.properties?.favoriteMoods : w.moodIds;
        items = pick(ids, d.moods).map((mood, n) => moodItem(key(n), d, mood));
        break;
      }
      case 'moods_zone': {
        const zone = d.zones?.[w.zoneId];
        if (zone == null) break;
        if (!widget.title) title = widget.titleHidden ? null : zone.name;
        items = Object.values(d.moods ?? {}).filter((mood) => mood.zone === zone.id).sort(byName)
          .map((mood, n) => moodItem(key(n), d, mood, zone.name));
        break;
      }
      case 'logic_variables': {
        items = pick(w.variableIds, d.variables).map((variable, n) => variableItem(key(n), variable));
        break;
      }
      default:
        return null;
    }
    if (items == null) return null;
    return { title, items };
  }

  const widgetName = (widget, d) => widget.title || d.devices?.[widget.data?.deviceId ?? widget.data?.cameraId]?.name
    || TYPE_NAMES[widget.type] || widget.type;

  function resolve(dashboard, d) {
    const hidden = [];
    const columns = [];
    for (const column of dashboard.columns ?? []) {
      const sections = [];
      for (const widget of column.widgets ?? []) {
        const section = widgetSection(widget, d);
        if (section == null) hidden.push(widgetName(widget, d));
        else if (section.items.length) sections.push(section);
      }
      if (sections.length) {
        columns.push({ title: sections.find((section) => section.title)?.title ?? `Kolom ${columns.length + 1}`, sections });
      }
    }
    return { id: dashboard.id, name: dashboard.name, columns, hidden };
  }

  async function carDashboard(id, maxAge) {
    if (!carDashboards.has(id)) return null;
    const [d] = await Promise.all([getData(maxAge), loadGates()]);
    const dashboard = d.dashboards?.[id];
    return dashboard ? resolve(dashboard, d) : null;
  }

  // What the car dashboards let a token operate.
  async function allowed() {
    const d = await getData();
    const capabilities = new Set();
    const flows = new Set();
    const moods = new Set();
    const variables = new Set();
    for (const id of carDashboards) {
      const dashboard = d.dashboards?.[id];
      if (dashboard == null) continue;
      for (const column of resolve(dashboard, d).columns) {
        for (const item of column.sections.flatMap((section) => section.items)) {
          if (item.type === 'device') {
            const caps = [item.toggle?.capability, ...item.controls.map((control) => control.capability)].filter(Boolean);
            for (const deviceId of item.deviceIds) for (const cap of caps) capabilities.add(`${deviceId}:${cap}`);
          } else if (item.type === 'flow') flows.add(item.id);
          else if (item.type === 'mood') moods.add(item.id);
          else if (item.type === 'variable') variables.add(item.id);
        }
      }
    }
    return { capabilities, flows, moods, variables, d };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Tokens: wrong ones are throttled per address

  const failures = new Map();

  function tokenFor(req) {
    const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!given.startsWith(TOKEN_PREFIX)) return null;
    const digest = hash(given);
    return tokens.find((token) => safeEqual(token.hash, digest)) ?? null;
  }

  function authenticate(req, res) {
    const address = clientAddress(req);
    const entry = failures.get(address) ?? { count: 0, until: 0 };
    if (entry.until > Date.now()) {
      send(res, 429, { error: 'Te veel foute pogingen. Probeer het over enkele minuten opnieuw.' });
      return null;
    }
    const token = tokenFor(req);
    if (token == null) {
      entry.count += 1;
      if (entry.count >= 10) Object.assign(entry, { count: 0, until: Date.now() + 5 * 60000 });
      failures.set(address, entry);
      log(`Auto-app: ongeldig token vanaf ${address}`);
      send(res, 401, { error: 'Deze gsm is niet (meer) gekoppeld. Koppel hem opnieuw via Instellingen in het dashboard.' });
      return null;
    }
    failures.delete(address);
    // Last use, at most once an hour on disk.
    if (!token.lastUsed || Date.now() - token.lastUsed > 3600000) {
      token.lastUsed = Date.now();
      saveTokens();
    }
    return token;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Live updates: Server-Sent Events, one stream per open dashboard in the car

  const clients = new Set();

  function openStream(req, res, dashboardId, token) {
    let gateTimer = null;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const uris = new Set();
    let timer = null;
    let last = '';

    const write = (event, payload) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);

    const client = {
      token,
      async refresh(fetchAgain = false) {
        let model;
        try {
          model = await carDashboard(dashboardId, fetchAgain ? 0 : DATA_MAX_AGE);
        } catch (error) {
          return write('problem', { error: `Homey niet bereikbaar: ${error.message}` });
        }
        if (model == null) {
          write('gone', {});
          return res.end();
        }
        // Follow the devices it shows now.
        const wanted = new Set(['homey:manager:dashboards', 'homey:manager:logic']);
        for (const column of model.columns) {
          for (const item of column.sections.flatMap((section) => section.items)) {
            for (const id of item.deviceIds ?? []) wanted.add(`homey:device:${id}`);
          }
        }
        for (const uri of wanted) if (!uris.has(uri)) homey.retain(uri), uris.add(uri);
        for (const uri of [...uris]) if (!wanted.has(uri)) homey.release(uri), uris.delete(uri);
        // A gate (Compact Widgets) changes with its end switches, which are not on the dashboard: looked at every 3 s
        const showsGate = Object.keys(gates.map).some((id) => wanted.has(`homey:device:${id}`));
        if (showsGate && !gateTimer) gateTimer = setInterval(() => client.refresh(), 3000);
        if (!showsGate && gateTimer) gateTimer = clearInterval(gateTimer) ?? null;
        const text = JSON.stringify(model);
        if (text !== last) {
          last = text;
          res.write(`event: dashboard\ndata: ${text}\n\n`);
        }
      },
      soon(fetchAgain = false) {
        clearTimeout(timer);
        timer = setTimeout(() => client.refresh(fetchAgain), PUSH_DELAY);
      },
      close() {
        clearTimeout(timer);
        if (gateTimer) gateTimer = clearInterval(gateTimer) ?? null;
        if (!res.writableEnded) res.end();
        for (const uri of uris) homey.release(uri);
        uris.clear();
        clients.delete(client);
      },
      uris,
    };
    clients.add(client);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      client.close();
    });
    client.refresh(true);
  }

  homey.on('event', (uri) => {
    for (const client of clients) {
      // A dashboard changed: ask Homey again (it may show other devices now); a device or variable: from the cache,
      // which the listener above has just updated.
      if (client.uris.has(uri)) client.soon(uri === 'homey:manager:dashboards');
    }
  });
  homey.on('up', () => {
    for (const client of clients) client.soon(true);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Actions

  function check(condition, message, status = 403) {
    if (!condition) throw Object.assign(new Error(message), { status });
  }

  async function act(body) {
    const { capabilities, flows, moods, variables, d } = await allowed();
    switch (body?.type) {
      case 'capability': {
        const deviceId = String(body.deviceId ?? '');
        const capabilityId = String(body.capability ?? '');
        check(capabilities.has(`${deviceId}:${capabilityId}`), 'Dit staat niet op een auto-dashboard.');
        const cap = d.devices?.[deviceId]?.capabilitiesObj?.[capabilityId];
        check(cap?.setable, 'Dit kan niet bediend worden.', 400);
        let { value } = body;
        if (cap.type === 'boolean') check(typeof value === 'boolean', 'Ongeldige waarde', 400);
        else if (cap.type === 'number') {
          check(typeof value === 'number' && Number.isFinite(value), 'Ongeldige waarde', 400);
          if (cap.min != null) value = Math.max(cap.min, value);
          if (cap.max != null) value = Math.min(cap.max, value);
        } else if (cap.type === 'enum' && capabilityId === 'windowcoverings_state' && typeof value === 'boolean') {
          // the switch on a gate's row: on opens (up), off closes (down)
          value = value ? 'up' : 'down';
          check(cap.values?.some((option) => option.id === value), 'Ongeldige keuze', 400);
        } else if (cap.type === 'enum') {
          check(cap.values?.some((option) => String(option.id) === String(value)), 'Ongeldige keuze', 400);
          value = cap.values.find((option) => String(option.id) === String(value)).id;
        } else check(false, 'Dit kan niet bediend worden.', 400);
        await homeyRequest('PUT', `/api/manager/devices/device/${encodeURIComponent(deviceId)}/capability/${encodeURIComponent(capabilityId)}`, { value });
        cap.value = value;
        return { ok: true };
      }
      case 'flow': {
        const id = String(body.id ?? '');
        check(flows.has(id), 'Deze flow staat niet op een auto-dashboard.');
        const kind = d.advancedFlows?.[id] ? 'advancedflow' : 'flow';
        await homeyRequest('POST', `/api/manager/flow/${kind}/${encodeURIComponent(id)}/trigger`, {});
        return { ok: true };
      }
      case 'mood': {
        const id = String(body.id ?? '');
        check(moods.has(id), 'Deze mood staat niet op een auto-dashboard.');
        await homeyRequest('POST', `/api/manager/moods/mood/${encodeURIComponent(id)}/set`, {});
        return { ok: true };
      }
      case 'variable': {
        const id = String(body.id ?? '');
        check(variables.has(id), 'Deze variabele staat niet op een auto-dashboard.');
        check(typeof body.value === 'boolean', 'Ongeldige waarde', 400);
        await homeyRequest('PUT', `/api/manager/logic/variable/${encodeURIComponent(id)}`, { variable: { value: body.value } });
        if (d.variables?.[id]) d.variables[id].value = body.value;
        return { ok: true };
      }
      default:
        check(false, 'Onbekende actie', 400);
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // /app/v1/* (the app, with its token)

  async function handleApp(req, res, pathname) {
    const token = authenticate(req, res);
    if (token == null) return;
    try {
      if (pathname === '/app/v1/info' && req.method === 'GET') {
        const d = await getData(5000);
        const dashboards = [...carDashboards].map((id) => d.dashboards?.[id]).filter(Boolean)
          .map((dashboard) => ({ id: dashboard.id, name: dashboard.name })).sort(byName);
        return send(res, 200, { version: 1, device: token.name, dashboards });
      }
      const dashboardMatch = pathname.match(/^\/app\/v1\/dashboard\/([^/]+)$/);
      if (dashboardMatch && req.method === 'GET') {
        const model = await carDashboard(decodeURIComponent(dashboardMatch[1]), 2000);
        return model ? send(res, 200, model) : send(res, 404, { error: 'Dit dashboard staat niet (meer) in de auto-app.' });
      }
      const eventsMatch = pathname.match(/^\/app\/v1\/events\/([^/]+)$/);
      if (eventsMatch && req.method === 'GET') return openStream(req, res, decodeURIComponent(eventsMatch[1]), token);
      if (pathname === '/app/v1/action' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse(await readBody(req, 4096));
        } catch {
          return send(res, 400, { error: 'Ongeldige JSON' });
        }
        const result = await act(body);
        log(`Auto-app (${token.name}): ${body.type} ${body.deviceId ?? body.id ?? ''} ${body.capability ?? ''} ${body.value ?? ''}`.trim());
        for (const client of clients) client.soon();
        return send(res, 200, result);
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      if (!error.status) log(`Auto-app ${pathname}: ${error.message}`);
      return send(res, error.status ?? 502, { error: error.status ? error.message : `Homey: ${error.message}` });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // /local/car-* and /local/app-tokens (the dashboard in a signed-in browser; server.js checked the session)

  async function handleLocal(req, res, pathname, body) {
    if (pathname === '/local/car-dashboards' && req.method === 'GET') return send(res, 200, [...carDashboards]);
    const flag = pathname.match(/^\/local\/car-dashboards\/([\w-]{1,64})$/);
    if (flag && req.method === 'PUT') {
      if (body?.enabled === true) carDashboards.add(flag[1]);
      else carDashboards.delete(flag[1]);
      saveCarDashboards();
      log(`Dashboard ${flag[1]} ${body?.enabled === true ? 'in' : 'uit'} de auto-app`);
      return send(res, 200, [...carDashboards]);
    }
    const preview = pathname.match(/^\/local\/car-preview\/([\w-]{1,64})$/);
    if (preview && req.method === 'GET') {
      const d = await getData(2000);
      const dashboard = d.dashboards?.[preview[1]];
      if (dashboard == null) return send(res, 404, { error: 'Onbekend dashboard' });
      const model = resolve(dashboard, d);
      const count = (column) => column.sections.reduce((sum, section) => sum + section.items.length, 0);
      return send(res, 200, { hidden: model.hidden, columns: model.columns.map((column) => ({ title: column.title, items: count(column) })) });
    }
    if (pathname === '/local/app-tokens' && req.method === 'GET') return send(res, 200, tokens.map(publicToken));
    if (pathname === '/local/app-tokens' && req.method === 'POST') {
      const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : 'Gsm';
      const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
      const entry = { id: crypto.randomBytes(8).toString('hex'), name, hash: hash(token), created: Date.now(), lastUsed: null };
      tokens = [...tokens, entry];
      saveTokens();
      log(`Auto-app: gsm "${name}" gekoppeld`);
      return send(res, 200, { ...publicToken(entry), token });
    }
    const revoke = pathname.match(/^\/local\/app-tokens\/([0-9a-f]{16})$/);
    if (revoke && req.method === 'DELETE') {
      const gone = tokens.find((token) => token.id === revoke[1]);
      tokens = tokens.filter((token) => token.id !== revoke[1]);
      saveTokens();
      // Its open streams end now.
      for (const client of [...clients]) if (client.token.id === revoke[1]) client.close();
      if (gone) log(`Auto-app: gsm "${gone.name}" ontkoppeld`);
      return send(res, 200, tokens.map(publicToken));
    }
    return send(res, 404, { error: 'Not found' });
  }

  return { handleApp, handleLocal };
};
