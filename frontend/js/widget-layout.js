// How this page shows a widget, beyond what the dashboard stores (so the Homey app is unaffected): for cameras the
// picture's proportions and whether it fills its frame. Kept by the Docker proxy (server.js, /local/widget-layout) for
// every browser; elsewhere there is nothing to keep it, and widgets look as in the Homey app.
//
//   ratio: 'default' (as the Homey app: the snapshot's own shape, 16:9 for live video), 'auto' (the picture's own
//          shape, also for live video), or '16:9', '4:3', '1:1', '3:4', '9:16' (taller the further down)
//   fit:   'cover' (fills the frame, cropping the edges) or 'contain' (the whole picture, with bars)
//   link:  for any widget: the dashboard its title opens ('' for none)
//   stream: for a live camera: a stream of the dashboard's own go2rtc ('' for Homey's; see camera-streams.js)
//   bg, bgOpacity, bgBlur, bgFit: a background picture (background-editor.js); a dashboard's under 'dash-<its id>'

import { BACKGROUND_DEFAULTS } from './background-editor.js';
import { subscribe } from './realtime.js';
import { state } from './state.js';

export const LAYOUT_RATIOS = ['default', 'auto', '16:9', '4:3', '1:1', '3:4', '9:16'];
export const LAYOUT_FITS = ['cover', 'contain'];

let layouts = {};
let onChange = () => {};

export const canChooseLayout = () => state.config?.proxy === true;

export function widgetLayout(widgetId) {
  return { ratio: 'default', fit: 'cover', link: '', stream: '', ...BACKGROUND_DEFAULTS, ...(layouts[widgetId] ?? {}) };
}

function apply(next) {
  const previous = layouts;
  layouts = next ?? {};
  const ids = [...new Set([...Object.keys(previous), ...Object.keys(layouts)])];
  const changed = ids.filter((id) => JSON.stringify(previous[id] ?? null) !== JSON.stringify(layouts[id] ?? null));
  if (changed.length > 0) onChange(changed);
}

// The streams of the dashboard's own go2rtc, when there is one (GO2RTC_URL): names to choose for a live camera
let cameraStreamNames = [];
export const cameraStreams = () => cameraStreamNames;

export async function loadWidgetLayout() {
  if (!canChooseLayout()) return;
  const [loaded, names] = await Promise.all([
    state.client.api('GET', '/local/widget-layout').catch(() => null),
    state.client.api('GET', '/local/camera-streams').catch(() => null),
  ]);
  layouts = loaded ?? layouts;
  cameraStreamNames = Array.isArray(names) ? names : [];
}

export function watchWidgetLayout(handler) {
  if (!canChooseLayout()) return;
  onChange = handler;
  subscribe('homey:local:webdashboard', 'widget-layout', apply);
}

export async function saveWidgetLayout(widgetId, layout) {
  apply(await state.client.api('PUT', `/local/widget-layout/${encodeURIComponent(widgetId)}`, layout));
}

// Applies a layout to a camera's frame and its picture (img or video). onShape(width, height) is returned for live
// video, whose shape is only known once it plays.
export function applyCameraLayout(widgetId, frame, picture, { live = false } = {}) {
  const { ratio, fit } = widgetLayout(widgetId);
  frame.classList.toggle('has-layout', ratio !== 'default' || fit !== 'cover');
  picture.style.objectFit = fit;
  const set = (value) => {
    frame.style.aspectRatio = value;
    picture.style.aspectRatio = 'auto';
    picture.style.width = '100%';
    picture.style.height = '100%';
  };
  if (ratio !== 'default' && ratio !== 'auto') set(ratio.replace(':', ' / '));
  return (width, height) => {
    if (ratio === 'auto' && width > 0 && height > 0) set(`${width} / ${height}`);
    else if (ratio === 'default' && live) frame.style.aspectRatio = '';
  };
}
