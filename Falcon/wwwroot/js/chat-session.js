// Chat connection and draft that live for the whole page, not only while CHAT is open.
// - the hub stays connected, so messages keep arriving in other sections (unread counter);
// - the typed text and attachments (even still uploading) survive switching sections;
// - SEND while files are uploading queues the message: it goes out when they finish,
//   wherever the user is at that moment.
//
// The CHAT panel only draws this state and subscribes to changes:
//   const off = chat.subscribe((event) => ...);
//   'reset' | 'draft' | 'link' | 'unread' | 'note' | 'rooms' | {type:'message'} | {type:'deleted'}
//   | {type:'roomJoined', room} | {type:'roomGone', room} | {type:'presence', presence}
//
// Rooms: 1 = main chat, 2 = private chat (auto-delete), both open to every chat user; more
// rooms are closed (members only, created by any chat user). The server sends only the rooms
// one is in, all over one connection; state.room is the one on screen.

import { api, createHub, hubErrorText } from './api.js';
import { t } from './i18n.js';
import * as transfers from './transfers.js';
import * as notify from './notify.js';
import * as player from './player.js';
import { fmtTime, getZone } from './time.js';
import { isVoice, voiceSeconds, voicePrefs } from './voice.js';

const KEEP = 20000;        // messages kept in memory per room (older pages loaded by scrolling up)
const HISTORY_PAGE = 100;  // messages per page from the server (/history, /older)
const RETRY_MS = 30000;    // new connection attempt after the hub gave up
const ROOM_KEY = 'falcon.chat.room';

export const MAX_ATTACHMENTS = 10;

export const state = {
  rooms: [],                // [{ id, name, keepCount, keepMinutes, open, owner, members: [userName] }]
  room: loadRoom(),         // room on screen
  byRoom: {},               // room id -> messages
  unreadByRoom: {},         // room id -> count
  moreByRoom: {},           // room id -> true while older messages can still be loaded
  people: {},               // userName -> { displayName, color } (who can use the chat)
  mentionByRoom: {},        // room id -> true when an unread message there mentions me
  presence: {},             // userName -> { status, mode, until, lastSeen } (ChatPresence.cs)
  link: null,               // 'connecting' | 'online' | 'reconnecting' | 'offline'
  unread: 0,                // all rooms together (menu badge)
  viewing: false,           // CHAT panel is open
  draft: { text: '', attachments: [], queued: false, room: null, replyTo: null }, // replyTo: { id, user, text, files, room }
  voices: [],               // voice messages still uploading: { item, room, reply }
  note: { text: '', cls: 'muted' },
};

function loadRoom() {
  try { return Number(localStorage.getItem(ROOM_KEY)) || 1; } catch { return 1; }
}

/** Messages of a room (the current one by default). */
export const messagesOf = (room = state.room) => state.byRoom[room] ?? [];

let hub = null;
let me = null;
let log = () => {};
let started = false;
const listeners = new Set();

