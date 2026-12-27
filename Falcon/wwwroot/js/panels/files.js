// FILES: personal folder (only you) + shared folder (everyone with FILES access).
// Upload: button, drag & drop onto the panel. Big files go in chunks with progress and auto-retry.
// Uploads keep running when another section is opened (see transfers.js).
// Hotkeys: U = upload, M = my files, S = shared.
import { h, panel, fmtBytes } from '../dom.js';
import { fmtDateTime } from '../time.js';
import { uploadConfig, kindTag } from '../upload.js';
import * as transfers from '../transfers.js';
import { viewImages, isPlainClick } from '../viewer.js';
import { viewVideo } from '../video-player.js';

export async function mount(view, ctx) {
  const { t } = ctx;
  let scope = 'personal';

  const tbody = h('tbody');
  const queue = h('div', { class: 'upload-queue' });
  const status = h('p', { class: 'muted', 'aria-live': 'polite' });
  const freeSpace = h('span', { class: 'muted' });

  const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
  // Copy the FileList first: clearing the input empties the live list.
  fileInput.addEventListener('change', () => { startUploads([...fileInput.files]); fileInput.value = ''; });

  const tabButtons = ['personal', 'shared'].map((s) =>
    h('button', { type: 'button', 'data-scope': s, onclick: () => switchScope(s) },
      t(s === 'personal' ? 'files.mine' : 'files.shared')));

  const card = panel('FILES',
    h('div', { class: 'files-toolbar' },
      h('div', { class: 'seg files-tabs', role: 'group' }, tabButtons),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => fileInput.click() },
        t('files.upload'), h('kbd', null, 'U')),
      freeSpace),
    h('p', { class: 'muted drop-hint' }, t('files.dropHint')),
    queue,
    h('table', { class: 'file-table' },
      h('thead', null, h('tr', null,
        [t('files.name'), t('files.size'), t('files.date'), t('files.owner'), ''].map((x) => h('th', null, x)))),
      tbody),
    status,
    fileInput);
  view.append(card);

  // Drag & drop anywhere on the panel.
  card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('dropping'); });
  card.addEventListener('dragleave', (e) => { if (!card.contains(e.relatedTarget)) card.classList.remove('dropping'); });
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('dropping');
    startUploads([...e.dataTransfer.files]);
  });

  ctx.hotkeys([
    { code: 'KeyU', label: 'U', desc: t('files.keyUpload'), run: () => fileInput.click() },
    { code: 'KeyM', label: 'M', desc: t('files.mine'), run: () => switchScope('personal') },
    { code: 'KeyS', label: 'S', desc: t('files.shared'), run: () => switchScope('shared') },
  ]);

  const say = (text, cls = 'muted') => { status.className = cls; status.textContent = text ? '> ' + text : ''; };

  // ---------- list ----------
  async function load() {
    tabButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.scope === scope)));
    card.querySelector('.file-table').classList.toggle('show-owner', scope === 'shared');
    try {
      const files = await ctx.api(`/api/files?scope=${scope}`);
      tbody.replaceChildren(...(files.length
        ? files.map(fileRow)
        : [h('tr', null, h('td', { colspan: '5', class: 'muted' }, t('files.empty')))]));
    } catch (err) {
      say(err.message, 'err');
    }
    uploadConfig().then((c) => {
      freeSpace.textContent = c.freeSpace != null ? t('files.free', { size: fmtBytes(c.freeSpace) }) : '';
    }, () => {});
  }

  // Pictures and videos open in the viewer (← → through the pictures of this folder); other files and
  // Ctrl / middle click: a new tab as before.
  function openImage(e) {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    const links = [...tbody.querySelectorAll('a.file-img')];
    viewImages(links.map((l) => ({ url: l.getAttribute('href'), name: l.dataset.name })),
      links.indexOf(e.currentTarget));
  }

  function openVideo(e) {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    viewVideo({ url: e.currentTarget.getAttribute('href'), name: e.currentTarget.textContent });
  }

  function fileRow(f) {
    const url = `/api/files/${f.id}/content`;
    return h('tr', null,
      h('td', null,
        h('span', { class: 'muted' }, kindTag(f.kind), ' '),
        f.kind === 'image'
          ? h('a', { href: url, target: '_blank', rel: 'noopener', class: 'file-img', 'data-name': f.name, onclick: openImage }, f.name)
          : h('a', { href: url, target: '_blank', rel: 'noopener', onclick: f.kind === 'video' ? openVideo : null }, f.name)),
      h('td', null, fmtBytes(f.size)),
      h('td', null, fmtDateTime(f.createdUtc)),
      h('td', { class: 'owner' }, f.owner),
      h('td', null, h('div', { class: 'actions' },
        h('a', { class: 'btn btn-ghost', href: url + '?download=true', download: f.name }, t('files.download')),
        f.canDelete ? h('button', { class: 'btn btn-error', type: 'button', onclick: () => remove(f) }, t('files.delete')) : null)));
  }

  async function remove(f) {
    if (!confirm(t('files.confirmDelete', { name: f.name }))) return;
    try {
      await ctx.api(`/api/files/${f.id}`, { method: 'DELETE' });
      say(t('files.deleted', { name: f.name }), 'warn');
      await load();
    } catch (err) { say(err.message, 'err'); }
  }

  function switchScope(s) {
    if (s === scope) return;
    scope = s;
    say('');
    load();
  }

  // ---------- uploads ----------
  // Uploads run in transfers.js: they keep going when the user leaves this panel,
  // and show up here again (with progress) on return.
  async function startUploads(fileList) {
    const cfg = await uploadConfig().catch(() => null);
    for (const file of fileList) {
      if (cfg && file.size > cfg.maxFileSize) {
        // Too big: warn and skip, don't even start.
        const msg = t('upload.tooLarge', { name: file.name, max: fmtBytes(cfg.maxFileSize) });
        say(msg, 'warn');
        ctx.log('warn', msg);
        continue;
      }
      transfers.start(file, scope);
    }
  }

  const rows = new Map(); // transfer item -> { row, bar, pct }

  function uploadRow(item) {
    let r = rows.get(item);
    if (!r) {
      const bar = h('div', { class: 'progress-bar progress-bar-no-arrow' }, h('div', { class: 'progress-bar-filled' }));
      const pct = h('span', { class: 'muted' });
      const row = h('div', { class: 'upload-row' },
        h('span', { class: 'upload-name' }, item.file.name, ' ',
          h('span', { class: 'muted' }, `(${fmtBytes(item.file.size)}) → ${t(item.scope === 'shared' ? 'files.shared' : 'files.mine')}`)),
        pct,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => transfers.cancel(item), 'aria-label': t('upload.cancel') }, '×'),
        bar);
      r = { row, bar, pct };
      rows.set(item, r);
    }
    const p = `${Math.round(item.progress * 100)}%`;
    r.bar.firstChild.style.width = p;
    r.pct.textContent = p;
    return r.row;
  }

  function renderQueue() {
    const items = transfers.list().filter((x) => x.scope !== 'chat');
    for (const item of rows.keys()) if (!items.includes(item)) rows.delete(item);
    queue.replaceChildren(...items.map(uploadRow));
  }

  const off = transfers.subscribe((item) => {
    if (item.scope === 'chat') return;
    renderQueue();
    if (item.state === 'done' && item.scope === scope) load();
    if (item.state === 'error') say(`${item.file.name}: ${item.error}`, 'err');
  });

  renderQueue();
  await load();

  // Leaving the panel does NOT cancel uploads any more.
  return off;
}
