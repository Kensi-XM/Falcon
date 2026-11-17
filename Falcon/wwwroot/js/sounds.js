// Notification sounds, synthesized (no audio files: nothing to download, works in Tor Browser).
// Pure functions only - no page, no audio output: notify.js plays them.
//
// Every sound is a few notes. A note is a sum of partials (frequency ratio, loudness, how much
// faster it fades) with a soft attack and an exponential fade - the way struck things (bells,
// marimba bars, glass) sound - or a plucked string (Karplus-Strong). The mix then gets a gentle
// low-pass (no harsh edges) and a short echo (a little room), and is normalized.

export const SOUND_NAMES = ['pilip', 'marimba', 'bubble', 'glass', 'pluck', 'chime', 'none'];

const NOTE = { C5: 523.25, E5: 659.25, G5: 783.99, A5: 880, C6: 1046.5, D6: 1174.66, E6: 1318.51, G6: 1567.98, A6: 1760, C7: 2093 };

// partials: [ratio, amp, fade speed (1 = like the base tone)]
const SOFT = [[1, 1, 1], [2, 0.12, 1.6]];
const MARIMBA = [[1, 1, 1], [4, 0.22, 3.5], [9.9, 0.05, 6]];
const BELL = [[1, 1, 1], [2.76, 0.32, 1.8], [5.4, 0.12, 2.6], [8.93, 0.04, 3.5]];
const GLASS = [[1, 1, 1], [2.32, 0.45, 1.4], [4.25, 0.22, 2], [6.63, 0.1, 2.8]];

const RECIPES = {
  // "pi-lip pi-lip": two soft rising pairs, like a friendly pager
  pilip: [
    { f: NOTE.E6, at: 0, fade: 0.07, partials: SOFT, hold: 0.05 },
    { f: NOTE.A6, at: 0.085, fade: 0.08, partials: SOFT, hold: 0.05 },
    { f: NOTE.E6, at: 0.24, fade: 0.07, partials: SOFT, hold: 0.05, amp: 0.85 },
    { f: NOTE.A6, at: 0.325, fade: 0.1, partials: SOFT, hold: 0.05, amp: 0.85 },
  ],
  // two warm wooden notes, up a fourth
  marimba: [
    { f: NOTE.G5, at: 0, fade: 0.22, partials: MARIMBA },
    { f: NOTE.C6, at: 0.11, fade: 0.3, partials: MARIMBA },
  ],
  // two rising water bubbles
  bubble: [
    { f: 380, f2: 1150, at: 0, fade: 0.06, sweep: 0.08, partials: [[1, 1, 1]] },
    { f: 560, f2: 1600, at: 0.11, fade: 0.06, sweep: 0.07, partials: [[1, 1, 1]], amp: 0.7 },
  ],
  // one clear glass "ding" with a shimmer
  glass: [{ f: NOTE.G6, at: 0, fade: 0.5, partials: GLASS }],
  // a plucked string, two notes
  pluck: [
    { f: NOTE.E5, at: 0, pluck: true, dur: 0.5 },
    { f: NOTE.A5, at: 0.12, pluck: true, dur: 0.6 },
  ],
  // two bells (for @mentions: stands out from the usual sound)
  chime: [
    { f: NOTE.C6, at: 0, fade: 0.45, partials: BELL },
    { f: NOTE.G6, at: 0.16, fade: 0.55, partials: BELL, amp: 0.8 },
  ],
};

/** Mono samples (-1..1) of a sound at this sample rate; empty for 'none' / unknown. */
export function synth(name, rate) {
  const notes = RECIPES[name];
  if (!notes) return new Float32Array(0);
  const end = Math.max(...notes.map((n) => n.at + (n.dur ?? (n.hold ?? 0) + n.fade * 6)));
  const echo = [[0.11, 0.22], [0.23, 0.09]]; // [delay s, loudness]
  const length = Math.ceil((end + echo[1][0] + 0.05) * rate);
  const dry = new Float32Array(length);

  for (const n of notes) (n.pluck ? pluck : strike)(dry, rate, n);

  // Soft low-pass (one pole, ~5 kHz): takes the edge off.
  const k = 1 - Math.exp((-2 * Math.PI * 5000) / rate);
  for (let i = 1; i < length; i++) dry[i] = dry[i - 1] + k * (dry[i] - dry[i - 1]);

  // A short echo: a little room around the sound.
  const out = Float32Array.from(dry);
  for (const [delay, gain] of echo) {
    const d = Math.round(delay * rate);
    for (let i = d; i < length; i++) out[i] += dry[i - d] * gain;
  }

  const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  const tail = Math.round(0.03 * rate);
  for (let i = 0; i < length; i++) {
    const fadeOut = Math.min(1, (length - i) / tail);
    out[i] = (out[i] / peak) * 0.8 * fadeOut;
  }
  return out;
}

/** A struck note: partials with a soft attack and an exponential fade (hold = flat part first). */
function strike(data, rate, n) {
  const start = Math.round(n.at * rate);
  const hold = n.hold ?? 0;
  const count = Math.min(data.length - start, Math.round((hold + n.fade * 6) * rate));
  const phases = n.partials.map(() => 0);
  for (let i = 0; i < count; i++) {
    const x = i / rate;
    const f = n.f2 ? n.f * Math.pow(n.f2 / n.f, Math.min(1, x / n.sweep)) : n.f;
    const attack = 1 - Math.exp(-x / 0.003);
    const after = Math.max(0, x - hold);
    let v = 0;
    n.partials.forEach(([ratio, amp, speed], p) => {
      phases[p] += (2 * Math.PI * f * ratio) / rate;
      v += Math.sin(phases[p]) * amp * Math.exp((-after * speed) / n.fade);
    });
    data[start + i] += v * attack * (n.amp ?? 1);
  }
}

/** A plucked string (Karplus-Strong): a burst of noise going round a short, damped loop. */
function pluck(data, rate, n) {
  const start = Math.round(n.at * rate);
  const period = Math.max(2, Math.round(rate / n.f));
  // A fixed pseudo-random burst, so the sound is the same every time.
  let seed = 12345;
  const loop = Float32Array.from({ length: period }, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff) * 2 - 1;
  });
  const count = Math.min(data.length - start, Math.round(n.dur * rate));
  for (let i = 0; i < count; i++) {
    const j = i % period;
    const next = loop[(j + 1) % period];
    const v = loop[j];
    loop[j] = 0.996 * 0.5 * (v + next); // averaging = the string losing its brightness
    data[start + i] += v * 0.6 * (n.amp ?? 1);
  }
}

/** The samples as a 16-bit mono WAV file. */
export function wav(samples, rate) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((v, i) => view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true));
  return view.buffer;
}