function emit(event) {
  listeners.forEach((fn) => { try { fn(event); } catch (err) { console.error(err); } });
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Called once after login (only for users with access to CHAT). */
export function init(options) {
  if (started) return;
  started = true;
  ({ me, log } = options);
  transfers.subscribe(onTransfer);
  connect();
  notify.start(); // a device with system notifications on: renew its push subscription
}

// ---------- connection ----------

function setLink(link) {
  state.link = link;
  emit('link');
}

async function connect() {
  hub = createHub('/hubs/chat');
  hub.on('message', onMessage);
  hub.on('deleted', onDeleted);
  hub.on('edited', onEdited);
  hub.on('room', onRoom);
  hub.on('roomGone', onRoomGone);
  hub.on('person', onPerson);
  hub.on('presence', onPresence);
  hub.on('pushSwitch', (on) => notify.serverPushChanged(on)); // an admin switched push on / off
  hub.onreconnecting(() => { setLink('reconnecting'); log('warn', t('hub.reconnecting', { path: '/hubs/chat' })); });
  hub.onreconnected(() => {
    setLink('online');
    log('ok', t('hub.reconnected', { path: '/hubs/chat' }));
    reportActivity(true); // a new connection starts as "in use" on the server
    loadHistory(); // fill the gap while we were offline
  });
  hub.onclose(async (err) => {
    // Automatic reconnect gave up (server down for a long time, or access was taken away).
    setLink('offline');
    if (err) log('err', `/hubs/chat: ${err.message}`);
    if (await stillAllowed()) setTimeout(retry, RETRY_MS);
  });
  await start();
}

async function start() {
  setLink('connecting');
  try {
    // Hub first, history second: nothing sent in between is lost (duplicates are merged by id).
    await hub.start();
    setLink('online');
    reportActivity(true);
    log('ok', t('hub.connected', { path: '/hubs/chat' }));
    await loadHistory();
    trySendQueued();
  } catch (err) {
    setLink('offline');
    // Log the first failure only - the retries every 30 s would flood KERNEL_LOG.
    if (!failing) log('err', t('hub.failed', { msg: err.message }));
    failing = true;
    if (await stillAllowed()) setTimeout(retry, RETRY_MS);
    return;
  }
  failing = false;
}

let failing = false;
let stopped = false;

// The WebSocket can't say why it was refused. Ask the API: an expired session sends the
// browser to the login page (api() does that on 401); lost access to CHAT stops the retries.
async function stillAllowed() {
  const current = await api('/api/auth/me').catch(() => null);
  if (current && !current.modules.some((m) => m.id === 'chat')) {
    stopped = true;
    return false;
  }
  return true;
}

function retry() {
  if (!stopped && hub.state === 'Disconnected') start();
}

async function loadHistory() {
  try {
    const history = await api('/api/chat/history');
    state.rooms = history.rooms;
    state.people = Object.fromEntries((history.people ?? []).map((p) => [p.userName, p]));
    state.presence = Object.fromEntries((history.presence ?? []).map((p) => [p.user, p]));
    emit('presence');
    if (!state.rooms.some((r) => r.id === state.room)) state.room = state.rooms[0]?.id ?? 1;
    // The history brings the newest 100 messages of each room (older ones come page by page
    // when the user scrolls up - loadOlder). For that page the server's list is the truth:
    // messages deleted while we were offline disappear too.
    const fresh = {};
    for (const m of history.messages) (fresh[m.room] ??= []).push(m);
    const newest = Math.max(0, ...history.messages.map((m) => m.id));
    const byRoom = {};
    // Only rooms I am still in (left / removed while offline: gone).
    const mine = new Set(state.rooms.map((r) => String(r.id)));
    for (const key of [...Object.keys(state.unreadByRoom), ...Object.keys(state.mentionByRoom)]) {
      if (!mine.has(key)) { delete state.unreadByRoom[key]; delete state.mentionByRoom[key]; }
    }
    for (const room of new Set([...Object.keys(fresh), ...Object.keys(state.byRoom)].filter((r) => mine.has(r)))) {
      const page = fresh[room] ?? [];
      const known = state.byRoom[room] ?? [];
      const firstOfPage = page[0]?.id ?? Infinity;
      // Older pages already loaded by scrolling up stay (after a reconnect too)...
      const older = known.filter((m) => m.id < firstOfPage);
      // ...and so do live messages that arrived during the request.
      const live = known.filter((m) => m.id > newest);
      byRoom[room] = [...older, ...page, ...live].slice(-KEEP);
      if (!older.length) state.moreByRoom[room] = page.length >= HISTORY_PAGE;
    }
    state.byRoom = byRoom;
    countUnread();
    emit('rooms');
    emit('reset');
  } catch (err) {
    log('err', `chat: ${err.message}`);
  }
}

// ---------- older messages (scrolling up) ----------
const loadingOlder = new Set();

export const hasOlder = (room = state.room) => Boolean(state.moreByRoom[room]);
export const isLoadingOlder = (room = state.room) => loadingOlder.has(room);

/** Loads the 100 messages before the oldest one on screen; emits { type: 'older', room, messages }. */
export async function loadOlder(room = state.room) {
  if (loadingOlder.has(room) || !state.moreByRoom[room]) return;
  const list = state.byRoom[room] ?? [];
  if (!list.length) { state.moreByRoom[room] = false; return; }
  loadingOlder.add(room);
  emit({ type: 'older-loading', room });
  try {
    const page = await api(`/api/chat/older?room=${room}&before=${list[0].id}`);
    const current = state.byRoom[room] ?? [];
    const known = new Set(current.map((m) => m.id));
    const added = page.messages.filter((m) => !known.has(m.id));
    state.byRoom[room] = [...added, ...current];
    state.moreByRoom[room] = page.more;
    loadingOlder.delete(room); // before the event: the panel redraws "loading..." from it
    emit({ type: 'older', room, messages: added });
  } catch (err) {
    log('err', `chat: ${err.message}`);
    loadingOlder.delete(room);
    emit({ type: 'older', room, messages: [] });
  }
}

// ---------- the calendar (panels/chat.js) ----------

/** The user's time zone: "a day" on the server = the user's day. */
const tz = () => encodeURIComponent(getZone());

/** Days of a room that have messages: [{ day: 'YYYY-MM-DD', count }]. */
export const daysOf = (room = state.room) => api(`/api/chat/days?room=${room}&tz=${tz()}`);

/**
 * Loads everything of a room from that day up to the oldest message loaded so far (the
 * calendar jumped further back than scrolling did). Emits { type: 'older' } like loadOlder.
 * Returns null, or the error text.
 */
export async function loadFromDay(day, room = state.room) {
  const current = state.byRoom[room] ?? [];
  const before = current[0]?.id ?? Number.MAX_SAFE_INTEGER;
  try {
    const page = await api(`/api/chat/from?room=${room}&day=${day}&tz=${tz()}&before=${before}`);
    const now = state.byRoom[room] ?? [];
    const known = new Set(now.map((m) => m.id));
    const added = page.messages.filter((m) => !known.has(m.id));
    state.byRoom[room] = [...added, ...now];
    state.moreByRoom[room] = page.more;
    emit({ type: 'older', room, messages: added });
    return null;
  } catch (err) {
    return err.message; // already translated (err.* in i18n.js)
  }
}

function onMessage(m) {
  const list = (state.byRoom[m.room] ??= []);
  if (list.some((x) => x.id === m.id)) return;
  list.push(m);
  if (list.length > KEEP) list.shift();
  // Unread = not on screen: another room or section, or the whole tab hidden (the tab title
  // shows the count, app.js). Coming back to the tab marks the room on screen as read.
  const onScreen = state.viewing && m.room === state.room && document.visibilityState === 'visible';
  const mine = m.user === me.userName;
  const important = !mine && (mentionsMe(m) || m.reply?.user === me.userName);
  if (!onScreen && !mine) {
    state.unreadByRoom[m.room] = (state.unreadByRoom[m.room] ?? 0) + 1;
    if (important) state.mentionByRoom[m.room] = true; // the "@" mark on the room / menu
    countUnread();
  }
  if (!state.people[m.user]) state.people[m.user] = { userName: m.user, displayName: null, color: null };
  emit({ type: 'message', message: m });

  notify.onChatMessage(m, {
    mine,
    important,
    busy: presenceOf(me.userName).mode === 'busy',
    looking: onScreen && document.hasFocus(),
    roomName: roomTitle(m.room),
  });
}

/** A room's name as shown (open rooms have translated names). */
export function roomTitle(id) {
  const r = state.rooms.find((x) => x.id === id);
  return !r ? '' : r.open === false ? r.name : t(`chat.room.${r.name}`);
}

// A click on a notification: that room, in CHAT.
notify.onOpenRoom((room) => {
  if (!state.rooms.some((r) => r.id === room)) return;
  location.hash = '#/chat';
  setRoom(room);
});

// ---------- people, @mentions ----------
// "@name" in a message mentions that user (letters of any alphabet, digits, _ . -).
export const MENTION_RE = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.\-]+)/gu;

