// MATRIX: a Matrix client inside Falcon (sign in, rooms, messages, sending, SETTINGS with the
// recovery key; encryption works - this browser becomes one more device of the account).
//
// matrix-js-sdk with its Rust crypto (js/vendor/matrix, built by tools/matrix-bundle) is loaded
// only when this section opens. It talks to the homeserver through Falcon
// (/api/matrix/hs/..., MatrixModule.cs), so it works the same at home and over Tor. Messages are
// encrypted and decrypted here, in the browser; the keys stay in this browser (IndexedDB).
//
// The session (user, device, access token) is kept per Falcon user in localStorage, so the
// next visit opens straight into the rooms. SIGN OUT ends it on the homeserver too and wipes
// this browser's keys for it.
import { h, panel, fmtTime, fmtBytes } from '../dom.js';
import { viewImages, isPlainClick } from '../viewer.js';
import { audioCard } from '../audio-card.js';
import * as player from '../player.js';
import { voiceSupport, voicePrefs, startRecording, fmtDuration, MAX_MS } from '../voice.js';
import { sendFile, mediaUrl, saveMedia, safeType } from '../matrix-media.js';
import * as notify from '../notify.js';
import { swipeToReply } from '../swipe-reply.js';

const sessionKey = (falconUser) => `falcon.matrix.session.${falconUser}`;

// Messages with a file, and what they are called in the room list ("[picture]").
const KINDS = { 'm.image': 'image', 'm.video': 'video', 'm.audio': 'audio', 'm.file': 'file' };
// A voice message: m.audio with the voice mark (MSC3245 - what Element sends and shows as voice).
const isVoiceMsg = (c) => c.msgtype === 'm.audio' && ('org.matrix.msc3245.voice' in c || 'org.matrix.msc3245.voice.v2' in c);

/** Copies text; falls back to the old method where the Clipboard API is off (plain http on the LAN). */
async function copyText(text) {
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  const area = h('textarea', { readonly: true, style: 'position:fixed;opacity:0;top:0;left:0' }, text);
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
  area.remove();
  return ok;
}

function micIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z', 'M5 11a7 7 0 0 0 14 0', 'M12 18v3']) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// matrix-js-sdk sends every request with credentials: 'omit' (Matrix itself logs in with a
// token header). Ours go to Falcon first, which also checks the Falcon login (its cookie):
// same-origin requests keep it. The cookie stays with Falcon - it is never passed on.
const falconFetch = (input, init = {}) => fetch(input, { ...init, credentials: 'same-origin' });

const cryptoPrefix = (userId) => `falcon-matrix-${userId}`;

/** Deletes this account's crypto databases in this browser (IndexedDB names start with the prefix). */
async function deleteCryptoStores(prefix) {
  let names = [];
  try { names = (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith(prefix)); } catch { /* old browser */ }
  await Promise.all(names.map((name) => new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  })));
}

// ---------- the client outlives the section ----------
// Once MATRIX was opened, its client keeps syncing while other sections are shown (until the
// page closes or SIGN OUT), so new messages still make a sound / a notification. Coming back
// reuses it: no new sync, no crypto start-up again.
let live = null;        // { client, sdk, key, cryptoError, ready }
let ssKey = null;       // the secret storage key while SECURITY uses it (never kept)
let lookingRoom = null; // the room on screen (section mounted), for "don't notify what I'm reading"
let openHook = null;    // the mounted section's openRoom
let pendingRoom = null; // a notification was clicked before the section was there

notify.onOpenMatrix((id) => {
  if (openHook) openHook(id);
  else { pendingRoom = id; location.hash = '#/matrix'; }
});

/** Sound / system notification for live messages of others (also while another section is shown). */
function watchForNotifications(entry, s) {
  const { client } = entry;
  const started = Date.now();
  const done = new Set();
  const consider = (ev, room) => {
    if (!entry.ready || !room || ev.getTs() < started - 5000 || done.has(ev.getId())) return;
    if (ev.getSender() === client.getUserId() || ev.isRedacted()) return;
    if (ev.isEncrypted() && !ev.getClearContent()) return; // the Decrypted event comes later
    if (ev.getType() !== 'm.room.message' || ev.getRelation?.()?.rel_type === 'm.replace') return;
    done.add(ev.getId());
    const c = ev.getContent();
    const me = client.getUserId();
    const myName = room.getMember(me)?.name ?? me;
    const text = KINDS[c.msgtype] ? `[${c.msgtype.replace('m.', '')}] ${c.body ?? ''}` : String(c.body ?? '');
    const important = text.includes(me) || (myName && text.toLowerCase().includes(myName.toLowerCase())) ||
      Boolean(room.getMember(me) && c['m.mentions']?.user_ids?.includes(me));
    notify.onMatrixMessage({
      id: ev.getId(), roomId: room.roomId, roomName: room.name || room.roomId,
      sender: room.getMember(ev.getSender())?.name ?? ev.getSender(), text, important,
      looking: lookingRoom === room.roomId && document.visibilityState === 'visible' && document.hasFocus(),
    });
  };
  client.on(s.RoomEvent.Timeline, (ev, room, toStart) => { if (!toStart) consider(ev, room); });
  client.on(s.MatrixEventEvent.Decrypted, (ev) => consider(ev, client.getRoom(ev.getRoomId())));
  client.on(s.ClientEvent.Sync, (state, _prev, data) => {
    if (state === 'PREPARED') entry.ready = true;
    // The token died while nobody looks at MATRIX: stop quietly; the section asks to sign in again.
    if (state === 'ERROR' && data?.error?.errcode === 'M_UNKNOWN_TOKEN' && !openHook) {
      client.stopClient();
      if (live === entry) live = null;
    }
  });
}

function loadSession(key) {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
}

