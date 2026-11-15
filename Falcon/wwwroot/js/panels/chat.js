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
  const input = h('input', {
    type: 'text', maxlength: '1000', autocomplete: 'off',
    placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder'),
  });
  input.value = state.draft.text;
  input.addEventListener('input', () => chat.setText(input.value));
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
  card.querySelector('header').append(mediaBtn);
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

  function messageView(m, stick) {
    const mine = m.user === ctx.me.userName;
    return h('div', { class: 'chat-msg' },
      h('span', { class: 'muted' }, `[${fmtTime(m.time)}] `),
      h('span', { class: mine ? 'ok' : 'who' }, `<${m.user}> `),
      linkify(m.text),
      (m.attachments ?? []).map((a) => attachmentView(a, stick)));
  }

  function addMessage(m) {
    const stick = nearBottom();
    list.append(messageView(m, stick));
    if (stick) toBottom();
  }

  function renderAll() {
    list.replaceChildren(...state.messages.map((m) => messageView(m, true)));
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
    input.focus();
  }

  // ---------- live updates ----------
  const off = chat.subscribe((event) => {
    if (event === 'reset') renderAll();
    else if (event === 'draft') renderDraft();
    else if (event === 'note') renderNote();
    else if (event === 'link') renderLink();
    else if (event?.type === 'message') addMessage(event.message);
  });

  chat.setViewing(true);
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