/** True when a message (by someone else) mentions me. */
export function mentionsMe(m) {
  if (!me || m.user === me.userName || !m.text) return false;
  const mine = me.userName.toLowerCase();
  for (const match of m.text.matchAll(MENTION_RE)) {
    if (match[2].replace(/[.\-]+$/, '').toLowerCase() === mine) return true;
  }
  return false;
}

/** The chat user with this name (case-insensitive), or undefined. */
export function personNamed(name) {
  const lower = name.toLowerCase();
  return Object.values(state.people).find((p) => p.userName.toLowerCase() === lower);
}

export const myName = () => me?.userName ?? '';

// Someone changed their name colour (preferences): every name of theirs gets the new one.
function onPerson(p) {
  state.people[p.userName] = p;
  emit({ type: 'person', person: p });
}

// ---------- presence: who is online (server side: ChatPresence.cs) ----------
// Having Falcon open at all keeps the chat connection, which the server counts. On top of
// that this tab tells whether it is in use: visible and touched (mouse, keys, touch, scroll)
// in the last IDLE_MS. Any tab in use = online, open but unused = away, closed = offline.

const IDLE_MS = 5 * 60 * 1000;
let lastInput = Date.now();
let reportedInUse = null;
let idleTimer = null;

const tabInUse = () => document.visibilityState === 'visible' && Date.now() - lastInput < IDLE_MS;

