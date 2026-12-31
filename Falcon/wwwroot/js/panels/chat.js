// CHAT: history via REST (/api/chat/history), live messages via SignalR (/hubs/chat).
// Attachments: "+" button, drag & drop or paste (Ctrl+V) - images, video, audio, any files.
// Files upload right away (with progress). SEND while they upload queues the message:
// it goes out when they finish, even if the user has switched to another section.
// Connection, messages and the draft live in chat-session.js, so leaving the panel stops nothing.
// Links in messages become clickable. Images/video/audio are shown inline.
// Keyboard: the input is NOT focused on open, so 1-9 still switch sections.
// Enter (or "/") jumps into the input, Enter sends, Esc leaves the input, A = attach.
import { h, panel, fmtTime, fmtBytes } from '../dom.js';
import { dayKey, fmtDateTime, formatter, moment, wall } from '../time.js';
import { uploadConfig, kindTag } from '../upload.js';
import * as chat from '../chat-session.js';
import {
  voiceSupport, startRecording, voiceFileFrom, voiceSeconds, isVoice, fmtDuration, MAX_MS,
  voicePrefs, setVoicePref, RECORD_KBPS, COMPRESS_KBPS, NEXT_MODES,
} from '../voice.js';
import * as audioPlayer from '../player.js';
import { audioCard } from '../audio-card.js';
import { viewImages, isPlainClick } from '../viewer.js';
import { videoCard } from '../video-player.js';
import { mountGuestChat } from '../guest.js';
import { openCalendar, forgetDays } from '../chat-calendar.js';
import * as notify from '../notify.js';
import { swipeToReply } from '../swipe-reply.js';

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

// Message width (per device): on a wide screen long lines are hard to read; a narrower column
// (in characters of the chat's monospace font) is easier. "full" = the whole width, as before.
const WIDTH_KEY = 'falcon.chat.msgWidth';
const MSG_WIDTHS = { full: 'none', wide: '120ch', medium: '90ch', narrow: '70ch' };

function loadMsgWidth() {
  try {
    const saved = localStorage.getItem(WIDTH_KEY);
    if (saved && saved in MSG_WIDTHS) return saved;
  } catch { /* storage blocked */ }
  return 'full';
}

// Time and days (per device): "21:05", "21:05:33" or "17.11 21:05" before each message; a line
// with the day ("Today", "15 November") where a new day starts; a highlight under the mouse.
const TIME_KEY = 'falcon.chat.time';
const TIME_FORMATS = ['hm', 'hms', 'dhm'];
const DAYS_KEY = 'falcon.chat.days';
const HOVER_KEY = 'falcon.chat.hover';

function loadPref(key, values, fallback) {
  try {
    const saved = localStorage.getItem(key);
    if (saved && values.includes(saved)) return saved;
  } catch { /* storage blocked */ }
  return fallback;
}
const savePref = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };

