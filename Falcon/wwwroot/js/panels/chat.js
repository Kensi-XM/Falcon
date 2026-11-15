// CHAT: history via REST (/api/chat/history), live messages via SignalR (/hubs/chat).
// Attachments: "+" button, drag & drop or paste (Ctrl+V) - images, video, audio, any files.
// Files upload right away (with progress); SEND waits until they are done.
// Links in messages become clickable. Images/video/audio are shown inline.
// Keyboard: the input is NOT focused on open, so 1-9 still switch sections.
// Enter (or "/") jumps into the input, Enter sends, Esc leaves the input, A = attach.
import { h, panel, fmtTime, fmtBytes } from '../dom.js';
import { hubErrorText } from '../api.js';
import { uploadFile, uploadConfig, kindTag } from '../upload.js';

const MAX_ATTACHMENTS = 10;
const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

export async function mount(view, ctx) {
  const { t } = ctx;
  const list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  const input = h('input', {
    type: 'text', maxlength: '1000', autocomplete: 'off',
    placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder'),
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
  view.append(card);

  // When the keyboard opens the list gets shorter - keep the newest message in view.
  let keepBottom = false;
  input.addEventListener('focus', () => { keepBottom = nearBottom(); setTimeout(() => keepBottom && toBottom(), 350); });
  const onViewport = () => { if (keepBottom) toBottom(); };
  window.visualViewport?.addEventListener('resize', onViewport);

  ctx.hotkeys([
    { code: 'Enter', label: 'Enter', desc: t('chat.keyWrite'), run: () => input.focus() },
    { code: 'KeyA', label: 'A', desc: t('chat.attach'), run: () => fileInput.click() },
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

    if (a.kind === 'image') {
      const img = h('img', { src: url, alt: a.name, loading: 'lazy' });
      img.addEventListener('load', () => { if (stick) toBottom(); });
      return h('div', { class: 'chat-att' }, h('a', { href: url, target: '_blank', rel: 'noopener' }, img), caption);
    }
    if (a.kind === 'video') {
      // preload="metadata": only the first bytes until the user presses play (saves Tor traffic).
      return h('div', { class: 'chat-att' }, h('video', { src: url, controls: true, preload: 'metadata' }), caption);
    }
    if (a.kind === 'audio') {
      return h('div', { class: 'chat-att' }, h('audio', { src: url, controls: true, preload: 'none' }), caption);
    }
    return h('div', { class: 'chat-att' }, caption);
  }

  function addMessage(m) {
    const stick = nearBottom();
    const mine = m.user === ctx.me.userName;
    list.append(h('div', { class: 'chat-msg' },
      h('span', { class: 'muted' }, `[${fmtTime(m.time)}] `),
      h('span', { class: mine ? 'ok' : 'who' }, `<${m.user}> `),
      linkify(m.text),
      (m.attachments ?? []).map((a) => attachmentView(a, stick))));
    if (stick) toBottom();
  }

  try {
    (await ctx.api('/api/chat/history')).forEach(addMessage);
    toBottom();
  } catch (err) {
    ctx.log('err', `chat: ${err.message}`);
  }

  let hub;
  try {
    hub = await ctx.connectHub('/hubs/chat', { message: addMessage });
  } catch (err) {
    ctx.setLink('offline', 'err');
    list.append(h('p', { class: 'err' }, t('hub.failed', { msg: err.message })));
  }

  // ---------- attachments ----------
  const pending = []; // { file, ctrl, result, error, el }

  const say = (text, cls = 'muted') => { note.className = `chat-note ${cls}`; note.textContent = text ? '> ' + text : ''; };
  const busy = () => pending.some((p) => !p.result && !p.error);

  function refreshSend() {
    sendBtn.disabled = busy();
    sendBtn.textContent = busy() ? t('chat.uploading') : t('chat.send');
  }

  async function addFiles(fileList) {
    const cfg = await uploadConfig().catch(() => null);
    for (const file of fileList) {
      if (cfg && file.size > cfg.maxFileSize) {
        const msg = t('upload.tooLarge', { name: file.name, max: fmtBytes(cfg.maxFileSize) });
        say(msg, 'warn');
        ctx.log('warn', msg);
        continue;
      }
      if (pending.length >= MAX_ATTACHMENTS) { say(t('err.TooManyAttachments'), 'warn'); break; }
      startUpload(file);
    }
  }

  function startUpload(file) {
    const item = { file, ctrl: new AbortController(), result: null, error: null };
    const pct = h('span', { class: 'muted' }, '0%');
    item.el = h('span', { class: 'chip' },
      `${file.name} (${fmtBytes(file.size)}) `, pct,
      h('button', { type: 'button', class: 'chip-x', 'aria-label': t('upload.cancel'), onclick: () => removeItem(item) }, '×'));
    pending.push(item);
    pendingBox.append(item.el);
    refreshSend();

    uploadFile(file, 'chat', {
      signal: item.ctrl.signal,
      onProgress: (p) => { pct.textContent = `${Math.round(p * 100)}%`; },
    }).then((result) => {
      item.result = result;
      pct.textContent = '✓';
      pct.className = 'ok';
    }, (err) => {
      if (item.ctrl.signal.aborted) return;
      item.error = err.message;
      pct.textContent = '✗';
      pct.className = 'err';
      say(`${file.name}: ${err.message}`, 'err');
    }).finally(refreshSend);
  }

  function removeItem(item) {
    item.ctrl.abort();
    pending.splice(pending.indexOf(item), 1);
    item.el.remove();
    refreshSend();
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
    if (!hub || busy()) return;
    const text = input.value.trim();
    const ready = pending.filter((p) => p.result);
    if (!text && ready.length === 0) return;

    try {
      // Calls ChatHub.Send(string text, Guid[] attachments) on the server.
      await hub.invoke('Send', text, ready.map((p) => p.result.id));
      input.value = '';
      pending.splice(0).forEach((p) => p.el.remove());
      say('');
      refreshSend();
    } catch (err) {
      say(hubErrorText(err), 'err');
      ctx.log('err', `chat: ${hubErrorText(err)}`);
    }
    input.focus();
  }

  return () => {
    window.visualViewport?.removeEventListener('resize', onViewport);
    hub?.stop();
    pending.forEach((p) => p.ctrl.abort()); // unsent uploads are cleaned up by the server later
  };
}