/** Tells the server when this tab's state changed (force: send even if not). */
function reportActivity(force = false) {
  const inUse = tabInUse();
  clearTimeout(idleTimer);
  if (inUse) idleTimer = setTimeout(() => reportActivity(), IDLE_MS - (Date.now() - lastInput) + 1000);
  if (!hub || hub.state !== 'Connected' || (!force && inUse === reportedInUse)) return;
  reportedInUse = inUse;
  hub.invoke('Activity', inUse).catch(() => { reportedInUse = null; });
}

function onInput() {
  const wasIdle = !tabInUse();
  lastInput = Date.now();
  if (wasIdle) reportActivity(); // only the switch from idle matters, not every mouse move
}

for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']) {
  window.addEventListener(type, onInput, { passive: true, capture: true });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    lastInput = Date.now(); // coming back counts as input
    markRead(); // the room on screen has been seen now
  }
  reportActivity();
});

function onPresence(p) {
  state.presence[p.user] = p;
  emit({ type: 'presence', presence: p });
}

/** Presence of a chat user: { status: 'online'|'away'|'busy'|'offline', mode, until, lastSeen }. */
export const presenceOf = (user) => state.presence[user] ?? { status: 'offline', mode: 'auto', until: null, lastSeen: null };

/**
 * My status by hand: 'auto' (detected), 'online' (for `minutes`, then auto again),
 * 'away', 'busy', 'invisible' (minutes = null: until changed). Errors come back as text.
 */
export async function setPresence(mode, minutes = null) {
  try {
    await hub.invoke('SetPresence', mode, minutes);
    return null;
  } catch (err) {
    return hubErrorText(err);
  }
}

function onDeleted(ids) {
  const gone = new Set(ids);
  const changed = []; // replies whose quoted message is gone lose the quote
  for (const room of Object.keys(state.byRoom)) {
    state.byRoom[room] = state.byRoom[room].filter((m) => !gone.has(m.id));
    for (const m of state.byRoom[room]) {
      if (m.reply && gone.has(m.reply.id)) { m.reply = null; changed.push(m); }
    }
  }
  if (state.draft.replyTo && gone.has(state.draft.replyTo.id)) { state.draft.replyTo = null; emit('draft'); }
  emit({ type: 'deleted', ids });
  changed.forEach((m) => emit({ type: 'edited', message: m }));
}

