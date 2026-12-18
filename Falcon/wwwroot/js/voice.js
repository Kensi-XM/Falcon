// Voice messages: recording from the microphone with the browser's own MediaRecorder (no library).
// Opus at 32 kbit/s by default: a minute of speech is ~240 KB - fine even over Tor.
//
//   if (voiceSupport() === 'ok') {
//     const rec = await startRecording((ms, level) => ...);   // asks for the microphone
//     const { file, ms } = await rec.stop();                    // or rec.cancel()
//   }
//
// The file name carries the length ("voice-20261116-210512-42s.weba"): recordings from Chrome have
// no duration in their header, and the player needs it before anything is downloaded.

export const MAX_MS = 10 * 60 * 1000; // a recording stops by itself after 10 minutes

// Voice settings of this device (chat settings -> VOICE):
//   record   - kbit/s of recordings made here (0 = the browser's default quality);
//   compress - kbit/s the server re-encodes recordings from other apps to (0 = keep as they are);
//   next     - after a voice message ends: play the next one from others / from anyone / stop.
export const RECORD_KBPS = [16, 24, 32, 48, 0];
export const COMPRESS_KBPS = [16, 24, 32, 48, 0];
export const NEXT_MODES = ['others', 'all', 'off'];
const PREFS_KEY = 'falcon.chat.voice';
const DEFAULTS = { record: 32, compress: 24, next: 'others' };

export function voicePrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') ?? {}; } catch { /* storage blocked / bad JSON */ }
  return {
    record: RECORD_KBPS.includes(saved.record) ? saved.record : DEFAULTS.record,
    compress: COMPRESS_KBPS.includes(saved.compress) ? saved.compress : DEFAULTS.compress,
    next: NEXT_MODES.includes(saved.next) ? saved.next : DEFAULTS.next,
  };
}

export function setVoicePref(key, value) {
  const prefs = { ...voicePrefs(), [key]: value };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage blocked */ }
}

// Preferred formats: Chrome/Edge -> WebM, Firefox -> Ogg, Safari -> MP4. The extensions are the
// ones the server maps to audio/* (FileStorage.ContentTypes).
const FORMATS = [
  ['audio/webm;codecs=opus', 'weba'],
  ['audio/ogg;codecs=opus', 'oga'],
  ['audio/mp4', 'm4a'],
  ['audio/webm', 'weba'],
];

/**
 * 'ok' | 'insecure' (plain http: browsers give the microphone only to https / .onion) |
 * 'unsupported' (no MediaRecorder, or the browser - e.g. Tor Browser - switched it off).
 */
export function voiceSupport() {
  if (!window.isSecureContext) return 'insecure';
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return 'unsupported';
  return 'ok';
}

/** "voice-20261116-210512-42s.weba" -> 42 (seconds), or null for other files. */
export function voiceSeconds(name) {
  const m = /^voice-.*-(\d+)s\.\w+$/.exec(name);
  return m ? Number(m[1]) : null;
}

export const isVoice = (name) => /^voice-/.test(name);

/** "0:07", "12:34". */
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// Recordings from another app (the phone's recorder, used when the browser itself can't record):
// extension -> one the server serves as audio/* (".mp4"/".webm" alone would count as video).
// Others (.amr, .3gp) can't be played by browsers - they are sent as ordinary files.
const PLAYABLE = { m4a: 'm4a', mp4: 'm4a', aac: 'aac', mp3: 'mp3', ogg: 'oga', oga: 'oga', opus: 'opus', wav: 'wav', webm: 'weba', weba: 'weba', flac: 'flac' };

/**
 * Turns an audio file recorded elsewhere into a voice message ("voice-...-42s.m4a") when the
 * browser can play it and tell its length; otherwise returns the file unchanged.
 */
export async function voiceFileFrom(file) {
  const ext = PLAYABLE[(file.name.split('.').pop() ?? '').toLowerCase()];
  if (!ext) return file;
  const seconds = await new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; URL.revokeObjectURL(url); resolve(value); } };
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', () => done(Number.isFinite(audio.duration) ? audio.duration : null));
    audio.addEventListener('error', () => done(null));
    setTimeout(() => done(null), 4000);
    audio.src = url;
  });
  if (seconds === null) return file;
  return new File([file], `voice-${stampNow()}-${Math.max(1, Math.round(seconds))}s.${ext}`, { type: file.type });
}

/**
 * Starts recording. onTick(ms, level 0..1) is called ~10 times a second; after MAX_MS it is
 * called with ms >= MAX_MS once more and the caller should stop.
 * Throws when the microphone is refused or missing (err.name: NotAllowedError, NotFoundError).
 */
export async function startRecording(onTick, { kbps = 32, prefer = null } = {}) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  // prefer: a container to try first (MATRIX asks for Ogg - what other Matrix apps record and play).
  const order = prefer ? [...FORMATS].sort((a, b) => (b[0].startsWith(prefer) ? 1 : 0) - (a[0].startsWith(prefer) ? 1 : 0)) : FORMATS;
  const [mime, ext] = order.find(([m]) => MediaRecorder.isTypeSupported(m)) ?? ['', 'weba'];
  let recorder;
  try {
    // kbps 0 = the browser's own default (usually 64-128 kbit/s: better sound, bigger files).
    recorder = new MediaRecorder(stream, { ...(mime && { mimeType: mime }), ...(kbps > 0 && { audioBitsPerSecond: kbps * 1000 }) });
  } catch (err) {
    stream.getTracks().forEach((track) => track.stop());
    throw err;
  }

  const chunks = [];
  recorder.addEventListener('dataavailable', (e) => { if (e.data.size) chunks.push(e.data); });
  const finished = new Promise((resolve) => recorder.addEventListener('stop', resolve, { once: true }));

  // Loudness for the little level meter (optional: works without it).
  let audio = null;
  let analyser = null;
  let samples = null;
  try {
    audio = new AudioContext();
    analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    audio.createMediaStreamSource(stream).connect(analyser);
    samples = new Uint8Array(analyser.fftSize);
  } catch { /* no meter */ }

  const started = performance.now();
  const timer = setInterval(() => {
    let level = 0;
    if (analyser) {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += ((v - 128) / 128) ** 2;
      level = Math.min(1, Math.sqrt(sum / samples.length) * 4);
    }
    onTick(performance.now() - started, level);
  }, 100);

  recorder.start(1000); // a chunk every second: little is lost if the tab dies

  const release = () => {
    clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop()); // the browser's "mic in use" mark goes away
    audio?.close().catch(() => {});
  };

  return {
    /** Stops and returns { file, ms, url } (url: for listening before sending; revoke it after). */
    async stop() {
      const ms = performance.now() - started;
      if (recorder.state !== 'inactive') recorder.stop();
      await finished;
      release();
      const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
      const seconds = Math.max(1, Math.round(ms / 1000));
      const file = new File([blob], `voice-${stampNow()}-${seconds}s.${ext}`, { type: blob.type });
      return { file, ms, url: URL.createObjectURL(blob) };
    },
    /** Throws the recording away. */
    cancel() {
      if (recorder.state !== 'inactive') recorder.stop();
      chunks.length = 0;
      release();
    },
  };
}
