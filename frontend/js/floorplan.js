// Floor plans: a Homey dashboard shown full screen as plans (one per floor) instead of columns, with devices where
// they really are. Tap a light or switch to turn it on or off, hold it (or tap any other device) for its sheet. In edit
// mode: drop a plan on it, add devices, drag them into place, remove them, add or rename floors, show names or not.
// Only with the Docker proxy, which keeps the plans for every screen (server.js, /local/floorplans); the Homey app
// shows the dashboard as it is (empty).

import { backgroundUrl, uploadPicture } from './background-editor.js';
import { el, toast } from './dom.js';
import { deviceIcon, formatCapability, isClass, quickActionCapability, setCapability, watchDevice } from './devices.js';
import { t } from './i18n.js';
import { subscribe } from './realtime.js';
import { openDeviceSheet } from './sheets/device-sheet.js';
import { state } from './state.js';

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

function markerState(device) {
  const caps = device.capabilitiesObj ?? {};
  if (device.available === false) return { kind: 'off', label: t('No Response') };
  if (caps.alarm_smoke?.value || caps.alarm_fire?.value || caps.alarm_water?.value || caps.alarm_co?.value) return { kind: 'alarm' };
  if (caps.alarm_contact?.value) return { kind: 'open' };
  if (caps.alarm_motion?.value) return { kind: 'motion' };
  if (caps.locked) return { kind: caps.locked.value ? 'off' : 'open' };
  const temperature = temperatureOf(device);
  if (temperature && !caps.onoff) return { kind: 'temp', text: temperature };
  if (caps.onoff) {
    const on = caps.onoff.value === true;
    const dim = on && caps.dim?.value != null ? `${Math.round(caps.dim.value * 100)}%` : null;
    return { kind: on ? 'on' : 'off', text: temperature ?? null, dim };
  }
  if (caps.windowcoverings_set?.value != null) return { kind: 'off', text: formatCapability(caps.windowcoverings_set) };
  return { kind: 'off' };
}

// ----- the plan -----