function onEdited(m) {
  const list = state.byRoom[m.room] ?? [];
  const i = list.findIndex((x) => x.id === m.id);
  if (i < 0) return;
  list[i] = m;
  emit({ type: 'edited', message: m });
  // Quotes of this message in replies show the new text too.
  for (const r of list) {
    if (r.reply?.id === m.id) {
      r.reply = { ...r.reply, text: m.text.slice(0, 200) };
      emit({ type: 'edited', message: r });
    }
  }
}

/** Last own message with text in the room (for "Arrow Up = edit"). */
export function lastOwnMessage(room = state.room) {
  return [...messagesOf(room)].reverse().find((m) => m.user === me.userName && m.text);
}

/** Changes the text of an own message. Errors come back as text. */
export async function editMessage(id, text) {
  try {
    await hub.invoke('Edit', id, text);
    return null;
  } catch (err) {
    return hubErrorText(err);
  }
}

/** Answer to a message (null = no longer answering). */
export function setReply(m) {
  state.draft.replyTo = m
    ? { id: m.id, user: m.user, text: m.text.slice(0, 200), files: m.attachments?.length ?? 0, room: m.room }
    : null;
  emit('draft');
}

// A room changed (rules, name, members) - or appeared: created, or someone invited me.
function onRoom(room) {
  const i = state.rooms.findIndex((r) => r.id === room.id);
  if (i >= 0) state.rooms[i] = room;
  else {
    state.rooms.push(room);
    state.rooms.sort((a, b) => a.id - b.id);
    fetchRoom(room.id); // its history so far (nothing came with /history)
    emit({ type: 'roomJoined', room: room.id });
  }
  emit('rooms');
}

// Deleted, or I left / was taken out: the room and everything of it disappears here.
function onRoomGone(id) {
  if (!state.rooms.some((r) => r.id === id) && !state.byRoom[id]) return;
  state.rooms = state.rooms.filter((r) => r.id !== id);
  delete state.byRoom[id];
  delete state.moreByRoom[id];
  delete state.unreadByRoom[id];
  delete state.mentionByRoom[id];
  if (state.draft.replyTo?.room === id) state.draft.replyTo = null;
  countUnread();
  if (state.room === id) {
    state.room = state.rooms[0]?.id ?? 1;
    emit('reset');
  }
  emit('rooms');
  emit({ type: 'roomGone', room: id });
}

async function fetchRoom(room) {
  try {
    const page = await api(`/api/chat/older?room=${room}&before=${Number.MAX_SAFE_INTEGER}`);
    if (!state.rooms.some((r) => r.id === room)) return; // gone meanwhile
    const current = state.byRoom[room] ?? [];
    const known = new Set(current.map((m) => m.id));
    state.byRoom[room] = [...page.messages.filter((m) => !known.has(m.id)), ...current].sort((a, b) => a.id - b.id);
    state.moreByRoom[room] = page.more;
    if (room === state.room) emit('reset');
  } catch (err) {
    log('err', `chat: ${err.message}`);
  }
}

// ---------- closed rooms ----------
// Each returns null, or the error text (err.* translated).

async function call(method, ...args) {
  try {
    await hub.invoke(method, ...args);
    return null;
  } catch (err) {
    return hubErrorText(err);
  }
}

/** Creates a closed room (I am its owner) and switches to it. Returns { id } or { error }. */
export async function createRoom(name, members = []) {
  try {
    const id = await hub.invoke('CreateRoom', name, members);
    setRoom(id);
    return { id };
  } catch (err) {
    return { error: hubErrorText(err) };
  }
}

