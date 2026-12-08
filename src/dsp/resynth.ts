// Custom wavetables made from a recorded or loaded sound. The sound is read at 16 evenly spaced
// moments; at each, one cycle of it (found by pitch detection) becomes a frame, so the table's
// Position sweeps through the sound from start to end. Frames are kept as harmonic spectra,
// phase-aligned so morphing between them doesn't cancel, and packed into a short string that
// travels inside the patch.

import { fft } from './fft';
import { FRAMES, TABLE_SIZE } from './wavetables';

/** Harmonics kept per frame (the built-in tables keep up to 512; 256 keeps patches small). */
export const USER_HARMONICS = 256;
/** Values in one table's spectra: per frame, a cosine and a sine amplitude per harmonic. */
export const USER_VALUES = FRAMES * USER_HARMONICS * 2;
/** Longest stretch of a sound that is read, in seconds. */
export const MAX_SOURCE_SECONDS = 8;

const PREFIX = 'u1:';

/** The cycle length (in samples, fractional) at `at`, or 0 when the sound there has no clear pitch. */
export function detectPeriod(x: Float32Array, at: number, sr: number): number {
  const minLag = Math.max(2, Math.floor(sr / 2000));
  const maxLag = Math.min(Math.floor(sr / 30), Math.floor((x.length - at) / 2));
  const w = Math.min(2048, x.length - at - maxLag);
  if (maxLag <= minLag + 2 || w < 64) return 0;
  // YIN: the cumulative-mean-normalised difference function; the first dip under the threshold is the period.
  const d = new Float64Array(maxLag + 2);
  let running = 0;
  d[0] = 1;
  for (let tau = 1; tau <= maxLag + 1; tau++) {
    let s = 0;
    for (let i = 0; i < w; i++) {
      const diff = x[at + i] - x[at + i + tau];
      s += diff * diff;
    }
    running += s;
    d[tau] = running > 0 ? (s * tau) / running : 1;
  }
  let tau = -1;
  for (let t = minLag; t <= maxLag; t++) {
    if (d[t] < 0.15) {
      while (t + 1 <= maxLag && d[t + 1] < d[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) return 0;
  // A dip at the edge of the search counts only if it is a real minimum. Where the sound goes one
  // lag further, check that the curve rises again there; where it doesn't, a curve still falling
  // into the edge means the real dip lies beyond it. Either way, longer windows get a try.
  if (tau === maxLag) {
    const falling =
      at + w + maxLag < x.length ? d[maxLag + 1] < d[maxLag] : d[maxLag] < d[maxLag - 1];
    if (falling) return 0;
  }
  // Parabolic interpolation between neighbouring lags for a fractional period.
  const a = d[tau - 1];
  const b = d[tau];
  const c = d[tau + 1];
  const den = a - 2 * b + c;
  return tau + (den > 0 ? (0.5 * (a - c)) / den : 0);
}

/**
 * The cycle length around read point `at`: first from `at` onwards, as far as the sound allows;
 * then, where that is too little to go on (near the end), from ever longer windows that end
 * where the sound does, so the pitch found is still the one this part of the sound has.
 */
function periodNear(x: Float32Array, at: number, sr: number): number {
  const p = detectPeriod(x, at, sr);
  if (p > 0) return p;
  const longest = Math.min(x.length, 2 * Math.floor(sr / 30) + 2048);
  for (const span of [1024, 2048, 4096, longest]) {
    const len = Math.min(span, longest);
    const start = Math.max(0, Math.min(at, x.length - len));
    // A view that stops at the window's end, so detection looks no further.
    const q = detectPeriod(x.subarray(0, start + len), start, sr);
    if (q > 0) return q;
    if (len === longest) break;
  }
  return 0;
}

const read = (x: Float32Array, pos: number) => {
  const i = Math.floor(pos);
  if (i < 0 || i + 1 >= x.length) return i >= 0 && i < x.length ? x[i] : 0;
  const f = pos - i;
  return x[i] + (x[i + 1] - x[i]) * f;
};

/**
 * Turns a sound (mono samples at `sr`) into per-frame harmonic spectra, each frame scaled to a
 * peak coefficient of 1. Throws a readable Error for a sound that is silent or too short.
 */
export function analyse(input: Float32Array, sr: number): Float32Array {
  let peak = 0;
  for (let i = 0; i < input.length; i++) if (Number.isFinite(input[i])) peak = Math.max(peak, Math.abs(input[i]));
  if (peak < 1e-4) throw new Error('That sound is silent.');
  // Trim the quiet ends, and read at most MAX_SOURCE_SECONDS.
  const gate = peak * 0.05;
  let start = 0;
  while (start < input.length && !(Math.abs(input[start]) > gate)) start++;
  let end = input.length;
  while (end > start && !(Math.abs(input[end - 1]) > gate)) end--;
  end = Math.min(end, start + Math.round(MAX_SOURCE_SECONDS * sr));
  const x = new Float32Array(end - start);
  for (let i = 0; i < x.length; i++) x[i] = Number.isFinite(input[start + i]) ? input[start + i] / peak : 0;
  if (x.length < 256) throw new Error('That sound is too short.');

  const out = new Float32Array(USER_VALUES);
  const re = new Float64Array(TABLE_SIZE);
  const im = new Float64Array(TABLE_SIZE);
  const fade = TABLE_SIZE / 8;
  for (let f = 0; f < FRAMES; f++) {
    // Read points spread from the start to the end of the sound, short or long.
    const want = Math.floor((x.length * f) / (FRAMES - 1));
    let period = periodNear(x, want, sr);
    // No clear pitch (noise, a chord, a click): a stretch of the sound is the cycle. It is at most
    // a quarter of the sound, so the frames still move through a short one.
    if (!(period > 0)) period = Math.min(TABLE_SIZE, Math.floor(x.length / 4));
    // The whole cycle has to fit: the last frames read the sound's final cycle.
    const at = Math.max(0, Math.min(want, Math.floor(x.length - period)));
    // One cycle, resampled to TABLE_SIZE points. Its end is cross-faded with the stretch just
    // before its start, which leads into the start, so the loop point doesn't click.
    for (let i = 0; i < TABLE_SIZE; i++) {
      const pos = at + (i * period) / TABLE_SIZE;
      let y = read(x, pos);
      if (i >= TABLE_SIZE - fade && pos - period >= 0) {
        const w = (i - (TABLE_SIZE - fade)) / fade;
        y = y * (1 - w) + read(x, pos - period) * w;
      }
      re[i] = y;
      im[i] = 0;
    }
    fft(re, im);
    const base = f * USER_HARMONICS * 2;
    // a·cos(hθ) + b·sin(hθ) per harmonic.
    for (let h = 1; h <= USER_HARMONICS; h++) {
      out[base + (h - 1) * 2] = (2 * re[h]) / TABLE_SIZE;
      out[base + (h - 1) * 2 + 1] = (-2 * im[h]) / TABLE_SIZE;
    }
    alignAndScale(out, base, f > 0 ? base - USER_HARMONICS * 2 : -1);
  }
  return out;
}

/** Shifts a frame in time by `delta` radians of its fundamental. */
function shift(s: Float32Array, base: number, delta: number): void {
  // As a phasor C = b + i·a, a harmonic is Im(C·e^{ihθ}); shifting by δ multiplies C by e^{ihδ}.
  for (let h = 1; h <= USER_HARMONICS; h++) {
    const a = s[base + (h - 1) * 2];
    const b = s[base + (h - 1) * 2 + 1];
    const c = Math.cos(h * delta);
    const sn = Math.sin(h * delta);
    s[base + (h - 1) * 2 + 1] = b * c - a * sn;
    s[base + (h - 1) * 2] = b * sn + a * c;
  }
}

/** How well frame `base`, shifted by `delta`, lines up with frame `prev` (their correlation). */
function match(s: Float32Array, base: number, prev: number, delta: number): number {
  let sum = 0;
  for (let h = 1; h <= USER_HARMONICS; h++) {
    const a = s[base + (h - 1) * 2];
    const b = s[base + (h - 1) * 2 + 1];
    const pa = s[prev + (h - 1) * 2];
    const pb = s[prev + (h - 1) * 2 + 1];
    // Re(C·conj(P)·e^{ihδ}), with C = b + i·a and P = pb + i·pa.
    const zr = b * pb + a * pa;
    const zi = a * pb - b * pa;
    sum += zr * Math.cos(h * delta) - zi * Math.sin(h * delta);
  }
  return sum;
}

/**
 * Shifts a frame in time so neighbouring frames line up when the Position morphs between them,
 * then scales its largest coefficient to 1. A frame with a clear fundamental is shifted so that
 * starts as a plain sine; one without (a missing fundamental, noise) is shifted to match the
 * frame before it (`prev`, or -1 for none).
 */
function alignAndScale(s: Float32Array, base: number, prev: number): void {
  let biggest = 0;
  for (let h = 1; h <= USER_HARMONICS; h++) biggest = Math.max(biggest, Math.hypot(s[base + (h - 1) * 2], s[base + (h - 1) * 2 + 1]));
  if (biggest < 1e-9) return;
  const a1 = s[base];
  const b1 = s[base + 1];
  if (Math.hypot(a1, b1) > biggest * 0.01) shift(s, base, -Math.atan2(a1, b1));
  else if (prev >= 0) {
    // A coarse search over a whole cycle, then a finer one around the best.
    const coarse = 512;
    let best = 0;
    let bestScore = -Infinity;
    for (let k = 0; k < coarse; k++) {
      const d = (2 * Math.PI * k) / coarse;
      const m = match(s, base, prev, d);
      if (m > bestScore) [best, bestScore] = [d, m];
    }
    const step = (2 * Math.PI) / coarse;
    const centre = best;
    for (let k = -32; k <= 32; k++) {
      const d = centre + (step * k) / 32;
      const m = match(s, base, prev, d);
      if (m > bestScore) [best, bestScore] = [d, m];
    }
    shift(s, base, best);
  }
  // Scaled after the shift, which moves energy between each harmonic's cosine and sine parts.
  let max = 0;
  for (let i = 0; i < USER_HARMONICS * 2; i++) max = Math.max(max, Math.abs(s[base + i]));
  for (let i = 0; i < USER_HARMONICS * 2; i++) s[base + i] /= max;
}

/** Packs spectra (from `analyse`) into a patch-friendly string: 16-bit values, base64. */
export function encodeUserTable(spectra: Float32Array): string {
  const bytes = new Uint8Array(USER_VALUES * 2);
  const v = new DataView(bytes.buffer);
  for (let i = 0; i < USER_VALUES; i++) v.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, spectra[i] || 0)) * 32767), true);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return PREFIX + btoa(bin);
}

/** Unpacks a string from `encodeUserTable`, or returns null for anything that isn't one. */
export function decodeUserTable(s: unknown): Float32Array | null {
  if (typeof s !== 'string' || !s.startsWith(PREFIX)) return null;
  let bin: string;
  try {
    bin = atob(s.slice(PREFIX.length));
  } catch {
    return null;
  }
  if (bin.length !== USER_VALUES * 2) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const v = new DataView(bytes.buffer);
  const out = new Float32Array(USER_VALUES);
  for (let i = 0; i < USER_VALUES; i++) out[i] = v.getInt16(i * 2, true) / 32767;
  return out;
}
