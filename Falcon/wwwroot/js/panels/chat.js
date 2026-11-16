// CHAT: history via REST (/api/chat/history), live messages via SignalR (/hubs/chat).
// Attachments: "+" button, drag & drop or paste (Ctrl+V) - images, video, audio, any files.
// Files upload right away (with progress). SEND while they upload queues the message:
// it goes out when they finish, even if the user has switched to another section.
// Connection, messages and the draft live in chat-session.js, so leaving the panel stops nothing.
// Links in messages become clickable. Images/video/audio are shown inline.
// Keyboard: the input is NOT focused on open, so 1-9 still switch sections.
// Enter (or "/") jumps into the input, Enter sends, Esc leaves the input, A = attach.
import { h, panel, fmtTime, fmtBytes } from '../dom.js';
import { uploadConfig, kindTag } from '../upload.js';
import * as chat from '../chat-session.js';

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
const LINK = { online: 'ok', connecting: 'info', reconnecting: 'warn', offline: 'err' };
const MAX_LENGTH = 10000; // same as ChatHub.MaxLength on the server

// ASCII-armored blocks: PGP messages/keys/signatures, SSH keys etc.
// Groups: 1 = label ("PGP MESSAGE"), 2 = body, 3 = END line (missing if the text was cut).
const ARMOR_RE = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)(?:(-----END \1-----)|$)/g;
const BASE64_LINE = /^[A-Za-z0-9+/=]+$/;

/**
 * Messages sent before multi-line input existed have the armor squeezed into one line
 * (line breaks became spaces), and PGP tools reject that. Put the lines back.
 */
function repairArmor(block) {
  if (block.includes('\n')) return block;
  const m = /^(-----BEGIN [A-Z0-9 ]+-----)(.*?)(-----END [A-Z0-9 ]+-----)?$/.exec(block);
  if (!m) return block;
  const lines = m[2].split(/\s+/).filter(Boolean);
  if (!lines.every((l) => BASE64_LINE.test(l))) return block;
  return [m[1], '', ...lines, m[3] ?? ''].join('\n').trimEnd();
}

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

// Photo/video autoload. Off = a "show" button per attachment, so opening the chat over a slow
// or flaky link (Tor) doesn't download the pictures of the whole history.
// Default: off when opened through the .onion address, on in the home network.
const MEDIA_KEY = 'falcon.chat.autoMedia';
const shownMedia = new Set(); // attachments opened by hand (kept while the page is open)

function loadAutoMedia() {
  try {
    const saved = localStorage.getItem(MEDIA_KEY);
    if (saved !== null) return saved === '1';
  } catch { /* storage blocked */ }
  return !location.hostname.endsWith('.onion');
}

