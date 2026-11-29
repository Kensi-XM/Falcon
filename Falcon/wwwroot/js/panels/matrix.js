// MATRIX: a Matrix client inside Falcon (stage 1: sign in, rooms, messages, sending; encryption
// works - this browser becomes one more device of the account).
//
// matrix-js-sdk with its Rust crypto (js/vendor/matrix, built by tools/matrix-bundle) is loaded
// only when this section opens. It talks to the homeserver through Falcon
// (/api/matrix/hs/..., MatrixModule.cs), so it works the same at home and over Tor. Messages are
// encrypted and decrypted here, in the browser; the keys stay in this browser (IndexedDB).
//
// The session (user, device, access token) is kept per Falcon user in localStorage, so the
// next visit opens straight into the rooms. SIGN OUT ends it on the homeserver too and wipes
// this browser's keys for it.
import { h, panel, fmtTime } from '../dom.js';

const sessionKey = (falconUser) => `falcon.matrix.session.${falconUser}`;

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

function loadSession(key) {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
}

export async function mount(view, ctx) {
  const { t } = ctx;
  const key = sessionKey(ctx.me.userName);
  const cfg = await ctx.api('/api/matrix/config');
  const baseUrl = new URL(cfg.baseUrl, location.origin).href.replace(/\/$/, '');

  const body = h('div', { class: 'mx-body' });
  const note = h('p', { class: 'muted mx-note', 'aria-live': 'polite' });
  const card = panel('MATRIX', body, note);
  card.classList.add('mx-card');
  view.append(card);
  const say = (text, cls = 'muted') => { note.className = `${cls} mx-note`; note.textContent = text ? `> ${text}` : ''; };

  let sdk = null;
  let client = null;
  let roomId = null;
  let stopped = false;
  let cryptoError = null; // set when the encryption could not start: shown above the messages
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
    const form = h('form', {
      class: 'mx-login',
      onsubmit: async (e) => {
        e.preventDefault();
        submit.disabled = true;
        try {
          await signIn(user.value.trim(), pass.value);
        } catch (err) {
          say(`${t('mx.signInFailed')}: ${err.data?.error ?? err.message}`, 'err');
          submit.disabled = false;
        }
      },
    }, h('p', { class: 'muted' }, t('mx.loginHint', { server: cfg.serverName || t('mx.yourServer') })), user, pass, submit);
    body.replaceChildren(form);
    say(message, message ? 'err' : 'muted');
    user.focus();
  }

  async function signIn(name, password) {
    if (!name || !password) return;
    const { createClient } = await loadSdk();
    say(t('mx.signingIn'));
    const tmp = createClient({ baseUrl, fetchFn: falconFetch });
    const res = await tmp.loginRequest({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: name }, // a bare name works too: the server adds itself
      password,
      initial_device_display_name: `Falcon (${navigator.userAgentData?.platform || navigator.platform || 'browser'})`,
    });
    const session = { userId: res.user_id, accessToken: res.access_token, deviceId: res.device_id };
    try { localStorage.setItem(key, JSON.stringify(session)); } catch { /* private mode: for this visit only */ }
    await start(session);
  }

  // ---------- the running client ----------
  async function start(session) {
    const s = await loadSdk();
    say(t('mx.starting'));
    client = s.createClient({ baseUrl, fetchFn: falconFetch, userId: session.userId, accessToken: session.accessToken, deviceId: session.deviceId });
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
    const on = (emitter, event, fn) => { emitter.on(event, fn); offs.push(() => emitter.off(event, fn)); };
    on(client, s.ClientEvent.Sync, (state, _prev, data) => {
      if (stopped) return;
      if (state === 'PREPARED' || state === 'SYNCING') { say(''); renderRooms(); if (!roomId) openFirst(); }
      if (state === 'ERROR') {
        const code = data?.error?.errcode;
        if (code === 'M_UNKNOWN_TOKEN') { forget(); showLogin(t('mx.sessionEnded')); }
        else say(t('mx.offline'), 'warn');
      }
    });
    on(client, s.RoomEvent.Timeline, (_ev, room, toStart) => {
      if (stopped) return;
      if (room?.roomId === roomId && !toStart) renderTimeline(true);
      renderRooms();
    });
    on(client, s.MatrixEventEvent.Decrypted, (ev) => { if (!stopped && ev.getRoomId() === roomId) renderTimeline(false); });
    on(client, s.RoomEvent.Name, () => { if (!stopped) renderRooms(); });
    showRoomsLayout(session);
    await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true });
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
    roomId = null;
    forget();
    showLogin();
  }

  // ---------- layout: rooms | messages ----------
  const roomList = h('div', { class: 'mx-rooms', role: 'listbox', 'aria-label': t('mx.rooms') });
  const roomTitle = h('div', { class: 'mx-room-title' });
  const timeline = h('div', { class: 'mx-timeline' });
  const olderBtn = h('button', { class: 'btn btn-ghost mx-older', type: 'button', onclick: () => loadOlder() }, t('mx.older'));
  const input = h('textarea', { rows: 1, placeholder: t('mx.message'), 'aria-label': t('mx.message') });
  const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.send'));
  const form = h('form', { class: 'chat-form mx-form', onsubmit: (e) => { e.preventDefault(); send(); } }, input, sendBtn);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  const whoami = h('span', { class: 'muted mx-me' });

  // Encryption did not start: said once, plainly, and it stays (not a note that the next one replaces).
  function cryptoBanner() {
    if (!cryptoError) return null;
    return h('div', { class: 'err mx-crypto-off' }, `🔓 ${t('mx.cryptoFailed')}: ${cryptoError.message}`);
  }

  function showRoomsLayout(session) {
    whoami.textContent = `${session.userId} · ${session.deviceId}`;
    body.replaceChildren(
      h('div', { class: 'mx-top' }, whoami,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: signOut }, t('mx.signOut'))),
      h('div', { class: 'mx-layout' },
        roomList,
        h('div', { class: 'mx-main' }, roomTitle, cryptoBanner(), h('div', { class: 'mx-scroll' }, olderBtn, timeline), form)));
  }

  const joinedRooms = () => client.getRooms()
    .filter((r) => r.getMyMembership() === 'join' || r.getMyMembership() === 'invite')
    .sort((a, b) => (b.getLastActiveTimestamp() || 0) - (a.getLastActiveTimestamp() || 0));

  function openFirst() {
    const first = joinedRooms().find((r) => r.getMyMembership() === 'join');
    if (first) openRoom(first.roomId);
  }

  function renderRooms() {
    if (!client) return;
    roomList.replaceChildren(...joinedRooms().map((r) => {
      const invite = r.getMyMembership() === 'invite';
      const unread = r.getUnreadNotificationCount('total') || 0;
      const btn = h('button', {
        class: `mx-room${r.roomId === roomId ? ' active' : ''}${invite ? ' invite' : ''}`, type: 'button',
        role: 'option', 'aria-selected': String(r.roomId === roomId),
        onclick: () => (invite ? accept(r.roomId) : openRoom(r.roomId)),
      },
      h('span', { class: 'mx-room-name' }, (r.hasEncryptionStateEvent() ? '🔒 ' : '') + (r.name || r.roomId)),
      invite ? h('span', { class: 'warn' }, ` ${t('mx.invite')}`) : null,
      unread ? h('span', { class: 'badge' }, String(unread)) : null);
      return btn;
    }));
    if (!roomList.childElementCount) roomList.append(h('p', { class: 'muted' }, t('mx.noRooms')));
  }

  async function accept(id) {
    try { await client.joinRoom(id); openRoom(id); } catch (err) { say(err.data?.error ?? err.message, 'err'); }
  }

  function openRoom(id) {
    roomId = id;
    const room = client.getRoom(id);
    roomTitle.textContent = room ? `# ${room.name}${room.hasEncryptionStateEvent() ? `  ·  ${t('mx.encrypted')}` : ''}` : '';
    renderRooms();
    renderTimeline(true);
    input.focus();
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
    if (type === 'm.room.message') {
      const c = ev.getContent();
      const text = c.msgtype === 'm.text' || c.msgtype === 'm.notice' || c.msgtype === 'm.emote'
        ? (c.msgtype === 'm.emote' ? `* ${sender} ${c.body}` : c.body)
        : `[${(c.msgtype || '').replace('m.', '')}${c.body ? `: ${c.body}` : ''}]`;
      // Our own message on its way, or one that could not be sent (it is not in the room).
      const state = ev.status === 'not_sent' ? h('span', { class: 'err' }, ` ✗ ${t('mx.notSent')}`)
        : ev.status ? h('span', { class: 'muted' }, ' …') : null;
      return h('div', { class: 'chat-msg mx-msg' }, time, h('b', { class: 'who' }, `<${sender}> `), h('span', { class: 'msg-text' }, text ?? ''), state);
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

  function renderTimeline(toBottom) {
    const room = roomId && client?.getRoom(roomId);
    if (!room) { timeline.replaceChildren(); return; }
    const scroller = timeline.parentElement;
    const atBottom = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    const events = room.getLiveTimeline().getEvents();
    timeline.replaceChildren(...events.map((ev) => line(ev, room)).filter(Boolean));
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

  async function send() {
    const text = input.value.trim();
    if (!text || !roomId || !client) return;
    input.value = '';
    sendBtn.disabled = true;
    try {
      await client.sendTextMessage(roomId, text); // encrypted rooms: the SDK encrypts it first
      say('');
    } catch (err) {
      input.value = text;
      // The failed copy is not left in the room as if it had gone out.
      for (const e of client.getRoom(roomId)?.getLiveTimeline().getEvents() ?? []) if (e.status === 'not_sent') client.cancelPendingEvent(e);
      renderTimeline(false);
      say(`${t('mx.sendFailed')}: ${err.data?.error ?? err.message}`, 'err');
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  }

  // ---------- start ----------
  const saved = loadSession(key);
  if (saved?.accessToken) {
    start(saved).catch((err) => showLogin(err.message));
  } else {
    showLogin();
  }

  return () => {
    stopped = true;
    offs.forEach((off) => off());
    client?.stopClient();
  };
}