export const renameRoom = (room, name) => call('RenameRoom', room, name);
export const addMembers = (room, userNames) => call('AddMembers', room, userNames);
export const removeMember = (room, userName) => call('RemoveMember', room, userName);
export const leaveRoom = (room) => call('LeaveRoom', room);
export const deleteRoom = (room) => call('DeleteRoom', room);

function countUnread() {
  state.unread = Object.values(state.unreadByRoom).reduce((a, b) => a + b, 0);
  emit('unread');
}

function markRead() {
  if (state.viewing && state.unreadByRoom[state.room]) {
    state.unreadByRoom[state.room] = 0;
    state.mentionByRoom[state.room] = false;
    countUnread();
  }
}

/** Some unread message (any room) mentions me - the menu badge shows "@". */
export const mentioned = () => Object.values(state.mentionByRoom).some(Boolean);

/** The CHAT panel opened / closed. Opening marks the room on screen as read. */
export function setViewing(viewing) {
  state.viewing = viewing;
  markRead();
}

/** Switches the room on screen. */
export function setRoom(room) {
  if (room === state.room) { emit('show'); return; }
  state.room = room;
  emit('show'); // the panel may be showing the guest chat: back to the rooms
  state.draft.replyTo = null; // a reply belongs to its room
  try { localStorage.setItem(ROOM_KEY, String(room)); } catch { /* private mode */ }
  markRead();
  emit('rooms');
  emit('reset');
}

/** Deletes a message (own; admins any). Errors come back as text. */
export async function deleteMessage(id) {
  try {
    await hub.invoke('Delete', id);
    return null;
  } catch (err) {
    return hubErrorText(err);
  }
}

/** Auto-delete rules of a room; null switches a rule off. Errors come back as text. */
export async function setRetention(room, keepCount, keepMinutes) {
  try {
    await hub.invoke('SetRetention', room, keepCount, keepMinutes);
    return null;
  } catch (err) {
    return hubErrorText(err);
  }
}

// ---------- draft ----------

export function say(text, cls = 'muted') {
  state.note = { text, cls };
  emit('note');
}

export const uploading = () => state.draft.attachments.some((a) => a.state === 'uploading');

export function setText(text) {
  state.draft.text = text;
}

/** Starts uploading a file as an attachment. Returns false when the limit is reached. */
export function attach(file) {
  if (state.draft.attachments.length >= MAX_ATTACHMENTS) return false;
  state.draft.attachments.push(transfers.start(file, 'chat'));
  emit('draft');
  return true;
}

export function detach(item) {
  transfers.cancel(item);
  const i = state.draft.attachments.indexOf(item);
  if (i >= 0) state.draft.attachments.splice(i, 1);
  emit('draft');
  trySendQueued();
}

// ---------- voice messages ----------
// A recorded voice message uploads on its own and goes out as a separate message the moment
// the upload finishes - wherever the user is by then. The typed draft is not touched; an
// open reply goes with the voice message.

// kbps: ask the server to re-encode it (recordings from other apps; see VoiceCompressor.cs).
export function sendVoice(file, { kbps = 0 } = {}) {
  const reply = state.draft.replyTo?.room === state.room ? state.draft.replyTo : null;
  if (reply) state.draft.replyTo = null;
  const query = kbps > 0 ? `?voiceKbps=${kbps}` : '';
  const voice = { item: transfers.start(file, 'chat', { query }), room: state.room, reply };
  state.voices.push(voice);
  emit('draft');

  voice.item.promise.then(async (uploaded) => {
    try {
      if (!uploaded) {
        if (voice.item.state === 'error') say(`${t('chat.voice.failed')}: ${voice.item.error}`, 'err');
        return;
      }
      if (hub?.state !== 'Connected') { say(t('chat.offline'), 'err'); return; }
      await hub.invoke('Send', voice.room, '', [uploaded.id], voice.reply?.id ?? null);
    } catch (err) {
      say(hubErrorText(err), 'err');
      log('err', `chat: ${hubErrorText(err)}`);
    } finally {
      state.voices = state.voices.filter((v) => v !== voice);
      emit('draft');
    }
  });
}

