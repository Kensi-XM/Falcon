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

// Telegram-style formatting (the text is stored as typed; only the display changes):
//   ```code```  or  ```lang \n code ```   a code block with COPY
//   `code`   ||spoiler||   **bold**   __italic__   ~~strike~~
// Single * and _ are left alone on purpose: they appear in plain text (snake_case, 2*3).
const FENCE_RE = /```(?:([\w+#.-]{1,20})\n)?\n?([\s\S]*?)```/g;
const INLINE_RE = /`([^`\n]+)`|\|\|([\s\S]+?)\|\||\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~/g;

// Syntax highlighting for ``` blocks: highlight.js (js/vendor/hljs.js, ~45 KB gzip) is
// imported only when a code block is on screen, once per page; afterwards the browser keeps it
// in cache for good (fingerprinted, immutable) - no extra traffic on Tor. The path is in a
// variable on purpose: PageShell preloads only literal import('...') paths.
const HLJS = '../vendor/hljs.js';
let hljsLoading = null;

// Text/code attachments shown inline in a small scrolling box (with highlighting).
// File extension -> highlight.js language ('' = plain text, no colors).
const TEXT_FILES = {
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', jsx: 'javascript',
  tsx: 'typescript', html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', php: 'php', cs: 'csharp', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', java: 'java', kt: 'kotlin', go: 'go', rs: 'rust', rb: 'ruby',
  lua: 'lua', pl: 'perl', r: 'r', swift: 'swift', vb: 'vbnet', sh: 'bash', bash: 'bash', zsh: 'bash',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', sql: 'sql', json: 'json', yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', cfg: 'ini', css: 'css', scss: 'scss', less: 'less', md: 'markdown', diff: 'diff',
  patch: 'diff', csproj: 'xml', props: 'xml', gradle: '', bat: '', cmd: '', conf: '', env: '', txt: '', log: '',
  csv: '', tsv: '', asc: '', pem: '', pub: '', gitignore: '', editorconfig: '',
};
const TEXT_NAMES = { dockerfile: 'dockerfile', makefile: 'makefile' };
const PREVIEW_BYTES = 64 * 1024; // only the start of a big file is downloaded (Tor!)

/** Highlight language for a text file name, or undefined when it is not a text file. */
function textLanguage(name) {
  const lower = name.toLowerCase();
  if (lower in TEXT_NAMES) return TEXT_NAMES[lower];
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? TEXT_FILES[lower.slice(dot + 1)] : undefined;
}

// Minimum highlight.js "relevance" to trust auto-detection (a few keywords of one language);
// below that a short snippet or plain text stays uncolored instead of getting wrong colors.
const AUTO_MIN_RELEVANCE = 6;

/**
 * Colors a code block. With a language (```c#) it is used as given (aliases: c#, c++, ps1, sh...).
 * Without one the language is guessed; onDetected(name) lets the header show it ("CODE · C").
 */
function highlight(pre, lang, onDetected) {
  hljsLoading ??= import(HLJS).then((m) => m.default).catch(() => { hljsLoading = null; return null; });
  hljsLoading.then((hljs) => {
    if (!hljs || !pre.isConnected) return;
    const code = pre.textContent;
    let result;
    if (lang) {
      if (!hljs.getLanguage(lang.toLowerCase())) return;
      result = hljs.highlight(code, { language: lang.toLowerCase(), ignoreIllegals: true });
    } else {
      result = hljs.highlightAuto(code);
      if (!result.language || result.relevance < AUTO_MIN_RELEVANCE) return;
      onDetected?.(result.language);
    }
    pre.innerHTML = result.value; // highlight.js escapes the code itself; only its <span class="hljs-..."> are added
    pre.classList.add('hljs');
  });
}

