// Chat notifications: a sound and a system notification when a message arrives.
// Settings are per device (this browser): a phone and a PC usually want different things.
//
//   - sound: synthesized by sounds.js (no audio files): works in every browser, Tor Browser too
//     (at its "Standard" security level; "Safer" makes all audio click-to-play);
//   - system notification: normal browsers on https (Tor Browser has them switched off);
//     through the service worker when there is one (Android allows no other way);
//   - per room: all messages / only mentions and replies to me / off;
//   - my status "do not disturb" silences everything (ChatPresence).
// The unread count in the tab title is done by app.js and works everywhere.
import { t } from './i18n.js';
import { api } from './api.js';
import { SOUND_NAMES, synth, wav } from './sounds.js';

const KEY = 'falcon.notify';
const LAST_KEY = 'falcon.notify.last'; // newest message id already announced (several tabs: one sound)

export const SOUNDS = SOUND_NAMES;
export const LEVELS = ['all', 'mentions', 'off'];

const DEFAULTS = {
  sound: true,
  soundName: 'pilip',     // ordinary messages
  mentionSound: 'chime',  // @me and replies to my messages
  volume: 0.6,
  desktop: false,         // system notifications (asks the browser for permission when switched on)
  preview: 'text',        // what a system notification shows: text | sender | none
  when: 'away',           // away = only when I am not looking at that room; always
  rooms: {},              // room id -> 'all' | 'mentions' | 'off' (missing = all)
};

let cached = null;

/** The current settings of this device. */
export function settings() {
  if (cached) return cached;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') ?? {}; } catch { /* private mode / broken */ }
  cached = { ...DEFAULTS, ...saved, rooms: { ...(saved.rooms ?? {}) } };
  // A sound that no longer exists (renamed in an update): back to the default one.
  if (!SOUNDS.includes(cached.soundName)) cached.soundName = DEFAULTS.soundName;
  if (!SOUNDS.includes(cached.mentionSound)) cached.mentionSound = DEFAULTS.mentionSound;
  return cached;
}

/** Changes some settings: save({ sound: false }). */
export function save(change) {
  cached = { ...settings(), ...change };
  try { localStorage.setItem(KEY, JSON.stringify(cached)); } catch { /* private mode: for this visit only */ }
  if ('rooms' in change || 'preview' in change) schedulePushSync();
}

export const roomLevel = (room) => settings().rooms[room] ?? 'all';
export const setRoomLevel = (room, level) => save({ rooms: { ...settings().rooms, [room]: level } });

// ---------- sounds (made by sounds.js) ----------

/** The sound as a WAV file (for browsers without Web Audio). */
const wavUrl = (name) => URL.createObjectURL(new Blob([wav(synth(name, 22050), 22050)], { type: 'audio/wav' })); // CSP: media-src blob:

let audio = null;
const buffers = {};
const wavs = {};

function audioContext() {
  if (audio === null) {
    try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { audio = false; }
  }
  return audio || null;
}

// Browsers let a page make sound only after it was touched: wake the sound up on the first touch.
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, () => { if (settings().sound) audioContext()?.resume().catch(() => {}); },
    { capture: true, passive: true });
}

/** Plays one of SOUNDS at volume 0..1. */
export async function playSound(name, volume = settings().volume) {
  if (!SOUNDS.includes(name) || name === 'none' || volume <= 0) return;
  const ctx = audioContext();
  if (ctx) {
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    if (ctx.state === 'running') {
      if (!buffers[name]) {
        const data = synth(name, ctx.sampleRate);
        buffers[name] = ctx.createBuffer(1, data.length, ctx.sampleRate);
        buffers[name].copyToChannel(data, 0);
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = volume;
      source.buffer = buffers[name];
      source.connect(gain).connect(ctx.destination);
      source.start();
      return;
    }
  }
  const el = new Audio((wavs[name] ??= wavUrl(name)));
  el.volume = volume;
  el.play().catch(() => { /* not allowed yet (page not touched) or no audio at all */ });
}

// ---------- system notifications ----------

/** 'granted' | 'default' (not asked yet) | 'denied' | 'insecure' (http) | 'unsupported' (e.g. Tor Browser). */
export function desktopSupport() {
  if (!('Notification' in window)) return 'unsupported';
  if (!window.isSecureContext) return 'insecure';
  return Notification.permission;
}

/** Switches system notifications on (asks the browser if needed). Returns desktopSupport(). */
export async function enableDesktop() {
  if (desktopSupport() === 'default') {
    try { await Notification.requestPermission(); } catch { /* old browsers: callback form */ }
  }
  const state = desktopSupport();
  save({ desktop: state === 'granted' });
  if (state === 'granted' && pushSupport()) {
    try { await subscribePush(); } catch (err) { console.warn('Push subscription failed', err); }
  }
  return state;
}

/**
 * Logging out: this device must stop getting pushes for this account (a shared computer or
 * phone would otherwise keep showing the previous user's messages). The setting stays: whoever
 * logs in next on this browser gets their own subscription on their first visit.
 */
export async function signOutDevice() {
  await unsubscribePush();
}

/** Switches system notifications off (also the push subscription of this device). */
export async function disableDesktop() {
  save({ desktop: false });
  await unsubscribePush();
}

// ---------- Web Push (server side: ChatPush.cs) ----------
// A phone freezes a page - and an installed app - as soon as it goes to the background: its
// chat connection stops, and nothing above can notify any more. With push the server sends the
// notification through the browser's push service, and the service worker (sw.js) shows it
// even when Falcon is closed. Not in Tor Browser (no push there).

/** Push works in this browser (secure page, service worker, PushManager). */
export const pushSupport = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;

let pushActive = false; // this device gets pushes: the page leaves system notifications to them

/** The service worker's registration (null when there is none, e.g. it failed to install). */
async function registration() {
  if (!('serviceWorker' in navigator)) return null;
  return Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 5000))]);
}