// ---------- voice messages one after another ----------
// When a voice message ends, the next one in the same room starts by itself (Telegram-like):
// the next from other people (default), the next from anyone, or none (chat settings -> VOICE).
// Lives here, not in the panel, so it goes on while another section is open.

export const voiceUrl = (a) => `/api/chat/files/${a.id}/content`;

/** Player info of a voice message: "user · voice · 21:05" in the bar; voice = where it is in the chat. */
export function voiceMeta(m, a) {
  return {
    title: m.user,
    subtitle: `${t('chat.voice.tag')} · ${fmtTime(m.time)}`,
    seconds: voiceSeconds(a.name),
    section: 'chat',
    voice: { room: m.room, id: m.id },
  };
}

const voiceOf = (m) => (m.attachments ?? []).find((a) => a.kind === 'audio' && isVoice(a.name));

player.onEnd(() => {
  const at = player.state.meta?.voice;
  const mode = voicePrefs().next;
  if (!at || mode === 'off') return false;
  const next = messagesOf(at.room).find((m) => m.id > at.id && voiceOf(m) && (mode === 'all' || m.user !== me?.userName));
  if (!next) return false;
  const a = voiceOf(next);
  player.play(voiceUrl(a), voiceMeta(next, a));
  return true;
});

export function cancelVoice(voice) {
  transfers.cancel(voice.item);
}

function onTransfer(item) {
  if (state.voices.some((v) => v.item === item)) { emit('draft'); return; }
  if (!state.draft.attachments.includes(item)) return;
  if (item.state === 'error') say(`${item.file.name}: ${item.error}`, 'err');
  emit('draft');
  if (item.state !== 'uploading') trySendQueued();
}

/** SEND pressed. With files still uploading the message is queued instead. */
export async function send() {
  const d = state.draft;
  if (!d.text.trim() && !d.attachments.some((a) => a.state !== 'error' && a.state !== 'cancelled')) return;
  if (uploading()) {
    d.queued = true;
    d.room = state.room; // goes to this room even if the user switches meanwhile
    say(t('chat.queuedNote'), 'info');
    emit('draft');
    return;
  }
  await sendNow();
}

/** Takes a queued message back (button pressed again). */
export function unqueue() {
  state.draft.queued = false;
  say('');
  emit('draft');
}

function trySendQueued() {
  if (state.draft.queued && !uploading()) sendNow();
}

let sending = false;

async function sendNow() {
  const d = state.draft;
  const text = d.text.trim();
  const ready = d.attachments.filter((a) => a.state === 'done');
  const room = d.queued && d.room ? d.room : state.room;
  d.queued = false;
  d.room = null;
  if (sending || (!text && ready.length === 0)) { emit('draft'); return; }
  if (hub?.state !== 'Connected') {
    say(t('chat.offline'), 'err');
    emit('draft');
    return;
  }

  sending = true;
  try {
    // Calls ChatHub.Send(int room, string text, Guid[] attachments, long? replyTo) on the server.
    // A reply only counts in the room it was started in.
    const reply = d.replyTo?.room === room ? d.replyTo : null;
    await hub.invoke('Send', room, text, ready.map((a) => a.result.id), reply?.id ?? null);
    if (reply && d.replyTo === reply) d.replyTo = null;
    // Keep what was typed/attached after SEND was pressed (only while the message was queued).
    if (d.text.trim() === text) d.text = '';
    emit({ type: 'sent', text }); // the panel clears the box (it may still show the queued text)
    d.attachments = d.attachments.filter((a) => !ready.includes(a) && a.state === 'uploading');
    say('');
  } catch (err) {
    say(hubErrorText(err), 'err');
    log('err', `chat: ${hubErrorText(err)}`);
  } finally {
    sending = false;
    emit('draft');
  }
}