// Draws the plan of a dashboard into `board`; returns a cleanup
export function renderFloorplan(board, dashboardId) {
  const cleanups = [];
  const plan = structuredClone(plans[dashboardId] ?? newFloorplan());
  let floorId = sessionStorage.getItem(`floorplan:${dashboardId}`);
  if (!plan.floors.some((floor) => floor.id === floorId)) floorId = plan.floors[0]?.id;
  const floor = () => plan.floors.find((f) => f.id === floorId);

  let saveTimer = null;
  const save = (now = false) => {
    clearTimeout(saveTimer);
    const run = () => saveFloorplan(dashboardId, plan).catch((error) => toast(error.message));
    if (now) run(); else saveTimer = setTimeout(run, 600);
  };

  const root = el('div', 'fp');
  root.classList.toggle('show-names', plan.showNames !== false);
  const bar = el('div', 'fp-bar');
  const stageWrap = el('div', 'fp-stage-wrap');
  const stage = el('div', 'fp-stage');
  const picture = el('img', 'fp-picture');
  picture.alt = '';
  picture.draggable = false;
  const layer = el('div', 'fp-markers');
  stage.append(picture, layer);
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
  chooser.accept = 'image/jpeg,image/png,image/webp,image/gif,.dxf';
  chooser.hidden = true;
  root.append(chooser);
  const takePicture = async (file) => {
    if (!file) return;
    if (/\.dxf$/i.test(file.name)) return takeDrawing(file);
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
    takePicture([...(event.dataTransfer?.files ?? [])].find((file) => file.type.startsWith('image/') || /\.dxf$/i.test(file.name)));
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
  const drawFloor = () => {
    markerCleanups.forEach((fn) => fn?.());
    markerCleanups = [];
    layer.replaceChildren();
    const f = floor();
    stage.classList.toggle('is-empty', !f?.image);
    if (f?.image) picture.src = backgroundUrl(f.image); else picture.removeAttribute('src');
    const empty = root.querySelector('.fp-empty');
    empty?.remove();
    if (!f?.image) {
      const hint = el('div', 'fp-empty', isEditing() ? t('Drop a picture or a DXF drawing of this floor here, or use Plan picture') : t('No plan yet: tap Edit, then drop a picture of this floor here'));
      stageWrap.append(hint);
    }
    for (const marker of f?.markers ?? []) drawMarker(marker);
  };

  const drawMarker = (marker) => {
    const device = state.data.devices?.[marker.deviceId];
    const node = el('div', 'fp-marker');
    node.style.left = `${marker.x * 100}%`;
    node.style.top = `${marker.y * 100}%`;
    const dot = el('button', 'fp-dot');
    dot.type = 'button';
    const label = el('span', 'fp-label');
    const remove = el('button', 'fp-remove fp-edit-only', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', t('Remove'));
    node.append(dot, label, remove);
    layer.append(node);
    if (!device) {
      node.classList.add('is-gone');
      label.textContent = t('Device not found');
    }
    const update = () => {
      if (!device) return;
      const s = markerState(device);
      node.dataset.kind = s.kind;
      dot.replaceChildren(s.kind === 'temp' ? el('span', 'fp-temp', s.text) : deviceIcon(device, 'fp-icon'));
      label.textContent = '';
      label.append(el('span', 'fp-name', device.name));
      const extra = s.kind === 'temp' ? null : (s.dim ?? s.text);
      if (extra) label.append(el('span', 'fp-extra', extra));
      dot.title = device.name;
      dot.setAttribute('aria-label', `${device.name}${s.label ? `, ${s.label}` : ''}`);
    };
    update();
    if (device) markerCleanups.push(watchDevice(device, update));

    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      floor().markers = floor().markers.filter((m) => m.id !== marker.id);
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
      if (!isEditing() && device) press.timer = setTimeout(() => { press.held = true; openDeviceSheet(device); }, 550);
    });
    dot.addEventListener('pointermove', (event) => {
      if (!press) return;
      const far = Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6;
      if (far) { press.moved = true; clearTimeout(press.timer); }
      if (!isEditing() || !press.moved) return;
      marker.x = Math.min(1, Math.max(0, (event.clientX - press.box.left) / press.box.width));
      marker.y = Math.min(1, Math.max(0, (event.clientY - press.box.top) / press.box.height));
      node.style.left = `${marker.x * 100}%`;
      node.style.top = `${marker.y * 100}%`;
      node.classList.add('is-dragging');
    });
    const end = () => {
      if (!press) return;
      clearTimeout(press.timer);
      const { moved, held } = press;
      press = null;
      node.classList.remove('is-dragging');
      if (isEditing()) {
        if (moved) save();
        return;
      }
      if (moved || held || !device) return;
      const quick = quickActionCapability(device);
      if (quick) setCapability(device, quick.id, !quick.value, update);
      else openDeviceSheet(device);
    };
    dot.addEventListener('pointerup', end);
    dot.addEventListener('pointercancel', () => { if (press) clearTimeout(press.timer); press = null; node.classList.remove('is-dragging'); });
    dot.addEventListener('contextmenu', (event) => event.preventDefault());
  };

  // ----- adding a device: a list with a search field, the device lands in the middle -----
  const pickDevice = () => {
    const dialog = el('dialog', 'widget-settings fp-picker');
    const header = el('div', 'ws-header');
    const close = el('button', 'sheet-close', '×');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    header.append(close, el('h2', 'ws-title', t('Add device')), el('span', 'ws-action-spacer'));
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
          row.addEventListener('click', () => {
            const marker = { id: newId(), deviceId: d.id, x: 0.5, y: 0.5 };
            floor().markers.push(marker);
            drawMarker(marker);
            save(true);
            dialog.close();
            toast(t('Drag it to its place'));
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
    clearTimeout(saveTimer);
    markerCleanups.forEach((fn) => fn?.());
    cleanups.forEach((fn) => fn());
  };
}
