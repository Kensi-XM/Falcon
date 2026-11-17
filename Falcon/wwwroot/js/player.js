// One audio player for the whole page (like transfers.js for uploads):
// - keeps playing while the user switches sections or chat rooms (panels come and go, it stays);
// - only one thing plays at a time: starting a track stops the previous one, a video that
//   starts pauses the audio and playing audio pauses videos;
// - the "now playing" bar (app.js) and every audio card in the chat draw from this state;
// - on phones the lock screen / headphone buttons control it (Media Session API).
//
//   player.play(src, { title, subtitle, seconds, section })  // same src again = pause/resume
//   const off = player.subscribe(() => ...);                  // redraw on any change

const SPEED_KEY = 'falcon.chat.voiceSpeed';
export const SPEEDS = [1, 1.5, 2];

const audio = new Audio();
audio.preload = 'none';

export const state = {
  src: null,        // what is loaded (null = nothing, the bar is hidden)
  meta: null,       // { title, subtitle, seconds (known length), section (menu id) }
  playing: false,
  error: false,
  speed: loadSpeed(),
};

const listeners = new Set();
let lastEmit = 0;

function emit(force = true) {
  const now = performance.now();
  if (!force && now - lastEmit < 250) return; // timeupdate comes ~4x a second; redraw at most that
  lastEmit = now;
  listeners.forEach((fn) => { try { fn(); } catch (err) { console.error(err); } });
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function loadSpeed() {
  try { return Number(localStorage.getItem(SPEED_KEY)) || 1; } catch { return 1; }
}

/** Current position and length in seconds (length: from the file, else the known one). */
export function position() {
  const known = state.meta?.seconds ?? 0;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : known;
  return { time: audio.currentTime || 0, duration };
}

let pendingSeek = null; // a click on the progress line of a track that wasn't loaded yet

/**
 * Plays src (or pauses/resumes it if it is the current one). startAt: fraction 0..1 to jump to
 * once the length is known (a click in the middle of a not yet playing track).
 */
export function play(src, meta = {}, startAt = null) {
  if (state.src === src && !state.error) {
    if (startAt !== null) { seekFraction(startAt); if (audio.paused) start(); } else toggle();
    return;
  }
  audio.pause();
  state.src = src;
  state.meta = meta;
  state.error = false;
  pendingSeek = startAt;
  audio.src = src; // also the "retry" after an error (a dropped Tor circuit)
  audio.playbackRate = state.speed;
  start();
  updateMediaSession();
  emit();
}

function start() {
  pauseVideos();
  audio.play().catch(() => { /* the "error" event or a browser autoplay rule - shown via state */ });
}

export function toggle() {
  if (!state.src) return;
  if (audio.paused) start(); else audio.pause();
}

export function pause() {
  audio.pause();
}

/** Jumps to a fraction (0..1) of the track. */
export function seekFraction(fraction) {
  const { duration } = position();
  if (!duration) return;
  audio.currentTime = Math.max(0, Math.min(1, fraction)) * duration;
  emit();
}

export function seekBy(seconds) {
  const { time, duration } = position();
  audio.currentTime = Math.max(0, duration ? Math.min(duration, time + seconds) : time + seconds);
  emit();
}

export function cycleSpeed() {
  state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
  try { localStorage.setItem(SPEED_KEY, String(state.speed)); } catch { /* storage blocked */ }
  audio.playbackRate = state.speed;
  emit();
}

/** Stops and hides the bar. src: only if that one is current (e.g. a discarded recording). */
export function close(src) {
  if (src && state.src !== src) return;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.src = null;
  state.meta = null;
  state.playing = false;
  state.error = false;
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  emit();
}

function pauseVideos() {
  document.querySelectorAll('video').forEach((v) => { if (!v.paused) v.pause(); });
}

// A video started somewhere on the page -> the audio makes way.
document.addEventListener('play', (e) => {
  if (e.target instanceof HTMLVideoElement && !audio.paused) audio.pause();
}, true);

audio.addEventListener('play', () => { audio.playbackRate = state.speed; state.playing = true; emit(); });
audio.addEventListener('pause', () => { state.playing = false; emit(); });
audio.addEventListener('timeupdate', () => emit(false));
audio.addEventListener('loadedmetadata', () => {
  if (pendingSeek !== null) { const f = pendingSeek; pendingSeek = null; seekFraction(f); }
  emit();
});
audio.addEventListener('ended', () => { audio.currentTime = 0; state.playing = false; emit(); });
audio.addEventListener('error', () => { if (state.src) { state.error = true; state.playing = false; emit(); } });

// Lock screen / notification shade / headphone buttons on phones.
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: state.meta?.title ?? '',
    artist: state.meta?.subtitle ?? '',
    album: 'Falcon',
    // The cover of a music file (from its tags) on the lock screen.
    artwork: state.meta?.cover ? [{ src: new URL(state.meta.cover, location.href).href }] : [],
  });
}

if ('mediaSession' in navigator) {
  const on = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* not supported */ } };
  on('play', () => toggle());
  on('pause', () => pause());
  on('stop', () => close());
  on('seekbackward', () => seekBy(-10));
  on('seekforward', () => seekBy(10));
  on('seekto', (d) => { if (Number.isFinite(d.seekTime)) { audio.currentTime = d.seekTime; emit(); } });
}
