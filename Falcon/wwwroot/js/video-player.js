// The one look for every video in Falcon (chat, MATRIX, FILES), drawn by us and not by the browser:
//   ┌───────────────────────────┐
//   │             ▶             │   a click on the picture = play / pause, double click = full screen
//   ├───────────────────────────┤
//   │ ━━━━━━━━━━───────────────  │
//   │ [▶] 0:07 / 0:42 [1×] [🔊] [⤢] │
//   └───────────────────────────┘
// In full screen the controls lie over the picture and hide while it plays.
// Only the first bytes are loaded before ▶ is pressed (saves traffic on Tor).
// Keys while it has the focus: Space / K play, ← → 5 seconds, F full screen, M mute.

import * as player from './player.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { fmtDuration } from './voice.js';
import { speedButton } from './speed-menu.js';

const HIDE_MS = 2500;       // full screen: the controls go this long after the last move
const DOUBLE_TAP_MS = 300;

/** Returns { el, video, onKey }. The volume is the one of the music player (remembered). */
export function videoCard(src) {
  const video = h('video', { src, playsinline: '', preload: 'metadata' });
  const big = h('button', { class: 'vc-big', type: 'button', 'aria-label': t('player.play'), onclick: () => toggle() }, '▶');
  const status = h('div', { class: 'vc-status', hidden: true });
  const stage = h('div', { class: 'vc-stage' }, video, big, status);

  const loaded = h('i', { class: 'vc-loaded' });
  const fill = h('i', { class: 'vc-fill' });
  const track = h('div', { class: 'vc-track', role: 'slider', 'aria-label': t('player.seek'), 'aria-valuemin': '0', 'aria-valuemax': '100' },
    h('div', { class: 'vc-line' }, loaded, fill));
  const play = h('button', { class: 'vp-play', type: 'button', 'aria-label': t('player.play'), onclick: () => toggle() });
  const time = h('span', { class: 'vp-time muted' });
  let speedNow = 1; // of this video only, until it ends
  const speed = speedButton(t, { get: () => speedNow, set: (v) => { speedNow = v; video.playbackRate = v; speed.update(); } });
  const mute = h('button', { class: 'vp-speed vc-mute', type: 'button', 'aria-label': t('player.mute'), onclick: () => { video.muted = !video.muted; } });
  const volume = h('input', { class: 'np-volume vc-volume', type: 'range', min: '0', max: '100', step: '1', 'aria-label': t('player.volume') });
  volume.addEventListener('input', () => setVolume(Number(volume.value) / 100));
  const full = h('button', { class: 'vp-speed vc-full', type: 'button', onclick: () => toggleFull() }, '⤢');
  const bar = h('div', { class: 'vc-bar' }, track,
    h('div', { class: 'vc-buttons' }, play, time, h('span', { class: 'vc-gap' }), speed.el, mute, volume, full));
  const el = h('div', { class: 'video-card', tabindex: '0', role: 'group', 'aria-label': t('video.title') }, stage, bar);

  const isFull = () => document.fullscreenElement === el;
  const length = () => (Number.isFinite(video.duration) ? video.duration : 0);

  // ---------- playing ----------
  let failed = false;
  function toggle() {
    if (failed) { retry(); return; }
    if (video.paused) video.play().catch(() => { /* shown by the "error" event */ }); else video.pause();
  }

  // A dropped Tor circuit: load again and go on from the same place.
  function retry() {
    const at = video.currentTime;
    failed = false;
    video.addEventListener('loadedmetadata', () => { if (at) video.currentTime = at; }, { once: true });
    video.src = src;
    video.playbackRate = speedNow;
    video.play().catch(() => { /* the "error" event */ });
    draw();
  }

  function setVolume(v) {
    player.setVolume(v);
    video.volume = player.state.volume;
    video.muted = false;
  }

  const seekBy = (seconds) => { if (length()) video.currentTime = Math.max(0, Math.min(length(), video.currentTime + seconds)); };

  // ---------- drawing ----------
  let drag = null; // the line is being dragged: where the finger / mouse is (0..1)
  function draw() {
    const total = length();
    const at = drag === null ? video.currentTime : drag * total;
    play.textContent = video.paused ? '▶' : '❚❚';
    big.hidden = !video.paused || failed;
    el.classList.toggle('playing', !video.paused);
    fill.style.width = total ? `${Math.min(100, (at / total) * 100)}%` : '0%';
    track.setAttribute('aria-valuenow', String(total ? Math.round((at / total) * 100) : 0));
    time.textContent = total ? `${fmtDuration(at)} / ${fmtDuration(Math.round(total))}` : fmtDuration(at);
    const level = video.muted ? 0 : video.volume;
    mute.textContent = level === 0 ? '🔇' : level < 0.5 ? '🔉' : '🔊';
    mute.title = t(video.muted ? 'player.unmute' : 'player.mute');
    volume.value = String(Math.round(level * 100));
    volume.style.setProperty('--fill', `${Math.round(level * 100)}%`);
    full.title = t(isFull() ? 'video.exitFull' : 'video.full');
    full.setAttribute('aria-label', full.title);
  }

  // How much is loaded from the place being played on.
  function drawLoaded() {
    const total = length();
    let end = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5) end = Math.max(end, video.buffered.end(i));
    }
    loaded.style.width = total ? `${Math.min(100, (end / total) * 100)}%` : '0%';
  }

  const say = (...content) => { status.replaceChildren(...content); status.hidden = !content.length; };
  video.addEventListener('waiting', () => say(t('chat.media.loading')));
  for (const type of ['playing', 'canplay', 'pause', 'seeked']) video.addEventListener(type, () => { if (!failed) say(); });
  video.addEventListener('error', () => {
    failed = true;
    say(h('button', { class: 'btn btn-ghost err', type: 'button', onclick: retry }, `✗ ${t('chat.media.retry')}`));
    draw();
  });
  for (const type of ['play', 'pause', 'ended', 'timeupdate', 'seeked', 'loadedmetadata', 'durationchange', 'volumechange']) video.addEventListener(type, draw);
  for (const type of ['progress', 'timeupdate', 'loadedmetadata']) video.addEventListener(type, drawLoaded);
  video.addEventListener('ended', () => { speedNow = video.playbackRate = 1; speed.update(); });
  video.addEventListener('play', () => wake());
  video.addEventListener('pause', () => wake());

  // ---------- the progress line: tap or drag; the video jumps once, on release ----------
  const fractionAt = (e) => {
    const r = track.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !length()) return;
    try { track.setPointerCapture(e.pointerId); } catch { /* moves still arrive while over the line */ }
    drag = fractionAt(e);
    draw();
  });
  track.addEventListener('pointermove', (e) => { if (drag !== null) { drag = fractionAt(e); draw(); } });
  const drop = () => {
    if (drag === null) return;
    video.currentTime = drag * length();
    drag = null;
    draw();
  };
  track.addEventListener('pointerup', drop);
  track.addEventListener('lostpointercapture', drop);
  track.addEventListener('pointercancel', () => { drag = null; draw(); });

  // ---------- the picture: click, tap, double tap ----------
  let pointer = 'mouse';
  let lastTap = 0;
  let wasIdle = false; // before this tap the controls were hidden
  stage.addEventListener('pointerdown', (e) => { pointer = e.pointerType; wasIdle = el.classList.contains('vc-idle'); });
  stage.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (pointer !== 'mouse') {
      const now = performance.now();
      const twice = now - lastTap < DOUBLE_TAP_MS;
      lastTap = twice ? 0 : now;
      if (twice) { toggleFull(); return; }
      // Full screen: the first tap only brings the controls back.
      if (isFull() && wasIdle) return;
    }
    toggle();
  });
  stage.addEventListener('dblclick', (e) => { if (pointer === 'mouse' && !e.target.closest('button')) toggleFull(); });

  // ---------- full screen ----------
  async function toggleFull() {
    if (isFull()) { document.exitFullscreen(); return; }
    if (!el.requestFullscreen) { video.webkitEnterFullscreen?.(); return; } // iPhone: only its own player
    try { await el.requestFullscreen({ navigationUI: 'hide' }); } catch { return; }
    // A wide video on a phone: turn it, even with rotation locked. A computer refuses - fine.
    if (video.videoWidth > video.videoHeight) screen.orientation?.lock?.('landscape').catch(() => {});
  }
  el.addEventListener('fullscreenchange', () => { draw(); wake(); });

  let idleTimer = 0;
  function wake() {
    clearTimeout(idleTimer);
    el.classList.remove('vc-idle');
    if (isFull() && !video.paused) {
      idleTimer = setTimeout(() => {
        if (drag !== null || el.querySelector('.speed-menu')) wake(); else el.classList.add('vc-idle');
      }, HIDE_MS);
    }
  }
  el.addEventListener('pointermove', wake);
  el.addEventListener('pointerdown', wake);

  // ---------- keyboard ----------
  /** True when the key was ours. */
  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target === volume || el.querySelector('.speed-menu')) return false;
    const onButton = e.target.closest?.('button, a');
    const action = {
      Space: onButton ? null : toggle,
      KeyK: toggle,
      ArrowLeft: () => seekBy(-5),
      ArrowRight: () => seekBy(5),
      KeyF: toggleFull,
      KeyM: () => { video.muted = !video.muted; },
    }[e.code];
    if (!action) return false;
    e.preventDefault(); // the page's own shortcuts leave it alone then (keyboard.js)
    action();
    wake();
    return true;
  }
  el.addEventListener('keydown', onKey);

  video.volume = player.state.volume;
  draw();
  return { el, video, onKey };
}

