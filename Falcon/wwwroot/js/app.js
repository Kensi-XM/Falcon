// Single-page app shell: loads the user, builds the menu, swaps panels,
// handles theme/language switching and keyboard control.
// The page itself loads once; only the content of #view changes.
//
// Each section lives in js/panels/{moduleId}.js and exports:
//   export function mount(view, ctx) { ...; return () => { /* cleanup */ }; }
// Panels are loaded lazily with import() - only when opened (good for Tor).

import { api, createHub } from './api.js';
import { h, fmtTime } from './dom.js';
import { t, getLang, setLang, applyStatic, onLangChange } from './i18n.js';
import { getTheme, setTheme, nextTheme, hasLocalTheme } from './prefs.js';
import { mountPrefControls } from './controls.js';
import { initKeyboard } from './keyboard.js';

const $ = (id) => document.getElementById(id);

// ---------- KERNEL_LOG: client-side event log shared by all panels ----------
const logLines = [];
const logListeners = new Set();

function log(level, text) {
  const line = { time: new Date(), level, text };
  logLines.push(line);
  if (logLines.length > 200) logLines.shift();
  logListeners.forEach((fn) => fn(line));
}

// ---------- state ----------
let me = null;
let cleanup = null;
let navToken = 0;
let panelHotkeys = [];
let link = { key: null, cls: 'muted' };

function renderLink() {
  const el = $('link');
  el.textContent = `${t('link.label')}: ${link.key ? t('link.' + link.key) : '--'}`;
  el.className = link.cls;
  // Phone bar shows the same state as a colored dot.
  const dot = $('link-dot');
  dot.className = `link-dot ${link.key ? link.cls : 'muted'}`;
  dot.title = el.textContent;
}

// ---------- phone menu (slide-out drawer) ----------
function setMenuOpen(open) {
  document.body.classList.toggle('menu-open', open);
  $('menu-btn').setAttribute('aria-expanded', String(open));
  if (open) $('menu').querySelector('a.active, a')?.focus({ preventScroll: true });
}

// Visible height of the page in --app-h. It shrinks when the on-screen keyboard opens
// (iPhone ignores interactive-widget, but reports it through visualViewport), so full-height
// panels like the chat keep their input right above the keyboard.
function trackViewportHeight() {
  const vv = window.visualViewport;
  const update = () => {
    // A hidden/background tab can report 0 - fall back to the window height then.
    const height = vv?.height > 100 ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', `${Math.round(height)}px`);
    // iOS scrolls the whole page up when the keyboard opens - put it back.
    if (vv && vv.offsetTop > 0) window.scrollTo(0, 0);
  };
  update();
  (vv ?? window).addEventListener('resize', update);
}

function initMobileMenu() {
  $('menu-btn').addEventListener('click', () =>
    setMenuOpen(!document.body.classList.contains('menu-open')));
  $('scrim').addEventListener('click', () => setMenuOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('menu-open')) {
      setMenuOpen(false);
      $('menu-btn').focus();
    }
  });
  // Choosing a section closes the drawer (hashchange also fires the router).
  $('menu').addEventListener('click', (e) => { if (e.target.closest('a')) setMenuOpen(false); });
}

// Context object handed to every panel.
const ctx = {
  api,
  log,
  t,
  get me() { return me; },
  logLines: () => [...logLines],
  onLog(fn) { logListeners.add(fn); return () => logListeners.delete(fn); },
  hasModule: (id) => me.modules.some((m) => m.id === id),
  navigate: (id) => { location.hash = '#/' + id; },

  /** Connection indicator in the top bar: key = online | offline | connecting | reconnecting | null. */
  setLink(key, cls = 'muted') { link = { key, cls }; renderLink(); },

  /**
   * Registers hotkeys for the current panel; they are removed automatically when the
   * panel closes and are listed in the help window.
   *   ctx.hotkeys([{ code: 'KeyO', label: 'O', desc: t('wled.keyOn'), run: () => ... }])
   * `code` is the physical key (KeyboardEvent.code), so it works in any keyboard layout.
   */
  hotkeys(list) { panelHotkeys = list; },

  /** Opens a SignalR hub and reports its state in the top bar and the log. */
  async connectHub(path, handlers) {
    const hub = createHub(path);
    for (const [event, fn] of Object.entries(handlers)) hub.on(event, fn);
    hub.onreconnecting(() => { ctx.setLink('reconnecting', 'warn'); log('warn', t('hub.reconnecting', { path })); });
    hub.onreconnected(() => { ctx.setLink('online', 'ok'); log('ok', t('hub.reconnected', { path })); });
    // err is undefined when the panel closed the hub itself (normal navigation).
    hub.onclose((err) => { if (err) { ctx.setLink('offline', 'err'); log('err', `${path}: ${err.message}`); } });
    ctx.setLink('connecting', 'info');
    await hub.start();
    ctx.setLink('online', 'ok');
    log('ok', t('hub.connected', { path }));
    return hub;
  },
};