const keyBytes = (b64) => {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const sameKey = (a, b) => {
  if (!a) return true; // the browser does not tell: assume it is ours
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
};

/** What the server needs to decide and word this device's notifications. */
const pushPrefs = () => {
  const s = settings();
  return { rooms: s.rooms, preview: s.preview, lang: document.documentElement.lang === 'ru' ? 'ru' : 'en' };
};

async function sendSubscription(sub) {
  const { endpoint, keys } = sub.toJSON();
  await api('/api/chat/push', { method: 'POST', body: { endpoint, keys, prefs: pushPrefs() } });
  pushActive = true;
}

/** null = not asked yet; false = an admin switched push off (USERS -> SERVER). */
let serverPush = null;
export const pushOffOnServer = () => serverPush === false;

async function subscribePush() {
  const reg = await registration();
  if (!reg) return;
  const { key, enabled } = await api('/api/chat/push/key');
  serverPush = enabled !== false;
  if (!serverPush) {
    // Switched off on the server: drop this browser's old subscription too (the server already
    // forgot it). System notifications still come from the open page.
    pushActive = false;
    await (await reg.pushManager.getSubscription())?.unsubscribe().catch(() => {});
    return;
  }
  const appKey = keyBytes(key);
  let sub = await reg.pushManager.getSubscription();
  // Subscribed with another server key before (e.g. Falcon's data was reset): start over.
  if (sub && !sameKey(sub.options?.applicationServerKey, appKey)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  await sendSubscription(sub);
}

async function unsubscribePush() {
  pushActive = false;
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) return;
    await api('/api/chat/push/remove', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
    await sub.unsubscribe();
  } catch { /* nothing to undo */ }
}

// Room levels / preview changed: the server needs them for this device's pushes.
let syncTimer = null;
function schedulePushSync() {
  if (!pushActive) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      const sub = await (await registration())?.pushManager.getSubscription();
      if (sub) await sendSubscription(sub);
    } catch { /* next page load sends them again */ }
  }, 800);
}

/**
 * Page start (chat users): a device with system notifications on renews its push
 * subscription - sends the current settings, and comes back after the browser dropped it.
 */
export async function start() {
  if (!settings().desktop || desktopSupport() !== 'granted' || !pushSupport()) return;
  try { await subscribePush(); } catch (err) { console.warn('Push subscription failed', err); }
}

/**
 * An admin switched push on / off while this page is open (chat hub "pushSwitch"). Off: this
 * page notifies by itself again (the server already forgot the subscription). On: a device with
 * system notifications on subscribes again right away.
 */
export async function serverPushChanged(on) {
  serverPush = Boolean(on);
  if (!serverPush) {
    pushActive = false;
    try { await (await registration())?.pushManager.getSubscription().then((s) => s?.unsubscribe()); } catch { /* none */ }
    return;
  }
  await start();
}

/** The "Check" button: 'push' (sent through the push service), 'page' (shown by the page) or 'failed:<status>'. */
export async function testNotification() {
  if (pushActive) {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (sub) {
      const { status } = await api('/api/chat/push/test', { method: 'POST', body: { endpoint: sub.endpoint } });
      return status >= 200 && status < 300 ? 'push' : `failed:${status}`;
    }
  }
  await showDesktop('FALCON', t('notify.testBody'), 0);
  return 'page';
}

let openRoom = () => {};
/** What clicking a notification does (set by chat-session.js: show that room). */
export function onOpenRoom(fn) { openRoom = fn; }

let openMatrix = () => {};
/** What clicking a MATRIX notification does (set by panels/matrix.js: show that room). */
export function onOpenMatrix(fn) { openMatrix = fn; }

// A click on a notification shown by the service worker comes back as a message (sw.js).
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'falcon-open-room') openRoom(e.data.room);
  if (e.data?.type === 'falcon-open-matrix') openMatrix(e.data.room);
  if (e.data?.type === 'falcon-open-section' && /^[a-z]+$/.test(e.data.section)) location.hash = `#/${e.data.section}`;
});

