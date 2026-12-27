// Single-page app shell: loads the user, builds the menu, swaps panels,
// handles theme/language switching and keyboard control.
// The page itself loads once; only the content of #view changes.
//
// Each section lives in js/panels/{moduleId}.js and exports:
//   export function mount(view, ctx) { ...; return () => { /* cleanup */ }; }
// Panels are loaded lazily with import() - only when opened (good for Tor).

import { api, createHub } from './api.js';
import { h, fmtTime, fmtBytes } from './dom.js';
import { t, getLang, setLang, applyStatic, onLangChange } from './i18n.js';
import { getTheme, setTheme, nextTheme, hasLocalTheme } from './prefs.js';
import { mountPrefControls } from './controls.js';
import { setZone, getZone, onZoneChange } from './time.js';
import { initKeyboard } from './keyboard.js';
import { openThemePicker } from './theme-picker.js';
import * as transfers from './transfers.js';
import * as chat from './chat-session.js';
import * as notify from './notify.js';
import * as player from './player.js';
import { fmtDuration } from './voice.js';
import { speedButton } from './speed-menu.js';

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

// Computer: the "☰" in the top bar (or the \ key) hides the menu, so a section gets the whole
// width. Remembered in this browser; boot-prefs.js applies it before the page is drawn.
const sidebarHidden = () => document.documentElement.dataset.sidebar === 'hidden';

function renderSidebarBtn() {
  const hidden = sidebarHidden();
  $('side-btn').setAttribute('aria-expanded', String(!hidden));
  $('side-btn').title = `${t(hidden ? 'app.menuShow' : 'app.menuHide')} (\\)`;
}

function toggleSidebar() {
  const hide = !sidebarHidden();
  if (hide) document.documentElement.dataset.sidebar = 'hidden';
  else delete document.documentElement.dataset.sidebar;
  try { localStorage.setItem('falcon.sidebar', hide ? 'hidden' : 'shown'); } catch { /* private mode */ }
  renderSidebarBtn();
  window.dispatchEvent(new Event('resize')); // panels that measure themselves (the chat input row)
}

