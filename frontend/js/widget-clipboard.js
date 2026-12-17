// Copy and paste of widgets in edit mode: Copy keeps a widget (its type, title and settings) in this browser, Paste
// puts a copy at the end of a column of any dashboard, Duplicate puts one straight under it. A copy gets its own id,
// and the dashboard's own layout of the widget (widget-layout.js: proportions, link, stream) goes with it.

import { updateDashboard, locateWidget } from './dashboard-save.js';
import { toast } from './dom.js';
import { t } from './i18n.js';
import { uuid } from './edit-extra.js';
import { canChooseLayout, saveWidgetLayout, widgetLayout } from './widget-layout.js';

const KEY = 'homey-web-dashboard:widget-clipboard';
const listeners = new Set();

function read() {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return kept && kept.widget && typeof kept.widget.type === 'string' ? kept : null;
  } catch {
    return null;
  }
}

export const copiedWidget = () => read();
export const onClipboardChange = (handler) => listeners.add(handler);
export const offClipboardChange = (handler) => listeners.delete(handler);
// a copy made in another tab
addEventListener('storage', (event) => { if (event.key === KEY) listeners.forEach((handler) => handler(read())); });

export function copyWidget(widget, name) {
  const kept = { widget: structuredClone(widget), name: name || widget.title || '', layout: canChooseLayout() ? widgetLayout(widget.id) : null };
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    return toast(t('This browser cannot keep the copy.'));
  }
  [...listeners].forEach((handler) => handler(kept));
  toast(t('Copied: paste it under a column in edit mode.'));
}

function fresh(kept) {
  const widget = structuredClone(kept.widget);
  widget.id = uuid();
  return widget;
}

async function keepLayout(kept, widget) {
  const layout = kept.layout;
  if (!layout || !canChooseLayout()) return;
  const plain = widgetLayout('');
  if (JSON.stringify({ ...plain, ...layout }) === JSON.stringify(plain)) return;
  await saveWidgetLayout(widget.id, layout).catch(() => {});
}

// At the end of a column (index) of a dashboard
export async function pasteWidget(dashboardId, column) {
  const kept = read();
  if (!kept) return toast(t('Copy a widget first.'));
  const widget = fresh(kept);
  try {
    await updateDashboard(dashboardId, (all) => {
      if (!all[column]) throw new Error(t('That column is gone.'));
      all[column].widgets.push(widget);
    }, { optimistic: true });
    await keepLayout(kept, widget);
  } catch (error) {
    toast(error.message);
  }
}

// Straight under the widget itself
export async function duplicateWidget(dashboardId, original, name) {
  const kept = { widget: structuredClone(original), name, layout: canChooseLayout() ? widgetLayout(original.id) : null };
  const widget = fresh(kept);
  try {
    await updateDashboard(dashboardId, (all) => {
      const { column, index } = locateWidget(all, original.id);
      all[column].widgets.splice(index + 1, 0, widget);
    }, { optimistic: true });
    await keepLayout(kept, widget);
  } catch (error) {
    toast(error.message);
  }
}