/** Plain one-line text of a message for quotes: no markers, spoilers stay hidden. */
function plainPreview(text) {
  return text
    .replace(FENCE_RE, '[code] ')
    .replace(/```[\s\S]*$/, '[code]') // a block cut off by the 200-character quote limit
    .replace(/\|\|[\s\S]+?\|\|/g, '░░░')
    .replace(/\|\|[\s\S]*$/, '░░░') // a spoiler cut off by the 200-character quote limit
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~/g, (_, a, b, c) => a ?? b ?? c);
}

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
    // Asks the browser not to offer its AI writing help here (Edge Copilot "help me write",
    // Chrome writing suggestions). Browsers may still show it - then it is a browser setting.
    writingsuggestions: 'false',
    placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder'),
  });
  const fitInput = () => {
    input.style.height = 'auto';
    const border = input.offsetHeight - input.clientHeight; // the real border, not a guess
    input.style.height = `${Math.min(input.scrollHeight + border, Math.round(window.innerHeight * 0.35))}px`;
  };
  // "+" and SEND get exactly the height of a one-line input (its font differs from the buttons',
  // so they never matched); when the input grows they stay at its bottom (align-items: flex-end).
  const fitRow = () => {
    const s = getComputedStyle(input);
    const line = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.4;
    const height = line + parseFloat(s.paddingTop) + parseFloat(s.paddingBottom) +
      parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth);
    form.style.setProperty('--row-h', `${Math.ceil(height)}px`);
    fitInput();
  };
  input.value = state.draft.text;
  // While editing, the box holds the edited message - the draft is kept aside and comes back after.
  input.addEventListener('input', () => { if (!editing) chat.setText(input.value); fitInput(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
      return;
    }
    // Esc: first cancels editing / the reply; only then (default) leaves the input.
    if (e.key === 'Escape' && (editing || state.draft.replyTo)) {
      e.preventDefault();
      if (editing) stopEdit(); else chat.setReply(null);
      return;
    }
    // Ctrl+↑ (or Alt+↑): leave the input and walk through the messages (R/E/C/Del act on them).
    if (e.key === 'ArrowUp' && (e.ctrlKey || e.altKey) && !editing) {
      e.preventDefault();
      input.blur();
      moveSelection(-1);
      return;
    }
    // Arrow Up in an empty box: edit the last own message (like in most messengers).
    if (e.key === 'ArrowUp' && !editing && input.value === '' && !e.shiftKey) {
      const m = chat.lastOwnMessage();
      if (m) { e.preventDefault(); startEdit(m); }
    }
  });
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
  const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.send'));
  const pendingBox = h('div', { class: 'chat-pending' });
  // Above the input: "↳ <user> text… [×]" (reply) or "✎ editing message [×]".
  const composeCtx = h('div', { class: 'chat-compose-ctx', hidden: true });

  let editing = null; // { id, saved: draft text to restore }

  function startEdit(m) {
    if (editing) stopEdit();
    deselect();
    editing = { id: m.id, saved: input.value };
    input.value = m.text;
    renderCompose();
    fitInput();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function stopEdit() {
    if (!editing) return;
    input.value = editing.saved;
    editing = null;
    renderCompose();
    fitInput();
  }

  function startReply(m) {
    if (editing) stopEdit();
    deselect();
    chat.setReply(m);
    input.focus();
  }

  function renderCompose() {
    const reply = state.draft.replyTo?.room === state.room ? state.draft.replyTo : null;
    const close = (fn) => h('button', { class: 'msg-act muted', type: 'button', 'aria-label': t('chat.cancel'), onclick: fn }, '×');
    if (editing) {
      composeCtx.replaceChildren(h('span', { class: 'warn' }, `✎ ${t('chat.editing')}`),
        h('span', { class: 'muted' }, ` · Esc — ${t('chat.cancel')}`), close(stopEdit));
    } else if (reply) {
      composeCtx.replaceChildren(h('span', { class: 'info' }, '↳ '), h('span', { class: 'who' }, `<${reply.user}> `),
        h('span', { class: 'muted quote' }, preview(reply)), close(() => chat.setReply(null)));
    }
    composeCtx.hidden = !editing && !reply;
    sendBtn.textContent = editing ? t('chat.save') : sendLabel();
  }
  const note = h('p', { class: 'chat-note muted', 'aria-live': 'polite' });
  const form = h('form', { class: 'chat-form', onsubmit: onSubmit },
    h('button', { class: 'btn btn-ghost attach-btn', type: 'button', title: t('chat.attach'),
      'aria-label': t('chat.attach'), onclick: () => fileInput.click() }, '+'),
    input, sendBtn);

  // Full-height chat: messages scroll, the input stays at the bottom (above the keyboard on phones).
  const card = panel('CHAT', list, pendingBox, composeCtx, form, note, fileInput);
  card.classList.add('chat-card');

  // ---------- rooms + settings ----------
  // Header: CHAT [MAIN] [PRIVATE 3] ........ [⚙]
  // Under it, only when the room has rules: "> auto-delete: last 50 / 1 d" (tap = settings).
  // ⚙ opens the settings box: this room's auto-delete rules + photo/video autoload.
  const tabs = h('div', { class: 'chat-rooms', role: 'tablist' });
  const gearBtn = h('button', {
    class: 'btn btn-ghost chat-gear', type: 'button', title: t('chat.settings'),
    'aria-label': t('chat.settings'), 'aria-expanded': 'false', onclick: () => toggleRules(),
  }, '⚙');
  const ruleLine = h('button', { class: 'chat-rule-line', type: 'button', hidden: true, onclick: () => toggleRules(true) });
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
    const active = Boolean(r?.keepCount || r?.keepMinutes);
    ruleLine.hidden = !active || !rules.hidden;
    ruleLine.textContent = `> ${ruleText(r).toLowerCase()}`;
    ruleLine.title = t('chat.rule.hint');
    ruleState.textContent = ruleText(r);
    ruleState.className = active ? 'warn' : 'muted';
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
  const ruleState = h('span');
  const roomTitle = h('span', { class: 'info' });
  // Photo/video autoload switch (remembered per device).
  let autoMedia = loadAutoMedia();
  const mediaBtn = h('button', { class: 'btn btn-ghost media-toggle', type: 'button', onclick: toggleMedia });
  rules.append(
    h('div', { class: 'set-head' }, '# ', roomTitle, ' — ', ruleState),
    // Each rule: "[x] text" on top, the value under it - reads well on a narrow phone too.
    h('div', { class: 'set-rule' },
      h('label', { class: 'set-row' }, countOn, h('span', null, t('chat.rule.keepLast'))),
      h('div', { class: 'set-ctrl' }, countVal, h('span', { class: 'muted' }, t('chat.rule.messages')))),
    h('div', { class: 'set-rule' },
      h('label', { class: 'set-row' }, timeOn, h('span', null, t('chat.rule.deleteAfter'))),
      h('div', { class: 'set-ctrl' }, timeVal, timeUnit)),
    h('p', { class: 'muted set-hint' }, t('chat.rule.explain')),
    h('div', { class: 'chat-rules-actions' },
      h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.rule.save')),
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleRules(false) }, t('chat.rule.cancel')),
      ruleNote),
    h('div', { class: 'set-head set-sep' }, `# ${t('chat.media.title')}`),
    h('div', { class: 'set-media' }, mediaBtn, h('p', { class: 'muted set-hint' }, t('chat.media.hint'))),
    // Cheat sheet of the formatting (see INLINE_RE / FENCE_RE).
    h('div', { class: 'set-head set-sep' }, `# ${t('chat.format.title')}`),
    h('table', { class: 'md-help' }, h('tbody', null, [
      ['```code```', t('chat.format.block')],
      ['`code`', t('chat.format.code')],
      ['||text||', t('chat.format.spoiler')],
      ['**text**', t('chat.format.bold')],
      ['__text__', t('chat.format.italic')],
      ['~~text~~', t('chat.format.strike')],
    ].map(([syntax, what]) => h('tr', null, h('td', null, h('code', { class: 'md-code' }, syntax)), h('td', { class: 'muted' }, what))))));
  countVal.addEventListener('input', () => { countOn.checked = true; });
  timeVal.addEventListener('input', () => { timeOn.checked = true; });

  function toggleRules(open = rules.hidden) {
    rules.hidden = !open;
    gearBtn.classList.toggle('active', open);
    gearBtn.setAttribute('aria-expanded', String(open));
    renderRooms();
    if (!open) return;
    roomTitle.textContent = roomName(roomOf() ?? { name: 'main' });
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
  header.append(tabs, gearBtn);
  card.querySelector('.panel-body').prepend(rules, ruleLine);
  view.append(card);
  fitRow(); // the phone layout uses a bigger font - measure again when the window changes
  window.addEventListener('resize', fitRow);

  // When the keyboard opens the list gets shorter - keep the newest message in view.
  let keepBottom = false;
  input.addEventListener('focus', () => { keepBottom = nearBottom(); setTimeout(() => keepBottom && toBottom(), 350); });
  const onViewport = () => { if (keepBottom) toBottom(); };
  window.visualViewport?.addEventListener('resize', onViewport);
  const onEsc = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (selected) { deselect(); input.focus(); } // back to typing
    else if (!rules.hidden) toggleRules(false);
  };
  document.addEventListener('keydown', onEsc);

  // Keyboard (outside the input): ↑/↓ walk through messages, then R / E / Del act on the
  // selected one. Inside the input: ↑ in an empty box edits the last own message.
  ctx.hotkeys([
    { code: 'Enter', label: 'Enter', desc: t('chat.keyWrite'), run: () => input.focus() },
    { code: 'ArrowUp', label: 'Ctrl+↑', desc: t('chat.keyToMessages'), run: () => moveSelection(-1) },
    { code: 'ArrowUp', label: '↑ ↓', desc: t('chat.keySelect'), run: () => moveSelection(-1) },
    { code: 'ArrowDown', label: '', desc: '', run: () => moveSelection(1) },
    { code: 'ArrowLeft', label: '← → Tab', desc: t('chat.keyActions'), run: () => {} },
    { code: 'KeyR', label: 'R', desc: t('chat.keyReply'), run: () => press('reply') },
    { code: 'KeyE', label: 'E', desc: t('chat.keyEdit'), run: () => press('edit') },
    { code: 'KeyC', label: 'C', desc: t('chat.keyCopy'), run: () => press('copy') },
    { code: 'Delete', label: 'Del', desc: t('chat.keyDelete'), run: () => press('delete') },
    { code: 'KeyY', label: 'Y / N', desc: t('chat.keyConfirm'), run: () => press('yes') },
    { code: 'KeyN', label: '', desc: '', run: () => press('no') },
    { code: 'KeyA', label: 'A', desc: t('chat.attach'), run: () => fileInput.click() },
    { code: 'KeyI', label: 'I', desc: t('chat.media.key'), run: toggleMedia },
  ]);

  // ↑/↓ through the messages; ↓ past the newest one goes back to the input.
  function moveSelection(step) {
    const items = [...list.querySelectorAll('.chat-msg')];
    if (!items.length) { input.focus(); return; }
    const i = selected ? items.indexOf(selected.el) : items.length;
    if (step > 0 && (i === -1 || i >= items.length - 1)) {
      deselect();
      input.focus();
      return;
    }
    const next = items[Math.min(items.length - 1, Math.max(0, i + step))];
    if (next) next.dispatchEvent(new CustomEvent('falcon-select'));
  }

  // ---------- messages ----------
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const toBottom = () => { list.scrollTop = list.scrollHeight; };

  // Message text: armored blocks (-----BEGIN PGP MESSAGE----- ... -----END ...-----) become
  // a monospace box with a COPY button, the rest keeps its line breaks and gets clickable links.
  // Code blocks (```) are cut out first - a PGP block or ** inside them stays as typed.
  function messageText(text) {
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(FENCE_RE)) {
      // A block is its own box - drop the line break right before/after it.
      armorAndText(text.slice(last, m.index).replace(/\n$/, ''), parts);
      parts.push(codeView(m[1], m[2].replace(/\n$/, '')));
      last = m.index + m[0].length;
      if (text[last] === '\n') last++;
    }
    armorAndText(text.slice(last), parts);
    return parts;
  }

  function armorAndText(text, parts) {
    const plain = (s) => { if (s) parts.push(h('span', { class: 'msg-text' }, inline(s))); };
    let last = 0;
    for (const m of text.matchAll(ARMOR_RE)) {
      plain(text.slice(last, m.index).replace(/\n$/, ''));
      parts.push(armorView(m));
      last = m.index + m[0].length;
      if (text[last] === '\n') last++;
    }
    plain(text.slice(last));
  }

  // `code`, ||spoiler||, **bold**, __italic__, ~~strike~~ (nested ones work: ||**x**||).
  function inline(text) {
    const out = [];
    let last = 0;
    for (const m of text.matchAll(INLINE_RE)) {
      out.push(...linkify(text.slice(last, m.index)));
      const [, code, spoiler, bold, italic, strike] = m;
      if (code !== undefined) out.push(h('code', { class: 'md-code' }, code));
      else if (spoiler !== undefined) out.push(spoilerView(inline(spoiler)));
      else if (bold !== undefined) out.push(h('strong', null, inline(bold)));
      else if (italic !== undefined) out.push(h('em', null, inline(italic)));
      else out.push(h('s', null, inline(strike)));
      last = m.index + m[0].length;
    }
    out.push(...linkify(text.slice(last)));
    return out;
  }

  // Hidden until pressed (mouse, tap, or Enter/Space on it). Pressing again hides it.
  function spoilerView(children) {
    const el = h('span', { class: 'spoiler', role: 'button', tabindex: '0', title: t('chat.spoiler'),
      'aria-label': t('chat.spoiler'), 'aria-pressed': 'false' }, children);
    const toggle = (e) => {
      e.preventDefault();
      e.stopPropagation(); // not a click on the message (that would select it)
      const shown = el.classList.toggle('shown');
      el.setAttribute('aria-pressed', String(shown));
    };
    el.addEventListener('click', toggle);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') toggle(e); });
    return el;
  }

  function codeView(lang, code) {
    const copyBtn = h('button', { class: 'btn btn-ghost armor-copy', type: 'button' }, t('chat.copy'));
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(code);
      copyBtn.textContent = ok ? t('chat.copied') : t('chat.copyFailed');
      setTimeout(() => { copyBtn.textContent = t('chat.copy'); }, 1500);
    });
    const pre = h('pre', null, code); // plain text at once, colors a moment later
    const label = h('span', { class: 'info' }, lang ? lang.toUpperCase() : 'CODE');
    // isConnected is checked inside: wait a tick so the block is already in the list.
    queueMicrotask(() => highlight(pre, lang, (name) => label.append(h('span', { class: 'muted' }, ` · ${name.toUpperCase()}`))));
    return h('div', { class: 'chat-armor chat-code' },
      h('div', { class: 'armor-head' }, label, copyBtn),
      pre);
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
    const lang = textLanguage(a.name);
    if (lang !== undefined && a.size > 0) {
      const box = h('div', { class: 'chat-att' });
      const show = () => { box.replaceChildren(textPreview(a, url, lang, box, caption), caption); };
      // Same rule as photos: with autoload off (Tor) nothing is downloaded until pressed.
      if (autoMedia || shownMedia.has(a.id)) show();
      else {
        box.append(h('button', {
          class: 'btn btn-ghost att-load', type: 'button',
          onclick: () => { shownMedia.add(a.id); show(); },
        }, `▸ ${t('chat.media.showText')}`), caption);
      }
      return box;
    }
    return h('div', { class: 'chat-att' }, caption);
  }

  // The first 64 KB of a text file in a scrolling box: "FILE.PY · PYTHON [COPY]".
  function textPreview(a, url, lang, box, caption) {
    const pre = h('pre', null, t('chat.media.loading'));
    const label = h('span', { class: 'info' }, a.name);
    const note = h('div', { class: 'muted att-note' });
    const copyBtn = h('button', { class: 'btn btn-ghost armor-copy', type: 'button', disabled: true }, t('chat.copy'));
    const view = h('div', { class: 'chat-armor chat-code chat-file' },
      h('div', { class: 'armor-head' }, label, copyBtn), pre, note);

    const retry = () => box.replaceChildren(textPreview(a, url, lang, box, caption), caption);
    (async () => {
      // Range: a 5 MB log costs 64 KB over Tor; the server answers 206 (or 200 for a small file).
      const res = await fetch(url, { headers: { Range: `bytes=0-${PREVIEW_BYTES - 1}` } });
      if (!res.ok) throw new Error(String(res.status));
      const bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, PREVIEW_BYTES);
      // A NUL byte = not really text (an .exe renamed to .txt, a binary .dat...).
      if (bytes.subarray(0, 8192).includes(0)) { box.replaceChildren(caption); return; }
      let text = new TextDecoder().decode(bytes);
      const cut = a.size > PREVIEW_BYTES;
      if (cut) text = text.slice(0, Math.max(0, text.lastIndexOf('\n'))) || text; // no half line at the end
      pre.textContent = text;
      if (cut) note.textContent = t('chat.media.textCut', { shown: fmtBytes(PREVIEW_BYTES), total: fmtBytes(a.size) });
      copyBtn.disabled = false;
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(text);
        copyBtn.textContent = ok ? t('chat.copied') : t('chat.copyFailed');
        setTimeout(() => { copyBtn.textContent = t('chat.copy'); }, 1500);
      });
      if (lang) {
        highlight(pre, lang);
        label.append(h('span', { class: 'muted' }, ` · ${lang.toUpperCase()}`));
      }
    })().catch(() => {
      // A dropped Tor circuit: offer a retry instead of an endless "loading".
      pre.replaceChildren(h('button', { class: 'btn btn-ghost att-load err', type: 'button', onclick: retry },
        `✗ ${t('chat.media.retry')}`));
    });
    return view;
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

  // Message actions: tap (or click) a message to select it - an action line appears under it:
  //   > [REPLY] [EDIT] [COPY] [DELETE] [×]      DELETE asks again: "delete? [YES] [NO]".
  // Nothing sits next to every message, so the list and its scrollbar stay clean.
  // Taps on links, media, buttons or while selecting text are left alone. Esc deselects.
  let selected = null; // { el, bar, actions }

  // Who may delete: the author, admins, and moderators (chat.moderate) - but an admin's
  // message only admins. The server checks the same.
  const canDelete = (m) => m.user === ctx.me.userName || ctx.me.isAdmin ||
    ((ctx.me.perms ?? []).includes('chat.moderate') && !m.byAdmin);

  // One-line preview of a message for quotes: "[PGP MESSAGE]" instead of a wall of base64.
  function preview(r) {
    const armor = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(r.text);
    const text = armor ? `[${armor[1]}]` : plainPreview(r.text).replace(/\s+/g, ' ').trim();
    if (text) return text.length > 120 ? text.slice(0, 120) + '…' : text;
    return r.files ? `[${t('chat.files', { n: r.files })}]` : '';
  }

  function jumpTo(id) {
    const el = list.querySelector(`.chat-msg[data-id="${id}"]`);
    if (!el) { chat.say(t('chat.notLoaded'), 'muted'); return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('flash');
  }

  function deselect() {
    if (!selected) return;
    selected.el.classList.remove('selected');
    selected.bar.remove();
    selected = null;
  }

  // Keyboard: selecting with ↑/↓ puts the focus on the action line; ←/→ (or Tab) move between
  // its buttons, Enter presses one. Letters work too: R reply, E edit, C copy, Del delete,
  // then Y/Enter = yes, N = no. The letter is shown on each button (not on touch screens).
  function select(el, m, { keyboard = false } = {}) {
    if (selected?.el === el && !keyboard) { deselect(); return; }
    deselect();
    const mine = m.user === ctx.me.userName;
    const bar = h('div', { class: 'msg-actions' });
    const act = (key, label, hint, cls, fn) => h('button', {
      class: `msg-act ${cls}`, type: 'button', 'data-act': key, onclick: fn,
      'aria-keyshortcuts': hint || null,
    }, label, hint ? h('span', { class: 'k' }, hint) : '');

    const editable = mine && Boolean(m.text);
    const deletable = canDelete(m);
    const showMain = (focus) => {
      bar.replaceChildren(
        h('span', { class: 'muted' }, '> '),
        act('reply', t('chat.replyBtn'), 'R', '', () => startReply(m)),
        editable ? act('edit', t('chat.editBtn'), 'E', '', () => startEdit(m)) : '',
        m.text ? act('copy', t('chat.copy'), 'C', '', async (e) => {
          const btn = e.currentTarget;
          const ok = await copyText(m.text);
          btn.firstChild.textContent = ok ? t('chat.copied') : t('chat.copyFailed');
        }) : '',
        deletable ? act('delete', t('chat.deleteBtn'), 'Del', 'err', () => showConfirm(true)) : '',
        act('close', '×', 'Esc', 'muted', () => { deselect(); input.focus(); }));
      if (focus) bar.querySelector('.msg-act')?.focus({ preventScroll: true });
    };

    const showConfirm = (focus) => {
      bar.replaceChildren(
        h('span', { class: 'err' }, `> ${t('chat.deleteConfirm')} `),
        act('yes', t('chat.yes'), 'Y', 'err', async (e) => {
          e.currentTarget.disabled = true;
          const err = await chat.deleteMessage(m.id);
          if (err) { chat.say(err, 'err'); deselect(); }
          // On success the "deleted" event removes the message (and this bar) for everyone;
          // removeMessages() then moves the selection on, so ↑/↓ keep working.
        }),
        act('no', t('chat.no'), 'N', '', () => showMain(true)));
      if (focus) bar.querySelector('[data-act="yes"]')?.focus({ preventScroll: true });
    };

    // ←/→ between the buttons of the line (Tab / Shift+Tab work natively too).
    bar.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const buttons = [...bar.querySelectorAll('.msg-act')];
      const i = buttons.indexOf(document.activeElement);
      const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length];
      e.preventDefault();
      next?.focus();
    });

    // Attach first: focus() does nothing on an element that is not in the page yet.
    el.classList.add('selected');
    el.append(bar);
    showMain(keyboard);
    selected = { el, bar, m };
    // Keep the message and its action line visible.
    (keyboard ? el : bar).scrollIntoView({ block: 'nearest' });
    if (keyboard) bar.scrollIntoView({ block: 'nearest' });
  }

  /** Presses an action of the selected message by its key ("reply", "copy", "yes", ...). */
  function press(key) {
    const btn = selected?.bar.querySelector(`[data-act="${key}"]`);
    if (!btn) return false;
    btn.click();
    return true;
  }

  function messageView(m, stick) {
    const mine = m.user === ctx.me.userName;
    const el = h('div', { class: 'chat-msg', 'data-id': String(m.id) },
      m.reply ? h('div', { class: 'msg-reply', title: t('chat.jump') },
        '↳ ', h('span', { class: 'who' }, `<${m.reply.user}> `), h('span', { class: 'quote' }, preview(m.reply))) : '',
      h('span', { class: 'muted' }, `[${fmtTime(m.time)}] `),
      h('span', { class: mine ? 'ok' : 'who' }, `<${m.user}> `),
      messageText(m.text),
      m.edited ? h('span', { class: 'muted msg-edited', title: fmtTime(m.edited) }, ` (${t('chat.edited')})`) : '',
      (m.attachments ?? []).map((a) => attachmentView(a, stick)));
    el.querySelector('.msg-reply')?.addEventListener('click', () => jumpTo(m.reply.id));
    el.addEventListener('click', (e) => {
      if (e.target.closest('a, button, video, audio, img, pre, .msg-actions, .msg-reply')) return;
      if (String(window.getSelection?.() ?? '').length) return; // the user is selecting text
      select(el, m);
    });
    el.addEventListener('falcon-select', () => select(el, m, { keyboard: true })); // keyboard ↑/↓
    return el;
  }

  function replaceMessage(m) {
    const old = list.querySelector(`.chat-msg[data-id="${m.id}"]`);
    if (!old) return;
    const wasSelected = selected?.el === old;
    if (wasSelected) deselect();
    const el = messageView(m, false);
    old.replaceWith(el);
    if (wasSelected) select(el, m);
  }

  function addMessage(m) {
    if (m.room !== state.room) { renderRooms(); return; } // other room: just the unread mark
    const stick = nearBottom();
    list.append(messageView(m, stick));
    if (stick) toBottom();
  }

  function removeMessages(ids) {
    let neighbour = null;
    for (const id of ids) {
      const el = list.querySelector(`.chat-msg[data-id="${id}"]`);
      if (el && selected?.el === el) {
        // The selected message is gone: keep the keyboard flow on the one above (or below).
        neighbour = el.previousElementSibling ?? el.nextElementSibling;
        selected = null;
      }
      el?.remove();
    }
    if (neighbour?.isConnected) neighbour.dispatchEvent(new CustomEvent('falcon-select'));
  }

  function renderAll() {
    selected = null;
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

  const sendLabel = () => state.draft.queued ? t('chat.queued') : chat.uploading() ? t('chat.uploading') : t('chat.send');

  function renderDraft() {
    const items = state.draft.attachments;
    for (const item of chips.keys()) if (!items.includes(item)) chips.delete(item);
    pendingBox.replaceChildren(...items.map(chipFor));
    if (document.activeElement !== input && !editing) input.value = state.draft.text;

    const queued = state.draft.queued;
    sendBtn.disabled = false;
    renderCompose(); // also sets the button text (SAVE while editing)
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
    if (editing) {
      const err = await chat.editMessage(editing.id, input.value);
      if (err) { chat.say(err, 'err'); return; }
      stopEdit(); // the draft that was typed before comes back
      input.focus();
      return;
    }
    if (state.draft.queued) { chat.unqueue(); return; } // pressed again: take the message back
    chat.setText(input.value);
    await chat.send();
    if (!state.draft.text) input.value = '';
    fitInput();
    input.focus();
  }

  // ---------- live updates ----------
  const off = chat.subscribe((event) => {
    if (event === 'reset') {
      if (editing && !chat.messagesOf().some((m) => m.id === editing.id)) stopEdit(); // switched room
      renderAll();
      renderCompose();
    }
    else if (event === 'draft') renderDraft();
    else if (event === 'note') renderNote();
    else if (event === 'link') renderLink();
    else if (event === 'rooms' || event === 'unread') renderRooms();
    else if (event?.type === 'message') addMessage(event.message);
    else if (event?.type === 'deleted') {
      if (editing && event.ids.includes(editing.id)) stopEdit(); // deleted while being edited
      removeMessages(event.ids);
    }
    else if (event?.type === 'edited' && event.message.room === state.room) replaceMessage(event.message);
    // A queued message went out later: its text is still in the (focused) box - clear it,
    // unless the user has typed something new meanwhile.
    else if (event?.type === 'sent' && !editing && input.value.trim() === event.text) {
      input.value = '';
      fitInput();
    }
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
    window.removeEventListener('resize', fitRow);
    document.removeEventListener('keydown', onEsc);
    // Uploads, the draft and the connection stay alive - see chat-session.js.
  };
}
