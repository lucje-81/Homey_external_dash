// Light or dark: by default the dashboard follows this device (prefers-color-scheme). Settings can fix it to light or
// dark for this browser, or ?theme=dark / ?theme=light for one address. App widgets get it as isDarkMode when they
// load (crossframe-host.js), so a change redraws the dashboard.

import { STORAGE_KEY, params } from './state.js';

const THEME_KEY = `${STORAGE_KEY}:theme`;
const THEMES = ['auto', 'light', 'dark'];

let theme = 'auto';

function readStored() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return THEMES.includes(stored) ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

function apply() {
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

export function getTheme() {
  return theme;
}

export function setTheme(value) {
  theme = THEMES.includes(value) ? value : 'auto';
  try {
    if (theme === 'auto') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage can be unavailable (private mode); the theme then lasts for this visit.
  }
  apply();
}

export function initTheme() {
  const asked = params.get('theme');
  theme = THEMES.includes(asked) ? asked : readStored();
  apply();
}
