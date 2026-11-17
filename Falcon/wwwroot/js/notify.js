// Chat notifications: a sound and a system notification when a message arrives.
// Settings are per device (this browser): a phone and a PC usually want different things.
//
//   - sound: synthesized here (no audio files): works in every browser, Tor Browser too
//     (at its "Standard" security level; "Safer" makes all audio click-to-play);
//   - system notification: normal browsers on https (Tor Browser has them switched off);
//     through the service worker when there is one (Android allows no other way);
//   - per room: all messages / only mentions and replies to me / off;
//   - my status "do not disturb" silences everything (ChatPresence).
// The unread count in the tab title is done by app.js and works everywhere.
import { t } from './i18n.js';

const KEY = 'falcon.notify';
const LAST_KEY = 'falcon.notify.last'; // newest message id already announced (several tabs: one sound)

export const SOUNDS = ['pilip', 'ping', 'blip', 'chime', 'pop', 'none'];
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
  return cached;
}

/** Changes some settings: save({ sound: false }). */
export function save(change) {
  cached = { ...settings(), ...change };
  try { localStorage.setItem(KEY, JSON.stringify(cached)); } catch { /* private mode: for this visit only */ }
}

export const roomLevel = (room) => settings().rooms[room] ?? 'all';
export const setRoomLevel = (room, level) => save({ rooms: { ...settings().rooms, [room]: level } });

// ---------- sounds ----------
// Each sound is a few short tones added together; f2 = end frequency of a sweep,
// beep = flat tone with soft edges (else it fades out like a bell).

const RECIPES = {
  // "pi-lip pi-lip": two quick rising pairs, like a pager
  pilip: [
    { f: 1318.5, at: 0.00, dur: 0.065, beep: true }, { f: 1760, at: 0.075, dur: 0.065, beep: true },
    { f: 1318.5, at: 0.20, dur: 0.065, beep: true }, { f: 1760, at: 0.275, dur: 0.065, beep: true },
  ],
  ping: [{ f: 1046.5, at: 0, dur: 0.7 }, { f: 2093, at: 0, dur: 0.35, amp: 0.25 }],
  // terminal-like: two square-ish beeps
  blip: [{ f: 660, at: 0, dur: 0.06, beep: true, soft: true }, { f: 990, at: 0.07, dur: 0.08, beep: true, soft: true }],
  // two bell notes (for mentions: stands out from the usual sound)
  chime: [
    { f: 1568, at: 0, dur: 0.9 }, { f: 1568 * 2.76, at: 0, dur: 0.3, amp: 0.15 },
    { f: 1174.7, at: 0.13, dur: 1.0 }, { f: 1174.7 * 2.76, at: 0.13, dur: 0.3, amp: 0.15 },
  ],
  pop: [{ f: 320, f2: 920, at: 0, dur: 0.08 }],
};

function synth(name, rate) {
  const notes = RECIPES[name] ?? [];
  const length = Math.ceil(rate * Math.max(0, ...notes.map((n) => n.at + n.dur)) + rate * 0.02);
  const data = new Float32Array(length);
  for (const n of notes) {
    const start = Math.floor(n.at * rate);
    const count = Math.floor(n.dur * rate);
    let phase = 0;
    for (let i = 0; i < count && start + i < length; i++) {
      const x = i / rate;
      const f = n.f2 ? n.f + (n.f2 - n.f) * (i / count) : n.f;
      phase += (2 * Math.PI * f) / rate;
      const attack = Math.min(1, x / 0.004);
      const env = n.beep
        ? attack * Math.min(1, (n.dur - x) / 0.012)
        : attack * Math.exp((-x * 5) / n.dur);
      const wave = n.soft ? Math.sin(phase) + Math.sin(3 * phase) / 3 : Math.sin(phase);
      data[start + i] += wave * env * (n.amp ?? 1);
    }
  }
  const peak = data.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  for (let i = 0; i < length; i++) data[i] = (data[i] / peak) * 0.9;
  return data;
}

/** The same samples as a WAV file (for browsers without Web Audio). */
function wavUrl(name) {
  const rate = 22050;
  const data = synth(name, rate);
  const view = new DataView(new ArrayBuffer(44 + data.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + data.length * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, data.length * 2, true);
  data.forEach((v, i) => view.setInt16(44 + i * 2, Math.round(v * 32767), true));
  return URL.createObjectURL(new Blob([view], { type: 'audio/wav' })); // CSP: media-src blob: is allowed
}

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
  if (!RECIPES[name] || volume <= 0) return;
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
  return state;
}

let openRoom = () => {};
/** What clicking a notification does (set by chat-session.js: show that room). */
export function onOpenRoom(fn) { openRoom = fn; }

// A click on a notification shown by the service worker comes back as a message (sw.js).
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'falcon-open-room') openRoom(e.data.room);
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
  if (s.desktop && !windowWatched && desktopSupport() === 'granted') {
    const title = s.preview === 'none' ? t('notify.title') : `${m.user} · ${info.roomName}`;
    const body = s.preview === 'text' ? previewText(m) || t('notify.title')
      : s.preview === 'sender' ? (info.important ? t('notify.mention') : t('notify.title'))
      : t('notify.open');
    showDesktop(title, body, m.room);
  }
}
