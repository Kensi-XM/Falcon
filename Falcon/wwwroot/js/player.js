// One audio player for the whole page (like transfers.js for uploads):
// - keeps playing while the user switches sections or chat rooms (panels come and go, it stays);
// - only one thing plays at a time: starting a track stops the previous one, a video that
//   starts pauses the audio and playing audio pauses videos;
// - the "now playing" bar (app.js) and every audio card in the chat draw from this state;
// - on phones the lock screen / headphone buttons control it (Media Session API).
//
//   player.play(src, { title, subtitle, seconds, section, cover })  // same src again = pause/resume
//   player.setQueue([{ src, meta }, ...], index)  // a playlist: plays on to the next track
//   const off = player.subscribe(() => ...);       // redraw on any change

const VOLUME_KEY = 'falcon.player.volume';
const SHUFFLE_KEY = 'falcon.player.shuffle';
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

const audio = new Audio();
audio.preload = 'none';

export const state = {
  src: null,        // what is loaded (null = nothing, the bar is hidden)
  meta: null,       // { title, subtitle, seconds (known length), section (menu id), cover }
  playing: false,
  error: false,
  speed: 1,         // of this track only: the next one starts at 1x again
  queue: [],        // [{ src, meta }] - one item when a single track was started
  index: -1,        // position of the current track in the queue
  shuffle: loadFlag(SHUFFLE_KEY),
  volume: loadVolume(),
  muted: false,
};

function loadFlag(key) {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
}

function loadVolume() {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return localStorage.getItem(VOLUME_KEY) !== null && v >= 0 && v <= 1 ? v : 1;
  } catch { return 1; }
}

const applyVolume = () => { audio.volume = state.muted ? 0 : state.volume; };
applyVolume();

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
  state.queue = [{ src, meta }];
  state.index = 0;
  load(src, meta, startAt);
}

/** Plays a playlist from the given track; the next ones follow by themselves. */
export function setQueue(items, index = 0) {
  if (!items.length) return;
  const item = items[index];
  if (state.src === item.src && !state.error) { state.queue = items; state.index = index; toggle(); return; }
  state.queue = items;
  state.index = index;
  load(item.src, item.meta, null);
}

export const hasNext = () => state.queue.length > 1;

/** Next track (random with shuffle on); false at the end of the playlist. */
export function next() {
  const n = state.queue.length;
  if (n < 2) return false;
  let i;
  if (state.shuffle) {
    do { i = Math.floor(Math.random() * n); } while (i === state.index);
  } else if (state.index + 1 < n) {
    i = state.index + 1;
  } else {
    return false;
  }
  state.index = i;
  load(state.queue[i].src, state.queue[i].meta, null);
  return true;
}

/** Previous track - or back to the start of this one when it has played for a few seconds. */
export function prev() {
  if (audio.currentTime > 3 || state.queue.length < 2 || state.index === 0) {
    audio.currentTime = 0;
    emit();
    return;
  }
  state.index -= 1;
  load(state.queue[state.index].src, state.queue[state.index].meta, null);
}

export function toggleShuffle() {
  state.shuffle = !state.shuffle;
  try { localStorage.setItem(SHUFFLE_KEY, state.shuffle ? '1' : '0'); } catch { /* storage blocked */ }
  emit();
}

/** Volume 0..1 (remembered on this device). Setting it also unmutes. */
export function setVolume(volume) {
  state.volume = Math.max(0, Math.min(1, volume));
  state.muted = false;
  try { localStorage.setItem(VOLUME_KEY, String(state.volume)); } catch { /* storage blocked */ }
  applyVolume();
  emit();
}

export function toggleMute() {
  state.muted = !state.muted;
  applyVolume();
  emit();
}

function load(src, meta, startAt) {
  audio.pause();
  if (src !== state.src) { // the same one again = a retry after an error: keeps its speed
    state.speed = chosenSpeed.get(src) ?? 1;
    chosenSpeed.delete(src);
  }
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

// Speeds picked on cards that are not playing yet: src -> speed, used when they start.
const chosenSpeed = new Map();

/** Playback speed of a track: the playing one or any other card. */
export const speedOf = (src) => (src === state.src ? state.speed : chosenSpeed.get(src) ?? 1);

/** Sets the speed (one of SPEEDS) of one track; it is forgotten when the track ends or another starts. */
export function setSpeed(speed, src = state.src) {
  if (!SPEEDS.includes(speed)) return;
  if (src === state.src) {
    state.speed = speed;
    audio.playbackRate = speed;
  } else chosenSpeed.set(src, speed);
  emit();
}

/** Stops and hides the bar. src: only if that one is current (e.g. a discarded recording). */
export function close(src) {
  if (src && state.src !== src) return;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.speed = 1;
  state.src = null;
  state.meta = null;
  state.playing = false;
  state.error = false;
  state.queue = [];
  state.index = -1;
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  emit();
}

function pauseVideos() {
  document.querySelectorAll('video').forEach((v) => { if (!v.paused) v.pause(); });
}

// A video started somewhere on the page -> the audio and the other videos make way.
document.addEventListener('play', (e) => {
  if (!(e.target instanceof HTMLVideoElement)) return;
  if (!audio.paused) audio.pause();
  document.querySelectorAll('video').forEach((v) => { if (v !== e.target && !v.paused) v.pause(); });
}, true);

audio.addEventListener('play', () => { audio.playbackRate = state.speed; state.playing = true; emit(); });
audio.addEventListener('pause', () => { state.playing = false; emit(); });
audio.addEventListener('timeupdate', () => emit(false));
audio.addEventListener('loadedmetadata', () => {
  if (pendingSeek !== null) { const f = pendingSeek; pendingSeek = null; seekFraction(f); }
  emit();
});
// What plays after a single track / the last one of a playlist: fn() starts something and
// returns true, or returns false (stop). The chat uses it to go on to the next voice message.
let endHook = () => false;
export function onEnd(fn) { endHook = fn; }

// End of a track: a playlist goes on with the next one; a single track / the last one stops.
audio.addEventListener('ended', () => {
  if (next()) return;
  try { if (endHook()) return; } catch (err) { console.error(err); }
  audio.currentTime = 0;
  state.speed = 1;
  state.playing = false;
  emit();
});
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
  on('nexttrack', () => next());
  on('previoustrack', () => prev());
}
