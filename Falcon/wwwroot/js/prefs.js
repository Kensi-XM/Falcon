// Theme handling + safe localStorage helpers.
// Theme colors live in css/falcon.css as [data-theme="id"] blocks.

/** Theme ids in switching order. Add a new id here after adding its CSS block (a light one also to
 * the list of light themes at the name colours there). */
export const DARK_THEMES = ['falcon', 'phosphor', 'greenscreen', 'hacker', 'amber', 'neon', 'everforest', 'gruvbox', 'citruszest',
  'tokyonight', 'kanagawa', 'nord', 'catppuccin', 'rosepine', 'dracula'];
export const LIGHT_THEMES = ['paper', 'solarized-light', 'gruvbox-light', 'everforest-light', 'catppuccin-latte', 'rosepine-dawn', 'kanagawa-lotus'];
export const THEMES = [...DARK_THEMES, ...LIGHT_THEMES];

const THEME_KEY = 'falcon.theme';

// localStorage can throw (private mode, blocked storage) - never let that break the UI.
export function loadLocal(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function saveLocal(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

export function getTheme() {
  const current = document.documentElement.dataset.theme;
  return THEMES.includes(current) ? current : THEMES[0];
}

/** Applies a theme instantly (CSS variables switch) and remembers it in this browser. */
export function setTheme(id) {
  const theme = THEMES.includes(id) ? id : THEMES[0];
  document.documentElement.dataset.theme = theme;
  saveLocal(THEME_KEY, theme);
  return theme;
}

/** Shows a theme without choosing it (theme-picker.js). */
export function previewTheme(id) {
  document.documentElement.dataset.theme = id;
}

export function nextTheme() {
  return setTheme(THEMES[(THEMES.indexOf(getTheme()) + 1) % THEMES.length]);
}

/** True if the user has never picked a theme in this browser. */
export function hasLocalTheme() {
  return loadLocal(THEME_KEY) != null;
}