// ---------- preferences (theme / language) ----------

/** Saves the user's choice on the server so it follows them to other devices. */
async function savePrefs(change) {
  try {
    await api('/api/auth/preferences', { method: 'PUT', body: change });
  } catch (err) {
    log('err', t('app.prefsFailed', { msg: err.message }));
  }
}

let refreshPrefControls = () => {};

function changeTheme(theme) {
  log('info', t('app.themeChanged', { name: t('theme.' + theme) }));
  savePrefs({ theme });
}

function changeLanguage(language) {
  savePrefs({ language });
}

// ---------- boot ----------
async function boot() {
  applyStatic();
  startClock();
  renderLink();
  initMobileMenu();
  trackViewportHeight();
  $('logout').addEventListener('click', logout);

  try {
    me = await api('/api/auth/me');
  } catch {
    return; // api() already redirected to the login page
  }

  // The server copy wins (same look on every device). If the user has never
  // saved anything yet, upload what they picked in this browser (e.g. on the login page).
  if (me.theme) setTheme(me.theme);
  else if (hasLocalTheme()) savePrefs({ theme: getTheme() });
  if (me.language) setLang(me.language);
  else savePrefs({ language: getLang() });

  refreshPrefControls = mountPrefControls($('prefs'), (change) => {
    if (change.theme) changeTheme(change.theme);
    if (change.language) changeLanguage(change.language);
  });

  renderUser();
  renderMenu();

  // On language change: re-translate the shell and re-open the current panel.
  onLangChange(() => {
    log('info', t('app.langChanged'));
    renderUser();
    renderLink();
    route();
  });

  initKeyboard({
    modules: () => me.modules,
    navigate: ctx.navigate,
    panelHotkeys: () => panelHotkeys,
    nextTheme: () => { changeTheme(nextTheme()); refreshPrefControls(); },
    toggleLanguage: () => { const l = setLang(getLang() === 'ru' ? 'en' : 'ru'); changeLanguage(l); },
    helpButton: $('help-btn'),
  });

  log('info', t('app.sessionOpened', { user: me.userName }));
  window.addEventListener('hashchange', route);
  route();
}

function renderUser() {
  $('whoami').replaceChildren(h('b', null, me.userName), '@falcon', me.isAdmin ? ' [root]' : '');
}

function renderMenu() {
  // Number = hotkey (1-9) that opens the section.
  $('menu').replaceChildren(...me.modules.map((m, i) =>
    h('li', null, h('a', { href: '#/' + m.id, 'data-id': m.id },
      m.title, i < 9 ? h('span', { class: 'hk', 'aria-hidden': 'true' }, String(i + 1)) : null))));
}

async function route() {
  const token = ++navToken;
  const wanted = location.hash.replace(/^#\/?/, '') || 'dashboard';
  const module = me.modules.find((m) => m.id === wanted) ?? me.modules[0];
  if (!module) return;

  // Close the previous panel (stop timers, disconnect hubs, drop its hotkeys).
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  panelHotkeys = [];
  ctx.setLink(null);

  document.querySelectorAll('#menu a').forEach((a) => {
    const active = a.dataset.id === module.id;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  $('path').textContent = `~/${module.id}`;
  $('mobile-title').textContent = module.title;
  document.title = `FALCON :: ${module.title}`;

  const view = $('view');
  view.replaceChildren(h('p', { class: 'muted' }, t('app.loading')));

  try {
    const panelModule = await import(`./panels/${module.id}.js`);
    if (token !== navToken) return; // user already navigated elsewhere
    view.replaceChildren();
    const result = await panelModule.mount(view, ctx);
    if (token !== navToken) { result?.(); return; }
    cleanup = result ?? null;

    // Move keyboard focus into the panel (unless the panel already focused a field),
    // so Tab continues inside the new content.
    if (!view.contains(document.activeElement)) view.focus({ preventScroll: true });
  } catch (err) {
    log('err', `${module.id}: ${err.message}`);
    view.replaceChildren(h('p', { class: 'err' }, t('app.loadFailed', { msg: err.message })));
  }
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
}

function startClock() {
  const tick = () => { $('clock').textContent = fmtTime(Date.now()); };
  tick();
  setInterval(tick, 1000);
}

boot();