function initSidebarToggle() {
  $('side-btn').addEventListener('click', toggleSidebar);
  renderSidebarBtn();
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

// ---------- background activity: uploads + unread chat ----------
// Uploads and the chat connection outlive the panels (transfers.js, chat-session.js);
// the sidebar and the phone bar show what is going on while another section is open.

function renderTransfers() {
  const items = transfers.list();
  const box = $('transfers');
  const mobile = $('mobile-transfers');
  box.hidden = mobile.hidden = items.length === 0;
  if (!items.length) { box.open = false; renderMenuBadge(); return; }

  const total = items.reduce((s, x) => s + x.file.size, 0);
  const sent = items.reduce((s, x) => s + x.file.size * x.progress, 0);
  const pct = `${Math.floor((sent / Math.max(total, 1)) * 100)}%`;
  $('transfers-sum').textContent = `↑ ${t('transfers.title', { n: items.length })} · ${pct}`;
  mobile.textContent = `↑${pct}`;
  mobile.title = $('transfers-sum').textContent;

  $('transfers-list').replaceChildren(...items.map((x) =>
    h('div', { class: 'transfer-row' },
      h('span', { class: 'transfer-name', title: x.file.name }, x.file.name),
      h('span', { class: 'muted' }, `${Math.round(x.progress * 100)}% / ${fmtBytes(x.file.size)}`),
      h('button', { type: 'button', class: 'chip-x', 'aria-label': t('upload.cancel'), onclick: () => transfers.cancel(x) }, '×'))));
  renderMenuBadge();
}

function onTransfer(item) {
  if (item.state === 'done') log('ok', t('upload.done', { name: item.file.name }));
  else if (item.state === 'error') log('err', `${item.file.name}: ${item.error}`);
  renderTransfers();
}

/** Unread counter next to CHAT in the menu, dot on the phone menu button. */
function renderMenuBadge() {
  const chatLink = document.querySelector('#menu a[data-id="chat"]');
  if (chatLink) {
    let badge = chatLink.querySelector('.badge');
    if (chat.state.unread) {
      badge ??= chatLink.insertBefore(h('span', { class: 'badge' }), chatLink.querySelector('.hk'));
      badge.textContent = `${chat.mentioned() ? '@' : ''}${chat.state.unread > 99 ? '99+' : chat.state.unread}`; // "@" = someone mentioned me
      badge.title = t('chat.unread', { n: chat.state.unread });
    } else badge?.remove();
  }
  $('menu-btn').classList.toggle('has-badge', chat.state.unread > 0);
  $('side-btn').classList.toggle('has-badge', chat.state.unread > 0); // menu hidden: unread still shows
  renderTitle();
}

// Tab title: "(3) FALCON :: CHAT" - unread messages are visible from any other tab or window,
// in every browser (Tor Browser too, where system notifications are off). "@" = mentioned.
let baseTitle = document.title;
function renderTitle() {
  const n = chat.state.unread;
  document.title = n ? `(${chat.mentioned() ? '@' : ''}${n > 99 ? '99+' : n}) ${baseTitle}` : baseTitle;
}

// ---------- now playing ----------
// Audio started in the chat keeps playing in any section (player.js). This bar under the top
// line shows it:  [❚❚] alice · voice · 21:05  ━━━━──── 0:12 / 0:42 [1.5×] [✕]
// (⏮ ⏭ only for a playlist - MUSIC; a single track or a voice message has just ▶.)
// The title opens the section it came from.

let npParts = null;
let npHideTimer = 0;
let npSlideTimer = 0;
let npDrag = null; // the progress line is being dragged: where the finger / mouse is (0..1)

// A title longer than its place scrolls slowly to its end and back (a marquee); a short one
// stands still. Measured again when the title or the window size changes.
function fitMarquee() {
  if (!npParts) return;
  const { title, titleText } = npParts;
  titleText.classList.remove('marquee');
  const overflow = titleText.scrollWidth - title.clientWidth;
  if (overflow <= 4) return;
  titleText.style.setProperty('--shift', `-${overflow + 8}px`);
  // ~35 px per second plus pauses at both ends, so long titles don't race.
  titleText.style.setProperty('--marquee-time', `${Math.max(6, overflow / 35 + 4)}s`);
  void titleText.offsetWidth; // restart the animation for the new title
  titleText.classList.add('marquee');
}
window.addEventListener('resize', fitMarquee);

function renderNowPlaying() {
  const bar = $('nowplaying');
  const s = player.state;
  if (document.body.classList.contains('np-on') !== Boolean(s.src)) {
    // The slot clips the bar only while it slides (falcon.css), then lets menus hang out of it.
    document.body.classList.add('np-sliding');
    clearTimeout(npSlideTimer);
    npSlideTimer = setTimeout(() => document.body.classList.remove('np-sliding'), 300);
  }
  document.body.classList.toggle('np-on', Boolean(s.src));
  if (!s.src) {
    // Closing: keep the bar's content while its slot slides shut (CSS --np-space), then hide it.
    clearTimeout(npHideTimer);
    if (!bar.hidden) npHideTimer = setTimeout(() => { if (!player.state.src) bar.hidden = true; }, 260);
    return;
  }
  clearTimeout(npHideTimer);
  bar.hidden = false;

  if (!npParts) {
    const play = h('button', { class: 'vp-play', type: 'button', 'aria-label': t('player.play'), onclick: () => player.toggle() });
    const title = h('button', { class: 'np-title', type: 'button', onclick: () => {
      const section = player.state.meta?.section;
      if (section) ctx.navigate(section);
    } });
    const fill = h('i');
    const track = h('div', { class: 'vp-track', role: 'slider', 'aria-label': t('player.seek') }, fill);
    // Tap or drag along the line (a finger on a phone moves it like a slider). While dragging only
    // the line moves; the audio jumps once, on release - every jump is a new download request,
    // which over Tor would mean dozens of them for one drag.
    const fractionAt = (e) => {
      const r = track.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    };
    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      try { track.setPointerCapture(e.pointerId); } catch { /* moves still arrive while over the line */ }
      npDrag = fractionAt(e);
      fill.style.width = `${npDrag * 100}%`;
    });
    track.addEventListener('pointermove', (e) => {
      if (npDrag === null) return;
      npDrag = fractionAt(e);
      fill.style.width = `${npDrag * 100}%`;
    });
    track.addEventListener('pointerup', (e) => {
      if (npDrag === null) return;
      const at = fractionAt(e);
      npDrag = null;
      player.seekFraction(at);
    });
    track.addEventListener('pointercancel', () => { npDrag = null; renderNowPlaying(); });
    // Released outside the line without a pointerup on it: apply where it was dragged to.
    track.addEventListener('lostpointercapture', () => { if (npDrag !== null) { const at = npDrag; npDrag = null; player.seekFraction(at); } });
    const time = h('span', { class: 'vp-time muted' });
    const speed = speedButton(t);
    const close = h('button', { class: 'chip-x np-close', type: 'button', 'aria-label': t('player.close'), onclick: () => player.close() }, '×');
    const cover = h('img', { class: 'np-cover', alt: '', hidden: true });
    cover.addEventListener('error', () => { cover.hidden = true; });
    // Playlist (MUSIC tab): previous / next track.
    const prev = h('button', { class: 'vp-play np-skip', type: 'button', 'aria-label': t('player.prev'), onclick: () => player.prev() }, '⏮');
    const next = h('button', { class: 'vp-play np-skip', type: 'button', 'aria-label': t('player.next'), onclick: () => player.next() }, '⏭');
    // Volume: the speaker mutes, the slider sets it (remembered; phones use their own buttons).
    const mute = h('button', { class: 'vp-speed np-mute', type: 'button', 'aria-label': t('player.mute'), onclick: () => player.toggleMute() });
    const volume = h('input', { class: 'np-volume', type: 'range', min: '0', max: '100', step: '1', 'aria-label': t('player.volume') });
    volume.addEventListener('input', () => player.setVolume(Number(volume.value) / 100));
    const titleText = h('span', { class: 'np-title-text' });
    title.append(titleText);
    // Phones (three rows, see falcon.css): title | progress line | buttons - the line gets a
    // row of its own, so a thumb aiming at it does not hit a button.
    const rowBreak = () => h('span', { class: 'np-break', 'aria-hidden': 'true' });
    const break1 = rowBreak();
    const break2 = rowBreak();
    break1.classList.add('np-break-1');
    break2.classList.add('np-break-2');
    bar.replaceChildren(prev, play, next, cover, title, track, time, speed.el, mute, volume, close, break1, break2);
    npParts = { play, prev, next, cover, title, titleText, fill, time, speed, mute, volume };
  }

  const many = player.hasNext();
  npParts.prev.hidden = npParts.next.hidden = !many;
  const level = s.muted ? 0 : s.volume;
  npParts.mute.textContent = level === 0 ? '🔇' : level < 0.5 ? '🔉' : '🔊';
  npParts.mute.title = t(s.muted ? 'player.unmute' : 'player.mute');
  if (document.activeElement !== npParts.volume) npParts.volume.value = String(Math.round(level * 100));
  npParts.volume.style.setProperty('--fill', `${Math.round(level * 100)}%`);

  // Cover of a music file (tags) - small, next to the title.
  const coverUrl = s.meta?.cover ?? null;
  if (npParts.cover.dataset.src !== (coverUrl ?? '')) {
    npParts.cover.dataset.src = coverUrl ?? '';
    npParts.cover.hidden = !coverUrl;
    if (coverUrl) npParts.cover.src = coverUrl; else npParts.cover.removeAttribute('src');
  }

  const { time: at, duration } = player.position();
  npParts.play.textContent = s.playing ? '❚❚' : '▶';
  const label = [s.meta?.title, s.meta?.subtitle].filter(Boolean).join(' · ');
  if (npParts.titleText.textContent !== label) {
    npParts.titleText.textContent = label;
    fitMarquee();
  }
  npParts.title.title = s.meta?.section ? t('player.open') : '';
  if (npDrag === null) npParts.fill.style.width = duration ? `${Math.min(100, (at / duration) * 100)}%` : '0%'; // not while dragged
  npParts.time.textContent = s.error ? `✗ ${t('chat.media.retry')}`
    : `${fmtDuration(at)}${duration ? ` / ${fmtDuration(Math.round(duration))}` : ''}`;
  npParts.speed.update();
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

