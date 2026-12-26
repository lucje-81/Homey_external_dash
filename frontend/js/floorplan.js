// Floor plans: a Homey dashboard shown full screen as plans (one per floor) instead of columns, with devices where
// they really are. A room plan (an SVG with a <path class="room" data-name="…"> per room) is shown inline: each room
// gets one badge (lights on, temperature, alarms) from the Homey zone of the same name; tap a room to zoom in on it
// and see all its devices (the ones not placed yet are laid out in a grid), tap outside it or Overview to zoom out. Tap a light or switch to turn it on or off, hold it (or tap any other device) for its sheet. In edit
// mode: drop a plan on it, add devices, drag them into place, remove them, add or rename floors, show names or not.
// Only with the Docker proxy, which keeps the plans for every screen (server.js, /local/floorplans); the Homey app
// shows the dashboard as it is (empty).

import { backgroundUrl, uploadPicture } from './background-editor.js';
import { el, toast } from './dom.js';
import { CHECK_ICON } from './icons.js';
import { deviceIcon, formatCapability, isClass, quickActionCapability, setCapability, watchDevice } from './devices.js';
import { t } from './i18n.js';
import { subscribe } from './realtime.js';
import { openDeviceSheet } from './sheets/device-sheet.js';
import { openZoneSheet } from './sheets/zone-sheets.js';
import { state } from './state.js';
import { zoneClimate, zoneDevices } from './zones.js';

let plans = {};
let onChange = () => {};

export const canUseFloorplans = () => state.config?.proxy === true;
export const isFloorplan = (dashboardId) => canUseFloorplans() && plans[dashboardId] != null;
const isEditing = () => document.documentElement.classList.contains('editing');
const newId = () => Math.random().toString(36).slice(2, 12);

export async function loadFloorplans() {
  if (!canUseFloorplans()) return;
  plans = (await state.client.api('GET', '/local/floorplans').catch(() => null)) ?? plans;
}

export function watchFloorplans(handler) {
  if (!canUseFloorplans()) return;
  onChange = handler;
  subscribe('homey:local:webdashboard', 'floorplans', (next) => {
    const before = JSON.stringify(plans[state.dashboardId] ?? null);
    plans = next ?? {};
    if (JSON.stringify(plans[state.dashboardId] ?? null) !== before) onChange();
  });
}

export async function saveFloorplan(dashboardId, plan) {
  plans = { ...plans, [dashboardId]: plan };
  plans = (await state.client.api('PUT', `/local/floorplans/${encodeURIComponent(dashboardId)}`, plan)) ?? plans;
}

export async function deleteFloorplan(dashboardId) {
  if (plans[dashboardId] == null) return;
  plans = (await state.client.api('DELETE', `/local/floorplans/${encodeURIComponent(dashboardId)}`).catch(() => null)) ?? plans;
}

export const newFloorplan = () => ({ showNames: true, floors: [{ id: newId(), name: t('Ground floor'), image: '', markers: [] }] });

// ----- what a device shows on the plan -----

const temperatureOf = (device) => {
  const caps = device.capabilitiesObj ?? {};
  const temperature = caps.measure_temperature ?? (isClass(device, 'thermostat', 'heater', 'airconditioning') ? caps.target_temperature : null);
  return temperature?.value != null ? `${Number(temperature.value).toFixed(1).replace('.', ',')}°` : null;
};

