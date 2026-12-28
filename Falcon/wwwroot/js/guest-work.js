// The small task before a browser's first message in the guest chat (Modules/Guest/GuestWork.cs):
// the first number for which SHA-256("seed:number") starts with `bits` zero bits. Written out here
// because crypto.subtle is far too slow for many tiny hashes and is missing on plain http pages.

// SHA-256 constants: the fractional parts of the square / cube roots of the first primes.
const primes = [];
for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
const fraction = (x) => ((x - Math.floor(x)) * 2 ** 32) | 0;
const START = primes.slice(0, 8).map((p) => fraction(Math.sqrt(p)));
const K = Int32Array.from(primes, (p) => fraction(Math.cbrt(p)));
const w = new Int32Array(64);

/** The first 32 bits of SHA-256 of a short ASCII text (up to 55 characters = one block). */
function firstWord(text) {
  w.fill(0, 0, 16);
  for (let i = 0; i < text.length; i++) w[i >> 2] |= text.charCodeAt(i) << (24 - (i % 4) * 8);
  w[text.length >> 2] |= 0x80 << (24 - (text.length % 4) * 8);
  w[15] = text.length * 8;
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15];
    const b = w[i - 2];
    w[i] = w[i - 16] + w[i - 7] +
      ((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ (a >>> 3)) +
      ((b >>> 17 | b << 15) ^ (b >>> 19 | b << 13) ^ (b >>> 10));
  }
  let [a, b, c, d, e, f, g, hh] = START;
  for (let i = 0; i < 64; i++) {
    const t1 = (hh + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
    const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    hh = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  return (a + START[0]) >>> 0;
}

export async function solve(seed, bits) {
  const limit = 2 ** (32 - bits);
  let pause = performance.now() + 30;
  for (let n = 0; ; n++) {
    if (firstWord(`${seed}:${n}`) < limit) return n;
    if (n % 256 === 0 && performance.now() > pause) { // let the page breathe
      await new Promise((r) => setTimeout(r));
      pause = performance.now() + 30;
    }
  }
}
