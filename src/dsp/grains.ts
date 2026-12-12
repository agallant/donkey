// Sample oscillator: plays a recorded sound as a stream of short overlapping grains.
// Position picks where in the sound the grains start, Scan moves that point along by itself,
// Spray scatters each grain's start, and the key sets the grains' pitch (the sound plays at its
// own pitch on middle C). Mirrored in plugin/dsp/src/grains.rs; golden tests keep the two equal.

/** Rate sounds are stored at in a patch. */
export const SAMPLE_RATE = 22050;
/** Longest sound a patch keeps, in seconds. */
export const MAX_SAMPLE_SECONDS = 4;
export const MAX_SAMPLE_LENGTH = SAMPLE_RATE * MAX_SAMPLE_SECONDS;
/** Shortest sound worth keeping (a few milliseconds). */
export const MIN_SAMPLE_LENGTH = 64;
/** Grains that can sound at once on one oscillator of one voice. */
export const MAX_GRAINS = 10;
/** The key that plays a sound at its own pitch. */
export const SAMPLE_ROOT = 60;
const ROOT_HZ = 440 * Math.pow(2, (SAMPLE_ROOT - 69) / 12);
/** How far Spray can move a grain's start, as a fraction of the sound (each way). */
const SPRAY_RANGE = 0.25;
const PREFIX = 's1:';

/** Packs a sound (already at SAMPLE_RATE, at most MAX_SAMPLE_LENGTH long) for a patch: 16-bit, base64. */
export function encodeSample(x: Float32Array): string {
  const n = Math.min(x.length, MAX_SAMPLE_LENGTH);
  const bytes = new Uint8Array(n * 2);
  const v = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, x[i] || 0)) * 32767), true);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return PREFIX + btoa(bin);
}

/** True when a patch's sound string holds a sample (rather than a custom table). */
export const isSample = (s: unknown): s is string => typeof s === 'string' && s.startsWith(PREFIX);

/** Unpacks a string from `encodeSample`, or returns null for anything that isn't one. */
export function decodeSample(s: unknown): Float32Array | null {
  if (!isSample(s)) return null;
  let bin: string;
  try {
    bin = atob(s.slice(PREFIX.length));
  } catch {
    return null;
  }
  const n = bin.length >> 1;
  if (bin.length & 1 || n < MIN_SAMPLE_LENGTH || n > MAX_SAMPLE_LENGTH) return null;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const u = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    out[i] = (u >= 0x8000 ? u - 0x10000 : u) / 32767;
  }
  return out;
}

/** Makes a sound at any rate into one for a patch: mono, at SAMPLE_RATE, trimmed of silence, peak 1. */
export function prepareSample(input: Float32Array, sr: number, maxSeconds = MAX_SAMPLE_SECONDS): Float32Array | null {
  // Skip near-silence at both ends, so the sound starts where Position 0 is.
  let peak = 0;
  for (let i = 0; i < input.length; i++) peak = Math.max(peak, Math.abs(input[i]));
  if (peak < 1e-4) return null;
  const floor = peak * 0.02;
  let a = 0;
  while (a < input.length && Math.abs(input[a]) < floor) a++;
  let b = input.length;
  while (b > a && Math.abs(input[b - 1]) < floor) b--;
  const step = sr / SAMPLE_RATE;
  const n = Math.min(Math.floor((b - a) / step), Math.round(maxSeconds * SAMPLE_RATE));
  if (n < MIN_SAMPLE_LENGTH) return null;
  const out = new Float32Array(n);
  // Averaging over each output step keeps a downsampled sound from aliasing badly.
  const span = Math.max(1, Math.floor(step));
  for (let i = 0; i < n; i++) {
    const c = a + i * step;
    let sum = 0;
    for (let k = 0; k < span; k++) {
      const x = c + k - (span - 1) / 2;
      const j = Math.max(a, Math.min(b - 2, Math.floor(x)));
      const t = Math.max(0, Math.min(1, x - j));
      sum += input[j] + (input[j + 1] - input[j]) * t;
    }
    out[i] = sum / span;
  }
  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(out[i]));
  if (max > 0) for (let i = 0; i < n; i++) out[i] /= max;
  // A short fade at each end keeps the loop point from clicking.
  const fade = Math.min(64, n >> 2);
  for (let i = 0; i < fade; i++) {
    out[i] *= i / fade;
    out[n - 1 - i] *= i / fade;
  }
  return out;
}