// A gate or garage door (class garagedoor, or a window covering named poort/gate/garage): drawn open or closed
const GATE_NAME = /poort|gate|garage ?(deur|door)|garagedeur|portail|tor\b/i;
// Contact sensors at the end positions of a gate, in its zone: "<gate word> … toe/dicht/closed" (closed when its
// contact is closed) and "<gate word> … open" (open when its contact is closed). They know where the gate really is,
// also after the remote was used, so they come before what Homey last sent to it.
const isGateDevice = (device) => {
  const caps = device.capabilitiesObj ?? {};
  if (isClass(device, 'garagedoor') || caps.garagedoor_closed) return true;
  // a window covering named as a gate (not its lamps, buttons or sensors)
  return GATE_NAME.test(device.name ?? '') && Boolean(caps.windowcoverings_state || caps.windowcoverings_set);
};
function gateSensors(device) {
  if (!isGateDevice(device)) return {};
  const found = {};
  for (const other of Object.values(state.data?.devices ?? {})) {
    if (other.id === device.id || other.zone !== device.zone || !other.capabilitiesObj?.alarm_contact) continue;
    if (!GATE_NAME.test(other.name ?? '')) continue;
    if (/\b(toe|dicht|gesloten|closed|ferm)/i.test(other.name)) found.closed ??= other;
    else if (/\bopen/i.test(other.name)) found.open ??= other;
  }
  return found;
}
function gateState(device) {
  const caps = device.capabilitiesObj ?? {};
  const sensors = gateSensors(device);
  if (sensors.closed || sensors.open) {
    // a closed contact: the gate is at that sensor
    const at = (sensor) => sensor && sensor.available !== false && sensor.capabilitiesObj.alarm_contact.value === false;
    if (at(sensors.closed)) return 'closed';
    if (at(sensors.open)) return 'open';
    // at neither end: on its way, or stopped half way; with only a "closed" sensor: open
    return sensors.open ? 'half' : 'open';
  }
  if (caps.garagedoor_closed && caps.garagedoor_closed.value != null) return caps.garagedoor_closed.value ? 'closed' : 'open';
  if (!isGateDevice(device)) return null;
  const moving = caps.windowcoverings_state?.value;
  if (moving === 'up') return 'open';
  if (moving === 'down') return 'closed';
  const set = caps.windowcoverings_set?.value;
  if (set != null) return set >= 0.95 ? 'open' : set <= 0.05 ? 'closed' : 'half';
  if (moving === 'idle') return 'half';
  return null;
}
const GATE_ICON = {
  closed: '<path d="M3 10 12 4l9 6"/><path d="M5 10v10h14V10"/><path d="M7 12h10M7 14.5h10M7 17h10M7 19.5h10"/>',
  half: '<path d="M3 10 12 4l9 6"/><path d="M5 10v10M19 10v10"/><path d="M7 12h10M7 14.5h10M7 17h10"/>',
  open: '<path d="M3 10 12 4l9 6"/><path d="M5 10v10M19 10v10"/><path d="M7 12h10"/>',
};
function gateIcon(gate) {
  const icon = el('span', 'fp-icon fp-gate');
  icon.innerHTML = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${GATE_ICON[gate]}</svg>`;
  return icon;
}

function markerState(device) {
  const caps = device.capabilitiesObj ?? {};
  if (device.available === false) return { kind: 'off', label: t('No Response') };
  const gate = gateState(device);
  if (gate) return { kind: `gate-${gate}`, gate, text: t({ open: 'Open', closed: 'Closed', half: 'Half open' }[gate]) };
  if (caps.alarm_smoke?.value || caps.alarm_fire?.value || caps.alarm_water?.value || caps.alarm_co?.value) return { kind: 'alarm' };
  if (caps.alarm_contact?.value) return { kind: 'open' };
  if (caps.alarm_motion?.value) return { kind: 'motion' };
  if (caps.locked) return { kind: caps.locked.value ? 'off' : 'open' };
  const temperature = temperatureOf(device);
  if (temperature && !caps.onoff) return { kind: 'temp', text: temperature };
  if (caps.onoff) {
    const on = caps.onoff.value === true;
    const dim = on && caps.dim?.value != null ? Math.round(caps.dim.value * 100) : null;
    return { kind: on ? 'on' : 'off', text: temperature ?? null, dim };
  }
  if (caps.windowcoverings_set?.value != null) return { kind: 'off', text: formatCapability(caps.windowcoverings_set) };
  return { kind: 'off' };
}

// A tap switches lights, sockets and fans; everything else (a dishwasher, a TV, a boiler) opens its settings.
// Per device it can be turned round in edit mode (marker.tap).
const SWITCH_ON_TAP = ['light', 'socket', 'fan'];
function tapSwitches(marker, device) {
  if (marker.tap === 'switch') return true;
  if (marker.tap === 'sheet') return false;
  return isClass(device, ...SWITCH_ON_TAP);
}

// ----- the plan -----

// Draws the plan of a dashboard into `board`; returns a cleanup
export function renderFloorplan(board, dashboardId) {
  const cleanups = [];
  const plan = structuredClone(plans[dashboardId] ?? newFloorplan());
  let floorId = sessionStorage.getItem(`floorplan:${dashboardId}`);
  if (!plan.floors.some((floor) => floor.id === floorId)) floorId = plan.floors[0]?.id;
  const floor = () => plan.floors.find((f) => f.id === floorId);
  // a room plan: the room zoomed in on ({ name, zoneId, box: { u0, v0, u1, v1 } from 0 to 1 }), or null for the overview
  let zoomed = null;
  let planSvg = null;
  let rooms = [];

  let saveTimer = null;
  // Undo and redo (edit mode): every change that is saved is a step; a drag of several devices is one step
  const history = [JSON.stringify(plan)];
  let step = 0;
  const persist = (now) => {
    clearTimeout(saveTimer);
    const run = () => saveFloorplan(dashboardId, plan).catch((error) => toast(error.message));
    if (now) run(); else saveTimer = setTimeout(run, 600);
  };
  const save = (now = false) => {
    const json = JSON.stringify(plan);
    if (json !== history[step]) {
      history.splice(step + 1);
      history.push(json);
      if (history.length > 80) history.shift();
      step = history.length - 1;
      drawUndo();
    }
    persist(now);
  };
  const back = (to) => {
    if (to < 0 || to >= history.length || to === step) return;
    step = to;
    const snapshot = JSON.parse(history[step]);
    for (const key of Object.keys(plan)) delete plan[key];
    Object.assign(plan, snapshot);
    if (!plan.floors.some((f) => f.id === floorId)) floorId = plan.floors[0]?.id;
    root.classList.toggle('show-names', plan.showNames !== false);
    zoomed = null;
    clearSelection();
    persist(true);
    drawBar();
    drawFloor();
  };
  const undo = () => back(step - 1);
  const redo = () => back(step + 1);
  let undoButton = null;
  let redoButton = null;
  function drawUndo() {
    if (undoButton) undoButton.disabled = step === 0;
    if (redoButton) redoButton.disabled = step >= history.length - 1;
  }
  const onUndoKey = (event) => {
    if (!isEditing() || !root.isConnected || event.target.closest?.('input, textarea, select, dialog')) return;
    const key = event.key.toLowerCase();
    if (!(event.ctrlKey || event.metaKey)) return;
    if (key === 'z' && !event.shiftKey) { event.preventDefault(); undo(); }
    else if (key === 'y' || (key === 'z' && event.shiftKey)) { event.preventDefault(); redo(); }
  };
  document.addEventListener('keydown', onUndoKey);

  const root = el('div', 'fp');
  root.classList.toggle('show-names', plan.showNames !== false);
  const bar = el('div', 'fp-bar');
  const stageWrap = el('div', 'fp-stage-wrap');
  const stage = el('div', 'fp-stage');
  const picture = el('img', 'fp-picture');
  picture.alt = '';
  picture.draggable = false;
  const roomHolder = el('div', 'fp-rooms');
  const layer = el('div', 'fp-markers');
  const badges = el('div', 'fp-badges');
  stage.append(picture, roomHolder, badges, layer);
  stageWrap.append(stage);
  root.append(bar, stageWrap);
  board.append(root);

  // ----- the bar: floors, and in edit mode the tools -----
  const drawBar = () => {
    bar.replaceChildren();
    const tabs = el('div', 'fp-tabs');
    for (const f of plan.floors) {
      const tab = el('button', `fp-tab${f.id === floorId ? ' is-on' : ''}`, f.name || t('Floor'));
      tab.type = 'button';
      tab.addEventListener('click', () => {
        if (f.id === floorId && isEditing()) return renameFloor(f);
        if (f.id === floorId && zoomed) return zoomOut();
        zoomed = null;
        floorId = f.id;
        sessionStorage.setItem(`floorplan:${dashboardId}`, floorId);
        drawBar();
        drawFloor();
      });
      tabs.append(tab);
    }
    const addFloor = el('button', 'fp-tab fp-edit-only', `+ ${t('Floor')}`);
    addFloor.type = 'button';
    addFloor.addEventListener('click', () => {
      const name = prompt(t('Name of the floor'), t('First floor'));
      if (!name) return;
      const f = { id: newId(), name: name.slice(0, 40), image: '', markers: [] };
      plan.floors.push(f);
      floorId = f.id;
      save(true);
      drawBar();
      drawFloor();
    });
    tabs.append(addFloor);
    if (zoomed) {
      const shown = rooms.find((room) => room.name === zoomed.name)?.zone?.name ?? zoomed.name;
      const back = el('button', 'fp-tab fp-back is-on', `‹ ${t('Overview')} · ${shown}`);
      back.type = 'button';
      back.addEventListener('click', () => zoomOut());
      tabs.prepend(back);
      // edit mode: which Homey zone this room is
      if (isEditing()) {
        const link = el('button', 'fp-tab fp-link', `${t('Zone')}: ${rooms.find((room) => room.name === zoomed.name)?.zone?.name ?? t('none')} ▾`);
        link.type = 'button';
        link.addEventListener('click', () => pickZone(zoomed.name));
        back.after(link);
      }
    }
    // hidden when there is only one floor and nothing to edit
    tabs.classList.toggle('is-single', plan.floors.length < 2);

    const tools = el('div', 'fp-tools fp-edit-only');
    const button = (label, onClick, cls = '') => {
      const b = el('button', `round-button ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', onClick);
      tools.append(b);
      return b;
    };
    undoButton = button('↶', () => undo(), 'fp-undo');
    undoButton.title = `${t('Undo')} (Ctrl+Z)`;
    undoButton.setAttribute('aria-label', t('Undo'));
    redoButton = button('↷', () => redo(), 'fp-undo');
    redoButton.title = `${t('Redo')} (Ctrl+Y)`;
    redoButton.setAttribute('aria-label', t('Redo'));
    drawUndo();
    button(t('Add device'), () => pickDevice());
    button(t('Plan picture'), () => chooser.click());
    // drawn from a DXF: choose other layers or another colour
    if (floor()?.dxf) button(t('Layers'), () => chooseLayers(floor().dxf.source, null, floor().dxf));
    const names = el('label', 'fp-names');
    const check = el('input');
    check.type = 'checkbox';
    check.checked = plan.showNames !== false;
    check.addEventListener('change', () => {
      plan.showNames = check.checked;
      root.classList.toggle('show-names', check.checked);
      save(true);
    });
    names.append(check, el('span', null, t('Show names')));
    tools.append(names);
    if (plan.floors.length > 1) {
      button(t('Delete floor'), () => {
        const f = floor();
        if (!confirm(t('Delete “{name}” and the devices placed on it?', { name: f.name }))) return;
        plan.floors = plan.floors.filter((x) => x.id !== f.id);
        floorId = plan.floors[0].id;
        save(true);
        drawBar();
        drawFloor();
      }, 'fp-danger');
    }
    bar.append(tabs, tools);
  };

  const renameFloor = (f) => {
    const name = prompt(t('Name of the floor'), f.name);
    if (!name) return;
    f.name = name.slice(0, 40);
    save(true);
    drawBar();
  };

  // ----- the plan's picture: chosen or dropped (edit mode) -----
  const chooser = el('input');
  chooser.type = 'file';
  chooser.accept = 'image/jpeg,image/png,image/webp,image/gif,image/svg+xml,.svg,.dxf';
  chooser.hidden = true;
  root.append(chooser);
  const takePicture = async (file) => {
    if (!file) return;
    if (/\.dxf$/i.test(file.name)) return takeDrawing(file);
    if (/\.svg$/i.test(file.name) || file.type === 'image/svg+xml') return takeRoomPlan(file);
    root.classList.add('is-busy');
    try {
      floor().image = await uploadPicture(file);
      save(true);
      drawFloor();
    } catch (error) {
      toast(error.message);
    } finally {
      root.classList.remove('is-busy');
    }
  };
  chooser.addEventListener('change', () => takePicture(chooser.files?.[0]));
  stageWrap.addEventListener('dragover', (event) => {
    if (!isEditing()) return;
    event.preventDefault();
    stageWrap.classList.add('is-over');
  });
  stageWrap.addEventListener('dragleave', () => stageWrap.classList.remove('is-over'));
  stageWrap.addEventListener('drop', (event) => {
    stageWrap.classList.remove('is-over');
    if (!isEditing()) return;
    event.preventDefault();
    takePicture([...(event.dataTransfer?.files ?? [])].find((file) => file.type.startsWith('image/') || /\.(?:dxf|svg)$/i.test(file.name)));
  });

  // ----- a DXF drawing: kept by the server, its layers chosen here, drawn as a sharp SVG -----
  const api = async (method, url, body, type = 'application/json') => {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': type, Authorization: 'Bearer proxy' },
      credentials: 'same-origin',
      body: body == null ? undefined : (type === 'application/json' ? JSON.stringify(body) : body),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error || `${response.status}`);
    return answer;
  };
  const takeDrawing = async (file) => {
    root.classList.add('is-busy');
    toast(t('Reading the drawing…'));
    try {
      const { source, layers } = await api('POST', '/local/floorplan-dxf', file, 'application/octet-stream');
      chooseLayers(source, layers, null);
    } catch (error) {
      toast(error.message);
    } finally {
      root.classList.remove('is-busy');
    }
  };
  // a room plan (SVG with rooms): kept by the server after a check; the rooms are matched to zones by name
  const takeRoomPlan = async (file) => {
    root.classList.add('is-busy');
    try {
      const { image, rooms } = await api('POST', '/local/floorplan-svg', file, 'image/svg+xml');
      const f = floor();
      f.image = image;
      f.rooms = true;
      delete f.dxf;
      zoomed = null;
      save(true);
      drawBar();
      drawFloor();
      linkRooms(f, rooms);
      save(true);
      const missing = rooms.filter((name) => !zoneOfRoom(f, name));
      toast(missing.length ? t('Rooms without a zone of the same name: {names}', { names: missing.join(', ') }) : t('{count} rooms linked to their zones', { count: rooms.length }));
    } catch (error) {
      toast(error.message);
    } finally {
      root.classList.remove('is-busy');
    }
  };
  // which layers, and in which colour the lines; then the floor gets the drawn plan
  const chooseLayers = async (source, layers, current) => {
    if (!layers) {
      try {
        ({ layers } = await api('GET', `/local/floorplan-dxf?source=${encodeURIComponent(source)}`));
      } catch (error) {
        return toast(error.message);
      }
    }
    const on = new Set(current ? current.layers : layers.filter((layer) => layer.on).map((layer) => layer.name));
    let lines = current?.lines ?? 'light';
    const dialog = el('dialog', 'widget-settings fp-picker');
    const header = el('div', 'ws-header');
    const close = el('button', 'sheet-close', '×');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    header.append(close, el('h2', 'ws-title', t('Layers of the drawing')), el('span', 'ws-action-spacer'));
    const content = el('div', 'ws-content');
    const quick = el('div', 'fp-quick');
    const all = el('button', 'round-button', t('All'));
    const none = el('button', 'round-button', t('None'));
    [all, none].forEach((b) => { b.type = 'button'; quick.append(b); });
    const list = el('div', 'ws-group fp-list');
    const boxes = layers.map((layer) => {
      const row = el('label', 'ws-row fp-layer');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = on.has(layer.name);
      box.value = layer.name;
      row.append(box, el('span', 'ws-label', layer.name), el('span', 'ws-value', String(layer.count)));
      list.append(row);
      return box;
    });
    all.addEventListener('click', () => boxes.forEach((b) => { b.checked = true; }));
    none.addEventListener('click', () => boxes.forEach((b) => { b.checked = false; }));
    const colours = el('div', 'fp-colours');
    for (const [id, label] of [['light', t('Light lines')], ['dark', t('Dark lines on white')], ['colors', t('Colours of the drawing')]]) {
      const choice = el('label', 'fp-colour');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'fp-lines';
      radio.checked = id === lines;
      radio.addEventListener('change', () => { lines = id; });
      choice.append(radio, el('span', null, label));
      colours.append(choice);
    }
    const make = el('button', 'round-button primary edit-extra-confirm', t('Make the plan'));
    make.type = 'button';
    make.addEventListener('click', async () => {
      const chosen = boxes.filter((b) => b.checked).map((b) => b.value);
      if (chosen.length === 0) return toast(t('Choose at least one layer'));
      make.disabled = true;
      try {
        const { image } = await api('POST', '/local/floorplan-dxf/render', { source, layers: chosen, lines });
        floor().image = image;
        floor().dxf = { source, layers: chosen, lines };
        save(true);
        dialog.close();
        drawBar();
        drawFloor();
      } catch (error) {
        toast(error.message);
        make.disabled = false;
      }
    });
    content.append(el('p', 'ws-hint', t('Leave out what makes the plan busy, such as dimensions, hatching or furniture.')), quick, list,
      el('h3', 'ws-section', t('Lines')), colours, make);
    dialog.append(header, content);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    document.body.append(dialog);
    dialog.showModal();
  };

  // ----- the floor: picture and devices -----
  let markerCleanups = [];
  let roomCleanups = [];
  let autoCleanups = [];
  const drawFloor = () => {
    markerCleanups.forEach((fn) => fn?.());
    roomCleanups.forEach((fn) => fn?.());
    autoCleanups.forEach((fn) => fn?.());
    markerCleanups = [];
    roomCleanups = [];
    autoCleanups = [];
    clearSelection();
    autoMarkers = [];
    layer.replaceChildren();
    badges.replaceChildren();
    roomHolder.replaceChildren();
    planSvg = null;
    rooms = [];
    const f = floor();
    const isRooms = f?.rooms === true && Boolean(f.image);
    root.classList.toggle('has-rooms', isRooms);
    stage.classList.toggle('is-empty', !f?.image);
    picture.hidden = isRooms;
    if (f?.image && !isRooms) picture.src = backgroundUrl(f.image); else picture.removeAttribute('src');
    if (!isRooms) {
      zoomed = null;
      stage.style.width = '';
      stage.style.height = '';
      applyZoom();
    }
    const empty = root.querySelector('.fp-empty');
    empty?.remove();
    if (!f?.image) {
      const hint = el('div', 'fp-empty', isEditing() ? t('Drop a picture, a room plan (SVG) or a DXF drawing of this floor here, or use Plan picture') : t('No plan yet: tap Edit, then drop a picture of this floor here'));
      stageWrap.append(hint);
    }
    for (const marker of f?.markers ?? []) drawMarker(marker);
    if (isRooms) showRoomPlan(f).catch((error) => toast(error.message));
  };

  // ----- a room plan: the SVG inline, one badge per room, zoom on a room -----
  const normal = (name) => String(name ?? '').trim().toLowerCase();
  const zoneByName = (name) => Object.values(state.data.zones ?? {}).find((zone) => normal(zone.name) === normal(name));
  // a room's zone: kept per floor by zone id (f.roomZones[room name in the plan]), so that renaming the zone in
  // Homey keeps the link; a room without a link is matched by name once, and that link is kept from then on.
  // '' means: deliberately no zone.
  const linkRooms = (f, names) => {
    const zones = state.data.zones ?? {};
    let changed = false;
    f.roomZones ??= {};
    for (const name of names) {
      const kept = f.roomZones[name];
      if (kept === '' || (kept && zones[kept])) continue;
      const zone = zoneByName(name);
      if (zone) {
        f.roomZones[name] = zone.id;
        changed = true;
      }
    }
    return changed;
  };
  const zoneOfRoom = (f, name) => {
    const id = f.roomZones?.[name];
    return id ? state.data.zones?.[id] ?? null : null;
  };
  let loadToken = 0;
  const showRoomPlan = async (f) => {
    const token = ++loadToken;
    const response = await fetch(backgroundUrl(f.image), { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`${response.status}`);
    const text = await response.text();
    if (token !== loadToken || floor() !== f) return;
    const parsed = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
    if (parsed.nodeName !== 'svg') throw new Error(t('The room plan could not be read'));
    // only shapes: nothing that runs or loads (the server checked this too)
    parsed.querySelectorAll('script, foreignObject, iframe, a, image, use').forEach((node) => node.remove());
    parsed.querySelectorAll('*').forEach((node) => [...node.attributes].forEach((attribute) => {
      if (/^on/i.test(attribute.name) || /href$/i.test(attribute.name)) node.removeAttribute(attribute.name);
    }));
    // its own styles only for the plan (inline, a <style> would apply to the whole page)
    parsed.querySelectorAll('style').forEach((style) => {
      style.textContent = style.textContent.replace(/(^|})\s*([^{}@]+)\{/g, (m, end, selectors) =>
        `${end}${selectors.split(',').map((sel) => `.fp-plan ${sel.trim()}`).join(',')}{`);
    });
    const svg = document.importNode(parsed, true);
    svg.classList.add('fp-plan');
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    roomHolder.replaceChildren(svg);
    planSvg = svg;
    const vb = svg.viewBox.baseVal;
    const labels = [...svg.querySelectorAll('#labels text')];
    rooms = [...svg.querySelectorAll('.room[data-name]')].map((path) => {
      const name = path.dataset.name;
      const [x0, y0, x1, y1] = String(path.dataset.bbox ?? '').split(',').map(Number);
      let box;
      if ([x0, y0, x1, y1].every(Number.isFinite)) {
        // data-bbox in drawing units with y up (the rooms are drawn mirrored: scale(1,-1))
        box = { u0: (x0 - vb.x) / vb.width, u1: (x1 - vb.x) / vb.width, v0: (-y1 - vb.y) / vb.height, v1: (-y0 - vb.y) / vb.height };
      } else {
        const b = path.getBBox();
        box = { u0: (b.x - vb.x) / vb.width, u1: (b.x + b.width - vb.x) / vb.width, v0: (b.y - vb.y) / vb.height, v1: (b.y + b.height - vb.y) / vb.height };
      }
      const label = labels.find((text) => normal(text.textContent) === normal(name));
      const turned = label?.getAttribute('transform')?.includes('rotate');
      const at = label && !turned
        ? { u: (Number(label.getAttribute('x')) - vb.x) / vb.width, v: (Number(label.getAttribute('y')) - vb.y) / vb.height, below: true }
        : { u: (box.u0 + box.u1) / 2, v: (box.v0 + box.v1) / 2 + (turned ? 0.12 * (box.v1 - box.v0) : 0), below: false };
      return { name, path, box, at, label };
    });
    // the links to the zones (a new room found by its name is kept), and each label shows its zone's name now
    if (linkRooms(f, rooms.map((room) => room.name))) save();
    for (const room of rooms) {
      room.zone = zoneOfRoom(f, room.name);
      if (room.label && room.zone && room.label.textContent !== room.zone.name) room.label.textContent = room.zone.name;
    }
    for (const room of rooms) drawBadge(room);
    fit();
    if (zoomed) {
      const again = rooms.find((room) => room.name === zoomed.name);
      if (again) zoomTo(again, false); else zoomOut();
    }
  };

  // the stage gets the plan's shape, as large as fits
  const fit = () => {
    if (!planSvg) return;
    const vb = planSvg.viewBox.baseVal;
    if (!(vb.width > 0 && vb.height > 0)) return;
    const ratio = vb.width / vb.height;
    const width = Math.min(stageWrap.clientWidth, stageWrap.clientHeight * ratio);
    stage.style.width = `${Math.floor(width)}px`;
    stage.style.height = `${Math.floor(width / ratio)}px`;
    applyZoom(false);
  };
  const resizer = new ResizeObserver(() => fit());
  resizer.observe(stageWrap);
  cleanups.push(() => resizer.disconnect());

  // one badge per room: lights on of all lights, the temperature, red for an alarm or an open door or window
  const drawBadge = (room) => {
    if (!room.zone) return;
    const devices = zoneDevices(room.zone.id, { recursive: true });
    if (devices.length === 0) return;
    const badge = el('button', `fp-badge${room.at.below ? ' is-below' : ''}`);
    badge.type = 'button';
    badge.style.left = `${room.at.u * 100}%`;
    badge.style.top = `${room.at.v * 100}%`;
    const update = () => {
      const lights = devices.filter((device) => isClass(device, 'light') && device.capabilitiesObj?.onoff && device.available !== false);
      const on = lights.filter((device) => device.capabilitiesObj.onoff.value === true).length;
      const { temperature } = zoneClimate(devices);
      const alarm = devices.some((device) => {
        const caps = device.capabilitiesObj ?? {};
        return caps.alarm_smoke?.value || caps.alarm_fire?.value || caps.alarm_water?.value || caps.alarm_co?.value || caps.alarm_contact?.value;
      });
      const motion = devices.some((device) => device.capabilitiesObj?.alarm_motion?.value);
      badge.replaceChildren();
      if (lights.length) badge.append(el('span', `fp-badge-lights${on ? ' is-on' : ''}`, `${on}/${lights.length}`));
      if (temperature != null) badge.append(el('span', 'fp-badge-temp', `${temperature.toFixed(1).replace('.', ',')}°`));
      if (!lights.length && temperature == null) badge.append(el('span', 'fp-badge-count', String(devices.length)));
      badge.dataset.alarm = alarm ? 'true' : 'false';
      badge.dataset.motion = motion ? 'true' : 'false';
      room.path.classList.toggle('is-lit', on > 0);
      badge.setAttribute('aria-label', `${room.name}: ${lights.length ? t('{on} of {count} lights on', { on, count: lights.length }) : ''}${temperature != null ? `, ${temperature.toFixed(1)}°` : ''}`);
    };
    update();
    for (const device of devices) roomCleanups.push(watchDevice(device, update));
    badge.addEventListener('click', (event) => {
      event.stopPropagation();
      zoomTo(room);
    });
    badges.append(badge);
  };

  // tap a room: zoom in; tap outside it (or Overview, Escape): zoom out; hold a room: the sheet of its lights
  let roomPress = null;
  roomHolder.addEventListener('pointerdown', (event) => {
    const path = event.target.closest?.('.room');
    const room = path && rooms.find((r) => r.path === path);
    roomPress = { x: event.clientX, y: event.clientY, room, held: false };
    if (room?.zone && !isEditing()) roomPress.timer = setTimeout(() => { roomPress.held = true; openZoneSheet('lights', room.zone.id); }, 600);
    else if (room && isEditing()) roomPress.timer = setTimeout(() => { roomPress.held = true; pickZone(room.name); }, 600);
  });
  roomHolder.addEventListener('pointermove', (event) => {
    if (roomPress && Math.hypot(event.clientX - roomPress.x, event.clientY - roomPress.y) > 8) clearTimeout(roomPress.timer);
  });
  roomHolder.addEventListener('pointerup', (event) => {
    if (!roomPress) return;
    clearTimeout(roomPress.timer);
    const { room, held, x, y } = roomPress;
    roomPress = null;
    if (held || suppressTap || Math.hypot(event.clientX - x, event.clientY - y) > 8) return;
    if (!room || (zoomed && zoomed.name === room.name)) return zoomed ? zoomOut() : undefined;
    zoomTo(room);
  });
  roomHolder.addEventListener('pointercancel', () => { if (roomPress) clearTimeout(roomPress.timer); roomPress = null; });
  // a tap next to the plan while zoomed in
  stageWrap.addEventListener('click', (event) => {
    if (zoomed && event.target === stageWrap && !suppressTap && !isEditing()) zoomOut();
  });
  const onKey = (event) => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (selected.size) clearSelection();
    else if (zoomed) zoomOut();
  };
  document.addEventListener('keydown', onKey);
  cleanups.push(() => document.removeEventListener('keydown', onKey));

  // where devices may go (0..1 is the plan's frame): with a room plan as far as its rooms reach (a garden
  // around the house), otherwise the picture
  const bounds = () => {
    const b = { u0: 0, v0: 0, u1: 1, v1: 1 };
    if (floor()?.rooms !== true) return b;
    for (const room of rooms) {
      b.u0 = Math.min(b.u0, room.box.u0);
      b.v0 = Math.min(b.v0, room.box.v0);
      b.u1 = Math.max(b.u1, room.box.u1);
      b.v1 = Math.max(b.v1, room.box.v1);
    }
    // a little margin: a device's dot (above its name) can sit right on the outer boundary
    const mu = (b.u1 - b.u0) * 0.02;
    const mv = (b.v1 - b.v0) * 0.04;
    return { u0: b.u0 - mu, v0: b.v0 - mv, u1: b.u1 + mu, v1: b.v1 + mv };
  };
  // is a point (0..1 on the plan) inside a room's shape
  const pointInRoom = (path, x, y) => {
    const vb = planSvg?.viewBox.baseVal;
    if (!path || !vb || typeof path.isPointInFill !== 'function') return true;
    try {
      return path.isPointInFill(new DOMPoint(vb.x + x * vb.width, -(vb.y + y * vb.height)));
    } catch {
      return true;
    }
  };
  // zoomed in on a room: only its devices (of its zone, or placed inside it); the others wait for the overview
  const showRoomMarkers = () => {
    const room = zoomed && rooms.find((r) => r.name === zoomed.name);
    const inZone = new Set(room?.zone ? zoneDevices(room.zone.id, { recursive: true }).map((d) => d.id) : []);
    for (const marker of [...(floor()?.markers ?? []), ...autoMarkers]) {
      const node = nodeOf.get(marker);
      if (!node) continue;
      const show = !room || marker.auto || inZone.has(marker.deviceId) || pointInRoom(room.path, marker.x, marker.y);
      node.classList.toggle('is-elsewhere', !show);
      if (!show && selected.has(marker)) {
        selected.delete(marker);
        node.classList.remove('is-selected');
      }
    }
    drawAlignBar();
  };
  const zoomTo = (room, animate = true) => {
    zoomed = { name: room.name, zoneId: room.zone?.id ?? null, box: room.box };
    rooms.forEach((r) => r.path.classList.toggle('is-focus', r === room));
    root.classList.add('is-zoomed');
    applyZoom(animate);
    drawAutoMarkers();
    showRoomMarkers();
    drawBar();
  };
  const zoomOut = () => {
    zoomed = null;
    rooms.forEach((r) => r.path.classList.remove('is-focus'));
    root.classList.remove('is-zoomed');
    applyZoom(true);
    drawAutoMarkers();
    showRoomMarkers();
    drawBar();
  };
  const applyZoom = (animate = true) => {
    stage.classList.toggle('is-animated', animate);
    if (!zoomed) {
      stage.style.transform = '';
      stage.style.setProperty('--fp-zoom', '1');
      return;
    }
    const W = stage.offsetWidth;
    const H = stage.offsetHeight;
    const { u0, v0, u1, v1 } = zoomed.box;
    // a room larger than the plan's frame (a garden around the house): zoomed out to show it whole
    const scale = Math.max(0.15, Math.min(stageWrap.clientWidth * 0.92 / ((u1 - u0) * W), stageWrap.clientHeight * 0.92 / ((v1 - v0) * H), 8));
    const x = stageWrap.clientWidth / 2 - stage.offsetLeft - scale * ((u0 + u1) / 2) * W;
    const y = stageWrap.clientHeight / 2 - stage.offsetTop - scale * ((v0 + v1) / 2) * H;
    stage.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    stage.style.setProperty('--fp-zoom', String(scale));
  };

  // zoomed in on a room: its devices that are not placed on this floor yet, laid out in a grid in the room (not
  // kept; in edit mode, drag one to keep it there)
  const drawAutoMarkers = () => {
    autoCleanups.forEach((fn) => fn?.());
    autoCleanups = [];
    layer.querySelectorAll('.fp-marker.is-auto').forEach((node) => node.remove());
    for (const marker of autoMarkers) selected.delete(marker);
    drawAlignBar();
    autoMarkers = [];
    if (!zoomed?.zoneId) return;
    // placed on a floor, or taken off this one: not laid out
    const placed = new Set([...plan.floors.flatMap((f) => f.markers.map((m) => m.deviceId)), ...(floor()?.hidden ?? [])]);
    const devices = zoneDevices(zoomed.zoneId, { recursive: true }).filter((device) => !placed.has(device.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (devices.length === 0) return;
    const { u0, v0, u1, v1 } = zoomed.box;
    const W = stage.offsetWidth * (u1 - u0);
    const H = stage.offsetHeight * (v1 - v0);
    // a grid over the room, only the spots that lie in it (a room can be L-shaped, or a garden around the house)
    const path = rooms.find((room) => room.name === zoomed.name)?.path;
    const inRoom = (x, y) => pointInRoom(path, x, y);
    let spots = [];
    for (let density = 1; density <= 4 && spots.length < devices.length; density += 1) {
      const n = devices.length * density * density;
      const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * W / Math.max(H, 1)))));
      const rows = Math.ceil(n / cols);
      spots = [];
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const x = u0 + (u1 - u0) * (0.12 + 0.76 * (cols === 1 ? 0.5 : col / (cols - 1)));
          const y = v0 + (v1 - v0) * (0.18 + 0.64 * (rows === 1 ? 0.5 : row / (rows - 1)));
          if (inRoom(x, y)) spots.push({ x, y });
        }
      }
    }
    if (spots.length === 0) spots = [{ x: (u0 + u1) / 2, y: (v0 + v1) / 2 }];
    devices.forEach((device, i) => {
      // spread over the spots that are free
      const spot = spots[Math.min(spots.length - 1, Math.floor((i + 0.5) * spots.length / devices.length))];
      const marker = {
        id: `auto-${device.id}`.slice(0, 64),
        deviceId: device.id,
        x: spot.x,
        y: spot.y,
        auto: true,
      };
      autoMarkers.push(marker);
      drawMarker(marker, autoCleanups);
    });
  };

  // ----- in edit mode: drag a frame over the plan to select devices, then drag one of them to move them all -----
  const selected = new Set();
  const nodeOf = new WeakMap();
  // the reference: the device nearest to where the frame was started (or the one tapped); it stays put when lining up
  let anchor = null;
  const setAnchor = (marker) => {
    if (anchor) nodeOf.get(anchor)?.classList.remove('is-anchor');
    anchor = marker;
    if (anchor) nodeOf.get(anchor)?.classList.add('is-anchor');
  };
  const clearSelection = () => {
    for (const marker of selected) nodeOf.get(marker)?.classList.remove('is-selected');
    selected.clear();
    setAnchor(null);
    drawAlignBar();
  };
  const select = (marker) => {
    selected.add(marker);
    nodeOf.get(marker)?.classList.add('is-selected');
    drawAlignBar();
  };
  // a device laid out in a room (not kept) that is moved: from now on kept there
  const keep = (marker) => {
    if (!marker.auto) return;
    delete marker.auto;
    marker.id = newId();
    floor().markers.push(marker);
    autoMarkers = autoMarkers.filter((a) => a !== marker);
    nodeOf.get(marker)?.classList.remove('is-auto');
  };

  // with two or more selected: a small bar to line them up (on the first, middle or last one) or space them evenly
  const ALIGN_ICON = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">${d}</svg>`;
  const ALIGNS = [
    { id: 'column', title: 'In one column with the reference', icon: '<path d="M12 3v18"/><rect x="6" y="5" width="12" height="4" rx="1"/><rect x="8" y="15" width="8" height="4" rx="1"/>' },
    { id: 'row', title: 'In one row with the reference', icon: '<path d="M3 12h18"/><rect x="5" y="6" width="4" height="12" rx="1"/><rect x="15" y="8" width="4" height="8" rx="1"/>' },
    { id: 'hspace', title: 'Space the columns evenly', icon: '<path d="M3 4v16M21 4v16"/><rect x="6" y="8" width="4" height="8" rx="1"/><rect x="14" y="8" width="4" height="8" rx="1"/>' },
    { id: 'vspace', title: 'Space the rows evenly', icon: '<path d="M4 3h16M4 21h16"/><rect x="8" y="6" width="8" height="4" rx="1"/><rect x="8" y="14" width="8" height="4" rx="1"/>' },
    { id: 'grid', title: 'Grid: rows and columns, evenly spaced', icon: '<rect x="4" y="4" width="5" height="5" rx="1"/><rect x="15" y="4" width="5" height="5" rx="1"/><rect x="4" y="15" width="5" height="5" rx="1"/><rect x="15" y="15" width="5" height="5" rx="1"/>' },
  ];
  const alignBar = el('div', 'fp-align');
  for (const action of ALIGNS) {
    const button = el('button', 'fp-align-button');
    button.type = 'button';
    button.dataset.align = action.id;
    button.title = t(action.title);
    button.setAttribute('aria-label', t(action.title));
    button.innerHTML = ALIGN_ICON(action.icon);
    button.addEventListener('pointerdown', (event) => event.stopPropagation());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      align(action.id);
    });
    alignBar.append(button);
  }
  const count = el('span', 'fp-align-count');
  alignBar.prepend(count);
  alignBar.hidden = true;
  stageWrap.append(alignBar);
  function drawAlignBar() {
    const n = selected.size;
    alignBar.hidden = !(isEditing() && n >= 2);
    count.textContent = t('{count} selected', { count: n });
    alignBar.querySelectorAll('[data-align$="space"], [data-align="grid"]').forEach((button) => { button.disabled = n < 3; });
  }
  // groups of values that lie close together (a column of devices, a row): split where the gaps are large
  const clusters = (items, key, size) => {
    const sorted = [...items].sort((a, b) => a[key] - b[key]);
    const gaps = sorted.slice(1).map((m, i) => (m[key] - sorted[i][key]) * size);
    const split = Math.max(28, 0.4 * Math.max(0, ...gaps));
    const groups = [[sorted[0]]];
    sorted.slice(1).forEach((m, i) => { if (gaps[i] > split) groups.push([m]); else groups.at(-1).push(m); });
    return groups;
  };
  const mean = (list, key) => list.reduce((sum, m) => sum + m[key], 0) / list.length;
  // columns and rows of the selection: clear columns (or rows) first, the rows (or columns) then by order within them
  const gridOf = (list) => {
    const W = stage.offsetWidth || 1;
    const H = stage.offsetHeight || 1;
    let cols = clusters(list, 'x', W);
    let rows = clusters(list, 'y', H);
    const clear = (groups) => groups.length > 1 && groups.length < list.length;
    const byRank = (groups, key) => {
      const depth = Math.max(...groups.map((g) => g.length));
      const out = Array.from({ length: depth }, () => []);
      for (const g of groups) {
        const sorted = [...g].sort((a, b) => a[key] - b[key]);
        // a shorter column: each device to the row nearest to it
        sorted.forEach((m, i) => out[g.length === depth ? i : Math.round(i * (depth - 1) / Math.max(1, g.length - 1))].push(m));
      }
      return out.filter((g) => g.length);
    };
    if (clear(cols) && !clear(rows)) rows = byRank(cols, 'y');
    else if (clear(rows) && !clear(cols)) cols = byRank(rows, 'x');
    return { cols, rows };
  };
  // evenly spaced between the first and the last group, then all moved so that the reference stays where it is
  const spread = (groups, key, ref) => {
    if (groups.length < 2) return;
    const means = groups.map((g) => mean(g, key)).sort((a, b) => a - b);
    const ordered = [...groups].sort((a, b) => mean(a, key) - mean(b, key));
    const step = (means.at(-1) - means[0]) / (ordered.length - 1);
    const target = new Map();
    ordered.forEach((g, i) => g.forEach((m) => target.set(m, means[0] + i * step)));
    const shift = ref && target.has(ref) ? ref[key] - target.get(ref) : 0;
    const b = bounds();
    const [lo, hi] = key === 'x' ? [b.u0, b.u1] : [b.v0, b.v1];
    for (const [m, value] of target) m[key] = Math.min(hi, Math.max(lo, value + shift));
  };
  const align = (how) => {
    const list = [...selected];
    if (list.length < 2) return;
    const ref = anchor && selected.has(anchor) ? anchor : list[0];
    if (how === 'column') for (const m of list) m.x = ref.x;
    else if (how === 'row') for (const m of list) m.y = ref.y;
    else {
      if (list.length < 3) return;
      const { cols, rows } = gridOf(list);
      // a single line of devices: spaced along it
      if (how === 'hspace' || how === 'grid') spread(cols.length > 1 ? cols : list.map((m) => [m]), 'x', ref);
      if (how === 'vspace' || how === 'grid') spread(rows.length > 1 ? rows : list.map((m) => [m]), 'y', ref);
      if (how === 'grid') {
        // each row and each column on one line, through the reference's row and column
        for (const g of cols) { const x = g.includes(ref) ? ref.x : mean(g, 'x'); g.forEach((m) => { m.x = x; }); }
        for (const g of rows) { const y = g.includes(ref) ? ref.y : mean(g, 'y'); g.forEach((m) => { m.y = y; }); }
      }
    }
    for (const m of list) {
      keep(m);
      const n = nodeOf.get(m);
      if (!n) continue;
      n.classList.add('is-aligning');
      n.style.left = `${m.x * 100}%`;
      n.style.top = `${m.y * 100}%`;
      setTimeout(() => n.classList.remove('is-aligning'), 300);
    }
    save();
  };
  let lasso = null;
  stage.addEventListener('pointerdown', (event) => {
    if (!isEditing() || event.button !== 0 || event.target.closest('.fp-marker, .fp-badge')) return;
    const wrapBox = stageWrap.getBoundingClientRect();
    const scale = wrapBox.width / (stageWrap.offsetWidth || 1);
    lasso = { x: event.clientX, y: event.clientY, wrapBox, scale, node: null, add: event.shiftKey || event.ctrlKey || event.metaKey };
    window.addEventListener('pointermove', lassoMove);
    window.addEventListener('pointerup', lassoEnd);
    window.addEventListener('pointercancel', lassoEnd);
  });
  const lassoRect = (event) => ({
    left: Math.min(lasso.x, event.clientX), right: Math.max(lasso.x, event.clientX),
    top: Math.min(lasso.y, event.clientY), bottom: Math.max(lasso.y, event.clientY),
  });
  const lassoMove = (event) => {
    if (!lasso) return;
    if (!lasso.node) {
      if (Math.hypot(event.clientX - lasso.x, event.clientY - lasso.y) < 8) return;
      lasso.node = el('div', 'fp-lasso');
      stageWrap.append(lasso.node);
      if (!lasso.add) clearSelection();
    }
    event.preventDefault();
    const r = lassoRect(event);
    Object.assign(lasso.node.style, {
      left: `${(r.left - lasso.wrapBox.left) / lasso.scale + stageWrap.scrollLeft}px`,
      top: `${(r.top - lasso.wrapBox.top) / lasso.scale + stageWrap.scrollTop}px`,
      width: `${(r.right - r.left) / lasso.scale}px`,
      height: `${(r.bottom - r.top) / lasso.scale}px`,
    });
  };
  const lassoEnd = (event) => {
    window.removeEventListener('pointermove', lassoMove);
    window.removeEventListener('pointerup', lassoEnd);
    window.removeEventListener('pointercancel', lassoEnd);
    if (!lasso) return;
    const { node } = lasso;
    if (node) {
      const r = lassoRect(event);
      for (const marker of [...(floor()?.markers ?? []), ...autoMarkers]) {
        if (nodeOf.get(marker)?.classList.contains('is-elsewhere')) continue;
        const b = nodeOf.get(marker)?.querySelector('.fp-dot')?.getBoundingClientRect();
        if (!b) continue;
        const x = b.left + b.width / 2;
        const y = b.top + b.height / 2;
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          select(marker);
          const distance = Math.hypot(x - lasso.x, y - lasso.y);
          if (!lasso.near || distance < lasso.near.distance) lasso.near = { marker, distance };
        }
      }
      if (!anchor || !selected.has(anchor)) setAnchor(lasso.near?.marker ?? null);
      node.remove();
      // the frame was no tap: no zoom on the room under it
      suppressTap = true;
      setTimeout(() => { suppressTap = false; }, 0);
    } else if (!lasso.add) {
      clearSelection();
    }
    lasso = null;
  };
  let suppressTap = false;
  let autoMarkers = [];
  cleanups.push(() => lassoEnd({ clientX: 0, clientY: 0 }));

  const drawMarker = (marker, cleanupList = markerCleanups) => {
    const device = state.data.devices?.[marker.deviceId];
    const node = el('div', `fp-marker${marker.auto ? ' is-auto' : ''}`);
    node.dataset.device = marker.deviceId;
    nodeOf.set(marker, node);
    if (selected.has(marker)) node.classList.add('is-selected');
    if (anchor === marker) node.classList.add('is-anchor');
    node.style.left = `${marker.x * 100}%`;
    node.style.top = `${marker.y * 100}%`;
    const dot = el('button', 'fp-dot');
    dot.type = 'button';
    const label = el('span', 'fp-label');
    const remove = el('button', 'fp-remove fp-edit-only', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', t('Remove'));
    // what a tap does, per device (edit mode): switch it, or open its settings
    const mode = el('button', 'fp-mode fp-edit-only');
    mode.type = 'button';
    const showMode = () => {
      const switches = device ? tapSwitches(marker, device) : false;
      mode.textContent = switches ? '⏻' : '☰';
      mode.title = switches ? t('A tap switches it on or off (tap here for its settings instead)') : t('A tap opens its settings (tap here to switch it instead)');
      mode.setAttribute('aria-label', mode.title);
    };
    showMode();
    mode.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!device) return;
      marker.tap = tapSwitches(marker, device) ? 'sheet' : 'switch';
      showMode();
      save(true);
    });
    node.append(dot, label, remove, mode);
    layer.append(node);
    if (!device) {
      node.classList.add('is-gone');
      label.textContent = t('Device not found');
    }
    const update = () => {
      if (!device) return;
      const s = markerState(device);
      node.dataset.kind = s.kind;
      dot.replaceChildren(s.kind === 'temp' ? el('span', 'fp-temp', s.text) : s.gate ? gateIcon(s.gate) : deviceIcon(device, 'fp-icon'));
      label.textContent = '';
      label.append(el('span', 'fp-name', device.name));
      // the dim level fills the symbol from below (as a text it made the device jump up)
      if (s.dim != null) {
        node.dataset.dim = String(s.dim);
        node.style.setProperty('--dim', `${s.dim}%`);
      } else {
        delete node.dataset.dim;
        node.style.removeProperty('--dim');
      }
      const extra = s.kind === 'temp' ? null : s.text;
      if (extra) label.append(el('span', 'fp-extra', extra));
      dot.title = s.dim != null ? `${device.name} · ${s.dim}%` : device.name;
      dot.setAttribute('aria-label', `${device.name}${s.label ? `, ${s.label}` : ''}${s.dim != null ? `, ${s.dim}%` : ''}`);
    };
    update();
    if (device) cleanupList.push(watchDevice(device, update));
    // a gate: also follow its end-position sensors
    if (device) for (const sensor of Object.values(gateSensors(device))) cleanupList.push(watchDevice(sensor, update));

    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      const f = floor();
      if (marker.auto) {
        autoMarkers = autoMarkers.filter((a) => a !== marker);
      } else {
        f.markers = f.markers.filter((m) => m.id !== marker.id);
      }
      // taken off: it does not come back in the room's grid (until it is added again)
      if (!f.markers.some((m) => m.deviceId === marker.deviceId)) f.hidden = [...new Set([...(f.hidden ?? []), marker.deviceId])];
      selected.delete(marker);
      if (anchor === marker) setAnchor([...selected][0] ?? null);
      drawAlignBar();
      node.remove();
      save(true);
    });

    // tap: on or off (or the sheet), hold: the sheet; in edit mode: drag
    let press = null;
    dot.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dot.setPointerCapture(event.pointerId);
      const box = stage.getBoundingClientRect();
      press = { x: event.clientX, y: event.clientY, moved: false, box, held: false };
      if (isEditing()) {
        // drag one of the selected devices: all of them go along; another device: only that one
        if (!selected.has(marker)) clearSelection();
        const group = selected.size > 1 ? [...selected] : [marker];
        press.group = group.map((m) => ({ m, x: m.x, y: m.y }));
        press.bounds = bounds();
      }
      if (!isEditing() && device) press.timer = setTimeout(() => { press.held = true; openDeviceSheet(device); }, 550);
    });
    dot.addEventListener('pointermove', (event) => {
      if (!press) return;
      const far = Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6;
      if (far) { press.moved = true; clearTimeout(press.timer); }
      if (!isEditing() || !press.moved) return;
      // the move, kept so that the whole group stays on the plan
      let dx = (event.clientX - press.x) / press.box.width;
      let dy = (event.clientY - press.y) / press.box.height;
      for (const g of press.group) {
        dx = Math.min(press.bounds.u1 - g.x, Math.max(press.bounds.u0 - g.x, dx));
        dy = Math.min(press.bounds.v1 - g.y, Math.max(press.bounds.v0 - g.y, dy));
      }
      for (const g of press.group) {
        g.m.x = g.x + dx;
        g.m.y = g.y + dy;
        const n = nodeOf.get(g.m);
        if (!n) continue;
        n.style.left = `${g.m.x * 100}%`;
        n.style.top = `${g.m.y * 100}%`;
        n.classList.add('is-dragging');
      }
    });
    const end = () => {
      if (!press) return;
      clearTimeout(press.timer);
      const { moved, held, group = [{ m: marker }] } = press;
      press = null;
      for (const g of group) nodeOf.get(g.m)?.classList.remove('is-dragging');
      if (isEditing()) {
        if (moved) {
          for (const { m } of group) keep(m);
          save();
        } else if (selected.has(marker)) {
          setAnchor(marker);
        }
        return;
      }
      if (moved || held || !device) return;
      const quick = tapSwitches(marker, device) ? quickActionCapability(device) : null;
      if (quick) setCapability(device, quick.id, !quick.value, update);
      else openDeviceSheet(device);
    };
    dot.addEventListener('pointerup', end);
    dot.addEventListener('pointercancel', () => {
      if (press) clearTimeout(press.timer);
      for (const g of press?.group ?? []) nodeOf.get(g.m)?.classList.remove('is-dragging');
      press = null;
      node.classList.remove('is-dragging');
    });
    dot.addEventListener('contextmenu', (event) => event.preventDefault());
  };

  // ----- adding a device: a list with a search field, the device lands in the middle -----
  // choose the Homey zone of a room of the plan (edit mode)
  const pickZone = (roomName) => {
    const f = floor();
    const zones = state.data.zones ?? {};
    const path = (zone) => {
      const names = [];
      for (let z = zone, i = 0; z && i < 10; z = zones[z.parent], i += 1) names.unshift(z.name);
      return names;
    };
    const dialog = el('dialog', 'widget-settings fp-picker');
    const header = el('div', 'ws-header');
    const close = el('button', 'sheet-close', '×');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    header.append(close, el('h2', 'ws-title', t('Zone of {room}', { room: roomName })), el('span', 'ws-action-spacer'));
    const content = el('div', 'ws-content');
    const list = el('div', 'ws-group fp-list');
    content.append(list);
    dialog.append(header, content);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    const current = f.roomZones?.[roomName] ?? '';
    const choose = (zoneId) => {
      f.roomZones = { ...(f.roomZones ?? {}), [roomName]: zoneId };
      save(true);
      dialog.close();
      drawFloor();
      drawBar();
    };
    const row = (text, sub, zoneId, depth = 0) => {
      const button = el('button', 'ws-row');
      button.type = 'button';
      button.style.paddingLeft = `${16 + depth * 18}px`;
      button.append(el('span', 'ws-label', text), el('span', 'ws-value', `${sub}${zoneId === current ? ' ✓' : ''}`));
      button.addEventListener('click', () => choose(zoneId));
      return button;
    };
    list.append(row(t('No zone'), '', ''));
    const sorted = Object.values(zones).map((zone) => ({ zone, path: path(zone) }))
      .sort((a, b) => a.path.join('\u0000').localeCompare(b.path.join('\u0000')));
    for (const { zone, path: names } of sorted) list.append(row(zone.name, '', zone.id, names.length - 1));
    document.body.append(dialog);
    dialog.showModal();
  };

  const pickDevice = () => {
    const dialog = el('dialog', 'widget-settings fp-picker');
    const header = el('div', 'ws-header');
    const close = el('button', 'sheet-close', '×');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    const title = el('h2', 'ws-title', t('Add device'));
    const add = el('button', 'ws-action');
    add.type = 'button';
    add.innerHTML = CHECK_ICON;
    add.disabled = true;
    header.append(close, title, add);
    const content = el('div', 'ws-content');
    const search = el('input', 'ws-input');
    search.type = 'search';
    search.placeholder = t('Search');
    const list = el('div', 'ws-group fp-list');
    content.append(search, list);
    dialog.append(header, content);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    const placed = new Set(floor().markers.map((m) => m.deviceId));
    const zones = state.data.zones ?? {};
    const devices = Object.values(state.data.devices ?? {}).sort((a, b) => a.name.localeCompare(b.name));
    // tap rows to select several devices, then ✓ adds them all at once
    const selected = new Set();
    const update = () => {
      add.disabled = !selected.size;
      title.textContent = selected.size ? t('{count} selected', { count: selected.size }) : t('Add device');
    };
    add.addEventListener('click', () => {
      if (!selected.size) return;
      const at = zoomed?.box;
      const cx = at ? (at.u0 + at.u1) / 2 : 0.5;
      const cy = at ? (at.v0 + at.v1) / 2 : 0.5;
      const step = at ? Math.min(at.u1 - at.u0, at.v1 - at.v0) * 0.08 : 0.04;
      const ids = [...selected];
      const cols = Math.ceil(Math.sqrt(ids.length));
      const rows = Math.ceil(ids.length / cols);
      ids.forEach((deviceId, i) => {
        const x = cx + ((i % cols) - (cols - 1) / 2) * step;
        const y = cy + (Math.floor(i / cols) - (rows - 1) / 2) * step;
        const marker = { id: newId(), deviceId, x: Math.min(0.98, Math.max(0.02, x)), y: Math.min(0.98, Math.max(0.02, y)) };
        floor().markers.push(marker);
        if (floor().hidden) floor().hidden = floor().hidden.filter((id) => id !== deviceId);
        drawMarker(marker);
        layer.querySelector(`.fp-marker.is-auto[data-device="${CSS.escape(deviceId)}"]`)?.remove();
      });
      save(true);
      dialog.close();
      toast(t(ids.length > 1 ? 'Drag them to their place' : 'Drag it to its place'));
    });
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren(...devices
        .filter((d) => !q || d.name.toLowerCase().includes(q) || (zones[d.zone]?.name ?? '').toLowerCase().includes(q))
        .slice(0, 200)
        .map((d) => {
          const row = el('button', 'ws-row ws-item');
          row.type = 'button';
          const circle = el('span', 'ws-item-icon');
          circle.append(deviceIcon(d, 'ws-item-glyph'));
          row.append(circle, el('span', 'ws-label', d.name), el('span', 'ws-value', `${zones[d.zone]?.name ?? ''}${placed.has(d.id) ? ' ✓' : ''}`));
          row.classList.toggle('is-selected', selected.has(d.id));
          row.addEventListener('click', () => {
            if (selected.has(d.id)) selected.delete(d.id); else selected.add(d.id);
            row.classList.toggle('is-selected', selected.has(d.id));
            update();
          });
          return row;
        }));
    };
    search.addEventListener('input', draw);
    draw();
    document.body.append(dialog);
    dialog.showModal();
    search.focus();
  };

  // a new look when edit mode turns on or off
  const onEditing = () => drawFloor();
  document.addEventListener('editing-change', onEditing);
  cleanups.push(() => document.removeEventListener('editing-change', onEditing));

  drawBar();
  drawFloor();
  return () => {
    document.removeEventListener('keydown', onUndoKey);
    clearTimeout(saveTimer);
    loadToken += 1;
    markerCleanups.forEach((fn) => fn?.());
    roomCleanups.forEach((fn) => fn?.());
    autoCleanups.forEach((fn) => fn?.());
    cleanups.forEach((fn) => fn());
  };
}