export async function mount(view, ctx) {
  const { t } = ctx;
  const key = sessionKey(ctx.me.userName);
  const cfg = await ctx.api('/api/matrix/config');
  const absolute = (path) => new URL(path, location.origin).href.replace(/\/$/, '');
  const baseUrl = absolute(cfg.baseUrl); // this Falcon's own Matrix server

  const body = h('div', { class: 'mx-body' });
  const note = h('p', { class: 'muted mx-note', 'aria-live': 'polite' });
  const card = panel('MATRIX', body);
  card.querySelector('header').remove(); // the section's name is in the top bar already: all the height for the rooms
  card.classList.add('mx-card');
  view.append(card);
  const say = (text, cls = 'muted') => { note.className = `${cls} mx-note`; note.textContent = text ? `> ${text}` : ''; };

  let sdk = null;
  let client = null;
  let roomId = null;
  let stopped = false;
  let cryptoError = null; // set when the encryption could not start: shown above the messages
  let syncState = 'loading'; // loading | ok | error: what the empty room list says
  let syncError = '';
  const offs = [];

  async function loadSdk() {
    if (sdk) return sdk;
    say(t('mx.loading'));
    sdk = await import('../vendor/matrix/matrix-sdk.js');
    return sdk;
  }

  // ---------- sign in ----------
  function showLogin(message = '') {
    // The browser keeps Falcon's own login for this address and would offer it here (and offer
    // to overwrite it with the Matrix one). Browsers ignore autocomplete="off" on password
    // fields, so the Matrix password is a plain text field with hidden characters: no password
    // manager treats it as a login. Where hiding is not supported (some Firefox / Tor Browser
    // versions) it stays a real password field - never readable on screen.
    const hidable = CSS.supports('-webkit-text-security', 'disc');
    const plain = { autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'data-lpignore': 'true', 'data-1p-ignore': 'true' };
    const user = h('input', { type: 'text', name: 'mx-account', ...plain, placeholder: t('mx.user'), 'aria-label': t('mx.user') });
    const pass = h('input', {
      type: hidable ? 'text' : 'password', name: 'mx-secret', class: hidable ? 'mx-secret' : null, ...plain,
      ...(hidable ? {} : { autocomplete: 'new-password' }), placeholder: t('mx.password'), 'aria-label': t('mx.password'),
    });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, t('mx.signIn'));
    // The server: this Falcon's own Matrix server by default; another one (matrix.org, a
    // friend's) when the admin allows it (Matrix:AllowOtherServers). A full @name:server in the
    // name field picks the server too.
    const serverInput = h('input', {
      type: 'text', name: 'mx-server', ...plain, value: cfg.serverName || '',
      placeholder: t('mx.server'), 'aria-label': t('mx.server'), title: t('mx.serverHint'),
      readonly: cfg.otherServers ? null : true,
    });
    user.addEventListener('input', () => {
      const m = /^@[^:]+:(.+)$/.exec(user.value.trim());
      if (m && cfg.otherServers) serverInput.value = m[1];
    });
    const form = h('form', {
      class: 'mx-login',
      onsubmit: async (e) => {
        e.preventDefault();
        submit.disabled = true;
        try {
          await signIn(user.value.trim(), pass.value, serverInput.value.trim());
        } catch (err) {
          say(`${t('mx.signInFailed')}: ${err.data?.error ?? err.message}`, 'err');
          submit.disabled = false;
        }
      },
    }, h('p', { class: 'muted' }, t('mx.loginHint', { server: cfg.serverName || t('mx.yourServer') })),
    h('label', { class: 'mx-login-server' }, h('span', { class: 'muted' }, `${t('mx.server')}:`), serverInput), user, pass, submit);
    body.replaceChildren(form, note);
    say(message, message ? 'err' : 'muted');
    user.focus();
  }

  async function signIn(name, password, server) {
    if (!name || !password) return;
    const { createClient } = await loadSdk();
    say(t('mx.signingIn'));
    // Where the client talks to for this server (always through Falcon).
    const res0 = await falconFetch(`/api/matrix/discover?server=${encodeURIComponent(server || '')}`);
    const found = await res0.json().catch(() => ({}));
    if (!res0.ok) throw new Error(found.error ?? `HTTP ${res0.status}`);
    const tmp = createClient({ baseUrl: absolute(found.baseUrl), fetchFn: falconFetch });
    const res = await tmp.loginRequest({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: name }, // a bare name works too: the server adds itself
      password,
      initial_device_display_name: `Falcon (${navigator.userAgentData?.platform || navigator.platform || 'browser'})`,
    });
    const session = { userId: res.user_id, accessToken: res.access_token, deviceId: res.device_id, baseUrl: found.baseUrl };
    try { localStorage.setItem(key, JSON.stringify(session)); } catch { /* private mode: for this visit only */ }
    await start(session);
  }

  // ---------- the running client ----------
  async function start(session) {
    // Still running from an earlier visit of this section: take it over.
    if (live?.key === key && live.client.getUserId() === session.userId) {
      sdk = live.sdk;
      client = live.client;
      cryptoError = live.cryptoError;
      attach(sdk, session);
      const state = client.getSyncState();
      if (state === 'PREPARED' || state === 'SYNCING') {
        syncState = 'ok';
        renderRooms();
        refreshTrust();
        openFirst();
      }
      return;
    }
    if (live) { live.client.stopClient(); live = null; } // another account / Falcon user

    const s = await loadSdk();
    say(t('mx.starting'));
    client = s.createClient({
      baseUrl: session.baseUrl ? absolute(session.baseUrl) : baseUrl,
      fetchFn: falconFetch, userId: session.userId, accessToken: session.accessToken, deviceId: session.deviceId,
      // The secret storage key (from the recovery key or phrase typed into SECURITY), handed to
      // the SDK only while it is needed there - it is never kept.
      cryptoCallbacks: { getSecretStorageKey: async ({ keys }) => (ssKey && keys[ssKey[0]] ? ssKey : null) },
    });
    // Keys of this device, kept in this browser (IndexedDB), one store per Matrix account.
    const prefix = cryptoPrefix(session.userId);
    cryptoError = null;
    try {
      await client.initRustCrypto({ cryptoDatabasePrefix: prefix });
    } catch (err) {
      console.error('Matrix crypto', err);
      cryptoError = err;
      // A store left by an earlier device of this account (signed out, signed in again) cannot
      // be used by this one, and is of no use any more: start this device's store afresh. Only
      // then - any other failure keeps the store (it may hold this device's only keys).
      if (/account in the store|doesn'?t match|does not match/i.test(String(err?.message))) {
        try {
          await deleteCryptoStores(prefix);
          await client.initRustCrypto({ cryptoDatabasePrefix: prefix });
          cryptoError = null;
        } catch (again) {
          console.error('Matrix crypto (fresh store)', again);
          cryptoError = again;
        }
      }
      if (cryptoError) ctx.log('err', `matrix: ${t('mx.cryptoFailed')}: ${cryptoError.message}`);
    }
    live = { client, sdk: s, key, cryptoError, ready: false };
    watchForNotifications(live, s);
    attach(s, session);
    await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true });
  }

  /** This section's own listeners (gone when the section closes; the client keeps running). */
  function attach(s, session) {
    const on = (emitter, event, fn) => { emitter.on(event, fn); offs.push(() => emitter.off(event, fn)); };
    on(client, s.ClientEvent.Sync, (state, _prev, data) => {
      if (stopped) return;
      if (state === 'PREPARED') refreshTrust();
      if (state === 'PREPARED' || state === 'SYNCING') { syncState = 'ok'; say(''); renderRooms(); if (!roomId) openFirst(); }
      if (state === 'ERROR') {
        const code = data?.error?.errcode;
        if (code === 'M_UNKNOWN_TOKEN') {
          // The session is dead: this client must not be taken over by the next sign-in.
          client.stopClient();
          if (live?.client === client) live = null;
          forget();
          showLogin(t('mx.sessionEnded'));
        }
        else { say(t('mx.offline'), 'warn'); syncState = 'error'; syncError = data?.error?.data?.error ?? data?.error?.message ?? ''; renderRooms(); }
      }
    });
    on(client, s.RoomEvent.Timeline, (_ev, room, toStart) => {
      if (stopped) return;
      if (room?.roomId === roomId && !toStart) renderTimeline(true);
      renderRooms();
    });
    // A message decrypted later (keys arrived): its room's line in the list shows the text too.
    let roomsTimer = 0;
    on(client, s.MatrixEventEvent.Decrypted, (ev) => {
      if (stopped) return;
      if (ev.getRoomId() === roomId) renderTimeline(false);
      clearTimeout(roomsTimer);
      roomsTimer = setTimeout(() => { if (!stopped) renderRooms(); }, 200);
    });
    on(client, s.RoomEvent.Name, () => { if (!stopped) renderRooms(); });
    // A deletion (a message, a reaction taken back) is applied to its target after the Timeline
    // event above, and a sent event gets its real id later: draw the room again for both.
    const redrawRoom = (_ev, room) => { if (!stopped && room?.roomId === roomId) renderTimeline(false); };
    on(client, s.RoomEvent.Redaction, redrawRoom);
    on(client, s.RoomEvent.LocalEchoUpdated, redrawRoom);
    // A new room (created here, or an invite): listed at once; the one just created opens.
    on(client, s.ClientEvent.Room, () => { if (stopped) return; renderRooms(); if (pendingRoom) openFirst(); });
    syncState = 'loading';
    showRoomsLayout(session);
    renderRooms(); // "loading rooms…" until the first sync is in
  }

  function forget() {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }

  async function signOut() {
    if (!confirm(t('mx.signOutAsk'))) return;
    const userId = client?.getUserId();
    try { await client?.logout(true); } catch { /* the token may be dead already */ }
    try { await client?.clearStores(); } catch { /* ignore */ }
    if (userId) await deleteCryptoStores(cryptoPrefix(userId)); // the device's keys: gone with it
    client?.stopClient();
    client = null;
    live = null;
    roomId = null;
    forget();
    showLogin();
  }

  // ---------- layout (Discord-like) ----------
  // Computer: rooms on the left with my user bar (name, device state, ⚙) at their foot; the room
  // or SETTINGS on the right. Phone: one screen at a time - the room list, a room (‹ back),
  // or settings - switched by data-view on .mx-app ("rooms" | "room" | "settings").
  const wide = window.matchMedia('(min-width: 761px)');
  const app = h('div', { class: 'mx-app', 'data-view': 'rooms' });
  const setView = (v) => { app.dataset.view = v; };

  const roomList = h('div', { class: 'mx-rooms', role: 'listbox', 'aria-label': t('mx.rooms') });
  const roomName = h('span', { class: 'mx-head-name' });
  const roomInfo = h('span', { class: 'muted mx-head-info' });
  const backBtn = h('button', { class: 'mx-back', type: 'button', 'aria-label': t('mx.back'), onclick: () => { setView('rooms'); lookingRoom = null; renderRooms(); } }, '‹');
  const roomHead = h('div', { class: 'mx-head' }, backBtn, roomName, roomInfo); // + INVITE / LEAVE (below)
  const timeline = h('div', { class: 'mx-timeline' });
  const olderBtn = h('button', { class: 'btn btn-ghost mx-older', type: 'button', onclick: () => loadOlder() }, t('mx.older'));
  const scroller = h('div', { class: 'mx-scroll' }, olderBtn, timeline);
  const input = h('textarea', { rows: 1, placeholder: t('mx.message'), 'aria-label': t('mx.message') });
  // Pressing SEND must not take the focus from the input: on a phone that hides the keyboard.
  const keepFocus = (e) => { if (document.activeElement === input) e.preventDefault(); };
  const sendBtn = h('button', {
    class: 'btn btn-primary', type: 'submit',
    onpointerdown: keepFocus, onmousedown: keepFocus, // mousedown too: some phones focus on its (emulated) mousedown
  }, t('chat.send'));
  let sending = false;
  const composeCtx = h('div', { class: 'chat-compose-ctx', hidden: true }); // "✎ editing a message [×]"
  // Files: "+", pasting a picture into the input, or dropping files onto the room.
  const fileInput = h('input', {
    type: 'file', multiple: true, hidden: true,
    onchange: () => { const files = [...fileInput.files]; fileInput.value = ''; sendFiles(files); },
  });
  const attachBtn = h('button', {
    class: 'btn btn-ghost attach-btn', type: 'button', title: t('chat.attach'), 'aria-label': t('chat.attach'),
    onclick: () => fileInput.click(),
  }, '+');
  const voiceSupported = voiceSupport();
  const voiceBar = h('div', { class: 'voice-bar', hidden: true });
  const micBtn = h('button', {
    class: `btn btn-ghost mic-btn${voiceSupported === 'ok' ? '' : ' off'}`, type: 'button', 'aria-label': t('chat.voice.record'),
    title: voiceSupported === 'ok' ? t('mx.voice.hint') : t(`chat.voice.${voiceSupported}`),
    onclick: () => startVoice(),
  }, micIcon());
  const form = h('form', { class: 'chat-form mx-form', onsubmit: (e) => { e.preventDefault(); send(); } },
    attachBtn, input, voiceBar, micBtn, sendBtn, fileInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return; }
    if (e.key === 'Escape' && (editing || replying)) { e.preventDefault(); stopEdit(); stopReply(); return; }
    // ↑ in an empty input: edit my last message (like in most messengers).
    if (e.key === 'ArrowUp' && !editing && input.value === '' && !e.shiftKey) {
      const last = lastOwnText();
      if (last) { e.preventDefault(); startEdit(last.ev, last.text); }
    }
  });
  // The input grows with the text (up to a third of the screen); "+", 🎙 and SEND get exactly the
  // height of one line of it and stay at its bottom - the same row as in CHAT.
  const fitInput = () => {
    input.style.height = 'auto';
    const border = input.offsetHeight - input.clientHeight;
    input.style.height = `${Math.min(input.scrollHeight + border, Math.round(window.innerHeight * 0.35))}px`;
  };
  const fitRow = () => {
    if (!input.isConnected || !input.offsetParent) return;
    const s = getComputedStyle(input);
    const lineH = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.4;
    const height = lineH + parseFloat(s.paddingTop) + parseFloat(s.paddingBottom) +
      parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth);
    form.style.setProperty('--row-h', `${Math.ceil(height)}px`);
    fitInput();
  };
  input.addEventListener('input', fitInput);
  const rowObserver = new ResizeObserver(() => fitRow()); // shown for the first time, window or font changed
  rowObserver.observe(form);
  offs.push(() => rowObserver.disconnect());
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    sendFiles(files);
  });
  const emptyMain = h('div', { class: 'muted mx-empty' }, t('mx.pickRoom'));

  // My user bar at the foot of the room list.
  const meAvatar = h('span', { class: 'mx-avatar mx-me-avatar' });
  const meName = h('span', { class: 'mx-me-name' });
  const meSub = h('span', { class: 'muted mx-me-sub' });
  const meDot = h('span', { class: 'mx-dot', 'aria-hidden': 'true' });
  const gearBtn = h('button', { class: 'mx-gear', type: 'button', title: t('mx.settings'), 'aria-label': t('mx.settings'), onclick: () => openSettings() }, '⚙');
  const userBar = h('div', { class: 'mx-userbar' }, meAvatar, h('span', { class: 'mx-me-text' }, meName, meSub), meDot, gearBtn);

  // ---------- new rooms, invites, leaving ----------
  // "ROOMS [+]": a small form above the list - name (empty + one person = a direct chat, like
  // Element's "start chat"), people to invite (@name:server, space or comma between), encrypted
  // (on by default). The room head: INVITE (one person at a time) and LEAVE.
  const userIdOk = (id) => /^@[^:\s]+:[^\s]+$/.test(id);
  const splitIds = (text) => text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
    .map((s) => (s.startsWith('@') || s.includes(':') ? s : `@${s}:${client.getDomain()}`))
    .map((s) => (s.startsWith('@') ? s : `@${s}`));

  const newName = h('input', { type: 'text', placeholder: t('mx.new.name'), 'aria-label': t('mx.new.name'), autocomplete: 'off' });
  const newPeople = h('input', { type: 'text', placeholder: t('mx.new.people'), 'aria-label': t('mx.new.people'), autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const newEncrypted = h('input', { type: 'checkbox', checked: true });
  const newGo = h('button', { class: 'btn btn-primary', type: 'submit' }, t('mx.new.create'));
  const newForm = h('form', {
    class: 'mx-new', hidden: true,
    onsubmit: (e) => { e.preventDefault(); createRoom(); },
  },
  newName, newPeople,
  h('label', { class: 'mx-new-check' }, newEncrypted, ` 🔒 ${t('mx.new.encrypted')}`),
  h('p', { class: 'muted mx-new-hint' }, t('mx.new.hint')),
  h('div', { class: 'mx-new-row' }, newGo,
    h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleNew(false) }, t('chat.rule.cancel'))));
  const newBtn = h('button', {
    class: 'mx-gear mx-new-btn', type: 'button', title: t('mx.new.title'), 'aria-label': t('mx.new.title'),
    onclick: () => toggleNew(newForm.hidden),
  }, '+');

  function toggleNew(open) {
    newForm.hidden = !open;
    newBtn.classList.toggle('active', open);
    if (open) newName.focus();
  }

  async function createRoom() {
    const name = newName.value.trim();
    const people = splitIds(newPeople.value);
    const bad = people.find((id) => !userIdOk(id));
    if (bad) { say(`${t('mx.new.badId')}: ${bad}`, 'err'); return; }
    if (!name && people.length !== 1) { say(t('mx.new.needName'), 'warn'); return; }
    const direct = !name && people.length === 1;
    newGo.disabled = true;
    say(t('mx.new.creating'));
    try {
      const res = await client.createRoom({
        name: name || undefined,
        invite: people,
        is_direct: direct,
        preset: direct ? 'trusted_private_chat' : 'private_chat',
        visibility: 'private',
        initial_state: newEncrypted.checked
          ? [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }] : [],
      });
      if (direct) {
        // Element lists direct chats from this account data: add the new one there too.
        const map = { ...(client.getAccountData('m.direct')?.getContent() ?? {}) };
        map[people[0]] = [...(map[people[0]] ?? []), res.room_id];
        client.setAccountData('m.direct', map).catch(() => {});
      }
      newName.value = '';
      newPeople.value = '';
      toggleNew(false);
      say('');
      pendingRoom = res.room_id; // opened as soon as the sync brings it
      if (client.getRoom(res.room_id)) openFirst();
    } catch (err) {
      say(`${t('mx.new.failed')}: ${err.data?.error ?? err.message}`, 'err');
    } finally {
      newGo.disabled = false;
    }
  }

  const inviteInput = h('input', { type: 'text', placeholder: '@name:server', 'aria-label': t('mx.invitePerson'), autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const inviteRow = h('form', {
    class: 'mx-invite-row', hidden: true,
    onsubmit: async (e) => {
      e.preventDefault();
      const [id] = splitIds(inviteInput.value);
      if (!id || !userIdOk(id)) { say(`${t('mx.new.badId')}: ${inviteInput.value}`, 'err'); return; }
      try {
        await client.invite(roomId, id);
        inviteInput.value = '';
        inviteRow.hidden = true;
        say(t('mx.invited', { user: id }), 'ok');
      } catch (err) {
        say(`${t('mx.inviteFailed')}: ${err.data?.error ?? err.message}`, 'err');
      }
    },
  }, inviteInput, h('button', { class: 'btn btn-primary', type: 'submit' }, t('mx.invite.btn')),
  h('button', { class: 'msg-act muted', type: 'button', onclick: () => { inviteRow.hidden = true; } }, '×'));

  const headTools = h('span', { class: 'mx-head-tools' },
    h('button', {
      class: 'msg-act', type: 'button', title: t('mx.invitePerson'),
      onclick: () => { inviteRow.hidden = !inviteRow.hidden; if (!inviteRow.hidden) inviteInput.focus(); },
    }, t('mx.invite.btn')),
    h('button', {
      class: 'msg-act err', type: 'button', title: t('mx.leave'),
      onclick: async () => {
        const room = client.getRoom(roomId);
        if (!room || !confirm(t('mx.leaveAsk', { room: room.name }))) return;
        try {
          await client.leave(room.roomId);
          roomId = null;
          lookingRoom = null;
          showChat();
          setView('rooms');
          renderRooms();
        } catch (err) {
          say(`${t('mx.leaveFailed')}: ${err.data?.error ?? err.message}`, 'err');
        }
      },
    }, t('mx.leave')));

  const side = h('aside', { class: 'mx-side' }, h('div', { class: 'mx-side-head' }, h('span', null, t('mx.rooms')), newBtn), newForm, roomList, userBar);
  roomHead.append(headTools);
  const chatPane = h('div', { class: 'mx-chat' }, roomHead, inviteRow, h('div', { class: 'mx-notes' }), scroller,
    h('div', { class: 'mx-compose' }, composeCtx, form));
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  chatPane.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    chatPane.classList.add('mx-drop');
  });
  chatPane.addEventListener('dragleave', (e) => { if (!chatPane.contains(e.relatedTarget)) chatPane.classList.remove('mx-drop'); });
  chatPane.addEventListener('drop', (e) => {
    chatPane.classList.remove('mx-drop');
    if (!hasFiles(e)) return;
    e.preventDefault();
    sendFiles([...e.dataTransfer.files]);
  });

  // The messages stay at the bottom while pictures load in (and the input grows), unless the
  // user has scrolled up to read.
  let pinned = true;
  scroller.addEventListener('scroll', () => { pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40; }, { passive: true });
  const pinObserver = new ResizeObserver(() => { if (pinned) scroller.scrollTop = scroller.scrollHeight; });
  pinObserver.observe(timeline);
  pinObserver.observe(scroller);
  offs.push(() => pinObserver.disconnect());
  // Phones: swipe a message to the right to answer it (swipe-reply.js).
  swipeToReply(scroller, {
    selector: '.mx-msg[data-id]',
    onReply: (el) => {
      const room = client?.getRoom(roomId);
      const ev = room?.findEventById(el.dataset.id);
      if (ev && !ev.status && !ev.isRedacted()) startReply(ev, room);
    },
  });
  const main = h('section', { class: 'mx-main' }, chatPane, emptyMain); // + the status line (showRoomsLayout)

  // Encryption did not start: said once, plainly, and it stays (not a note that the next one replaces).
  function cryptoBanner() {
    if (!cryptoError) return null;
    return h('div', { class: 'err mx-crypto-off' }, `🔓 ${t('mx.cryptoFailed')}: ${cryptoError.message}`);
  }

  const initial = (text) => (text || '?').replace(/^[@#!]/, '').trim().charAt(0).toUpperCase() || '?';

  function showRoomsLayout(session) {
    meAvatar.textContent = initial(session.userId);
    meName.textContent = session.userId.replace(/^@/, '').split(':')[0];
    meSub.textContent = session.userId;
    chatPane.querySelector('.mx-notes').replaceChildren(...[cryptoBanner(), trustNote].filter(Boolean));
    main.append(note); // the status line, also with no room open (it sat under the sign-in form until now)
    settingsPane.hidden = true;
    app.replaceChildren(side, main, settingsPane);
    body.replaceChildren(app);
    showChat();
    setView('rooms');
  }

  /** The right side: the open room, or "pick a room". */
  function showChat() {
    const has = Boolean(roomId);
    chatPane.hidden = !has;
    emptyMain.hidden = has;
  }

  // ---------- SETTINGS: account and security ----------
  // SECURITY is the same as Element's "Verify with Recovery Key": the recovery key (or security
  // phrase) opens the account's secret storage on the server; from it this device takes
  //   - the cross-signing keys: it signs itself = "verified" for everyone, and
  //   - the key backup's key: the keys of older messages come down and they become readable.
  // The key is used for these steps only and never stored.
  const trustNote = h('div', { class: 'warn mx-trust', hidden: true });
  const secStatus = h('div', { class: 'mx-sec-status' });
  const secInput = h('input', {
    type: CSS.supports('-webkit-text-security', 'disc') ? 'text' : 'password', class: 'mx-secret',
    autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'data-lpignore': 'true', 'data-1p-ignore': 'true',
    placeholder: t('mx.sec.keyPlaceholder'), 'aria-label': t('mx.sec.keyPlaceholder'),
  });
  const secGo = h('button', { class: 'btn btn-primary', type: 'submit' }, t('mx.sec.go'));
  const secProgress = h('p', { class: 'muted mx-sec-progress', 'aria-live': 'polite' });
  const accountInfo = h('div', { class: 'mx-sec-status' });
  // What SECURITY does sits behind a "?" next to its title (like the dashboard's), not always on screen.
  const secHelp = h('div', { class: 'dash-help', hidden: true }, h('p', { class: 'muted' }, t('mx.sec.hint')));
  const secHelpBtn = h('button', {
    class: 'dash-help-btn', type: 'button', 'aria-expanded': 'false', title: t('set.help'), 'aria-label': t('set.help'),
    onclick: () => {
      secHelp.hidden = !secHelp.hidden;
      secHelpBtn.setAttribute('aria-expanded', String(!secHelp.hidden));
    },
  }, '?');
  const settingsPane = h('section', { class: 'mx-settings', hidden: true },
    h('div', { class: 'mx-head' },
      h('button', { class: 'mx-back', type: 'button', 'aria-label': t('mx.back'), onclick: () => closeSettings() }, '‹'),
      h('span', { class: 'mx-head-name' }, t('mx.settings')),
      h('button', { class: 'mx-close', type: 'button', title: t('chat.rule.cancel'), 'aria-label': t('chat.rule.cancel'), onclick: () => closeSettings() }, '×')),
    h('div', { class: 'mx-settings-body' },
      h('div', { class: 'mx-set-section' },
        h('div', { class: 'mx-set-title' }, t('mx.set.account')),
        accountInfo,
        h('div', null, h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => signOut() }, t('mx.signOut')))),
      h('form', {
        class: 'mx-set-section',
        onsubmit: (e) => { e.preventDefault(); useRecovery(secInput.value); },
      },
      h('div', { class: 'mx-set-title' }, t('mx.sec.title'), secHelpBtn),
      secStatus,
      secHelp,
      h('div', { class: 'mx-sec-row' }, secInput, secGo),
      secProgress)));

  let viewBeforeSettings = 'rooms';
  let pinnedBeforeSettings = true;
  function openSettings() {
    if (app.dataset.view !== 'settings') pinnedBeforeSettings = pinned;
    viewBeforeSettings = app.dataset.view === 'settings' ? viewBeforeSettings : app.dataset.view;
    settingsPane.hidden = false;
    main.hidden = wide.matches; // the computer: settings take the right side
    gearBtn.classList.add('active');
    setView('settings');
    const row = (label, text) => h('div', null, h('span', { class: 'muted' }, `${label}: `), text);
    accountInfo.replaceChildren(
      row(t('mx.set.user'), client?.getUserId() ?? ''),
      row(t('mx.set.device'), client?.getDeviceId() ?? ''));
    refreshTrust();
    secInput.focus();
  }

  function closeSettings() {
    settingsPane.hidden = true;
    main.hidden = false;
    // Back at the bottom if it was there (the list may have changed size while it was hidden).
    if (pinnedBeforeSettings) requestAnimationFrame(() => { pinned = true; scroller.scrollTop = scroller.scrollHeight; });
    gearBtn.classList.remove('active');
    setView(viewBeforeSettings === 'settings' ? 'rooms' : viewBeforeSettings);
  }

  /** What is true now: this device verified? backup on? recovery set up for the account? */
  async function refreshTrust() {
    const crypto = client?.getCrypto();
    if (!crypto) {
      secStatus.replaceChildren(h('p', { class: 'err' }, t('mx.cryptoFailed')));
      meDot.className = 'mx-dot err';
      return;
    }
    try {
      const [device, backupInfo, backupVersion, keyId] = await Promise.all([
        crypto.getDeviceVerificationStatus(client.getUserId(), client.getDeviceId()),
        crypto.getKeyBackupInfo().catch(() => null),
        crypto.getActiveSessionBackupVersion().catch(() => null),
        client.secretStorage.getDefaultKeyId().catch(() => null),
      ]);
      const verified = Boolean(device?.crossSigningVerified);
      const row = (label, ok, text) => h('div', null, h('span', { class: 'muted' }, `${label}: `),
        h('span', { class: ok ? 'ok' : 'warn' }, text));
      secStatus.replaceChildren(
        row(t('mx.sec.device'), verified, verified ? t('mx.sec.verified') : t('mx.sec.notVerified')),
        row(t('mx.sec.backup'), Boolean(backupVersion),
          backupVersion ? t('mx.sec.backupOn', { v: backupVersion }) : backupInfo ? t('mx.sec.backupOff') : t('mx.sec.backupNone')),
        row(t('mx.sec.recovery'), Boolean(keyId), keyId ? t('mx.sec.recoveryYes') : t('mx.sec.recoveryNo')));
      // The dot in my user bar: green = this device is verified, yellow = not yet.
      meDot.className = `mx-dot ${verified ? 'ok' : 'warn'}`;
      meDot.title = verified ? t('mx.sec.verified') : t('mx.sec.notVerified');
      trustNote.hidden = verified;
      trustNote.replaceChildren(`⚠ ${t('mx.sec.unverifiedNote')} `,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => openSettings() }, t('mx.sec.button')));
    } catch (err) {
      secStatus.replaceChildren(h('p', { class: 'err' }, err.message));
    }
  }

  async function useRecovery(value) {
    const crypto = client?.getCrypto();
    const raw = value.trim();
    if (!crypto || !raw) return;
    const step = (text, cls = 'muted') => { secProgress.className = `${cls} mx-sec-progress`; secProgress.textContent = text ? `> ${text}` : ''; };
    secGo.disabled = true;
    try {
      const keyId = await client.secretStorage.getDefaultKeyId();
      if (!keyId) throw new Error(t('mx.sec.recoveryNo'));
      const [, info] = (await client.secretStorage.getKey(keyId)) ?? [];
      // A recovery key ("EsTc 4f2h ...") - or else a security phrase, when the account has one.
      let key;
      try {
        key = sdk.decodeRecoveryKey(raw);
      } catch {
        if (!info?.passphrase) throw new Error(t('mx.sec.badKey'));
        step(t('mx.sec.deriving'));
        key = await sdk.deriveRecoveryKeyFromPassphrase(raw, info.passphrase.salt, info.passphrase.iterations, info.passphrase.bits);
      }
      if (!(await client.secretStorage.checkKey(key, info))) throw new Error(t('mx.sec.wrongKey'));
      ssKey = [keyId, key];

      step(t('mx.sec.verifying'));
      await crypto.bootstrapCrossSigning({}); // the cross-signing keys come from secret storage
      try { await crypto.crossSignDevice(client.getDeviceId()); } catch { /* signed already */ }

      step(t('mx.sec.restoring'));
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      await crypto.checkKeyBackupAndEnable();
      const result = await crypto.restoreKeyBackup({
        progressCallback: (p) => {
          if (p.stage === 'load_keys' && p.total) step(t('mx.sec.restoringN', { n: p.successes + p.failures, total: p.total }));
        },
      });
      secInput.value = '';
      step(t('mx.sec.done', { n: result?.imported ?? 0, total: result?.total ?? 0 }), 'ok');
      ctx.log('ok', `matrix: ${t('mx.sec.done', { n: result?.imported ?? 0, total: result?.total ?? 0 })}`);
    } catch (err) {
      console.error('Matrix recovery', err);
      step(`${t('mx.sec.failed')}: ${err.data?.error ?? err.message}`, 'err');
    } finally {
      ssKey = null; // used for these steps only
      secGo.disabled = false;
      refreshTrust();
      renderTimeline(false);
      renderRooms();
    }
  }

  // ---------- rooms ----------
  const joinedRooms = () => client.getRooms()
    .filter((r) => r.getMyMembership() === 'join' || r.getMyMembership() === 'invite')
    .sort((a, b) => (b.getLastActiveTimestamp() || 0) - (a.getLastActiveTimestamp() || 0));

  function openFirst() {
    // A notification was clicked: its room, on a phone too.
    if (pendingRoom && client.getRoom(pendingRoom)) {
      const id = pendingRoom;
      pendingRoom = null;
      openRoom(id);
      return;
    }
    if (!wide.matches) return; // a phone starts with the room list
    const first = joinedRooms().find((r) => r.getMyMembership() === 'join');
    if (first) openRoom(first.roomId);
  }

  /** "21:05" today, "17.11" earlier. */
  function listTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      : `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  /** The last message of a room, as one line for the list. */
  function preview(room) {
    const events = room.getLiveTimeline().getEvents();
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.getType() !== 'm.room.message' && ev.getType() !== 'm.room.encrypted') continue;
      if (isEdit(ev)) continue; // an edit of an earlier message, not a new one
      if (ev.isRedacted()) continue;
      const who = (room.getMember(ev.getSender())?.name ?? ev.getSender()).replace(/^@/, '').split(':')[0];
      if (ev.isDecryptionFailure() || ev.getType() === 'm.room.encrypted') return `${who}: 🔒`;
      const c = ev.getContent();
      const text = c.msgtype === 'm.text' || c.msgtype === 'm.notice' ? c.body
        : KINDS[c.msgtype] ? `[${t(`mx.kind.${isVoiceMsg(c) ? 'voice' : KINDS[c.msgtype]}`)}]`
          : `[${(c.msgtype || '').replace('m.', '')}]`;
      return `${who}: ${(text ?? '').replace(/\s+/g, ' ')}`;
    }
    return '';
  }

  function renderRooms() {
    if (!client) return;
    const current = app.dataset.view === 'room' || wide.matches ? roomId : null;
    roomList.replaceChildren(...joinedRooms().map((r) => {
      const invite = r.getMyMembership() === 'invite';
      const unread = r.getUnreadNotificationCount('total') || 0;
      const name = r.name || r.roomId;
      return h('button', {
        class: `mx-room${r.roomId === current ? ' active' : ''}${invite ? ' invite' : ''}${unread ? ' unread' : ''}`, type: 'button',
        role: 'option', 'aria-selected': String(r.roomId === current),
        onclick: () => (invite ? accept(r.roomId) : openRoom(r.roomId)),
      },
      h('span', { class: 'mx-avatar' }, initial(name)),
      h('span', { class: 'mx-room-text' },
        h('span', { class: 'mx-room-line' },
          h('span', { class: 'mx-room-name' }, name),
          h('span', { class: 'muted mx-room-time' }, listTime(r.getLastActiveTimestamp()))),
        h('span', { class: 'mx-room-line' },
          h('span', { class: `mx-room-preview ${invite ? 'warn' : 'muted'}` },
            invite ? t('mx.invite') : `${r.hasEncryptionStateEvent() ? '🔒 ' : ''}${preview(r)}`),
          unread ? h('span', { class: 'badge' }, String(unread)) : null)));
    }));
    // Nothing to list: still loading (the first sync of a big account over Tor takes a while),
    // no connection (said here too - the status line may be covered by SETTINGS), or no rooms.
    if (!roomList.childElementCount) {
      roomList.append(syncState === 'loading' ? h('p', { class: 'muted mx-empty' }, t('mx.loadingRooms'))
        : syncState === 'error' ? h('p', { class: 'warn mx-empty' }, `${t('mx.offline')}${syncError ? `: ${syncError}` : ''}`)
          : h('p', { class: 'muted mx-empty' }, t('mx.noRooms')));
    }
  }

  async function accept(id) {
    try { await client.joinRoom(id); openRoom(id); } catch (err) { say(err.data?.error ?? err.message, 'err'); }
  }

  function openRoom(id) {
    if (id !== roomId) { stopEdit(); stopReply(); selectedId = null; confirmDelete = false; picking = false; }
    roomId = id;
    lookingRoom = id;
    if (!settingsPane.hidden) closeSettings();
    const room = client.getRoom(id);
    roomName.textContent = room ? `# ${room.name}` : '';
    const members = room?.getJoinedMemberCount() ?? 0;
    roomInfo.textContent = room ? [room.hasEncryptionStateEvent() ? `🔒 ${t('mx.encrypted')}` : '', t('mx.members', { n: members })].filter(Boolean).join(' · ') : '';
    showChat();
    setView('room');
    renderRooms();
    renderTimeline(true);
    if (wide.matches) input.focus();
  }

  // ---------- messages ----------
  function line(ev, room) {
    const type = ev.getType();
    const sender = room.getMember(ev.getSender())?.name ?? ev.getSender();
    const time = h('span', { class: 'muted msg-time' }, `[${fmtTime(ev.getDate() ?? Date.now()).slice(0, 5)}] `);
    if (ev.isDecryptionFailure()) {
      return h('div', { class: 'chat-msg mx-msg' }, time, h('b', { class: 'who' }, `<${sender}> `),
        h('span', { class: 'muted' }, `🔒 ${t('mx.cannotDecrypt')}`));
    }
    if (ev.isRedacted()) {
      if (type !== 'm.room.message' && type !== 'm.room.encrypted') return null;
      return h('div', { class: 'chat-msg mx-msg' }, time, h('b', { class: 'who' }, `<${sender}> `),
        h('span', { class: 'muted' }, `🗑 ${t('mx.deleted')}`));
    }
    if (type === 'm.room.message') {
      const edit = edits.get(ev.getId());
      const c = contentOf(ev);
      // Our own message on its way, or one that could not be sent (it is not in the room).
      const pending = edit?.status ?? ev.status;
      const state = pending === 'not_sent' ? h('span', { class: 'err' }, ` ✗ ${t('mx.notSent')}`)
        : pending ? h('span', { class: 'muted' }, ' …') : null;
      const who = h('b', { class: 'who' }, `<${sender}> `);
      const reply = replyHead(ev, room);
      const chips = reactionChips(ev, room);
      if (KINDS[c.msgtype]) return h('div', { class: 'chat-msg mx-msg' }, reply, time, who, state, attachment(ev, c, sender), chips);
      const body = bodyText(ev, c);
      const text = c.msgtype === 'm.text' || c.msgtype === 'm.notice' || c.msgtype === 'm.emote'
        ? (c.msgtype === 'm.emote' ? `* ${sender} ${body}` : body)
        : `[${(c.msgtype || '').replace('m.', '')}${body ? `: ${body}` : ''}]`;
      return h('div', { class: 'chat-msg mx-msg' }, reply, time, who, h('span', { class: 'msg-text' }, text),
        edit ? h('span', { class: 'muted msg-edited' }, ` (${t('chat.edited')})`) : null, state, chips);
    }
    if (type === 'm.room.encrypted') {
      return h('div', { class: 'chat-msg mx-msg' }, time, h('b', { class: 'who' }, `<${sender}> `),
        h('span', { class: 'muted' }, cryptoError ? `🔓 ${t('mx.cryptoOffHere')}` : `… ${t('mx.decrypting')}`));
    }
    if (type === 'm.room.member') {
      const m = ev.getContent().membership;
      return h('div', { class: 'muted mx-event' }, time, `${sender}: ${t(`mx.member.${m}`)}`);
    }
    return null; // other state events are not shown in stage 1
  }

  // ---------- edits, deleting, copying ----------
  // An edit is a message of its own (m.relates_to: m.replace) carrying the new text in
  // m.new_content - Element's way. It is not shown as a line: the message it edits shows the
  // newest text with "(edited)". Only edits by the message's own author count.
  const edits = new Map(); // edited event id -> the newest edit event
  const isEdit = (ev) => ev.getRelation?.()?.rel_type === 'm.replace';

  // Reactions (m.reaction, m.annotation) are events of their own too: counted under the message
  // they react to as "👍 2" - tapping one adds or takes back mine.
  const reactions = new Map(); // event id -> Map(key -> { n, mine: my reaction's event id, who: [names] })

  function collectEdits(events) {
    edits.clear();
    reactions.clear();
    const byId = new Map(events.map((ev) => [ev.getId(), ev]));
    const me = client.getUserId();
    for (const ev of events) {
      if (ev.isRedacted()) continue;
      const rel = ev.getRelation?.();
      if (ev.getType() === 'm.reaction' && rel?.rel_type === 'm.annotation' && rel.event_id && rel.key) {
        const forEvent = reactions.get(rel.event_id) ?? new Map();
        const r = forEvent.get(rel.key) ?? { n: 0, mine: [], who: [] };
        // All of mine are kept (a double tap can send the same reaction twice: taking it back
        // removes every copy); each person counts once.
        if (ev.getSender() === me) r.mine.push(ev.getId());
        if (r.who.includes(ev.getSender())) continue;
        r.n += 1;
        r.who.push(ev.getSender());
        forEvent.set(rel.key, r);
        reactions.set(rel.event_id, forEvent);
        continue;
      }
      if (!isEdit(ev)) continue;
      const target = byId.get(rel.event_id);
      if (target && target.getSender() === ev.getSender() && ev.getContent()['m.new_content']) edits.set(target.getId(), ev);
    }
  }

  function reactionChips(ev, room) {
    const forEvent = reactions.get(ev.getId());
    if (!forEvent?.size) return null;
    const name = (id) => room.getMember(id)?.name ?? id;
    return h('div', { class: 'mx-reactions' }, [...forEvent].map(([key, r]) => h('button', {
      class: `mx-reaction${r.mine.length ? ' mine' : ''}`, type: 'button', title: r.who.map(name).join(', '),
      onclick: () => react(ev, key),
    }, `${key} ${r.n}`)));
  }

  async function react(ev, key) {
    const mine = reactions.get(ev.getId())?.get(key)?.mine ?? [];
    if (reacting.has(`${ev.getId()}|${key}`)) return; // still on its way: a second tap must not send it twice
    // Only real events can be taken back: the local copy of one just sent ("~..." id) is not
    // on the server yet, and the SDK refuses to redact it.
    const sent = mine.filter((id) => id.startsWith('$'));
    if (mine.length && !sent.length) return;
    reacting.add(`${ev.getId()}|${key}`);
    try {
      if (sent.length) await Promise.all(sent.map((id) => client.redactEvent(ev.getRoomId(), id))); // take mine back
      else await client.sendEvent(ev.getRoomId(), 'm.reaction', { 'm.relates_to': { rel_type: 'm.annotation', event_id: ev.getId(), key } });
    } catch (err) {
      say(`${t('mx.sendFailed')}: ${err.data?.error ?? err.message}`, 'err');
    } finally {
      reacting.delete(`${ev.getId()}|${key}`);
    }
  }
  const reacting = new Set(); // "event|key" being sent or taken back right now

  // Replies: "↳ <who> start of the message" above the reply; tapping it jumps there.
  // Older clients put a quote of the original ("> <@who> text") in front of the body - cut off here.
  const replyTo = (ev) => ev.replyEventId ?? ev.getWireContent?.()?.['m.relates_to']?.['m.in_reply_to']?.event_id ?? null;

  function bodyText(ev, c) {
    const body = String(c.body ?? '');
    return replyTo(ev) ? body.replace(/^(?:>[^\n]*\n)+\n/, '') : body;
  }

  function oneLine(ev) {
    const c = contentOf(ev);
    if (KINDS[c.msgtype]) return `[${t(`mx.kind.${isVoiceMsg(c) ? 'voice' : KINDS[c.msgtype]}`)}]`;
    const text = bodyText(ev, c).replace(/\s+/g, ' ').trim();
    return text.length > 100 ? `${text.slice(0, 100)}…` : text;
  }

  function replyHead(ev, room) {
    const id = replyTo(ev);
    if (!id) return null;
    const target = room.findEventById(id);
    const who = target ? room.getMember(target.getSender())?.name ?? target.getSender() : '';
    const quote = !target ? t('mx.replyUnknown') : target.isRedacted() ? t('mx.deleted')
      : target.isEncrypted() && !target.getClearContent() ? '🔒' : oneLine(target);
    return h('div', { class: 'msg-reply', title: t('chat.jump'), onclick: () => jumpTo(id) },
      '↳ ', who ? h('b', { class: 'who' }, `<${who}> `) : '', h('span', { class: 'quote' }, quote));
  }

  function jumpTo(id) {
    const el = timeline.querySelector(`.mx-msg[data-id="${CSS.escape(id)}"]`);
    if (!el) { say(t('chat.notLoaded'), 'muted'); return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('flash');
  }

  /** A message's content, the newest edit applied (keeps the original's file / msgtype fields). */
  function contentOf(ev) {
    const edit = edits.get(ev.getId());
    return edit ? { ...ev.getContent(), ...edit.getContent()['m.new_content'] } : ev.getContent();
  }

  // Tap (or click) a message: "> [EDIT] [COPY] [DELETE] [×]" under it - like the CHAT section.
  // DELETE asks again. EDIT: my own text messages. DELETE: my own, or anyone's where my power
  // level in the room allows it (room moderators). The selection survives the list being redrawn.
  let selectedId = null;
  let confirmDelete = false;
  let picking = false; // REACT pressed: the quick reactions instead of the actions
  const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '✅'];

  function select(id) {
    selectedId = selectedId === id ? null : id;
    confirmDelete = false;
    picking = false;
    renderTimeline(false);
  }

  function decorate(el, ev, room) {
    const id = ev.getId();
    if (!el || ev.getType() !== 'm.room.message' || ev.isRedacted() || !id) return el;
    el.dataset.id = id;
    el.addEventListener('click', (e) => {
      if (e.target.closest('a, button, video, audio, img, input, .msg-actions, .voice-player, .msg-reply, .mx-reactions')) return;
      if (String(window.getSelection?.() ?? '').length) return; // the user is selecting text
      select(id);
    });
    if (selectedId === id) {
      el.classList.add('selected');
      el.append(actionBar(ev, room));
    }
    return el;
  }

  function actionBar(ev, room) {
    const me = client.getUserId();
    const mine = ev.getSender() === me;
    const c = contentOf(ev);
    const text = ['m.text', 'm.notice', 'm.emote'].includes(c.msgtype) ? String(c.body ?? '') : '';
    const sent = !ev.status; // not a copy still on its way
    const act = (label, cls, fn) => h('button', { class: `msg-act ${cls}`, type: 'button', onclick: fn }, label);
    let mayDelete = false;
    try { mayDelete = sent && (mine || room.currentState.maySendRedactionForEvent(ev, me)); } catch { /* no rights */ }

    if (confirmDelete) {
      return h('div', { class: 'msg-actions' },
        h('span', { class: 'err' }, `> ${t('chat.deleteConfirm')} `),
        act(t('chat.yes'), 'err', async () => {
          selectedId = null;
          confirmDelete = false;
          renderTimeline(false);
          try { await client.redactEvent(room.roomId, ev.getId()); } catch (err) { say(`${t('mx.deleteFailed')}: ${err.data?.error ?? err.message}`, 'err'); }
        }),
        act(t('chat.no'), '', () => { confirmDelete = false; renderTimeline(false); }));
    }
    if (picking) {
      return h('div', { class: 'msg-actions' },
        h('span', { class: 'muted' }, '> '),
        QUICK_REACTIONS.map((key) => act(key, 'mx-react-pick', () => { picking = false; selectedId = null; renderTimeline(false); react(ev, key); })),
        act('×', 'muted', () => { picking = false; renderTimeline(false); }));
    }
    return h('div', { class: 'msg-actions' },
      h('span', { class: 'muted' }, '> '),
      sent ? act(t('chat.replyBtn'), '', () => startReply(ev, room)) : '',
      sent ? act(t('mx.react'), '', () => { picking = true; renderTimeline(false); }) : '',
      mine && sent && c.msgtype === 'm.text' ? act(t('chat.editBtn'), '', () => startEdit(ev, text)) : '',
      text ? act(t('chat.copy'), '', async (e) => {
        const btn = e.currentTarget;
        btn.textContent = (await copyText(text)) ? t('chat.copied') : t('chat.copyFailed');
      }) : '',
      mayDelete ? act(t('chat.deleteBtn'), 'err', () => { confirmDelete = true; renderTimeline(false); }) : '',
      act('×', 'muted', () => select(null)));
  }

  // Replying: "↳ <who> text… [×]" above the input; the next message (text, file, voice) answers it.
  let replying = null; // { id }

  function startReply(ev, room) {
    if (editing) stopEdit();
    replying = { id: ev.getId() };
    selectedId = null;
    renderTimeline(false);
    const who = room.getMember(ev.getSender())?.name ?? ev.getSender();
    composeCtx.hidden = false;
    composeCtx.replaceChildren(h('span', { class: 'quote' }, '↳ ', h('b', { class: 'who' }, `<${who}> `), oneLine(ev)),
      h('button', { class: 'msg-act muted', type: 'button', title: `${t('chat.rule.cancel')} (Esc)`, onclick: () => stopReply() }, '×'));
    input.focus();
  }

  function stopReply() {
    if (!replying) return;
    replying = null;
    composeCtx.hidden = true;
    composeCtx.replaceChildren();
  }

  /** The relation a new message gets while replying (and the reply ends). */
  function takeReply() {
    if (!replying) return {};
    const rel = { 'm.relates_to': { 'm.in_reply_to': { event_id: replying.id } } };
    stopReply();
    return rel;
  }

  // Editing: the text goes into the input, "✎ editing a message [×]" above it; SEND saves.
  let editing = null; // { id, saved: the draft that was in the input }

  function startEdit(ev, text) {
    if (voice.mode !== 'idle') return;
    if (editing) stopEdit();
    stopReply();
    editing = { id: ev.getId(), saved: input.value };
    selectedId = null;
    renderTimeline(false);
    input.value = text;
    composeCtx.hidden = false;
    composeCtx.replaceChildren(h('span', { class: 'quote' }, `✎ ${t('chat.editing')}`),
      h('button', { class: 'msg-act muted', type: 'button', title: `${t('chat.rule.cancel')} (Esc)`, onclick: () => stopEdit() }, '×'));
    fitInput();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function stopEdit() {
    if (!editing) return;
    input.value = editing.saved;
    editing = null;
    composeCtx.hidden = true;
    composeCtx.replaceChildren();
    fitInput();
  }

  /** My newest text message in the open room (↑ in an empty input edits it). */
  function lastOwnText() {
    const events = client?.getRoom(roomId)?.getLiveTimeline().getEvents() ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.getSender() !== client.getUserId() || ev.getType() !== 'm.room.message' || isEdit(ev) || ev.isRedacted() || ev.status) continue;
      const c = contentOf(ev);
      return c.msgtype === 'm.text' ? { ev, text: String(c.body ?? '') } : null;
    }
    return null;
  }

  function renderTimeline(toBottom) {
    const room = roomId && client?.getRoom(roomId);
    if (!room) { timeline.replaceChildren(); return; }
    const scroller = timeline.parentElement;
    const atBottom = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    const events = room.getLiveTimeline().getEvents();
    collectEdits(events);
    timeline.replaceChildren(...events
      .filter((ev) => !isEdit(ev))
      .map((ev) => decorate(line(ev, room), ev, room))
      .filter(Boolean));
    if (scroller && (toBottom || atBottom)) scroller.scrollTop = scroller.scrollHeight;
    const last = events.at(-1);
    if (last && document.visibilityState === 'visible') client.sendReadReceipt(last).catch(() => {});
  }

  async function loadOlder() {
    const room = roomId && client?.getRoom(roomId);
    if (!room) return;
    olderBtn.disabled = true;
    const scroller = timeline.parentElement;
    const before = scroller.scrollHeight;
    try { await client.scrollback(room, 30); } catch (err) { say(err.message, 'err'); }
    renderTimeline(false);
    scroller.scrollTop += scroller.scrollHeight - before; // keep the view where it was
    olderBtn.disabled = false;
  }

  // ---------- files in messages ----------
  // Pictures and videos load by themselves when small and not over Tor (.onion); otherwise a
  // "show" button - nothing is downloaded until it is pressed. Sound loads on ▶. Every file
  // comes down once per page (matrix-media.js keeps it), decrypted here in encrypted rooms.
  const overTor = location.hostname.endsWith('.onion');
  const AUTO_BYTES = 3 * 1024 * 1024;
  const maxUpload = (cfg.maxUploadMB || 100) * 1024 * 1024;
  const attNodes = new Map(); // event + file -> its element, kept across re-renders (a playing video plays on)

  function attachment(ev, c, sender) {
    const key = `${ev.getId()}|${c.file?.url ?? c.url ?? ''}`;
    let node = attNodes.get(key);
    if (!node) {
      node = buildAttachment(ev, c, sender);
      attNodes.set(key, node);
    }
    return node;
  }

  function buildAttachment(ev, c, sender) {
    const name = String(c.filename || c.body || 'file');
    const size = Number(c.info?.size) || 0;
    const box = h('div', { class: 'chat-att' });
    const caption = h('a', {
      class: 'att-caption', href: '#', title: name,
      onclick: (e) => {
        e.preventDefault();
        saveMedia(client, c, name).catch((err) => say(`${t('mx.fileFailed')}: ${err.message}`, 'err'));
      },
    }, `⬇ ${name}${size ? ` (${fmtBytes(size)})` : ''}`);
    // Only pictures / sound / video of the safe kinds are shown here; anything else is a file.
    const shown = safeType(c.info?.mimetype) !== 'application/octet-stream';
    const kind = !shown ? 'file' : c.msgtype === 'm.image' ? 'image' : c.msgtype === 'm.video' ? 'video' : c.msgtype === 'm.audio' ? 'audio' : 'file';
    if (kind === 'file') { box.append(caption); return box; }

    const failed = (err, retry) => {
      console.warn('Matrix media', err);
      box.replaceChildren(h('button', { class: 'btn btn-ghost att-load err', type: 'button', onclick: retry },
        `✗ ${t('chat.media.retry')}`), caption);
    };

    if (kind === 'audio') {
      // A voice message: "<user> · voice · 21:05" in the "now playing" bar; other audio: its name.
      const voiceMsg = isVoiceMsg(c);
      const ms = Number(c.info?.duration ?? c['org.matrix.msc1767.audio']?.duration) || 0;
      const meta = {
        title: voiceMsg ? sender : name,
        subtitle: `${voiceMsg ? `${t('chat.voice.tag')} · ` : ''}${fmtTime(ev.getDate() ?? Date.now()).slice(0, 5)}`,
        seconds: ms ? ms / 1000 : null,
        section: 'matrix',
      };
      const load = async () => {
        box.replaceChildren(h('span', { class: 'muted att-load' }, t('chat.media.loading')), caption);
        try {
          const url = await mediaUrl(client, c, player.state.src);
          const card = audioCard(url, meta, t);
          box.replaceChildren(card.el, caption);
          card.toggle();
        } catch (err) { failed(err, load); }
      };
      box.append(h('button', { class: 'btn btn-ghost att-load mx-play', type: 'button', onclick: load },
        `▶ ${voiceMsg ? t('chat.voice.tag') : name}${ms ? ` · ${fmtDuration(Math.round(ms / 1000))}` : ''}`), caption);
      return box;
    }

    const show = async () => {
      box.replaceChildren(h('span', { class: 'muted att-load' }, t('chat.media.loading')), caption);
      try {
        const url = await mediaUrl(client, c, player.state.src);
        if (kind === 'image') {
          const img = h('img', { src: url, alt: name });
          box.replaceChildren(h('a', { href: url, class: 'att-img', 'data-name': name, onclick: openImage }, img), caption);
        } else {
          box.replaceChildren(h('video', { src: url, controls: true, preload: 'metadata' }), caption);
        }
      } catch (err) { failed(err, show); }
    };
    if (!overTor && size && size <= AUTO_BYTES) show();
    else {
      box.append(h('button', { class: 'btn btn-ghost att-load', type: 'button', onclick: show },
        `▸ ${t(kind === 'image' ? 'chat.media.showImage' : 'chat.media.showVideo')}`), caption);
    }
    return box;
  }

  // A picture opens in the viewer; ← → walk through the room's pictures on screen.
  function openImage(e) {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    const links = [...timeline.querySelectorAll('a.att-img')];
    viewImages(links.map((l) => ({ url: l.getAttribute('href'), name: l.dataset.name })), links.indexOf(e.currentTarget));
  }

  // ---------- sending files ----------
  async function sendFiles(files, extra = null, target = roomId) {
    if (!target || !client || !files.length) return;
    for (const file of files) {
      if (file.size > maxUpload) {
        say(t('upload.tooLarge', { name: file.name, max: fmtBytes(maxUpload) }), 'warn');
        continue;
      }
      const name = extra?.name ?? file.name;
      const progress = (p) => say(t('mx.uploading', { name, pct: Math.round(p * 100) }));
      progress(0);
      try {
        // Encrypted rooms: the file is encrypted here before it leaves (matrix-media.js).
        // Replying: the (first) file answers that message.
        await sendFile(client, target, file, { name, extra: { ...(extra?.content ?? {}), ...(target === roomId ? takeReply() : {}) }, onProgress: progress });
        say('');
      } catch (err) {
        console.error('Matrix upload', err);
        for (const e of client.getRoom(target)?.getLiveTimeline().getEvents() ?? []) if (e.status === 'not_sent') client.cancelPendingEvent(e);
        renderTimeline(false);
        say(`${t('mx.sendFailed')}: ${err.data?.error ?? err.message}`, 'err');
      }
    }
  }

  // ---------- voice messages ----------
  // 🎙 starts recording: "✕ ● 0:07 ▮▮▮", SEND (or Enter) sends it, ✕ (or Esc) throws it away.
  // Recorded as Ogg/Opus where the browser can (what other Matrix apps record and play), and
  // sent as a voice message (MSC3245), so Element shows it as one too.
  let voice = { mode: 'idle' }; // idle | starting | rec

  async function startVoice() {
    if (voice.mode !== 'idle' || !roomId) return;
    if (voiceSupported !== 'ok') { say(t(`chat.voice.${voiceSupported}`), 'warn'); return; }
    const attempt = { mode: 'starting' };
    voice = attempt;
    renderVoice();
    try {
      const rec = await startRecording(onVoiceTick, { kbps: voicePrefs().record, prefer: 'audio/ogg' });
      if (voice !== attempt) { rec.cancel(); return; } // cancelled while the browser asked for the mic
      voice = { mode: 'rec', rec, ms: 0 };
      renderVoice();
    } catch (err) {
      if (voice === attempt) voice = { mode: 'idle' };
      renderVoice();
      const key = err?.name === 'NotAllowedError' ? 'denied' : err?.name === 'NotFoundError' ? 'noMic' : 'failed';
      say(t(`chat.voice.${key}`), 'err');
    }
  }

  function onVoiceTick(ms, level) {
    if (voice.mode !== 'rec') return;
    voice.ms = ms;
    const timeEl = voiceBar.querySelector('.voice-time');
    const meter = voiceBar.querySelector('.voice-level i');
    if (timeEl) timeEl.textContent = fmtDuration(ms / 1000);
    if (meter) meter.style.width = `${Math.round(level * 100)}%`;
    if (ms >= MAX_MS) sendVoice(); // 10 minutes: it goes as it is
  }

  async function sendVoice() {
    if (voice.mode === 'starting') { cancelVoice(); return; }
    if (voice.mode !== 'rec') return;
    const { rec } = voice;
    const target = roomId; // the room it was recorded in, even if another one is opened meanwhile
    voice = { mode: 'idle' };
    renderVoice();
    const { file: recorded, ms, url } = await rec.stop();
    URL.revokeObjectURL(url);
    // Not Ogg (Edge / Chrome record WebM): Falcon converts it, so Element on phones plays it too.
    // No ffmpeg there (or it is busy): the recording goes as it is.
    let file = recorded;
    if (!/ogg/.test(recorded.type)) {
      say(t('mx.voice.converting'));
      try {
        const res = await fetch(`/api/matrix/voice?kbps=${voicePrefs().record || 32}`, {
          method: 'POST', credentials: 'same-origin', body: recorded,
          headers: { 'Content-Type': recorded.type || 'application/octet-stream' },
        });
        if (res.status === 200) file = new File([await res.blob()], 'voice.ogg', { type: 'audio/ogg' });
      } catch { /* sent as recorded */ }
    }
    const ext = /ogg/.test(file.type) ? 'ogg' : /mp4/.test(file.type) ? 'm4a' : 'webm';
    const duration = Math.round(ms);
    await sendFiles([file], {
      name: `Voice message.${ext}`,
      content: {
        msgtype: 'm.audio',
        info: { duration },
        'org.matrix.msc1767.audio': { duration },
        'org.matrix.msc3245.voice': {},
      },
    }, target);
  }

  function cancelVoice() {
    if (voice.mode === 'rec') voice.rec.cancel();
    voice = { mode: 'idle' }; // a pending "starting" sees this and drops the mic
    renderVoice();
  }

  function renderVoice() {
    const active = voice.mode !== 'idle';
    form.classList.toggle('voice-mode', active);
    voiceBar.hidden = !active;
    if (!active) { voiceBar.replaceChildren(); if (wide.matches) input.focus(); return; }
    const cancelBtn = h('button', { class: 'msg-act muted', type: 'button', title: `${t('chat.voice.cancel')} (Esc)`, onclick: cancelVoice }, '✕');
    voiceBar.replaceChildren(cancelBtn, ...(voice.mode === 'starting'
      ? [h('span', { class: 'muted' }, t('chat.voice.starting'))]
      : [h('span', { class: 'voice-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'voice-time' }, fmtDuration((voice.ms ?? 0) / 1000)),
        h('span', { class: 'voice-level', 'aria-hidden': 'true' }, h('i')),
        h('span', { class: 'muted voice-hint voice-keys' }, t('mx.voice.keys'))]));
  }

  // While recording, Enter sends and Esc cancels (before anything else sees the keys).
  const onVoiceKey = (e) => {
    if (voice.mode === 'idle' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') cancelVoice();
    else if (e.key === 'Enter') sendVoice();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener('keydown', onVoiceKey, true);
  offs.push(() => { document.removeEventListener('keydown', onVoiceKey, true); cancelVoice(); });

  async function send() {
    if (voice.mode !== 'idle') { sendVoice(); return; }
    const text = input.value.trim();
    if (!text || !roomId || !client || sending) return;
    const edit = editing;
    const target = roomId;
    if (edit) { editing = null; composeCtx.hidden = true; composeCtx.replaceChildren(); }
    input.value = edit ? edit.saved : '';
    fitInput();
    sending = true;
    try {
      // Encrypted rooms: the SDK encrypts it first (an edit's m.relates_to stays readable for the
      // server, as Matrix wants; the new text is encrypted).
      if (edit) {
        await client.sendMessage(target, {
          msgtype: 'm.text', body: `* ${text}`,
          'm.new_content': { msgtype: 'm.text', body: text },
          'm.relates_to': { rel_type: 'm.replace', event_id: edit.id },
        });
      } else {
        await client.sendMessage(target, { msgtype: 'm.text', body: text, ...takeReply() });
      }
      say('');
    } catch (err) {
      if (!edit) input.value = text;
      // The failed copy is not left in the room as if it had gone out.
      for (const e of client.getRoom(target)?.getLiveTimeline().getEvents() ?? []) if (e.status === 'not_sent') client.cancelPendingEvent(e);
      renderTimeline(false);
      say(`${t('mx.sendFailed')}: ${err.data?.error ?? err.message}`, 'err');
    } finally {
      sending = false;
    }
  }

  // ---------- start ----------
  const saved = loadSession(key);
  if (saved?.accessToken) {
    start(saved).catch((err) => showLogin(err.message));
  } else {
    showLogin();
  }

  // A notification clicked: this room (now, or as soon as the rooms are there).
  openHook = (id) => { if (client?.getRoom(id)) openRoom(id); else pendingRoom = id; };

  return () => {
    stopped = true;
    offs.forEach((off) => off());
    // The client keeps running (notifications); only this section's view of it goes.
    openHook = null;
    lookingRoom = null;
  };
}