/** Settings for one block of grains, worked out by the voice from its parameters and modulation. */
export interface GrainBlock {
  /** Where grains start, 0..1 through the sound. */
  position: number;
  /** Grain length in seconds. */
  size: number;
  /** About how many grains overlap. */
  density: number;
  /** 0..1: how far each grain's start is scattered. */
  spray: number;
  /** How fast the start point moves by itself, in multiples of the sound's own speed (negative = back). */
  scan: number;
  /** Frequency the key plays, in Hz. */
  freq: number;
}

/** The grains of one oscillator in one voice. */
export class Grains {
  private readonly at = new Float64Array(MAX_GRAINS);
  private readonly inc = new Float64Array(MAX_GRAINS);
  private readonly age = new Float64Array(MAX_GRAINS);
  private readonly len = new Float64Array(MAX_GRAINS);
  private readonly on = new Uint8Array(MAX_GRAINS);
  /** Samples until the next grain starts. */
  private timer = 0;
  /** How far Scan has moved the start point, 0..1. */
  private scanned = 0;
  private seed = 1;
  /** The sound the grains are reading: a new one (shorter, say) silences them, as their places don't fit it. */
  private src: Float32Array | null = null;

  /** Silences every grain and starts again (a new note). `seed` makes each note's spray its own. */
  reset(seed: number): void {
    this.on.fill(0);
    this.timer = 0;
    this.scanned = 0;
    this.seed = seed >>> 0 || 1;
  }

  private random(): number {
    let s = this.seed;
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    this.seed = s;
    return s / 4294967296;
  }

  /** Adds `n` samples of grains (unscaled) to `out`. */
  render(out: Float32Array, n: number, data: Float32Array, sr: number, b: GrainBlock): void {
    const L = data.length;
    if (data !== this.src) {
      this.on.fill(0);
      this.src = data;
    }
    const rate = (b.freq / ROOT_HZ) * (SAMPLE_RATE / sr);
    const len = Math.max(16, Math.floor(b.size * sr));
    const interval = len / b.density;
    const scanStep = (b.scan * SAMPLE_RATE) / sr / L;
    const spray = b.spray * SPRAY_RANGE;
    for (let i = 0; i < n; i++) {
      this.timer -= 1;
      if (this.timer <= 0) {
        this.timer += interval;
        const r = this.random();
        let g = 0;
        while (g < MAX_GRAINS && this.on[g]) g++;
        if (g < MAX_GRAINS) {
          let start = b.position + this.scanned + (r * 2 - 1) * spray;
          start -= Math.floor(start);
          // Rounding can turn a tiny negative start into exactly 1: the same point as 0.
          if (start >= 1) start = 0;
          this.at[g] = start * L;
          // The step, less whole trips round the sound: high notes step round it many times.
          this.inc[g] = rate - L * Math.floor(rate / L);
          this.age[g] = 0;
          this.len[g] = len;
          this.on[g] = 1;
        }
      }
      let v = 0;
      for (let g = 0; g < MAX_GRAINS; g++) {
        if (!this.on[g]) continue;
        const x = this.age[g] / this.len[g];
        const w = 4 * x * (1 - x);
        const p = this.at[g];
        const j = Math.floor(p);
        const j1 = j + 1 >= L ? 0 : j + 1;
        const s0 = data[j];
        v += (s0 + (data[j1] - s0) * (p - j)) * w * w;
        // Both are in [0, L), so one wrap brings the sum back (and rounding can't take it below 0).
        let q = p + this.inc[g];
        if (q >= L) q -= L;
        if (q >= L || q < 0) q = 0;
        this.at[g] = q;
        this.age[g] += 1;
        if (this.age[g] >= this.len[g]) this.on[g] = 0;
      }
      out[i] += v;
      let sc = this.scanned + scanStep;
      sc -= Math.floor(sc);
      if (sc >= 1) sc = 0;
      this.scanned = sc;
    }
  }
}

/** Gain that keeps the level about the same whatever the density. */
export const grainGain = (density: number): number => 1.5 / Math.sqrt(density);