// One save at a time: two at once (theme + language on the first visit of a device) made the
// server refuse the second with "ConcurrencyFailure" - both change the same user row.
let prefsQueue = Promise.resolve();

/** Saves the user's choice on the server so it follows them to other devices. */
function savePrefs(change) {
  prefsQueue = prefsQueue.then(async () => {
    try {
      await api('/api/auth/preferences', { method: 'PUT', body: change });
    } catch (err) {
      log('err', t('app.prefsFailed', { msg: err.message }));
    }
  });
  return prefsQueue;
}

let refreshPrefControls = () => {};

function changeTheme(theme) {
  log('info', t('app.themeChanged', { name: t('theme.' + theme) }));
  savePrefs({ theme });
}

/** The window with all themes (Ctrl+K, or the button next to the list in the account menu). */
function chooseTheme() {
  openThemePicker((theme) => { setTheme(theme); changeTheme(theme); refreshPrefControls(); });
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
  initSidebarToggle();
  $('mobile-transfers').addEventListener('click', () => { setMenuOpen(true); $('transfers').open = true; });
  trackViewportHeight();
  $('logout').addEventListener('click', logout);

  // The server puts the user info into the page (saves a round trip - noticeable over Tor);
  // ask the API only if it is missing.
  try {
    me = JSON.parse($('falcon-me')?.textContent || 'null') ?? await api('/api/auth/me');
  } catch {
    return; // api() already redirected to the login page
  }

  // The server copy wins (same look on every device). If the user has never
  // saved anything yet, upload what they picked in this browser (e.g. on the login page).
  if (me.theme) setTheme(me.theme);
  else if (hasLocalTheme()) savePrefs({ theme: getTheme() });
  setZone(me.timeZone, me.serverTimeZone); // before anything shows a time
  if (me.language) setLang(me.language);
  else savePrefs({ language: getLang() });

  refreshPrefControls = mountPrefControls($('prefs'), (change) => {
    if (change.theme) changeTheme(change.theme);
    if (change.language) changeLanguage(change.language);
    if (change.timeZone) { savePrefs({ timeZone: change.timeZone }); setZone(change.timeZone); }
    if (change.nickColor) { me.nickColor = change.nickColor === 'default' ? null : change.nickColor; savePrefs({ nickColor: change.nickColor }); }
  }, {
    nickColor: () => me.nickColor,
    hasChat: () => me.modules.some((m) => m.id === 'chat'),
    chooseTheme,
  });

  renderUser();
  renderMenu();

  transfers.subscribe(onTransfer);
  chat.subscribe((event) => { if (event === 'unread') renderMenuBadge(); });
  player.subscribe(renderNowPlaying);
  if (ctx.hasModule('chat')) chat.init({ me, log });

  // On language change: re-translate the shell and re-open the current panel.
  onLangChange(() => {
    log('info', t('app.langChanged'));
    renderUser();
    renderMenu();
    renderTransfers();
    npParts = null; // rebuild the now-playing bar in the new language
    renderNowPlaying();
    renderLink();
    route();
  });

  // Another time zone: the panels have times, days and charts all over, so open the current one anew.
  onZoneChange(() => {
    log('info', t('app.zoneChanged', { zone: getZone() }));
    route();
  });

  initKeyboard({
    modules: () => me.modules,
    navigate: ctx.navigate,
    panelHotkeys: () => panelHotkeys,
    // Music player keys, in every section (when not typing). Physical keys, so the same in RU.
    globalHotkeys: () => {
      const volume = (step) => player.setVolume(Math.round((player.state.volume + step) * 10) / 10);
      return [
        { code: 'KeyK', label: 'K', desc: t('player.keyPlay'), run: () => player.toggle() },
        { code: 'Comma', label: ', .', desc: t('player.keySeek'), run: () => player.seekBy(-10) },
        { code: 'Period', label: '', desc: '', run: () => player.seekBy(10) },
        { code: 'BracketLeft', label: '[ ]', desc: t('player.keyTrack'), run: () => player.prev() },
        { code: 'BracketRight', label: '', desc: '', run: () => player.next() },
        { code: 'Minus', label: '- =', desc: t('player.keyVolume'), run: () => volume(-0.1) },
        { code: 'Equal', label: '', desc: '', run: () => volume(0.1) },
        { code: 'KeyM', label: 'M', desc: t('player.keyMute'), run: () => player.toggleMute() },
        // No label: listed with the general keys in the help (keyboard.js), not under music.
        { code: 'Backslash', label: '', desc: '', run: toggleSidebar },
      ];
    },
    nextTheme: () => { changeTheme(nextTheme()); refreshPrefControls(); },
    chooseTheme,
    toggleLanguage: () => { const l = setLang(getLang() === 'ru' ? 'en' : 'ru'); changeLanguage(l); },
    helpButton: $('help-btn'),
  });

  log('info', t('app.sessionOpened', { user: me.userName }));
  window.addEventListener('hashchange', route);
  await route();
  prefetchPanels();
}