async function showDesktop(title, body, room) {
  const options = {
    body, tag: `falcon-room-${room}`, renotify: true, silent: true, // our own sound plays instead
    icon: '/icons/icon-192.png', data: { room },
  };
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration) { await registration.showNotification(title, options); return; }
  } catch { /* fall back to the page's own */ }
  try {
    const n = new Notification(title, options);
    n.onclick = () => { window.focus(); openRoom(room); n.close(); };
  } catch { /* e.g. Android without a service worker */ }
}

// MATRIX messages: the same sound and system-notification settings as CHAT (⚙ in CHAT). The
// Matrix client lives in the page, so this works while Falcon is open (after MATRIX was opened
// once): Falcon's server cannot read encrypted Matrix messages, so there is no push for them.
const MATRIX_SEEN_KEY = 'falcon.notify.matrixSeen';

/**
 * A new Matrix message (live). m: { id, roomId, sender, roomName, text, important, looking }.
 * important = mentions me; looking = that room is on screen in a visible, focused window.
 */
export function onMatrixMessage(m) {
  const s = settings();
  if (s.when === 'away' && m.looking) return;
  // Several Falcon tabs: only the first one to see the message announces it.
  try {
    const seen = JSON.parse(localStorage.getItem(MATRIX_SEEN_KEY) ?? '[]');
    if (seen.includes(m.id)) return;
    localStorage.setItem(MATRIX_SEEN_KEY, JSON.stringify([...seen.slice(-49), m.id]));
  } catch { /* storage blocked: every tab announces */ }

  if (s.sound) playSound(m.important ? s.mentionSound : s.soundName, s.volume);

  const windowWatched = document.visibilityState === 'visible' && document.hasFocus();
  if (!s.desktop || windowWatched || desktopSupport() !== 'granted') return;
  const text = (m.text ?? '').replace(/\s+/g, ' ').trim();
  const title = s.preview === 'none' ? t('notify.title') : `${m.sender} · ${m.roomName}`;
  const body = s.preview === 'text' ? (text.length > 160 ? `${text.slice(0, 157)}...` : text) || t('notify.title')
    : s.preview === 'sender' ? (m.important ? t('notify.mention') : t('notify.title'))
    : t('notify.open');
  const options = {
    body, tag: `falcon-matrix-${m.roomId}`, renotify: true, silent: true,
    icon: '/icons/icon-192.png', data: { matrixRoom: m.roomId },
  };
  try {
    const n = new Notification(title, options);
    n.onclick = () => { window.focus(); openMatrix(m.roomId); n.close(); };
  } catch {
    // Phones: only through the service worker (its click comes back as a message, see above).
    navigator.serviceWorker?.getRegistration().then((r) => r?.showNotification(title, options)).catch(() => {});
  }
}

/** A short one-line text of a message: markers out, spoilers and code hidden. */
function previewText(m) {
  const text = (m.text ?? '')
    .replace(/```[\s\S]*?(```|$)/g, '[code] ')
    .replace(/\|\|[\s\S]+?(\|\||$)/g, '░░░')
    .replace(/[*_~`]{1,2}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const files = m.attachments?.length ? t('notify.files', { n: m.attachments.length }) : '';
  const line = [text, files].filter(Boolean).join(' ');
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

// ---------- the decision ----------

/**
 * A new message arrived (live, not history). info:
 *   mine, important (mentions me / replies to me), busy (my status: do not disturb),
 *   looking (this room on screen in a visible, focused window), roomName.
 */
export function onChatMessage(m, info) {
  const s = settings();
  if (info.mine || info.busy) return;
  const level = roomLevel(m.room);
  if (level === 'off' || (level === 'mentions' && !info.important)) return;
  if (s.when === 'away' && info.looking) return;

  // Several Falcon tabs: only the first one to see the message announces it.
  try {
    if (m.id <= Number(localStorage.getItem(LAST_KEY) || 0)) return;
    localStorage.setItem(LAST_KEY, String(m.id));
  } catch { /* storage blocked: every tab announces */ }

  if (s.sound) playSound(info.important ? s.mentionSound : s.soundName, s.volume);

  const windowWatched = document.visibilityState === 'visible' && document.hasFocus();
  // With push the server notifies this device (ChatPush.cs) - not twice.
  if (s.desktop && !pushActive && !windowWatched && desktopSupport() === 'granted') {
    const title = s.preview === 'none' ? t('notify.title') : `${m.user} · ${info.roomName}`;
    const body = s.preview === 'text' ? previewText(m) || t('notify.title')
      : s.preview === 'sender' ? (info.important ? t('notify.mention') : t('notify.title'))
      : t('notify.open');
    showDesktop(title, body, m.room);
  }
}
