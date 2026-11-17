// MUSIC: every music file sent to the chat rooms one is in, as one playlist (like the old VK).
// Search, play all, shuffle. A click plays that track and the following ones go on by themselves
// (player.js queue) - also in other sections, with the "now playing" bar on top.
// Voice messages are not music. New music sent to the chat (or deleted) updates the list.
// Keyboard: ↑/↓ move between tracks, Enter plays, / focuses the search.
import { h, panel, fmtTime, fmtBytes } from '../dom.js';
import { fmtDuration } from '../voice.js';
import * as player from '../player.js';
import * as chat from '../chat-session.js';

const MEDIA_KEY = 'falcon.chat.autoMedia'; // the chat's photo/video autoload switch - covers follow it

function loadAutoMedia() {
  try {
    const saved = localStorage.getItem(MEDIA_KEY);
    if (saved !== null) return saved === '1';
  } catch { /* storage blocked */ }
  return !location.hostname.endsWith('.onion');
}

export async function mount(view, ctx) {
  const { t } = ctx;
  const autoMedia = loadAutoMedia();
  let tracks = [];      // from /api/chat/music
  let query = '';

  const list = h('div', { class: 'music-list', role: 'list' });
  const count = h('span', { class: 'muted music-count' });
  const search = h('input', { type: 'search', class: 'music-search', placeholder: t('music.search'),
    'aria-label': t('music.search'), autocomplete: 'off', writingsuggestions: 'false' });
  const shuffleBtn = h('button', { class: 'msg-act', type: 'button', onclick: () => { player.toggleShuffle(); renderMarks(); } });
  const playAllBtn = h('button', { class: 'msg-act', type: 'button', onclick: () => playTrack(0, true) }, `▶ ${t('music.playAll')}`);
  const note = h('p', { class: 'chat-note muted', 'aria-live': 'polite' });
  search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); render(); });

  const card = panel('MUSIC', h('div', { class: 'music-tools' }, search, playAllBtn, shuffleBtn, count), list, note);
  card.classList.add('music-panel');
  view.append(card);

  const trackName = (f) => (f.audio?.title ? [f.audio.artist, f.audio.title].filter(Boolean).join(' — ') : f.name);
  const visible = () => (query
    ? tracks.filter((x) => `${trackName(x.file)} ${x.file.audio?.album ?? ''} ${x.user}`.toLowerCase().includes(query))
    : tracks);
  const srcOf = (x) => `/api/chat/files/${x.file.id}/content`;
  const queueOf = (items) => items.map((x) => ({
    src: srcOf(x),
    meta: {
      title: trackName(x.file),
      subtitle: x.file.audio?.album ?? x.user,
      seconds: x.file.audio?.seconds ?? null,
      cover: x.file.audio?.cover ? `/api/chat/files/${x.file.id}/cover` : null,
      section: 'music',
    },
  }));

  function playTrack(index, fromStart = false) {
    const items = queueOf(visible());
    if (!items.length) return;
    const start = fromStart && player.state.shuffle ? Math.floor(Math.random() * items.length) : index;
    player.setQueue(items, start);
  }

  async function load() {
    try {
      tracks = await ctx.api('/api/chat/music');
      note.textContent = '';
    } catch (err) {
      note.className = 'chat-note err';
      note.textContent = `> ${err.message}`;
      tracks = [];
    }
    render();
  }

  function render() {
    const items = visible();
    count.textContent = t('music.count', { n: items.length });
    playAllBtn.disabled = items.length === 0;
    if (!items.length) {
      list.replaceChildren(h('p', { class: 'muted music-empty' }, t(tracks.length ? 'music.notFound' : 'music.empty')));
      renderMarks();
      return;
    }
    list.replaceChildren(...items.map((x, i) => {
      const f = x.file;
      const art = h('span', { class: 'music-art small', 'aria-hidden': 'true' }, '♪');
      if (f.audio?.cover && autoMedia) {
        const img = h('img', { src: `/api/chat/files/${f.id}/cover`, alt: '', loading: 'lazy' });
        img.addEventListener('error', () => img.remove());
        art.append(img);
      }
      const sub = [f.audio?.album, x.user, fmtTime(x.time)].filter(Boolean).join(' · ');
      return h('button', { class: 'music-row', type: 'button', role: 'listitem', 'data-src': srcOf(x), onclick: () => playTrack(i) },
        art,
        h('span', { class: 'music-row-body' },
          h('span', { class: 'music-row-title' }, trackName(f)),
          h('span', { class: 'muted music-row-sub' }, sub)),
        h('span', { class: 'muted music-row-time' }, f.audio?.seconds ? fmtDuration(Math.round(f.audio.seconds)) : fmtBytes(f.size)));
    }));
    renderMarks();
  }

  // The playing track is highlighted (and the shuffle switch shows its state).
  function renderMarks() {
    shuffleBtn.textContent = `⤮ ${t('music.shuffle')}`;
    shuffleBtn.classList.toggle('on', player.state.shuffle);
    shuffleBtn.setAttribute('aria-pressed', String(player.state.shuffle));
    for (const row of list.querySelectorAll('.music-row')) {
      const current = row.dataset.src === player.state.src;
      row.classList.toggle('current', current);
      row.classList.toggle('playing', current && player.state.playing);
    }
  }
  const offPlayer = player.subscribe(renderMarks);

  // New music sent / deleted in the chat: reload the list (at most once a second).
  let reload = null;
  const reloadSoon = () => {
    if (reload) return;
    reload = setTimeout(() => { reload = null; load(); }, 1000);
  };
  const offChat = chat.subscribe((event) => {
    if (event?.type === 'message' && event.message.attachments?.some((a) => a.kind === 'audio')) reloadSoon();
    else if (event?.type === 'deleted' || event?.type === 'roomGone' || event?.type === 'roomJoined') reloadSoon();
  });

  ctx.hotkeys([
    { code: 'ArrowUp', label: '↑ ↓', desc: t('music.keyMove'), run: () => move(-1) },
    { code: 'ArrowDown', label: '', desc: '', run: () => move(1) },
    { code: 'KeyS', label: 'S', desc: t('music.shuffle'), run: () => { player.toggleShuffle(); renderMarks(); } },
  ]);

  function move(step) {
    const rows = [...list.querySelectorAll('.music-row')];
    const i = rows.indexOf(document.activeElement);
    rows[i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + step))]?.focus();
  }

  await load();

  return () => {
    offPlayer();
    offChat();
    clearTimeout(reload);
  };
}