let current = null; // the window on screen

/** A video over the page (FILES), like the pictures (viewer.js): Esc, × or the phone's Back closes it. */
export function viewVideo({ url, name }) {
  if (current) return;
  const card = videoCard(url);
  const returnFocus = document.activeElement;
  const link = (label, title, props) => h('a', { class: 'btn btn-ghost iv-btn', title, 'aria-label': title, ...props }, label);
  const dialog = h('dialog', { class: 'img-viewer video-viewer', 'aria-label': t('video.title') },
    h('div', { class: 'iv-bar' },
      h('div', { class: 'iv-title', title: name }, name),
      h('div', { class: 'iv-tools' },
        link('⬇', t('viewer.download'), { href: `${url}?download=true`, download: name }),
        link('↗', t('viewer.newTab'), { href: url, target: '_blank', rel: 'noopener', onclick: () => card.video.pause() }),
        h('button', { class: 'btn btn-ghost iv-btn iv-close', type: 'button', title: t('viewer.close'), 'aria-label': t('viewer.close'), onclick: () => close() }, '×'))),
    card.el);

  // Keys belong to this window while it is open, not to the page under it.
  function onKey(e) {
    if (dialog.querySelector('.speed-menu')) return; // the menu closes itself (speed-menu.js)
    if (e.key === 'Escape') { e.preventDefault(); if (document.fullscreenElement) document.exitFullscreen(); else close(); }
    else card.onKey(e);
    e.stopImmediatePropagation();
  }
  const onPop = () => { if (!history.state?.falconViewer) close(true); };

  function close(fromHistory = false) {
    if (!current) return;
    current = null;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('popstate', onPop);
    card.video.pause();
    card.video.removeAttribute('src'); // stops the download too
    card.video.load();
    dialog.close();
    dialog.remove();
    if (!fromHistory && history.state?.falconViewer) history.back();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  current = dialog;
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('popstate', onPop);
  try { history.pushState({ ...(history.state ?? {}), falconViewer: true }, ''); } catch { /* no history: Back just leaves */ }
  document.body.append(dialog);
  dialog.showModal();
  card.el.focus({ preventScroll: true });
  card.video.play().catch(() => { /* the big ▶ stays */ });
}