export async function mount(view, ctx) {
  const { t } = ctx;
  const { state } = chat;
  const list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  // A textarea, not <input>: pasted text keeps its line breaks (PGP blocks, code, lists).
  // Enter sends, Shift+Enter starts a new line; the box grows up to a few lines.
  const input = h('textarea', {
    rows: '1', maxlength: String(MAX_LENGTH), autocomplete: 'off', spellcheck: 'false',
    placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder'),
  });
  const fitInput = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, Math.round(window.innerHeight * 0.35))}px`;
  };
  input.value = state.draft.text;
  input.addEventListener('input', () => { chat.setText(input.value); fitInput(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
  const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.send'));
  const pendingBox = h('div', { class: 'chat-pending' });
  const note = h('p', { class: 'chat-note muted', 'aria-live': 'polite' });
  const form = h('form', { class: 'chat-form', onsubmit: onSubmit },
    h('button', { class: 'btn btn-ghost attach-btn', type: 'button', title: t('chat.attach'),
      'aria-label': t('chat.attach'), onclick: () => fileInput.click() }, '+'),
    input, sendBtn);

  // Full-height chat: messages scroll, the input stays at the bottom (above the keyboard on phones).
  const card = panel('CHAT', list, pendingBox, form, note, fileInput);
  card.classList.add('chat-card');

  // ---------- rooms + auto-delete ----------
  // Header: [MAIN] [PRIVATE 3] ... AUTO-DELETE: 50 / 24h. The rules form opens under the header.
  const tabs = h('div', { class: 'chat-rooms', role: 'tablist' });
  const ruleBtn = h('button', { class: 'btn btn-ghost chat-rule', type: 'button', onclick: () => toggleRules() });
  const rules = h('form', { class: 'chat-rules', hidden: true, onsubmit: saveRules });
  const roomOf = (id = state.room) => state.rooms.find((r) => r.id === id);
  const roomName = (r) => t(`chat.room.${r.name}`) || r.name.toUpperCase();

  function ruleText(r) {
    const parts = [];
    if (r?.keepCount) parts.push(t('chat.rule.count', { n: r.keepCount }));
    if (r?.keepMinutes) parts.push(fmtMinutes(r.keepMinutes));
    return parts.length ? `${t('chat.rule.title')}: ${parts.join(' / ')}` : `${t('chat.rule.title')}: ${t('chat.rule.off')}`;
  }

  function fmtMinutes(min) {
    if (min % 1440 === 0) return t('chat.rule.days', { n: min / 1440 });
    if (min % 60 === 0) return t('chat.rule.hours', { n: min / 60 });
    return t('chat.rule.minutes', { n: min });
  }

  function renderRooms() {
    tabs.replaceChildren(...state.rooms.map((r) => {
      const unread = state.unreadByRoom[r.id] ?? 0;
      return h('button', {
        class: `btn btn-ghost chat-room${r.id === state.room ? ' active' : ''}`, type: 'button', role: 'tab',
        'aria-selected': String(r.id === state.room), onclick: () => { toggleRules(false); chat.setRoom(r.id); },
      }, roomName(r), unread ? h('span', { class: 'badge' }, unread > 99 ? '99+' : String(unread)) : '');
    }));
    const r = roomOf();
    ruleBtn.textContent = ruleText(r);
    ruleBtn.classList.toggle('on', Boolean(r?.keepCount || r?.keepMinutes));
    ruleBtn.title = t('chat.rule.hint');
  }

  // The form: two independent rules, either or both.
  const countOn = h('input', { type: 'checkbox' });
  const countVal = h('input', { type: 'number', min: '1', max: '10000', step: '1', class: 'num' });
  const timeOn = h('input', { type: 'checkbox' });
  const timeVal = h('input', { type: 'number', min: '1', max: '1000', step: '1', class: 'num' });
  const timeUnit = h('select', null,
    h('option', { value: '1' }, t('chat.rule.unitMin')),
    h('option', { value: '60' }, t('chat.rule.unitHour')),
    h('option', { value: '1440' }, t('chat.rule.unitDay')));
  const ruleNote = h('span', { class: 'muted' });
  rules.append(
    h('label', null, countOn, ` ${t('chat.rule.keepLast')} `, countVal, ` ${t('chat.rule.messages')}`),
    h('label', null, timeOn, ` ${t('chat.rule.deleteAfter')} `, timeVal, ' ', timeUnit),
    h('p', { class: 'muted' }, t('chat.rule.explain')),
    h('div', { class: 'chat-rules-actions' },
      h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.rule.save')),
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleRules(false) }, t('chat.rule.cancel')),
      ruleNote));
  countVal.addEventListener('input', () => { countOn.checked = true; });
  timeVal.addEventListener('input', () => { timeOn.checked = true; });

  function toggleRules(open = rules.hidden) {
    rules.hidden = !open;
    if (!open) return;
    const r = roomOf();
    countOn.checked = Boolean(r?.keepCount);
    countVal.value = String(r?.keepCount ?? 50);
    timeOn.checked = Boolean(r?.keepMinutes);
    const min = r?.keepMinutes ?? 1440;
    const unit = min % 1440 === 0 ? 1440 : min % 60 === 0 ? 60 : 1;
    timeUnit.value = String(unit);
    timeVal.value = String(min / unit);
    ruleNote.textContent = '';
  }

  async function saveRules(e) {
    e.preventDefault();
    const count = countOn.checked ? Math.round(Number(countVal.value)) : null;
    const minutes = timeOn.checked ? Math.round(Number(timeVal.value) * Number(timeUnit.value)) : null;
    if ((count !== null && !(count >= 1 && count <= 10000)) || (minutes !== null && !(minutes >= 1 && minutes <= 527040))) {
      ruleNote.textContent = t('err.RetentionInvalid');
      ruleNote.className = 'err';
      return;
    }
    const err = await chat.setRetention(state.room, count, minutes);
    if (err) { ruleNote.textContent = err; ruleNote.className = 'err'; return; }
    toggleRules(false);
  }

  // Photo/video autoload switch in the panel header (remembered per device).
  let autoMedia = loadAutoMedia();
  const mediaBtn = h('button', { class: 'btn btn-ghost media-toggle', type: 'button', onclick: toggleMedia });
  const renderMediaBtn = () => {
    mediaBtn.textContent = t(autoMedia ? 'chat.media.auto' : 'chat.media.manual');
    mediaBtn.setAttribute('aria-pressed', String(autoMedia));
    mediaBtn.title = t('chat.media.hint');
  };
  function toggleMedia() {
    autoMedia = !autoMedia;
    try { localStorage.setItem(MEDIA_KEY, autoMedia ? '1' : '0'); } catch { /* private mode */ }
    renderMediaBtn();
    renderAll();
  }
  renderMediaBtn();
  const header = card.querySelector('header');
  header.append(tabs, h('span', { class: 'chat-head-tools' }, ruleBtn, mediaBtn));
  card.querySelector('.panel-body').prepend(rules);
  view.append(card);

  // When the keyboard opens the list gets shorter - keep the newest message in view.
  let keepBottom = false;
  input.addEventListener('focus', () => { keepBottom = nearBottom(); setTimeout(() => keepBottom && toBottom(), 350); });
  const onViewport = () => { if (keepBottom) toBottom(); };
  window.visualViewport?.addEventListener('resize', onViewport);

  ctx.hotkeys([
    { code: 'Enter', label: 'Enter', desc: t('chat.keyWrite'), run: () => input.focus() },
    { code: 'KeyA', label: 'A', desc: t('chat.attach'), run: () => fileInput.click() },
    { code: 'KeyI', label: 'I', desc: t('chat.media.key'), run: toggleMedia },
  ]);

  // ---------- messages ----------
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const toBottom = () => { list.scrollTop = list.scrollHeight; };

  // Message text: armored blocks (-----BEGIN PGP MESSAGE----- ... -----END ...-----) become
  // a monospace box with a COPY button, the rest keeps its line breaks and gets clickable links.
  function messageText(text) {
    const parts = [];
    const plain = (s) => { if (s) parts.push(h('span', { class: 'msg-text' }, linkify(s))); };
    let last = 0;
    for (const m of text.matchAll(ARMOR_RE)) {
      // The block is its own box - drop the line break right before/after it.
      plain(text.slice(last, m.index).replace(/\n$/, ''));
      parts.push(armorView(m));
      last = m.index + m[0].length;
      if (text[last] === '\n') last++;
    }
    plain(text.slice(last));
    return parts;
  }

  function armorView(m) {
    const block = repairArmor(m[0]);
    const complete = Boolean(m[3]);
    const copyBtn = h('button', { class: 'btn btn-ghost armor-copy', type: 'button' }, t('chat.copy'));
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(block);
      copyBtn.textContent = ok ? t('chat.copied') : t('chat.copyFailed');
      setTimeout(() => { copyBtn.textContent = t('chat.copy'); }, 1500);
    });
    return h('div', { class: 'chat-armor' },
      h('div', { class: 'armor-head' },
        h('span', { class: complete ? 'info' : 'warn' }, complete ? m[1] : `${m[1]} — ${t('chat.armorCut')}`),
        copyBtn),
      h('pre', null, block));
  }

  // Plain text with http(s) links turned into <a>. Built with DOM nodes, never innerHTML.
  function linkify(text) {
    return text.split(URL_RE).map((part, i) => {
      if (i % 2 === 0) return part;
      let url;
      try { url = new URL(part); } catch { return part; }
      return h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer nofollow' }, part);
    });
  }

  function attachmentView(a, stick) {
    const url = `/api/chat/files/${a.id}/content`;
    const caption = h('a', { class: 'att-caption', href: url + '?download=true', download: a.name },
      `${kindTag(a.kind)} ${a.name} (${fmtBytes(a.size)})`);

    if (a.kind === 'image' || a.kind === 'video') {
      const box = h('div', { class: 'chat-att' });
      const show = () => box.replaceChildren(mediaView(a, url, stick, box, caption), caption);
      // Autoload off: a button instead of the picture - nothing is downloaded until it is pressed.
      if (autoMedia || shownMedia.has(a.id)) show();
      else {
        box.append(h('button', {
          class: 'btn btn-ghost att-load', type: 'button',
          onclick: () => { shownMedia.add(a.id); show(); },
        }, `▸ ${t(a.kind === 'image' ? 'chat.media.showImage' : 'chat.media.showVideo')}`), caption);
      }
      return box;
    }
    if (a.kind === 'audio') {
      return h('div', { class: 'chat-att' }, h('audio', { src: url, controls: true, preload: 'none' }), caption);
    }
    return h('div', { class: 'chat-att' }, caption);
  }

  function mediaView(a, url, stick, box, caption) {
    // A dropped Tor circuit breaks the download: offer a retry instead of a broken picture.
    const onError = () => box.replaceChildren(h('button', {
      class: 'btn btn-ghost att-load err', type: 'button',
      onclick: () => box.replaceChildren(mediaView(a, url, stick, box, caption), caption),
    }, `✗ ${t('chat.media.retry')}`), caption);

    if (a.kind === 'image') {
      const img = h('img', { src: url, alt: a.name, loading: 'lazy', onerror: onError });
      img.addEventListener('load', () => { if (stick) toBottom(); });
      return h('a', { href: url, target: '_blank', rel: 'noopener' }, img);
    }
    // preload="metadata": only the first bytes until the user presses play (saves Tor traffic).
    return h('video', { src: url, controls: true, preload: 'metadata', onerror: onError });
  }

  // × next to a message: first press asks "delete?", the second one deletes.
  function deleteButton(m) {
    const btn = h('button', { class: 'msg-del', type: 'button', title: t('chat.delete'), 'aria-label': t('chat.delete') }, '×');
    let armed = null;
    btn.addEventListener('click', async () => {
      if (!armed) {
        btn.textContent = t('chat.deleteConfirm');
        btn.classList.add('armed');
        armed = setTimeout(() => { armed = null; btn.textContent = '×'; btn.classList.remove('armed'); }, 3000);
        return;
      }
      clearTimeout(armed);
      btn.disabled = true;
      const err = await chat.deleteMessage(m.id);
      if (err) { chat.say(err, 'err'); btn.disabled = false; }
    });
    return btn;
  }

  function messageView(m, stick) {
    const mine = m.user === ctx.me.userName;
    return h('div', { class: 'chat-msg', 'data-id': String(m.id) },
      (mine || ctx.me.isAdmin) ? deleteButton(m) : '',
      h('span', { class: 'muted' }, `[${fmtTime(m.time)}] `),
      h('span', { class: mine ? 'ok' : 'who' }, `<${m.user}> `),
      messageText(m.text),
      (m.attachments ?? []).map((a) => attachmentView(a, stick)));
  }

  function addMessage(m) {
    if (m.room !== state.room) { renderRooms(); return; } // other room: just the unread mark
    const stick = nearBottom();
    list.append(messageView(m, stick));
    if (stick) toBottom();
  }

  function removeMessages(ids) {
    for (const id of ids) list.querySelector(`.chat-msg[data-id="${id}"]`)?.remove();
  }

  function renderAll() {
    list.replaceChildren(...chat.messagesOf().map((m) => messageView(m, true)));
    toBottom();
  }

  // ---------- attachments / draft ----------
  const chips = new Map(); // transfer item -> { el, pct }

  function chipFor(item) {
    let c = chips.get(item);
    if (!c) {
      const pct = h('span', { class: 'muted' });
      const el = h('span', { class: 'chip' },
        `${item.file.name} (${fmtBytes(item.file.size)}) `, pct,
        h('button', { type: 'button', class: 'chip-x', 'aria-label': t('upload.cancel'), onclick: () => chat.detach(item) }, '×'));
      c = { el, pct };
      chips.set(item, c);
    }
    const [text, cls] = {
      uploading: [`${Math.round(item.progress * 100)}%`, 'muted'],
      done: ['✓', 'ok'],
    }[item.state] ?? ['✗', 'err'];
    c.pct.textContent = text;
    c.pct.className = cls;
    return c.el;
  }

  function renderDraft() {
    const items = state.draft.attachments;
    for (const item of chips.keys()) if (!items.includes(item)) chips.delete(item);
    pendingBox.replaceChildren(...items.map(chipFor));
    if (document.activeElement !== input) input.value = state.draft.text;

    const queued = state.draft.queued;
    sendBtn.disabled = false;
    sendBtn.textContent = queued ? t('chat.queued') : chat.uploading() ? t('chat.uploading') : t('chat.send');
    sendBtn.classList.toggle('btn-ghost', queued);
    sendBtn.classList.toggle('btn-primary', !queued);
  }

  function renderNote() {
    note.className = `chat-note ${state.note.cls}`;
    note.textContent = state.note.text ? '> ' + state.note.text : '';
  }

  function renderLink() {
    ctx.setLink(state.link, LINK[state.link] ?? 'muted');
  }

  async function addFiles(fileList) {
    const cfg = await uploadConfig().catch(() => null);
    for (const file of fileList) {
      if (cfg && file.size > cfg.maxFileSize) {
        const msg = t('upload.tooLarge', { name: file.name, max: fmtBytes(cfg.maxFileSize) });
        chat.say(msg, 'warn');
        ctx.log('warn', msg);
        continue;
      }
      if (!chat.attach(file)) { chat.say(t('err.TooManyAttachments'), 'warn'); break; }
    }
  }

  // Copy the FileList first: clearing the input empties the live list.
  fileInput.addEventListener('change', () => { addFiles([...fileInput.files]); fileInput.value = ''; });

  // Drag & drop onto the chat, paste (e.g. a screenshot) into the input.
  card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('dropping'); });
  card.addEventListener('dragleave', (e) => { if (!card.contains(e.relatedTarget)) card.classList.remove('dropping'); });
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('dropping');
    addFiles([...e.dataTransfer.files]);
  });
  input.addEventListener('paste', (e) => {
    if (e.clipboardData?.files?.length) { e.preventDefault(); addFiles([...e.clipboardData.files]); }
  });

  // ---------- send ----------
  async function onSubmit(e) {
    e.preventDefault();
    if (state.draft.queued) { chat.unqueue(); return; } // pressed again: take the message back
    chat.setText(input.value);
    await chat.send();
    if (!state.draft.text) input.value = '';
    fitInput();
    input.focus();
  }

  // ---------- live updates ----------
  const off = chat.subscribe((event) => {
    if (event === 'reset') renderAll();
    else if (event === 'draft') renderDraft();
    else if (event === 'note') renderNote();
    else if (event === 'link') renderLink();
    else if (event === 'rooms' || event === 'unread') renderRooms();
    else if (event?.type === 'message') addMessage(event.message);
    else if (event?.type === 'deleted') removeMessages(event.ids);
  });

  chat.setViewing(true);
  renderRooms();
  renderAll();
  renderDraft();
  renderNote();
  renderLink();

  return () => {
    off();
    chat.setViewing(false);
    window.visualViewport?.removeEventListener('resize', onViewport);
    // Uploads, the draft and the connection stay alive - see chat-session.js.
  };
}