export async function mount(view, ctx) {
  const { t } = ctx;
  const { state } = chat;
  const list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  // Phones: swipe a message to the right to answer it (swipe-reply.js).
  const messageOf = new WeakMap(); // message element -> its message
  swipeToReply(list, {
    selector: '.chat-msg[data-id]',
    canReply: (el) => messageOf.has(el),
    onReply: (el) => { const m = messageOf.get(el); if (m) startReply(m); },
  });
  // Display settings of this device (chat settings, DISPLAY): time format, day lines, hover highlight.
  let timeFormat = loadPref(TIME_KEY, TIME_FORMATS, 'hm');
  let showDays = loadPref(DAYS_KEY, ['on', 'off'], 'on') === 'on';
  let hoverOn = loadPref(HOVER_KEY, ['on', 'off'], 'on') === 'on';
  // A textarea, not <input>: pasted text keeps its line breaks (PGP blocks, code, lists).
  // Enter sends, Shift+Enter starts a new line; the box grows up to a few lines.
  const input = h('textarea', {
    rows: '1', maxlength: String(MAX_LENGTH), autocomplete: 'off', spellcheck: 'false',
    enterkeyhint: 'send', // the phone keyboard shows "send" on its Enter key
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
  input.addEventListener('input', () => { if (!editing) chat.setText(input.value); fitInput(); updateMention(); });

  // ---------- @mentions: typing "@" offers the chat's people ----------
  // ↑/↓ choose, Tab or Enter put "@name " in, Esc closes; a click works too.
  let mention = null; // { start, items, index }
  const mentionBox = h('div', { class: 'mention-box', role: 'listbox', hidden: true });

  function mentionToken() {
    const pos = input.selectionStart;
    if (pos !== input.selectionEnd) return null;
    const m = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.\-]*)$/u.exec(input.value.slice(0, pos));
    return m ? { start: pos - m[2].length - 1, query: m[2].toLowerCase() } : null;
  }

  function updateMention() {
    const token = mentionToken();
    const items = token ? Object.values(state.people)
      .filter((p) => p.userName !== ctx.me.userName &&
        (p.userName.toLowerCase().startsWith(token.query) || (p.displayName ?? '').toLowerCase().startsWith(token.query)))
      .slice(0, 8) : [];
    if (!items.length) { closeMention(); return; }
    mention = { start: token.start, items, index: 0 };
    renderMention();
  }

  function renderMention() {
    mentionBox.hidden = false;
    mentionBox.replaceChildren(...mention.items.map((p, i) => h('button', {
      type: 'button', class: `mention-opt${i === mention.index ? ' on' : ''}`, role: 'option',
      'aria-selected': String(i === mention.index),
      onmousedown: (e) => { e.preventDefault(); pickMention(i); }, // before the input loses focus
    }, h('span', { class: nickClass(p.userName) }, `@${p.userName}`),
    p.displayName && p.displayName !== p.userName ? h('span', { class: 'muted' }, ` ${p.displayName}`) : '')));
  }

  function closeMention() {
    mention = null;
    mentionBox.hidden = true;
    mentionBox.replaceChildren();
  }

  function pickMention(i) {
    const p = mention.items[i];
    const end = input.selectionStart;
    input.value = `${input.value.slice(0, mention.start)}@${p.userName} ${input.value.slice(end)}`;
    const caret = mention.start + p.userName.length + 2;
    input.setSelectionRange(caret, caret);
    closeMention();
    if (!editing) chat.setText(input.value);
    fitInput();
  }

  // The list's keys come first (before Enter = send, Esc = leave the input).
  function mentionKey(e) {
    if (!mention) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      mention.index = (mention.index + (e.key === 'ArrowDown' ? 1 : -1) + mention.items.length) % mention.items.length;
      renderMention();
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      pickMention(mention.index);
    } else if (e.key === 'Escape') {
      closeMention();
    } else {
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  input.addEventListener('click', updateMention);
  input.addEventListener('blur', () => setTimeout(closeMention, 150));

  input.addEventListener('keydown', (e) => {
    if (mentionKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit(); // not form.requestSubmit(): Chrome / Edge on Android hide the keyboard on a form submit
      return;
    }
    // Esc: first cancels editing / the reply; only then (default) leaves the input.
    if (e.key === 'Escape' && (editing || state.draft.replyTo)) {
      e.preventDefault();
      if (editing) stopEdit(); else chat.setReply(null);
      return;
    }
    // Alt+V: record a voice message without leaving the keyboard.
    if (e.altKey && e.code === 'KeyV' && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      startVoice();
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
  const keepFocus = (e) => { if (document.activeElement === input) e.preventDefault(); };
  // SEND sends directly (no form submit, see Enter above). Pressing it must not take the focus
  // from the input either: on a phone that hides the keyboard, and it pops up again right after.
  const sendBtn = h('button', {
    class: 'btn btn-primary', type: 'button', onclick: () => submit(),
    onpointerdown: keepFocus, onmousedown: keepFocus, // mousedown too: some phones focus on its (emulated) mousedown
  }, t('chat.send'));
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
      composeCtx.replaceChildren(h('span', { class: 'info' }, '↳ '), nickView(reply.user),
        h('span', { class: 'muted quote' }, preview(reply)), close(() => chat.setReply(null)));
    }
    composeCtx.hidden = !editing && !reply;
    sendBtn.textContent = editing ? t('chat.save') : sendLabel();
  }
  const note = h('p', { class: 'chat-note muted', 'aria-live': 'polite' });

  // ---------- voice messages ----------
  // Mic button: a SHORT press starts recording - the bar shows "● 0:07 ▮▮▮ [LISTEN] [✕]", SEND sends.
  // HOLDING it records while held and sends on release; moving away from the button cancels.
  // Keyboard: V (Alt+V inside the input) starts. While recording: Enter = stop and send,
  // Space = stop and listen first, Esc = cancel. While listening: Enter = send, Space = play/pause,
  // Esc = throw away. Recording itself is in voice.js; uploading/sending in chat-session.js.
  // (Declared before the form: micButton() below reads them while the form is built.)
  const HOLD_MS = 350;         // pressed longer = hold-to-talk
  const MIN_HOLD_MS = 600;     // a shorter hold recording is an accident - dropped
  const support = voiceSupport();
  let voice = { mode: 'idle' }; // idle | starting | stopping | rec | preview
  let micPress = null;          // pointer held on the mic button: { held, away, timer }

  const form = h('form', { class: 'chat-form', onsubmit: onSubmit },
    h('button', { class: 'btn btn-ghost attach-btn', type: 'button', title: t('chat.attach'),
      'aria-label': t('chat.attach'), onclick: () => fileInput.click() }, '+'),
    input, voiceBar(), micButton(), sendBtn, mentionBox);

  function voiceBar() {
    return h('div', { class: 'voice-bar', hidden: true });
  }

  function micButton() {
    const btn = h('button', {
      class: 'btn btn-ghost mic-btn', type: 'button',
      'aria-label': t('chat.voice.record'),
      title: support === 'ok' ? t('chat.voice.hint') : `${t(`chat.voice.${support}`)} ${t('chat.voice.useApp')}`,
    }, micIcon());
    btn.addEventListener('contextmenu', (e) => e.preventDefault()); // long press on phones
    // The browser can't record (Tor Browser, plain http): a tap opens the phone's recorder app.
    // "click", not "pointerdown": only a click lets a page open the file chooser on a phone.
    btn.addEventListener('click', () => { if (support !== 'ok') openRecorderApp(); });
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || voice.mode !== 'idle' || support !== 'ok') return;
      e.preventDefault();
      btn.setPointerCapture(e.pointerId);
      micPress = { held: false, away: false };
      micPress.timer = setTimeout(() => { if (micPress) { micPress.held = true; renderVoice(); } }, HOLD_MS);
      startVoice();
    });
    btn.addEventListener('pointermove', (e) => {
      if (!micPress?.held) return;
      const r = btn.getBoundingClientRect();
      const away = e.clientX < r.left - 60 || e.clientX > r.right + 60 || e.clientY < r.top - 60 || e.clientY > r.bottom + 60;
      if (away !== micPress.away) { micPress.away = away; renderVoice(); }
    });
    const release = (cancel) => {
      const p = micPress;
      micPress = null;
      if (!p) return;
      clearTimeout(p.timer);
      if (!p.held) { renderVoice(); return; } // short press: keep recording until ■ / SEND
      if (cancel || p.away || (voice.ms ?? 0) < MIN_HOLD_MS) cancelVoice(); else stopAndSend();
    };
    btn.addEventListener('pointerup', () => release(false));
    btn.addEventListener('pointercancel', () => release(true));
    return btn;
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

  // Fallback recorder: <input accept="audio/*" capture> - Android offers "Record sound" (the phone's
  // own recorder app uses the microphone, not the browser). The result goes out as a voice
  // message, like one recorded here.
  const recorderInput = h('input', { type: 'file', accept: 'audio/*', capture: '', hidden: true });
  recorderInput.addEventListener('change', async () => {
    const file = recorderInput.files[0];
    recorderInput.value = '';
    if (!file) return;
    const cfg = await uploadConfig().catch(() => null);
    if (cfg && file.size > cfg.maxFileSize) {
      chat.say(t('upload.tooLarge', { name: file.name, max: fmtBytes(cfg.maxFileSize) }), 'warn');
      return;
    }
    const voiceFile = await voiceFileFrom(file);
    // Phone recorders save ~128 kbit/s: the server makes it small Opus (when the setting is on).
    chat.sendVoice(voiceFile, { kbps: isVoice(voiceFile.name) ? voicePrefs().compress : 0 });
  });

  // The "this browser can't record - opening the phone's recorder" note: only the first time on
  // this device, and it goes away by itself after a few seconds.
  const RECORDER_HINT_KEY = 'falcon.chat.recorderHintShown';

  function openRecorderApp() {
    let shown = false;
    try { shown = localStorage.getItem(RECORDER_HINT_KEY) === '1'; } catch { /* storage blocked */ }
    if (!shown) {
      const text = `${t(`chat.voice.${support}`)} ${t('chat.voice.useApp')}`;
      chat.say(text, 'muted');
      setTimeout(() => { if (state.note.text === text) chat.say(''); }, 6000);
      try { localStorage.setItem(RECORDER_HINT_KEY, '1'); } catch { /* storage blocked */ }
    }
    recorderInput.click();
  }

  async function startVoice() {
    if (voice.mode !== 'idle') return;
    if (support !== 'ok') { openRecorderApp(); return; }
    if (editing) stopEdit();
    deselect();
    input.blur();
    const attempt = { mode: 'starting' };
    voice = attempt;
    renderVoice();
    try {
      const rec = await startRecording(onVoiceTick, { kbps: voicePrefs().record });
      if (voice !== attempt) { rec.cancel(); return; } // cancelled while the browser asked for the mic
      voice = { mode: 'rec', rec, ms: 0, level: 0 };
      renderVoice();
    } catch (err) {
      if (voice === attempt) voice = { mode: 'idle' };
      renderVoice();
      const key = err?.name === 'NotAllowedError' ? 'denied' : err?.name === 'NotFoundError' ? 'noMic' : 'failed';
      chat.say(t(`chat.voice.${key}`), 'err');
    }
  }

  function onVoiceTick(ms, level) {
    if (voice.mode !== 'rec') return;
    voice.ms = ms;
    voice.level = level;
    const timeEl = form.querySelector('.voice-time');
    const meter = form.querySelector('.voice-level i');
    if (timeEl) timeEl.textContent = fmtDuration(ms / 1000);
    if (meter) meter.style.width = `${Math.round(level * 100)}%`;
    if (ms >= MAX_MS) stopToPreview(); // 10 minutes: stop and let the user decide
  }

  async function stopAndSend() {
    if (voice.mode === 'starting') { cancelVoice(); return; } // nothing recorded yet
    if (voice.mode === 'preview') { sendPreview(); return; }
    if (voice.mode !== 'rec') return;
    const { rec } = voice;
    voice = { mode: 'idle' };
    renderVoice();
    const { file, url } = await rec.stop();
    URL.revokeObjectURL(url);
    chat.sendVoice(file);
  }

  async function stopToPreview() {
    if (voice.mode !== 'rec') return;
    const { rec } = voice;
    const stopping = { mode: 'stopping' };
    voice = stopping;
    renderVoice();
    const { file, url, ms } = await rec.stop();
    if (voice !== stopping) { URL.revokeObjectURL(url); return; } // Esc while it was stopping
    voice = { mode: 'preview', file, url, ms, player: voicePlayer(url, ms / 1000, { title: t('player.recording') }) };
    renderVoice();
  }

  function sendPreview() {
    if (voice.mode !== 'preview') return;
    const { file, url, player } = voice;
    player.stop();
    URL.revokeObjectURL(url);
    voice = { mode: 'idle' };
    renderVoice();
    chat.sendVoice(file);
  }

  function cancelVoice() {
    if (voice.mode === 'rec') voice.rec.cancel();
    if (voice.mode === 'preview') { voice.player.stop(); URL.revokeObjectURL(voice.url); }
    voice = { mode: 'idle' }; // a pending "starting" sees this and drops the mic
    renderVoice();
  }

  function renderVoice() {
    const bar = form.querySelector('.voice-bar');
    const active = voice.mode !== 'idle';
    form.classList.toggle('voice-mode', active);
    form.classList.toggle('holding', Boolean(micPress?.held));
    bar.hidden = !active;
    if (!active) { bar.replaceChildren(); return; }
    const act = (label, cls, fn, title) => h('button', { class: `msg-act ${cls}`, type: 'button', title, onclick: fn }, label);
    const cancelBtn = act('✕', 'muted', cancelVoice, `${t('chat.voice.cancel')} (Esc)`);

    if (voice.mode === 'starting' || voice.mode === 'stopping') {
      bar.replaceChildren(cancelBtn, h('span', { class: 'muted' }, t('chat.voice.starting')));
    } else if (voice.mode === 'rec') {
      const hint = micPress?.held
        ? h('span', { class: micPress.away ? 'err voice-hint' : 'muted voice-hint' }, t(micPress.away ? 'chat.voice.holdCancel' : 'chat.voice.holdHint'))
        : h('span', { class: 'muted voice-hint voice-keys' }, t('chat.voice.keys'));
      bar.replaceChildren(
        micPress?.held ? '' : cancelBtn,
        h('span', { class: 'voice-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'voice-time' }, fmtDuration((voice.ms ?? 0) / 1000)),
        h('span', { class: 'voice-level', 'aria-hidden': 'true' }, h('i')),
        hint,
        micPress?.held ? '' : act(t('chat.voice.listen'), '', stopToPreview, `${t('chat.voice.listen')} (Space)`));
    } else if (voice.mode === 'preview') {
      bar.replaceChildren(cancelBtn, voice.player.el, h('span', { class: 'muted voice-hint voice-keys' }, t('chat.voice.previewKeys')));
    }
    sendBtn.textContent = active ? t('chat.send') : sendLabel();
  }

  // While recording/listening, these keys belong to the voice bar (before anything else sees them).
  const onVoiceKey = (e) => {
    if (voice.mode === 'idle' || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') cancelVoice();
    else if (e.key === 'Enter') { if (voice.mode === 'preview') sendPreview(); else stopAndSend(); }
    else if (e.code === 'Space' || e.code === 'KeyV') {
      if (voice.mode === 'preview') voice.player.toggle(); else stopToPreview();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener('keydown', onVoiceKey, true);

  // Every piece of audio (voice messages, audio files, the recording before sending) uses the
  // same card, driven by the page-wide player: it keeps playing in other sections and rooms,
  // and only one track plays at a time (audio-card.js, player.js).
  function voicePlayer(src, seconds, meta = {}) {
    const card = audioCard(src, { seconds, section: 'chat', ...meta }, t);
    return { el: card.el, toggle: card.toggle, stop: () => audioPlayer.close(src) };
  }

  // Full-height chat: messages scroll, the input stays at the bottom (above the keyboard on phones).
  const card = panel('CHAT', list, pendingBox, composeCtx, form, note, fileInput, recorderInput);
  card.classList.add('chat-card');

  // ---------- rooms + settings ----------
  // Header: CHAT [MAIN] [PRIVATE 3] [friends] [+] ........ [⚙]   (+ = new closed room)
  // Under it, only when the room has rules: "> auto-delete: last 50 / 1 d" (tap = settings).
  // ⚙ opens the settings box: members of a closed room, this room's auto-delete rules,
  // photo/video autoload.
  const tabs = h('div', { class: 'chat-rooms', role: 'tablist' });
  // More rooms than fit: the tabs scroll sideways (finger, mouse wheel); see .chat-rooms in the CSS.
  const markTabEdges = () => {
    tabs.classList.toggle('more-left', tabs.scrollLeft > 1);
    tabs.classList.toggle('more-right', tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1);
  };
  const showActiveTab = () => {
    const tab = tabs.querySelector('.chat-room.active[role="tab"]');
    if (tab) {
      const box = tabs.getBoundingClientRect();
      const r = tab.getBoundingClientRect();
      const edge = 28; // clear of the faded edge
      if (r.left < box.left + edge) tabs.scrollLeft -= box.left + edge - r.left;
      else if (r.right > box.right - edge) tabs.scrollLeft += r.right - box.right + edge;
    }
    markTabEdges();
  };
  let shownTab = null; // the tab last brought into view: a new message must not undo the user's scrolling
  tabs.addEventListener('scroll', markTabEdges, { passive: true });
  tabs.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.deltaX || tabs.scrollWidth <= tabs.clientWidth) return;
    e.preventDefault();
    tabs.scrollLeft += e.deltaY;
  }, { passive: false });
  new ResizeObserver(showActiveTab).observe(tabs); // first layout, a turned phone, another window size
  const gearBtn = h('button', {
    class: 'btn btn-ghost chat-gear', type: 'button', title: t('chat.settings'),
    'aria-label': t('chat.settings'), 'aria-expanded': 'false', onclick: () => toggleRules(),
  }, '⚙');
  const ruleLine = h('button', { class: 'chat-rule-line', type: 'button', hidden: true, onclick: () => toggleRules(true, 'room') });
  const rules = h('form', { class: 'chat-rules', hidden: true, onsubmit: saveRules });
  const roomOf = (id = state.room) => state.rooms.find((r) => r.id === id);
  // Open rooms have translated names; closed ones are named by their creator.
  const roomName = (r) => (r.open === false ? r.name : t(`chat.room.${r.name}`));
  // Members of a closed room are managed by its owner and by moderators (the server checks the same).
  const canManage = (r) => r && !r.open && (r.owner === ctx.me.userName || ctx.me.isAdmin ||
    (ctx.me.perms ?? []).includes('chat.moderate'));

  // "+" after the tabs: a new closed room (name; members are invited in ⚙ afterwards).
  const newRoomBtn = h('button', {
    class: 'btn btn-ghost chat-room chat-room-new', type: 'button', title: t('chat.newRoom.title'),
    'aria-label': t('chat.newRoom.title'), 'aria-expanded': 'false', onclick: () => toggleNewRoom(),
  }, '+');
  const newRoomName = h('input', { type: 'text', maxlength: '32', placeholder: t('chat.newRoom.name'),
    'aria-label': t('chat.newRoom.name'), autocomplete: 'off', writingsuggestions: 'false' });
  const newRoomNote = h('span', { class: 'muted' });
  const newRoom = h('form', { class: 'chat-rules chat-new-room', hidden: true, onsubmit: createRoom },
    h('div', { class: 'set-head' }, `# ${t('chat.newRoom.title')}`),
    h('p', { class: 'muted set-hint' }, t('chat.newRoom.hint')),
    newRoomName,
    h('div', { class: 'chat-rules-actions' },
      h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.newRoom.create')),
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleNewRoom(false) }, t('chat.rule.cancel')),
      newRoomNote));

  // The boxes above the messages (settings, people, new room) slide open and shut instead of
  // popping: the list below shrinks / grows a little every frame and keeps its bottom edge in
  // place (listResize), so the input row and the newest message never move.
  // Opening: the box grows from nothing. Closing: it is hidden at once (so ".hidden" stays the
  // true state for the rest of the code) and an empty stand-in of its size shrinks away.
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const SLIDE_MS = 200;
  const FLAT = { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px',
    borderTopWidth: '0px', borderBottomWidth: '0px', opacity: 0 };
  function slideBox(el, open) {
    if (open === !el.hidden) return;
    if (reduceMotion.matches || !el.isConnected) { el.hidden = !open; return; }
    if (open) {
      el.hidden = false;
      // Measured once the caller has filled the box (same task, before the next paint).
      queueMicrotask(() => {
        if (el.hidden) return;
        const s = getComputedStyle(el);
        const full = { height: s.height, paddingTop: s.paddingTop, paddingBottom: s.paddingBottom, marginTop: s.marginTop,
          marginBottom: s.marginBottom, borderTopWidth: s.borderTopWidth, borderBottomWidth: s.borderBottomWidth, opacity: 1 };
        el.style.overflow = 'hidden';
        el.animate([FLAT, full], { duration: SLIDE_MS, easing: 'ease-out' })
          .finished.catch(() => {}).then(() => { el.style.overflow = ''; });
      });
      return;
    }
    const s = getComputedStyle(el);
    const space = el.offsetHeight + parseFloat(s.marginTop) + parseFloat(s.marginBottom);
    el.hidden = true;
    const ghost = h('div', { 'aria-hidden': 'true' });
    ghost.style.height = `${space}px`; // CSSOM, not a style attribute: works under a strict CSP too
    ghost.style.flex = 'none';
    el.before(ghost);
    ghost.animate([{ height: `${space}px` }, { height: '0px' }], { duration: SLIDE_MS, easing: 'ease-in' })
      .finished.catch(() => {}).then(() => ghost.remove());
  }

  function toggleNewRoom(open = newRoom.hidden) {
    slideBox(newRoom, open);
    newRoomBtn.classList.toggle('active', open);
    newRoomBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    toggleRules(false);
    togglePeople(false);
    newRoomName.value = '';
    newRoomNote.textContent = '';
    newRoomName.focus();
  }

  async function createRoom(e) {
    e.preventDefault();
    const name = newRoomName.value.trim();
    if (!name) { newRoomName.focus(); return; }
    const result = await chat.createRoom(name);
    if (result.error) { newRoomNote.textContent = result.error; newRoomNote.className = 'err'; return; }
    toggleNewRoom(false);
    toggleRules(true, 'room'); // straight to the members: invite people
    memberPick.focus();
  }

  // ---------- people: who is online (chat-session.js / ChatPresence.cs) ----------
  // Header button "● 3" (online now) opens the list: everyone with chat access, their status
  // or "last seen", and my own status: detected (auto) or set by hand for a while.
  const peopleBtn = h('button', {
    class: 'btn btn-ghost chat-people-btn', type: 'button', 'aria-expanded': 'false',
    title: t('chat.people.title'), onclick: () => togglePeople(),
  });
  const peopleHead = h('span');
  const peopleList = h('div', { class: 'people-list' });
  const myState = h('span', { class: 'muted' });
  const extendBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => extendOnline() }, t('chat.people.extend'));
  const modePick = h('select', { 'aria-label': t('chat.people.my') },
    ['auto', 'online', 'away', 'busy', 'invisible'].map((m) => h('option', { value: m }, t(`chat.mode.${m}`))));
  const durationPick = h('select', { 'aria-label': t('chat.people.for') },
    [10, 30, 60, 240, 1440, 0].map((min) => h('option', { value: String(min) }, min ? fmtMinutes(min) : t('chat.people.untilChanged'))));
  const peopleNote = h('span', { class: 'muted' });
  const peopleHelp = helpBlock(t('chat.people.hint'));
  const peopleBox = h('div', { class: 'chat-rules chat-people', hidden: true },
    h('div', { class: 'set-top' }, h('div', { class: 'set-head' }, '# ', peopleHead), peopleHelp.btn,
      h('button', { class: 'btn btn-ghost set-close', type: 'button', title: t('chat.rule.cancel'),
        'aria-label': t('chat.rule.cancel'), onclick: () => togglePeople(false) }, '×')),
    peopleHelp.hint,
    h('div', { class: 'people-me' },
      h('span', null, `${t('chat.people.my')}: `), myState, extendBtn),
    h('form', { class: 'people-set', onsubmit: (e) => { e.preventDefault(); applyMode(); } },
      modePick, durationPick,
      h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.people.set')), peopleNote),
    peopleList);
  // "online" by hand needs a time (it is for when the page cannot be watched); the rest may stay.
  modePick.addEventListener('change', () => {
    durationPick.hidden = modePick.value === 'auto';
    durationPick.options[durationPick.options.length - 1].disabled = modePick.value === 'online';
    if (modePick.value === 'online' && durationPick.value === '0') durationPick.value = '10';
  });

  function togglePeople(open = peopleBox.hidden) {
    slideBox(peopleBox, open);
    peopleBtn.classList.toggle('active', open);
    peopleBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    toggleRules(false);
    toggleNewRoom(false);
    const mine = chat.presenceOf(ctx.me.userName);
    modePick.value = mine.mode;
    durationPick.value = '10';
    modePick.dispatchEvent(new Event('change'));
    peopleNote.textContent = '';
    renderPeople();
  }

  const STATUS_ORDER = { online: 0, away: 1, busy: 2, offline: 3 };
  const dot = (status) => h('span', { class: `presence-dot p-${status}`, title: t(`chat.status.${status}`), 'aria-hidden': 'true' }, '●');

  /** "5 min ago", "3 h ago", or a date for older ones. */
  function fmtAgo(iso) {
    const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 1) return t('chat.ago.now');
    if (min < 60) return t('chat.ago.min', { n: min });
    if (min < 24 * 60) return t('chat.ago.h', { n: Math.floor(min / 60) });
    return fmtDateTime(iso);
  }
  const minutesLeft = (until) => Math.max(1, Math.ceil((new Date(until).getTime() - Date.now()) / 60000));

  /** What a person's line says after the name. */
  function statusText(p) {
    if (p.status === 'offline') return p.lastSeen ? t('chat.people.lastSeen', { ago: fmtAgo(p.lastSeen) }) : t('chat.status.offline');
    let text = t(`chat.status.${p.status}`);
    if (p.mode !== 'auto') text += ` · ${t('chat.people.manual')}`;
    if (p.until) text += ` · ${t('chat.people.left', { time: fmtMinutes(minutesLeft(p.until)) })}`;
    return text;
  }

  function renderPeopleBtn() {
    const online = Object.keys(state.people).filter((u) => chat.presenceOf(u).status === 'online').length;
    peopleBtn.replaceChildren(dot(online ? 'online' : 'offline'), ` ${online}`);
    peopleBtn.setAttribute('aria-label', `${t('chat.people.title')}: ${t('chat.people.count', { n: online })}`);
  }

  function renderPeople() {
    renderPeopleBtn();
    if (peopleBox.hidden) return;
    const people = Object.values(state.people).map((p) => ({ ...p, presence: chat.presenceOf(p.userName) }));
    const online = people.filter((p) => p.presence.status === 'online').length;
    peopleHead.textContent = `${t('chat.people.title')} — ${t('chat.people.count', { n: online })}`;

    const mine = chat.presenceOf(ctx.me.userName);
    myState.replaceChildren(dot(mine.mode === 'invisible' ? 'offline' : mine.status),
      ` ${mine.mode === 'invisible' ? t('chat.mode.invisible') : statusText(mine)}`);
    extendBtn.hidden = !(mine.mode === 'online' && mine.until);

    people.sort((a, b) => (STATUS_ORDER[a.presence.status] - STATUS_ORDER[b.presence.status]) ||
      (new Date(b.presence.lastSeen ?? 0) - new Date(a.presence.lastSeen ?? 0)) ||
      a.userName.localeCompare(b.userName));
    peopleList.replaceChildren(...people.map((p) => h('div', { class: `people-row p-${p.presence.status}` },
      dot(p.presence.status),
      h('span', { class: nickClass(p.userName), 'data-nick': p.userName }, p.userName),
      p.displayName && p.displayName !== p.userName ? h('span', { class: 'muted' }, ` (${p.displayName})`) : '',
      p.userName === ctx.me.userName ? h('span', { class: 'muted' }, ` — ${t('chat.people.me')}`) : '',
      h('span', { class: 'muted people-status' }, statusText(p.presence)))));
  }

  async function applyMode() {
    const mode = modePick.value;
    const minutes = mode === 'auto' ? null : Number(durationPick.value) || null;
    peopleNote.textContent = '';
    const err = await chat.setPresence(mode, minutes);
    if (err) { peopleNote.textContent = err; peopleNote.className = 'err'; }
  }

  // "+10 min" on a status set by hand: what is left plus ten.
  async function extendOnline() {
    const mine = chat.presenceOf(ctx.me.userName);
    const left = mine.until ? minutesLeft(mine.until) : 0;
    const err = await chat.setPresence('online', Math.min(left + 10, 7 * 24 * 60));
    if (err) { peopleNote.textContent = err; peopleNote.className = 'err'; }
  }

  // "3 min ago" and "8 min left" age: redraw now and then while the list is open.
  const peopleTimer = setInterval(() => { if (!peopleBox.hidden) renderPeople(); }, 30000);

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

  // GUEST: the chat of the login page (guest.js), not a room. It gets nothing from here (no user,
  // no hub, no uploads) and shows text only. The rooms stay laid out behind it, out of reach, so
  // their scroll position and the draft are untouched; they are not marked as read meanwhile.
  const guestHost = h('div', { class: 'chat-guest', hidden: true });
  for (const type of ['dragover', 'drop']) {
    guestHost.addEventListener(type, (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); }); // no files here
  }
  let closeGuest = null; // set while the guest chat is on screen
  function showGuest(open) {
    if (open === Boolean(closeGuest)) return;
    if (open) {
      if (voice.mode !== 'idle') cancelVoice(); // like leaving the chat
      deselect();
      closeCal?.();
      toggleRules(false);
      toggleNewRoom(false);
      togglePeople(false);
      closeGuest = mountGuestChat(guestHost, { inside: true });
    } else {
      closeGuest();
      closeGuest = null;
    }
    guestHost.hidden = !open;
    stack.classList.toggle('guest-open', open);
    newRoomBtn.hidden = peopleBtn.hidden = gearBtn.hidden = open; // they belong to the rooms
    ctx.hotkeys(open
      ? [{ code: 'Enter', label: 'Enter', desc: t('chat.keyWrite'), run: () => guestHost.querySelector('.guest-text')?.focus() }]
      : roomKeys);
    chat.setViewing(!open);
    renderRooms();
  }

  function renderRooms() {
    tabs.replaceChildren(...state.rooms.map((r) => {
      const unread = state.unreadByRoom[r.id] ?? 0;
      const active = !closeGuest && r.id === state.room;
      return h('button', {
        class: `btn btn-ghost chat-room${active ? ' active' : ''}${r.open === false ? ' closed' : ''}`, type: 'button', role: 'tab',
        'aria-selected': String(active), title: r.open === false ? `${r.name} — ${r.members.join(', ')}` : '',
        onclick: () => { toggleRules(false); chat.setRoom(r.id); },
      }, roomName(r), unread ? h('span', { class: 'badge' }, `${state.mentionByRoom[r.id] ? '@' : ''}${unread > 99 ? '99+' : unread}`) : '');
    }), ctx.me.guestChat || closeGuest ? h('button', {
      class: `btn btn-ghost chat-room guest-tab${closeGuest ? ' active' : ''}`, type: 'button', role: 'tab',
      'aria-selected': String(Boolean(closeGuest)), title: t('chat.guestTab'), onclick: () => showGuest(true),
    }, t('chat.room.guest')) : '', newRoomBtn);
    const openTab = closeGuest ? 'guest' : state.room;
    if (openTab === shownTab) markTabEdges(); else { shownTab = openTab; showActiveTab(); }
    const r = roomOf();
    if (!rules.hidden) renderMembers();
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
  const mediaBtn = h('button', { class: 'btn btn-ghost set-switch', type: 'button', onclick: toggleMedia });
  // Members of a closed room: chips (× = take out), invite from the chat's people, rename,
  // leave, delete. Hidden for the open rooms.
  const memberBox = h('div', { class: 'set-members', hidden: true });
  const memberList = h('div', { class: 'member-list' });
  const memberPick = h('select', { 'aria-label': t('chat.members.pick') });
  const inviteBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: invite }, t('chat.members.invite'));
  const renameInput = h('input', { type: 'text', maxlength: '32', class: 'room-name', 'aria-label': t('chat.members.rename'),
    autocomplete: 'off', writingsuggestions: 'false' });
  const renameBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: rename }, t('chat.members.rename'));
  const leaveBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: leave }, t('chat.members.leave'));
  const dropBtn = h('button', { class: 'btn btn-ghost danger', type: 'button', onclick: drop }, t('chat.members.delete'));
  const memberNote = h('span', { class: 'muted' });
  const inviteRow = h('div', { class: 'chat-rules-actions' }, memberPick, inviteBtn);
  const renameRow = h('div', { class: 'chat-rules-actions' }, renameInput, renameBtn);
  // Enter in the name box renames (instead of submitting the auto-delete rules).
  renameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); rename(); } });

  function renderMembers() {
    const r = roomOf();
    memberBox.hidden = !r || r.open !== false;
    if (memberBox.hidden) return;
    const manage = canManage(r);
    memberList.replaceChildren(...r.members.map((name) => h('span', { class: 'chip member-chip' },
      dot(chat.presenceOf(name).status),
      h('span', { class: nickClass(name), 'data-nick': name }, name),
      name === r.owner ? h('span', { class: 'muted', title: t('chat.members.owner') }, '★') : '',
      manage && name !== ctx.me.userName
        ? h('button', { type: 'button', class: 'chip-x', 'aria-label': `${t('chat.members.remove')} ${name}`,
          title: t('chat.members.remove'), onclick: () => remove(name) }, '×')
        : h('span', { class: 'chip-pad' }))));
    const others = Object.values(state.people)
      .filter((p) => !r.members.includes(p.userName))
      .sort((a, b) => a.userName.localeCompare(b.userName));
    memberPick.replaceChildren(...others.map((p) => h('option', { value: p.userName },
      p.displayName ? `${p.userName} (${p.displayName})` : p.userName)));
    inviteRow.hidden = !manage || others.length === 0;
    renameRow.hidden = !manage;
    dropBtn.hidden = !manage;
    if (document.activeElement !== renameInput) renameInput.value = r.name;
  }

  async function roomAction(run) {
    memberNote.textContent = '';
    const err = await run();
    if (err) { memberNote.textContent = err; memberNote.className = 'err'; }
    return !err;
  }
  function invite() {
    if (memberPick.value) roomAction(() => chat.addMembers(state.room, [memberPick.value]));
  }
  function remove(name) { return roomAction(() => chat.removeMember(state.room, name)); }
  function rename() { return roomAction(() => chat.renameRoom(state.room, renameInput.value.trim())); }
  async function leave() {
    const r = roomOf();
    const last = r?.members.length === 1;
    if (!confirm(t(last ? 'chat.members.leaveLast' : 'chat.members.leaveAsk', { room: r?.name ?? '' }))) return;
    if (await roomAction(() => chat.leaveRoom(state.room))) toggleRules(false);
  }
  async function drop() {
    const r = roomOf();
    if (!confirm(t('chat.members.deleteAsk', { room: r?.name ?? '' }))) return;
    if (await roomAction(() => chat.deleteRoom(state.room))) toggleRules(false);
  }

  // ---------- the settings box (⚙) ----------
  // Tabs ROOM / NOTIFICATIONS / DISPLAY / VOICE / FORMATTING; inside each, rows "label | control" in a
  // grid. Explanations sit behind a "?" per tab instead of filling the box with small print.
  const ns = () => notify.settings();
  const pick = (values, label, current, onchange) => {
    const el = h('select', { 'aria-label': label, onchange: () => onchange(el.value) },
      values.map(([value, text]) => h('option', { value }, text)));
    el.value = current;
    return el;
  };
  const row = (label, ...controls) =>
    [h('span', { class: 'set-label' }, label), h('div', { class: 'set-value' }, ...controls)];
  const sub = (text) => h('div', { class: 'set-sub' }, text);
  const group = (...rows) => h('div', { class: 'set-group' }, ...rows.flat()); // rows hidden together
  const grid = (...rows) => h('div', { class: 'set-grid' }, ...rows.flat());

  // An ON / OFF switch in the terminal style (texts: [on, off]).
  function onOff(label, onchange, texts = [t('set.on'), t('set.off')]) {
    const el = h('button', {
      class: 'btn btn-ghost set-switch', type: 'button', 'aria-label': label,
      onclick: () => { const on = el.getAttribute('aria-pressed') !== 'true'; setSwitch(el, on); onchange(on); },
    });
    el.dataset.on = texts[0];
    el.dataset.off = texts[1];
    return el;
  }
  function setSwitch(el, on) {
    el.setAttribute('aria-pressed', String(on));
    el.textContent = on ? el.dataset.on : el.dataset.off;
  }

  // "?" on a tab: shows / hides its explanation.
  function helpBlock(...texts) {
    const hint = h('div', { class: 'set-hint-box', hidden: true }, texts.map((x) => h('p', { class: 'muted set-hint' }, x)));
    const btn = h('button', {
      class: 'btn btn-ghost set-help', type: 'button', 'aria-expanded': 'false', title: t('set.help'), 'aria-label': t('set.help'),
      onclick: () => { hint.hidden = !hint.hidden; btn.setAttribute('aria-expanded', String(!hint.hidden)); },
    }, '?');
    return { btn, hint };
  }

  // ROOM: members (closed rooms), auto-delete rules.
  const roomHelp = helpBlock(t('chat.rule.explain'), t('chat.members.hint'));
  memberBox.append(
    sub(t('chat.members.title')),
    memberList, inviteRow, renameRow,
    h('div', { class: 'chat-rules-actions' }, leaveBtn, dropBtn, memberNote));
  // Rules delete history at once and for good, so only some may change them (the server
  // checks the same): moderators and admins; in a closed room also its owner.
  const canSetRules = (r) => Boolean(r) && (ctx.me.isAdmin || (ctx.me.perms ?? []).includes('chat.moderate') ||
    (r.open === false && r.owner === ctx.me.userName));
  const ruleSave = h('button', { class: 'btn btn-primary', type: 'submit' }, t('chat.rule.save'));
  const ruleLocked = h('p', { class: 'muted set-hint', hidden: true }, t('chat.rule.locked'));
  const paneRoom = h('div', { class: 'set-pane' },
    roomHelp.hint,
    memberBox,
    h('div', { class: 'set-sub' }, ruleState),
    grid(
      row(h('label', { class: 'set-check' }, countOn, t('chat.rule.keepLast')),
        countVal, h('span', { class: 'muted' }, t('chat.rule.messages'))),
      row(h('label', { class: 'set-check' }, timeOn, t('chat.rule.deleteAfter')), timeVal, timeUnit)),
    ruleLocked,
    h('div', { class: 'chat-rules-actions' },
      ruleSave,
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => toggleRules(false) }, t('chat.rule.cancel')),
      ruleNote));
  countVal.addEventListener('input', () => { countOn.checked = true; });
  timeVal.addEventListener('input', () => { timeOn.checked = true; });

  // NOTIFICATIONS (notify.js): saved at once, per device.
  const notifyHelp = helpBlock(t('notify.hint'));
  const soundList = notify.SOUNDS.map((s) => [s, t(`notify.sound.${s}`)]);
  const levelPick = pick(notify.LEVELS.map((l) => [l, t(`notify.level.${l}`)]), t('notify.room'), 'all',
    (v) => notify.setRoomLevel(state.room, v));
  const whenPick = pick(['away', 'always'].map((w) => [w, t(`notify.when.${w}`)]), t('notify.when'),
    ns().when, (v) => notify.save({ when: v }));
  const soundSwitch = onOff(t('notify.sound'), (on) => {
    notify.save({ sound: on });
    renderNotify();
    if (on) notify.playSound(ns().soundName);
  });
  const soundPick = pick(soundList, t('notify.soundMessage'), ns().soundName, (v) => { notify.save({ soundName: v }); notify.playSound(v); });
  const mentionPick = pick(soundList, t('notify.soundMention'), ns().mentionSound, (v) => { notify.save({ mentionSound: v }); notify.playSound(v); });
  const tryBtn = (sel) => h('button', {
    class: 'btn btn-ghost set-try', type: 'button', title: t('notify.try'), 'aria-label': t('notify.try'),
    onclick: () => notify.playSound(sel.value),
  }, '▶');
  const volume = h('input', {
    type: 'range', min: '0', max: '100', step: '5', class: 'notify-volume', 'aria-label': t('notify.volume'),
    onchange: () => { notify.save({ volume: Number(volume.value) / 100 }); notify.playSound(ns().soundName); },
  });
  const desktopSwitch = onOff(t('notify.desktop'), (on) => toggleDesktop(on));
  const desktopState = h('span', { class: 'muted set-note' });
  const previewPick = pick(['text', 'sender', 'none'].map((p) => [p, t(`notify.preview.${p}`)]), t('notify.preview'),
    ns().preview, (v) => notify.save({ preview: v }));
  const soundGroup = group(
    row(t('notify.soundMessage'), soundPick, tryBtn(soundPick)),
    row(t('notify.soundMention'), mentionPick, tryBtn(mentionPick)),
    row(t('notify.volume'), volume));
  // "Check": one notification to this device (through the push service when it has push).
  const testState = h('span', { class: 'muted set-note' });
  const testBtn = h('button', { class: 'btn btn-ghost set-try', type: 'button', onclick: testNotify }, t('notify.test'));
  const desktopGroup = group(row(t('notify.preview'), previewPick), row('', testBtn, testState));

  async function testNotify() {
    testState.textContent = '...';
    try {
      const result = await notify.testNotification();
      testState.textContent = result.startsWith('failed')
        ? t('notify.testFailed', { code: result.split(':')[1] })
        : t(result === 'push' ? 'notify.testPush' : 'notify.testPage');
    } catch (err) {
      testState.textContent = t('notify.testFailed', { code: err.message });
    }
  }
  const paneNotify = h('div', { class: 'set-pane' },
    notifyHelp.hint,
    grid(
      row(t('notify.room'), levelPick),
      row(t('notify.when'), whenPick),
      sub(''),
      row(t('notify.sound'), soundSwitch),
      soundGroup,
      sub(''),
      row(t('notify.desktop'), desktopSwitch, desktopState),
      desktopGroup));

  async function toggleDesktop(on) {
    if (on) await notify.enableDesktop();
    else await notify.disableDesktop();
    renderNotify();
  }

  function renderNotify() {
    const s = ns();
    levelPick.value = notify.roomLevel(state.room);
    setSwitch(soundSwitch, s.sound);
    soundGroup.hidden = !s.sound;
    soundPick.value = s.soundName;
    mentionPick.value = s.mentionSound;
    volume.value = String(Math.round(s.volume * 100));
    const support = notify.desktopSupport();
    const on = s.desktop && support === 'granted';
    setSwitch(desktopSwitch, on);
    desktopSwitch.disabled = support === 'unsupported' || support === 'insecure' || support === 'denied';
    desktopState.textContent = support !== 'granted' ? t(`notify.support.${support}`)
      : notify.pushOffOnServer() ? t('notify.pushOff') : ''; // only while Falcon is open
    desktopGroup.hidden = !on;
  }

  // DISPLAY: photo / video autoload, message width (per device).
  let msgWidth = loadMsgWidth();
  const applyMsgWidth = () => card.style.setProperty('--msg-width', MSG_WIDTHS[msgWidth]);
  const widthPick = pick(Object.keys(MSG_WIDTHS).map((w) => [w, t(`set.width.${w}`)]), t('set.width'), msgWidth, (v) => {
    msgWidth = v;
    try { localStorage.setItem(WIDTH_KEY, v); } catch { /* private mode: for this visit */ }
    applyMsgWidth();
  });
  applyMsgWidth();
  const displayHelp = helpBlock(t('chat.media.hint'), t('set.widthHint'), t('set.daysHint'));
  const timePick = pick(TIME_FORMATS.map((f) => [f, t(`set.time.${f}`)]), t('set.time'), timeFormat, (v) => {
    timeFormat = v;
    savePref(TIME_KEY, v);
    renderAll();
  });
  const daysSwitch = onOff(t('set.days'), (on) => { showDays = on; savePref(DAYS_KEY, on ? 'on' : 'off'); renderAll(); });
  setSwitch(daysSwitch, showDays);
  const hoverSwitch = onOff(t('set.hover'), (on) => { hoverOn = on; savePref(HOVER_KEY, on ? 'on' : 'off'); applyHover(); });
  setSwitch(hoverSwitch, hoverOn);
  const paneDisplay = h('div', { class: 'set-pane' },
    displayHelp.hint,
    grid(
      row(t('chat.media.title'), mediaBtn),
      row(t('set.width'), widthPick),
      row(t('set.time'), timePick),
      row(t('set.days'), daysSwitch),
      row(t('set.hover'), hoverSwitch)));

  // VOICE: recording quality, server compression of recorder-app files, auto-play (voice.js).
  const voiceHelp = helpBlock(t('set.voice.hint'), t('set.voice.compressHint'), t('set.voice.nextHint'));
  const kbpsText = (k, zero) => (k ? t('set.voice.kbps', { k, size: k * 7.5 }) : zero); // kbit/s -> KB a minute
  const vp = voicePrefs();
  const recordPick = pick(RECORD_KBPS.map((k) => [k, kbpsText(k, t('set.voice.browser'))]), t('set.voice.record'),
    vp.record, (v) => setVoicePref('record', Number(v)));
  const compressPick = pick(COMPRESS_KBPS.map((k) => [k, kbpsText(k, t('set.voice.keep'))]), t('set.voice.compress'),
    vp.compress, (v) => setVoicePref('compress', Number(v)));
  const compressState = h('span', { class: 'muted set-note' });
  const nextPick = pick(NEXT_MODES.map((m) => [m, t(`set.voice.next.${m}`)]), t('set.voice.next'),
    vp.next, (v) => setVoicePref('next', v));
  const paneVoice = h('div', { class: 'set-pane' },
    voiceHelp.hint,
    grid(
      row(t('set.voice.record'), recordPick),
      row(t('set.voice.compress'), compressPick, compressState),
      row(t('set.voice.next'), nextPick)));
  // Whether the server can compress at all (ffmpeg) - asked once, when the tab is first opened.
  let voiceServerAsked = false;
  function checkVoiceServer() {
    if (voiceServerAsked) return;
    voiceServerAsked = true;
    fetch('/api/chat/voice', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (info?.compress !== false) return;
        compressPick.disabled = true;
        compressState.textContent = t('set.voice.noServer');
      })
      .catch(() => { voiceServerAsked = false; });
  }

  // FORMATTING: cheat sheet (see INLINE_RE / FENCE_RE).
  const paneFormat = h('div', { class: 'set-pane' },
    h('table', { class: 'md-help' }, h('tbody', null, [
      ['```code```', t('chat.format.block')],
      ['`code`', t('chat.format.code')],
      ['||text||', t('chat.format.spoiler')],
      ['**text**', t('chat.format.bold')],
      ['__text__', t('chat.format.italic')],
      ['~~text~~', t('chat.format.strike')],
    ].map(([syntax, what]) => h('tr', null, h('td', null, h('code', { class: 'md-code' }, syntax)), h('td', { class: 'muted' }, what))))));

  const setPanes = {
    room: { pane: paneRoom, help: roomHelp },
    notify: { pane: paneNotify, help: notifyHelp },
    display: { pane: paneDisplay, help: displayHelp },
    voice: { pane: paneVoice, help: voiceHelp },
    format: { pane: paneFormat, help: null },
  };
  let setTab = 'room';
  const setTabBtns = Object.fromEntries(Object.keys(setPanes).map((id) => [id, h('button', {
    class: 'btn btn-ghost chat-room', type: 'button', role: 'tab', onclick: () => showSetTab(id),
  }, t(`set.tab.${id}`))]));
  const helpSlot = h('span', { class: 'set-help-slot' });
  const closeSet = h('button', {
    class: 'btn btn-ghost set-close', type: 'button', title: t('chat.rule.cancel'), 'aria-label': t('chat.rule.cancel'),
    onclick: () => toggleRules(false),
  }, '×');

  function showSetTab(id) {
    setTab = id;
    for (const [key, { pane }] of Object.entries(setPanes)) {
      pane.hidden = key !== id;
      setTabBtns[key].classList.toggle('active', key === id);
      setTabBtns[key].setAttribute('aria-selected', String(key === id));
    }
    helpSlot.replaceChildren(setPanes[id].help?.btn ?? '');
    if (id === 'voice') {
      const now = voicePrefs(); // may have changed in another tab
      recordPick.value = now.record;
      compressPick.value = now.compress;
      nextPick.value = now.next;
      checkVoiceServer();
    }
  }

  rules.append(
    h('div', { class: 'set-top' },
      h('div', { class: 'set-tabs', role: 'tablist' }, Object.values(setTabBtns)),
      helpSlot, closeSet),
    h('div', { class: 'set-room-name' }, '# ', roomTitle),
    paneRoom, paneNotify, paneDisplay, paneVoice, paneFormat);
  showSetTab('room');

  function toggleRules(open = rules.hidden, tab = null) {
    if (open) showSetTab(tab ?? setTab); // the right tab before measuring its height
    slideBox(rules, open);
    if (open) { toggleNewRoom(false); togglePeople(false); }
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
    const allowed = canSetRules(r);
    for (const el of [countOn, countVal, timeOn, timeVal, timeUnit]) el.disabled = !allowed;
    ruleSave.hidden = !allowed;
    ruleLocked.hidden = allowed;
    renderNotify();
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
    mediaBtn.textContent = t(autoMedia ? 'set.media.auto' : 'set.media.tap');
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
  // Room tabs, "● N" and ⚙ live in the page's own top bar (next to "~/chat", or "☰" on a
  // phone), not in a header of their own: one line less, which matters most on a phone with the
  // keyboard open. The slot follows the layout when the window crosses the phone width.
  card.querySelector('header').remove();
  const chatBar = h('div', { class: 'chat-bar' }, tabs, peopleBtn, gearBtn);
  const phoneLayout = window.matchMedia('(max-width: 760px)');
  const placeChatBar = () => document.getElementById(phoneLayout.matches ? 'mobile-tools' : 'bar-tools')?.append(chatBar);
  placeChatBar();
  phoneLayout.addEventListener('change', placeChatBar);
  document.body.classList.add('bar-tools-on');
  card.querySelector('.panel-body').prepend(newRoom, rules, peopleBox, ruleLine);
  const stack = h('div', { class: 'chat-stack' }, guestHost, card);
  view.append(stack);
  fitRow(); // the phone layout uses a bigger font - measure again when the window changes
  window.addEventListener('resize', fitRow);

  // The keyboard opens and the list gets shorter: from its very end it stays there (listResize).
  input.addEventListener('focus', () => { if (nearBottom()) toBottom(); });
  // Typing again: the message selected before (its action line) is let go.
  input.addEventListener('focus', () => deselect());
  const onEsc = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (selected) { deselect(); input.focus(); } // back to typing
    else if (!rules.hidden) toggleRules(false);
    else if (!newRoom.hidden) toggleNewRoom(false);
    else if (!peopleBox.hidden) togglePeople(false);
  };
  document.addEventListener('keydown', onEsc);

  // Keyboard (outside the input): ↑/↓ walk through messages, then R / E / Del act on the
  // selected one. Inside the input: ↑ in an empty box edits the last own message.
  const roomKeys = [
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
    { code: 'KeyV', label: 'V / Alt+V', desc: t('chat.voice.keyHelp'), run: () => startVoice() },
    { code: 'KeyA', label: 'A', desc: t('chat.attach'), run: () => fileInput.click() },
    { code: 'KeyI', label: 'I', desc: t('chat.media.key'), run: toggleMedia },
  ];
  ctx.hotkeys(roomKeys);

  // ↑/↓ through the messages; ↓ past the newest one goes back to the input.
  function moveSelection(step) {
    const items = [...list.querySelectorAll('.chat-msg')];
    if (!items.length) { input.focus(); return; }
    const i = selected ? items.indexOf(selected.el) : items.length;
    if (step < 0 && i === 0) chat.loadOlder(); // ↑ on the oldest one: fetch the page above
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
  const toBottom = () => { list.scrollTop = list.scrollHeight; remember(); };

  // Only the user moves the view. Pictures, videos and text files get their size after they are
  // drawn, some only when they come near the screen, and push everything below them. After each
  // such change the view goes back to where it was: the very bottom, or the same message on top.
  let atBottom = true;  // at the newest message
  let lastTop = 0;      // scrollTop and scrollHeight as we left them: another scrollTop = the user
  let lastHeight = 0;   // scrolled, another scrollHeight = something changed its size
  let anchor = null;    // { el, at }: the first message wholly in view and its place in the content

  // Place in the content (not on the screen), so scrolling does not change it.
  const placeOf = (el) => el.getBoundingClientRect().top - historyTop.getBoundingClientRect().top;

  /**
   * The first message in view (they are in order: a binary search). One cut by the top edge is
   * passed over: its picture may still grow, and what is read below it must not move.
   */
  function firstInView() {
    const items = list.getElementsByClassName('chat-msg');
    const top = list.getBoundingClientRect().top;
    let lo = 0, hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].getBoundingClientRect().bottom > top) hi = mid; else lo = mid + 1;
    }
    const next = items[lo + 1];
    return items[lo]?.getBoundingClientRect().top < top && next?.getBoundingClientRect().top < top + list.clientHeight ? next : items[lo] ?? null;
  }

  function remember() {
    atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 2;
    lastTop = list.scrollTop;
    lastHeight = list.scrollHeight;
    const el = firstInView();
    anchor = el && { el, at: placeOf(el) };
  }

  /** Something in the list changed its size, or the user scrolled: see above. */
  function settle() {
    if (!list.clientHeight) return; // not on screen
    if (atBottom && Math.abs(list.scrollTop - lastTop) < 1) {
      if (list.scrollHeight !== lastHeight) toBottom(); // else the very start of a slow scroll up
      return;
    }
    if (anchor?.el.isConnected) {
      const shift = placeOf(anchor.el) - anchor.at;
      if (Math.abs(shift) >= 1) list.scrollTop += shift;
    }
    remember();
  }
  list.addEventListener('scroll', settle, { passive: true });
  // Runs after layout and before paint, so nothing is seen to move.
  const mediaResize = new ResizeObserver(settle);

  // The list gets shorter / taller when the player bar slides in or out, the phone keyboard
  // opens, the window is resized: keep the bottom edge where it was, so the newest message
  // stays in place instead of the whole chat jumping (browsers keep the top edge instead).
  // Runs after layout and before paint - every frame of the bar's animation, without flicker.
  // Heights are fractional while the bar animates and scrollTop gets rounded, so the wanted
  // position is kept as a fraction too (otherwise a pixel or two is lost on every frame).
  // "At the very bottom" is remembered from before the change: by the time the observer runs,
  // a list that grew has already had its scrollTop cut down by the browser, which looks like
  // "scrolled up" and used to push the newest message a little lower on every frame.
  let listHeight = 0;
  let wantTop = null; // where we put scrollTop last (null = the user scrolled since)
  const listResize = new ResizeObserver(([entry]) => {
    const height = entry.contentRect.height;
    settle(); // pictures may have grown in the same frame; a turned phone breaks the lines elsewhere
    if (listHeight > 0 && height > 0 && height !== listHeight) {
      // A grown list already pinned to its end by the browser counts as "at the bottom" too.
      if (atBottom || (height > listHeight && list.scrollHeight - list.scrollTop - height < 1)) {
        list.scrollTop = list.scrollHeight; // was at the very bottom: stay there exactly
        wantTop = null;
      } else {
        const from = wantTop !== null && Math.abs(wantTop - list.scrollTop) < 1.5 ? wantTop : list.scrollTop;
        wantTop = Math.max(0, from + listHeight - height);
        list.scrollTop = wantTop;
      }
    }
    listHeight = height;
    if (height > 0) remember();
  });
  listResize.observe(list);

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
    return text.split(URL_RE).flatMap((part, i) => {
      if (i % 2 === 0) return mentionify(part);
      let url;
      try { url = new URL(part); } catch { return [part]; }
      return [h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer nofollow' }, part)];
    });
  }

  // "@name" of a chat user -> a highlighted mention in their colour ("@me" stands out more).
  // Unknown names stay plain text.
  function mentionify(text) {
    const out = [];
    let last = 0;
    for (const match of text.matchAll(chat.MENTION_RE)) {
      const name = match[2].replace(/[.\-]+$/, ''); // "@alice." - the dot ends the sentence
      const person = chat.personNamed(name);
      if (!person) continue;
      const start = match.index + match[1].length;
      out.push(text.slice(last, start));
      out.push(h('span', {
        class: `${nickClass(person.userName, 'mention')}${person.userName === ctx.me.userName ? ' mention-me' : ''}`,
        'data-nick': person.userName, 'data-base': 'mention', title: person.displayName ?? person.userName,
      }, `@${name}`));
      last = start + 1 + name.length;
    }
    out.push(text.slice(last));
    return out;
  }

  // A name in the chat: the colour its owner picked (account settings), else the default -
  // green for me, the theme's accent for others.
  function nickClass(user, base = '') {
    const color = state.people[user]?.color;
    const def = base ? base : user === ctx.me.userName ? 'ok' : 'who';
    return color ? `${base} nick nick-${color}`.trim() : def;
  }

  const nickView = (user) => h('span', { class: nickClass(user), 'data-nick': user }, `<${user}> `);

  // Someone changed their colour: repaint all their names on screen.
  function recolor(user) {
    for (const el of view.querySelectorAll('[data-nick]')) {
      if (el.dataset.nick !== user) continue;
      const mention = el.dataset.base === 'mention';
      el.className = `${nickClass(user, mention ? 'mention' : '')}${mention && user === ctx.me.userName ? ' mention-me' : ''}`;
    }
  }

  function attachmentView(a, m) {
    const url = `/api/chat/files/${a.id}/content`;
    const caption = h('a', { class: 'att-caption', href: url + '?download=true', download: a.name },
      `${kindTag(a.kind)} ${a.name} (${fmtBytes(a.size)})`);

    if (a.kind === 'image' || a.kind === 'video') {
      const box = h('div', { class: 'chat-att' });
      const show = () => box.replaceChildren(mediaView(a, url, box, caption), caption);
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
    if (a.kind === 'audio' && isVoice(a.name)) {
      // A voice message: the player plus a small download link instead of the long name.
      // The "now playing" bar shows "<user> · voice · 21:05".
      // The same meta as chat-session's auto-play of the next voice message.
      const meta = m ? chat.voiceMeta(m, a) : { title: t('chat.voice.tag') };
      return h('div', { class: 'chat-att' }, voicePlayer(url, voiceSeconds(a.name), meta).el,
        h('a', { class: 'att-caption voice-dl', href: url + '?download=true', download: a.name, title: a.name },
          `⬇ ${fmtBytes(a.size)}`));
    }
    if (a.kind === 'audio') {
      // Any other audio file: the same player (not the browser's own, which differs everywhere).
      // Music with tags gets a card: cover, "Artist — Title", album · year, composer.
      const tags = a.audio ?? {};
      const coverUrl = tags.cover ? `/api/chat/files/${a.id}/cover` : null;
      const name = tags.title ? [tags.artist, tags.title].filter(Boolean).join(' — ') : a.name;
      const meta = {
        title: name,
        subtitle: tags.title ? tags.album ?? m?.user ?? '' : m ? `${m.user} · ${fmtTime(m.time)}` : '',
        cover: coverUrl,
      };
      const player = voicePlayer(url, tags.seconds ?? null, meta);
      if (!tags.title && !tags.artist && !coverUrl) return h('div', { class: 'chat-att' }, player.el, caption);
      return h('div', { class: 'chat-att' }, musicCard(a, tags, coverUrl, player.el), caption);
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

  //  ┌──────┐ Artist — Title
  //  │cover │ Album · 2019 · composer
  //  └──────┘ [▶] ━━━━━━━──── 0:00 / 3:41 [1×]
  // The cover follows the photo autoload rule (Tor): off -> a ♪ square until it is pressed.
  function musicCard(a, tags, coverUrl, playerEl) {
    const art = h('div', { class: 'music-art', 'aria-hidden': 'true' }, '♪');
    const showCover = () => {
      const img = h('img', { src: coverUrl, alt: '', loading: 'lazy' });
      img.addEventListener('error', () => img.remove()); // keep the ♪ if it fails
      art.append(img);
    };
    if (coverUrl) {
      if (autoMedia || shownMedia.has(a.id)) showCover();
      else art.addEventListener('click', () => { shownMedia.add(a.id); showCover(); }, { once: true });
    }
    const line2 = [tags.album, tags.year].filter(Boolean).join(' · ');
    return h('div', { class: 'music-card' },
      art,
      h('div', { class: 'music-body' },
        h('div', { class: 'music-title' },
          tags.artist ? h('span', { class: 'music-artist' }, tags.artist) : '',
          tags.artist && tags.title ? ' — ' : '',
          h('b', null, tags.title ?? a.name)),
        line2 ? h('div', { class: 'muted music-sub' }, line2) : '',
        tags.composer ? h('div', { class: 'muted music-sub' }, `${t('player.composer')}: ${tags.composer}`) : '',
        playerEl));
  }

  // A picture opens in the viewer (over the page, not a new tab); ← → walk through all the
  // pictures of the room that are on screen. Ctrl / middle click: still a new tab.
  function openImage(e) {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    const links = [...view.querySelectorAll('a.att-img')];
    viewImages(links.map((l) => ({ url: l.getAttribute('href'), name: l.dataset.name })),
      links.indexOf(e.currentTarget));
  }

  function mediaView(a, url, box, caption) {
    // A dropped Tor circuit breaks the download: offer a retry instead of a broken picture.
    const onError = () => box.replaceChildren(h('button', {
      class: 'btn btn-ghost att-load err', type: 'button',
      onclick: () => box.replaceChildren(mediaView(a, url, box, caption), caption),
    }, `✗ ${t('chat.media.retry')}`), caption);

    if (a.kind === 'image') {
      const img = h('img', { src: url, alt: a.name, loading: 'lazy', onerror: onError });
      return h('a', { href: url, target: '_blank', rel: 'noopener', class: 'att-img', 'data-name': a.name, onclick: openImage }, img);
    }
    return videoCard(url).el;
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

  // ---------- time and day separators ----------
  // Intl formatters are made once (making one is the slow part, using it is cheap).
  const lang = document.documentElement.lang || undefined;
  const fmtHM = formatter(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const fmtHMS = formatter(lang, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const fmtDM = formatter(lang, { day: '2-digit', month: '2-digit' });
  const fmtFull = formatter(lang, { dateStyle: 'full', timeStyle: 'medium' });
  const fmtDay = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', weekday: 'short' });
  const fmtDayYear = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', year: 'numeric' });

  const timeText = (time) => {
    const d = new Date(time);
    return timeFormat === 'hms' ? fmtHMS.format(d) : timeFormat === 'dhm' ? `${fmtDM.format(d)} ${fmtHM.format(d)}` : fmtHM.format(d);
  };

  /** "Today", "Yesterday", "Mon, 15 November", or with the year for other years. */
  function dayLabel(key) {
    const now = wall(Date.now());
    if (key === dayKey(Date.now())) return t('chat.day.today');
    if (key === dayKey(moment(now.y, now.m, now.d - 1))) return t('chat.day.yesterday');
    const d = new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)));
    return (d.getFullYear() === now.y ? fmtDay : fmtDayYear).format(d);
  }

  // The day line: sticks to the top of the list while its messages scroll by (CSS position:
  // sticky - no script runs on scroll); a click opens the calendar.
  const daySep = (key) => h('div', { class: 'chat-day', 'data-day': key, role: 'separator' },
    h('button', { class: 'chat-day-label', type: 'button', title: t('chat.cal.open'), onclick: () => openCal(key) }, dayLabel(key)));

  /** Message elements with a day line before the first message of each day (prevDay: the day above them). */
  function withDays(messages, prevDay) {
    const out = [];
    for (const m of messages) {
      const key = dayKey(m.time);
      if (showDays && key !== prevDay) out.push(daySep(key));
      prevDay = key;
      out.push(messageView(m));
    }
    return out;
  }

  /**
   * Day lines that are no longer needed go: without messages below (deleted), or with the same
   * day above (older messages were put on top and end on that day).
   */
  function tidyDays() {
    for (const sep of list.querySelectorAll('.chat-day')) {
      const next = sep.nextElementSibling;
      const prev = sep.previousElementSibling;
      if (!next || !next.classList.contains('chat-msg') || next.dataset.day !== sep.dataset.day ||
          (prev?.classList.contains('chat-msg') && prev.dataset.day === sep.dataset.day)) sep.remove();
    }
  }

  // The full date and time of a message, on hovering its time (made only then: cheap).
  list.addEventListener('mouseover', (e) => {
    const el = e.target.closest?.('.msg-time');
    if (el && !el.title) el.title = fmtFull.format(new Date(el.dataset.time));
  });
  const applyHover = () => list.classList.toggle('hover-on', hoverOn);
  applyHover();

  // ---------- the calendar (chat-calendar.js) ----------
  let closeCal = null;
  function openCal(key) {
    closeCal?.();
    closeCal = openCalendar({
      host: card, room: state.room, day: key, today: dayKey(new Date()), t, lang,
      load: (room) => chat.daysOf(room), onPick: jumpToDay, onClose: () => { closeCal = null; },
    });
  }

  /** Shows the first message of that day (loads it first when it is older than what is loaded). */
  async function jumpToDay(key) {
    const first = () => [...list.querySelectorAll('.chat-msg')].find((el) => el.dataset.day >= key);
    const oldest = chat.messagesOf()[0];
    if (oldest && dayKey(oldest.time) > key) {
      chat.say(t('chat.cal.loading'));
      const err = await chat.loadFromDay(key);
      chat.say(err ?? '', err ? 'err' : 'muted');
      if (err) return;
    }
    const el = first();
    if (!el) return;
    // Measured on the message: a day line is sticky, its position is where it is stuck, not where it sits.
    const sep = el.previousElementSibling?.classList.contains('chat-day') ? el.previousElementSibling : null;
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - (sep?.offsetHeight ?? 0);
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('flash');
  }

  function messageView(m) {
    const mine = m.user === ctx.me.userName;
    const el = h('div', { class: `chat-msg${chat.mentionsMe(m) ? ' mentions-me' : ''}`, 'data-id': String(m.id), 'data-day': dayKey(m.time) },
      m.reply ? h('div', { class: 'msg-reply', title: t('chat.jump') },
        '↳ ', nickView(m.reply.user), h('span', { class: 'quote' }, preview(m.reply))) : '',
      h('span', { class: 'muted msg-time', 'data-time': m.time }, `[${timeText(m.time)}] `),
      nickView(m.user),
      messageText(m.text),
      m.edited ? h('span', { class: 'muted msg-edited', title: fmtTime(m.edited) }, ` (${t('chat.edited')})`) : '',
      (m.attachments ?? []).map((a) => attachmentView(a, m)));
    el.querySelector('.msg-reply')?.addEventListener('click', () => jumpTo(m.reply.id));
    el.addEventListener('click', (e) => {
      if (e.target.closest('a, button, video, audio, img, pre, .msg-actions, .msg-reply, .voice-player, .video-card, .music-art')) return;
      if (String(window.getSelection?.() ?? '').length) return; // the user is selecting text
      select(el, m);
    });
    el.addEventListener('falcon-select', () => select(el, m, { keyboard: true })); // keyboard ↑/↓
    messageOf.set(el, m);
    for (const box of el.querySelectorAll('.chat-att')) mediaResize.observe(box);
    return el;
  }

  function replaceMessage(m) {
    const old = list.querySelector(`.chat-msg[data-id="${m.id}"]`);
    if (!old) return;
    const wasSelected = selected?.el === old;
    if (wasSelected) deselect();
    const el = messageView(m);
    old.replaceWith(el);
    if (wasSelected) select(el, m);
    if (anchor?.el === old) anchor.el = el;
    settle();
  }

  function addMessage(m) {
    if (m.room !== state.room) { renderRooms(); return; } // other room: just the unread mark
    const stick = nearBottom();
    forgetDays(m.room);
    list.append(...withDays([m], list.lastElementChild?.dataset.day ?? null));
    if (stick) toBottom(); else settle();
  }

  function removeMessages(ids) {
    let neighbour = null;
    for (const id of ids) {
      const el = list.querySelector(`.chat-msg[data-id="${id}"]`);
      if (el && selected?.el === el) {
        // The selected message is gone: keep the keyboard flow on the one above (or below).
        const items = [...list.querySelectorAll('.chat-msg')];
        const i = items.indexOf(el);
        neighbour = items[i - 1] ?? items[i + 1] ?? null;
        selected = null;
      }
      el?.remove();
    }
    tidyDays();
    settle();
    if (neighbour?.isConnected) neighbour.dispatchEvent(new CustomEvent('falcon-select'));
  }

  let shownRoom = null; // the room drawn in the list

  /** Draws the whole room: a new room from its newest message, the same one where it was. */
  function renderAll() {
    const place = shownRoom === state.room && !atBottom ? currentPlace() : null;
    shownRoom = state.room;
    selected = null;
    closeCal?.();
    mediaResize.disconnect();
    list.replaceChildren(historyTop, ...withDays(chat.messagesOf(), null));
    renderHistoryTop();
    if (place) goToPlace(place); else toBottom();
    fillUp();
  }

  // Where the view is: the message on top and how far it is from the top edge.
  function currentPlace() {
    const el = firstInView();
    return el && { id: Number(el.dataset.id), offset: el.getBoundingClientRect().top - list.getBoundingClientRect().top };
  }

  function goToPlace({ id, offset }) {
    const items = [...list.querySelectorAll('.chat-msg')];
    const el = items.find((x) => Number(x.dataset.id) >= id) ?? items.at(-1); // deleted meanwhile: the next one
    if (el) list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - offset;
    remember();
  }

  /**
   * The history came again (a phone that slept reconnects). Messages that did not change keep
   * their elements: pictures are not loaded again and a video goes on playing.
   */
  function refreshRoom() {
    if (shownRoom !== state.room) { renderAll(); return; }
    const place = atBottom ? null : currentPlace();
    const have = new Map([...list.querySelectorAll('.chat-msg')].map((el) => [el.dataset.id, el]));
    const wanted = [historyTop];
    let prevDay = null;
    for (const m of chat.messagesOf()) {
      const key = dayKey(m.time);
      if (showDays && key !== prevDay) wanted.push(daySep(key));
      prevDay = key;
      const old = have.get(String(m.id));
      wanted.push(old && JSON.stringify(messageOf.get(old)) === JSON.stringify(m) ? old : messageView(m));
    }
    const keep = new Set(wanted);
    for (const el of [...list.children]) if (!keep.has(el)) el.remove();
    // What stays is never moved: a video taken out of the page, even for a moment, stops.
    let last = null;
    for (const el of wanted) {
      if (el.parentNode !== list) { if (last) last.after(el); else list.prepend(el); }
      last = el;
    }
    if (selected && !selected.el.isConnected) selected = null;
    renderHistoryTop();
    if (place) goToPlace(place); else toBottom();
    fillUp();
  }

  // ---------- older messages: scrolling up loads the history page by page ----------
  // The first line of the list says what is above: "loading earlier..." / "beginning of the chat".
  const historyTop = h('div', { class: 'chat-history-top muted' });

  function renderHistoryTop() {
    historyTop.textContent = chat.isLoadingOlder() ? t('chat.loadingOlder')
      : chat.hasOlder() ? t('chat.scrollForOlder') : t('chat.beginning');
  }

  function loadOlderIfAtTop() {
    if (list.scrollTop < 150 && chat.hasOlder() && !chat.isLoadingOlder()) chat.loadOlder();
  }
  list.addEventListener('scroll', loadOlderIfAtTop, { passive: true });

  // A short history doesn't fill the box - there is nothing to scroll: load more right away.
  function fillUp() {
    if (list.scrollHeight <= list.clientHeight + 10 && chat.hasOlder()) chat.loadOlder();
  }

  // Older messages go on top; the view stays where it was (no jump).
  function prependOlder(messages) {
    if (messages.length) {
      const before = list.scrollHeight;
      historyTop.after(...withDays(messages, null));
      tidyDays(); // the old top day line goes when the new messages end on the same day
      list.scrollTop += list.scrollHeight - before;
      remember();
    }
    renderHistoryTop();
    fillUp();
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
    // Voice messages still uploading: "VOICE 0:07 42% ×" (they go out by themselves).
    const voices = state.voices.filter((v) => v.room === state.room).map((v) => h('span', { class: 'chip voice-chip' },
      `${t('chat.voice.sending')} ${fmtDuration(voiceSeconds(v.item.file.name) ?? 0)} `,
      h('span', { class: 'muted' }, `${Math.round(v.item.progress * 100)}%`),
      h('button', { type: 'button', class: 'chip-x', 'aria-label': t('upload.cancel'), onclick: () => chat.cancelVoice(v) }, '×')));
    pendingBox.replaceChildren(...items.map(chipFor), ...voices);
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
  function onSubmit(e) { // a real form submit (should not happen any more - kept as a safety net)
    e.preventDefault();
    submit();
  }

  async function submit() {
    if (voice.mode !== 'idle') { stopAndSend(); return; } // SEND while recording / listening
    // Back into the box afterwards only if the cursor was there: on a phone, focusing opens the
    // keyboard - one closed by hand stays closed.
    // With a mouse there is no on-screen keyboard: always back to typing, as before.
    const typing = document.activeElement === input || matchMedia('(hover: hover) and (pointer: fine)').matches;
    const refocus = () => { if (typing && document.activeElement !== input) input.focus(); };
    if (editing) {
      const err = await chat.editMessage(editing.id, input.value);
      if (err) { chat.say(err, 'err'); return; }
      stopEdit(); // the draft that was typed before comes back
      refocus();
      return;
    }
    if (state.draft.queued) { chat.unqueue(); return; } // pressed again: take the message back
    chat.setText(input.value);
    await chat.send();
    if (!state.draft.text) input.value = '';
    fitInput();
    refocus();
  }

  // ---------- live updates ----------
  const off = chat.subscribe((event) => {
    if (event === 'reset') {
      if (editing && !chat.messagesOf().some((m) => m.id === editing.id)) stopEdit(); // switched room
      refreshRoom();
      renderCompose();
    }
    else if (event === 'show') showGuest(false);
    else if (event === 'draft') renderDraft();
    else if (event === 'note') renderNote();
    else if (event === 'link') renderLink();
    else if (event === 'rooms' || event === 'unread') renderRooms();
    else if (event?.type === 'message') {
      addMessage(event.message);
    }
    else if (event?.type === 'deleted') {
      if (editing && event.ids.includes(editing.id)) stopEdit(); // deleted while being edited
      removeMessages(event.ids);
    }
    else if (event?.type === 'edited' && event.message.room === state.room) replaceMessage(event.message);
    else if (event?.type === 'older-loading' && event.room === state.room) renderHistoryTop();
    else if (event?.type === 'older' && event.room === state.room) prependOlder(event.messages);
    else if (event?.type === 'person') { recolor(event.person.userName); renderPeople(); }
    else if (event === 'presence' || event?.type === 'presence') {
      renderPeople();
      if (!rules.hidden) renderMembers(); // the dots next to the members
    }
    // A queued message went out later: its text is still in the (focused) box - clear it,
    // unless the user has typed something new meanwhile.
    else if (event?.type === 'sent' && !editing && input.value.trim() === event.text) {
      input.value = '';
      fitInput();
    }
  });

  chat.setViewing(true);
  renderRooms();
  renderPeople();
  renderAll();
  renderDraft();
  renderNote();
  renderLink();

  return () => {
    off();
    closeGuest?.();
    clearInterval(peopleTimer);
    chat.setViewing(false);
    listResize.disconnect();
    mediaResize.disconnect();
    phoneLayout.removeEventListener('change', placeChatBar);
    chatBar.remove();
    document.body.classList.remove('bar-tools-on');
    window.removeEventListener('resize', fitRow);
    document.removeEventListener('keydown', onEsc);
    document.removeEventListener('keydown', onVoiceKey, true);
    // Leaving the chat while recording would keep the microphone on - drop the recording.
    if (voice.mode !== 'idle') cancelVoice();
    // Uploads, the draft and the connection stay alive - see chat-session.js.
  };
}
