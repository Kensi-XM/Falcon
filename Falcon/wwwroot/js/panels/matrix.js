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
    body.replaceChildren(form, note);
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
    client = s.createClient({
      baseUrl, fetchFn: falconFetch, userId: session.userId, accessToken: session.accessToken, deviceId: session.deviceId,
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
    const on = (emitter, event, fn) => { emitter.on(event, fn); offs.push(() => emitter.off(event, fn)); };
    on(client, s.ClientEvent.Sync, (state, _prev, data) => {
      if (stopped) return;
      if (state === 'PREPARED') refreshTrust();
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
    // A message decrypted later (keys arrived): its room's line in the list shows the text too.
    let roomsTimer = 0;
    on(client, s.MatrixEventEvent.Decrypted, (ev) => {
      if (stopped) return;
      if (ev.getRoomId() === roomId) renderTimeline(false);
      clearTimeout(roomsTimer);
      roomsTimer = setTimeout(() => { if (!stopped) renderRooms(); }, 200);
    });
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
  const backBtn = h('button', { class: 'mx-back', type: 'button', 'aria-label': t('mx.back'), onclick: () => { setView('rooms'); renderRooms(); } }, '‹');
  const roomHead = h('div', { class: 'mx-head' }, backBtn, roomName, roomInfo);
  const timeline = h('div', { class: 'mx-timeline' });
  const olderBtn = h('button', { class: 'btn btn-ghost mx-older', type: 'button', onclick: () => loadOlder() }, t('mx.older'));
  const scroller = h('div', { class: 'mx-scroll' }, olderBtn, timeline);
  const input = h('textarea', { rows: 1, placeholder: t('mx.message'), 'aria-label': t('mx.message') });
  const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.send'));
  const form = h('form', { class: 'chat-form mx-form', onsubmit: (e) => { e.preventDefault(); send(); } }, input, sendBtn);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  const emptyMain = h('div', { class: 'muted mx-empty' }, t('mx.pickRoom'));

  // My user bar at the foot of the room list.
  const meAvatar = h('span', { class: 'mx-avatar mx-me-avatar' });
  const meName = h('span', { class: 'mx-me-name' });
  const meSub = h('span', { class: 'muted mx-me-sub' });
  const meDot = h('span', { class: 'mx-dot', 'aria-hidden': 'true' });
  const gearBtn = h('button', { class: 'mx-gear', type: 'button', title: t('mx.settings'), 'aria-label': t('mx.settings'), onclick: () => openSettings() }, '⚙');
  const userBar = h('div', { class: 'mx-userbar' }, meAvatar, h('span', { class: 'mx-me-text' }, meName, meSub), meDot, gearBtn);

  const side = h('aside', { class: 'mx-side' }, h('div', { class: 'mx-side-head' }, t('mx.rooms')), roomList, userBar);
  const chatPane = h('div', { class: 'mx-chat' }, roomHead, h('div', { class: 'mx-notes' }), scroller, form);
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
  let ssKey = null;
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
      h('div', { class: 'mx-set-title' }, t('mx.sec.title')),
      secStatus,
      h('p', { class: 'muted set-hint' }, t('mx.sec.hint')),
      h('div', { class: 'mx-sec-row' }, secInput, secGo),
      secProgress)));

  let viewBeforeSettings = 'rooms';
  function openSettings() {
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
      const who = (room.getMember(ev.getSender())?.name ?? ev.getSender()).replace(/^@/, '').split(':')[0];
      if (ev.isDecryptionFailure() || ev.getType() === 'm.room.encrypted') return `${who}: 🔒`;
      const c = ev.getContent();
      const text = c.msgtype === 'm.text' || c.msgtype === 'm.notice' ? c.body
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
    if (!roomList.childElementCount) roomList.append(h('p', { class: 'muted mx-empty' }, t('mx.noRooms')));
  }

  async function accept(id) {
    try { await client.joinRoom(id); openRoom(id); } catch (err) { say(err.data?.error ?? err.message, 'err'); }
  }

  function openRoom(id) {
    roomId = id;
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