// Load the code of the other sections in the background once the first one is shown,
// so switching sections later is instant (the files are then cached by the browser).
function prefetchPanels() {
  setTimeout(() => {
    for (const m of me.modules) import(`./panels/${m.id}.js`).catch(() => {});
  }, 1500);
}

function renderUser() {
  // "[root]" is one piece: it moves to the next line whole, never as "[roo" + "t]".
  $('whoami').replaceChildren(h('b', null, me.userName), '@falcon', me.isAdmin ? ' ' : '', me.isAdmin ? h('span', { class: 'whoami-role' }, '[root]') : '');
}

function renderMenu() {
  // Number = hotkey (1-9) that opens the section.
  $('menu').replaceChildren(...me.modules.map((m, i) =>
    h('li', null, h('a', { href: '#/' + m.id, 'data-id': m.id },
      m.title, i < 9 ? h('span', { class: 'hk', 'aria-hidden': 'true' }, String(i + 1)) : null))));
  renderMenuBadge();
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
  baseTitle = `FALCON :: ${module.title}`;
  renderTitle();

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
  try {
    // First, while still logged in: this device stops getting this account's chat pushes.
    await Promise.race([notify.signOutDevice(), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    await api('/api/auth/logout', { method: 'POST' });
  } finally { location.href = '/login.html'; }
}

function startClock() {
  const tick = () => { $('clock').textContent = fmtTime(Date.now()); };
  tick();
  setInterval(tick, 1000);
}

boot();
