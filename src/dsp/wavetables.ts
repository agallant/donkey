// Wavetables: each is 16 single-cycle frames the oscillator morphs through with its Position
// knob. Every frame is stored at several band-limited "mip" levels (fewer harmonics each), and
// the oscillator reads the level whose top harmonic stays under Nyquist for the note it plays,
// which keeps high notes free of aliasing.

import { fft } from './fft';
import { CLASSIC_INDEX, HARMONICS, TABLE_NAMES, pi } from './params';

export const TABLE_SIZE = 2048;
/** Samples per stored frame: one extra guard sample (a copy of sample 0) for interpolation. */
export const FRAME_STRIDE = TABLE_SIZE + 1;
export const FRAMES = 16;
export const LEVELS = 10;
/** Highest harmonic kept at a mip level. */
export const levelHarmonics = (level: number): number => 512 >> level;
export const TABLE_LENGTH = LEVELS * FRAMES * FRAME_STRIDE;

const HALF = TABLE_SIZE / 2;

/** Fills cosine / sine amplitudes per harmonic (index = harmonic number, 0 = DC) for morph position t (0..1). */
type SpectrumFn = (t: number, cos: Float64Array, sin: Float64Array) => void;
/** Returns the waveform's value at phase (0..1) for morph position t (0..1). */
type WaveFn = (t: number, phase: number) => number;

interface TableDef {
  spectrum?: SpectrumFn;
  wave?: WaveFn;
}

const TWO_PI = Math.PI * 2;
const sawAmp = (h: number) => ((h & 1 ? 1 : -1) * 2) / (Math.PI * h);

function classicShape(shape: number, h: number, cos: Float64Array, sin: Float64Array, w: number) {
  // shape: 0 sine, 1 triangle, 2 saw, 3 square, 4 narrow pulse
  switch (shape) {
    case 0:
      if (h === 1) sin[h] += w;
      break;
    case 1:
      if (h & 1) sin[h] += (w * 8 * (((h - 1) / 2) & 1 ? -1 : 1)) / (Math.PI * Math.PI * h * h);
      break;
    case 2:
      sin[h] += w * sawAmp(h);
      break;
    case 3:
      if (h & 1) sin[h] += (w * 4) / (Math.PI * h);
      break;
    default:
      cos[h] += (w * 2 * Math.sin(Math.PI * h * 0.1)) / (Math.PI * h) * 1.6;
  }
}

/** Formant frequencies (Hz) for the vowels A, E, I, O, U. */
const VOWELS = [
  [800, 1150, 2900],
  [400, 1700, 2600],
  [300, 2300, 3000],
  [450, 800, 2830],
  [325, 700, 2530],
];

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gritSets = (() => {
  const sets: { a: Float64Array; p: Float64Array }[] = [];
  const rnd = seeded(1234);
  for (let k = 0; k < 4; k++) {
    const a = new Float64Array(HALF);
    const p = new Float64Array(HALF);
    for (let h = 1; h < HALF; h++) {
      a[h] = (rnd() * rnd()) / Math.pow(h, 0.75);
      p[h] = rnd() * TWO_PI;
    }
    sets.push({ a, p });
  }
  return sets;
})();

const DEFS: Record<(typeof TABLE_NAMES)[number], TableDef> = {
  Analog: {
    spectrum(t, cos, sin) {
      const x = t * 4;
      const i = Math.min(3, Math.floor(x));
      const f = x - i;
      for (let h = 1; h < HALF; h++) {
        classicShape(i, h, cos, sin, 1 - f);
        classicShape(i + 1, h, cos, sin, f);
      }
    },
  },
  'Pulse Width': {
    spectrum(t, cos) {
      const d = 0.5 - t * 0.48;
      for (let h = 1; h < HALF; h++) cos[h] = (2 * Math.sin(Math.PI * h * d)) / (Math.PI * h);
    },
  },
  'Harmonic Sweep': {
    spectrum(t, _cos, sin) {
      // Starts as a dark, mellow saw (not a sine) and opens up to the full saw.
      const hc = 4 * Math.pow(2, t * 5);
      for (let h = 1; h < HALF; h++) sin[h] = sawAmp(h) / (1 + Math.pow(h / hc, 4));
    },
  },
  Formant: {
    spectrum(t, _cos, sin) {
      const x = t * (VOWELS.length - 1);
      const i = Math.min(VOWELS.length - 2, Math.floor(x));
      const f = x - i;
      const fm = VOWELS[i].map((v, k) => v + (VOWELS[i + 1][k] - v) * f);
      const f0 = 110;
      for (let h = 1; h < HALF; h++) {
        const hz = h * f0;
        let a = 0;
        for (let k = 0; k < 3; k++) {
          const bw = 70 + 40 * k;
          const d = (hz - fm[k]) / bw;
          a += (k === 0 ? 1 : k === 1 ? 0.6 : 0.3) / (1 + d * d);
        }
        sin[h] = (a / Math.sqrt(h)) * (h & 1 ? 1 : -1);
      }
    },
  },
  Organ: {
    spectrum(t, _cos, sin) {
      // Drawbar registrations over harmonics 1, 2, 3, 4, 5, 6, 8.
      const regs = [
        [8, 8, 8, 0, 0, 0, 0],
        [8, 0, 8, 0, 0, 0, 0],
        [8, 8, 8, 8, 0, 0, 0],
        [8, 6, 8, 6, 4, 4, 4],
        [6, 8, 8, 8, 8, 8, 8],
      ];
      const harms = [1, 2, 3, 4, 5, 6, 8];
      const x = t * (regs.length - 1);
      const i = Math.min(regs.length - 2, Math.floor(x));
      const f = x - i;
      harms.forEach((h, k) => {
        const level = regs[i][k] + (regs[i + 1][k] - regs[i][k]) * f;
        sin[h] += level > 0 ? Math.pow(10, ((level - 8) * 3) / 20) : 0;
      });
    },
  },
  'Sync Sweep': {
    wave(t, ph) {
      const r = 1 + t * 7;
      const x = (ph * r) % 1;
      return (1 - 2 * x) * (1 - ph * 0.15);
    },
  },
  Fold: {
    wave(t, ph) {
      // Starts already folding (a plain sine is what the Basic type is for).
      const g = 1.6 + t * 5;
      return Math.sin((Math.PI / 2) * g * Math.sin(TWO_PI * ph));
    },
  },
  'Phase Dist': {
    wave(t, ph) {
      const r = 1 + t * 14;
      return (1 - ph) * Math.cos(TWO_PI * r * ph) - (1 - ph) * 0.5;
    },
  },
  'Odd / Even': {
    spectrum(t, _cos, sin) {
      for (let h = 1; h < HALF; h++) {
        const odd = h & 1 ? 1 : 0;
        const even = h === 1 || !(h & 1) ? 1 : 0;
        const w = t < 0.5 ? odd + (1 - odd) * t * 2 : (h & 1) && h !== 1 ? 2 - t * 2 : even;
        sin[h] = (w * 2) / (Math.PI * h);
      }
    },
  },
  Partials: {
    spectrum(t, _cos, sin) {
      const c = 2.5 + t * 21;
      sin[1] = 0.6;
      for (let h = 1; h < 64; h++) {
        const d = (h - c) / 0.7;
        sin[h] += Math.exp(-d * d);
      }
    },
  },
  Digital: {
    // A staircase saw that gets coarser in both time (fewer steps) and level (fewer bits).
    wave(t, ph) {
      const steps = Math.max(2, Math.round(Math.pow(2, 4.6 - t * 3.6)));
      const q = Math.floor(ph * steps) / steps;
      const v = 1 - 2 * (q + 0.5 / steps);
      const levels = 3 + Math.round((1 - t) * 13);
      return Math.round(v * levels) / levels;
    },
  },
  'Comb Saw': {
    spectrum(t, _cos, sin) {
      // Peaks at every period-th harmonic (dense → sparse) over a floor of the other partials.
      const period = 2 + t * 10;
      for (let h = 1; h < HALF; h++) {
        const peak = Math.pow(0.5 + 0.5 * Math.cos((TWO_PI * h) / period), 2);
        sin[h] = (0.15 + 0.85 * peak) / Math.pow(h, 0.55);
      }
    },
  },
  Grit: {
    spectrum(t, cos, sin) {
      const x = t * 3;
      const i = Math.min(2, Math.floor(x));
      const f = x - i;
      const A = gritSets[i];
      const B = gritSets[i + 1];
      for (let h = 1; h < HALF; h++) {
        cos[h] = A.a[h] * Math.cos(A.p[h]) * (1 - f) + B.a[h] * Math.cos(B.p[h]) * f;
        sin[h] = A.a[h] * Math.sin(A.p[h]) * (1 - f) + B.a[h] * Math.sin(B.p[h]) * f;
      }
    },
  },
  Brass: {
    spectrum(t, _cos, sin) {
      // Mellow → blaring. Brightness opens the upper partials, while a fixed hump around the
      // 3rd–6th harmonics (the "horn" formant) and a weak fundamental give it the brassy body;
      // even harmonics only fill in as it gets louder.
      const bright = 3 + t * 17;
      for (let h = 1; h < HALF; h++) {
        const hump = 1 + 1.2 * Math.exp(-Math.pow((h - 4.5) / 2.2, 2));
        const evenCut = h % 2 === 0 ? 1 - 0.25 * (1 - t) : 1;
        const fund = h === 1 ? 0.7 : 1;
        sin[h] = (fund * evenCut * hump * Math.exp(-Math.pow(h / bright, 2))) / Math.pow(h, 0.9);
      }
    },
  },
};

/** Basic oscillators: frame 0 sine, 1 triangle, 2 saw (the pulse is made from two saws at play time). */
const CLASSIC: TableDef = {
  spectrum(t, cos, sin) {
    const f = Math.round(t * (FRAMES - 1));
    for (let h = 1; h < HALF; h++) classicShape(Math.min(f, 2), h, cos, sin, 1);
  },
};

/** Builds the full mip-mapped table for one wavetable index. */
export function buildTable(index: number): Float32Array {
  const name = TABLE_NAMES[index];
  const def = index === CLASSIC_INDEX ? CLASSIC : DEFS[name];
  if (!def) throw new Error(`No wavetable ${index}`);
  return buildFromDef(def);
}

/** What an additive oscillator needs to know to make its table. */
export interface AdditiveSpec {
  a: ArrayLike<number>;
  b: ArrayLike<number>;
  tilt: number;
  oddEven: number;
}

/** Harmonic amplitudes (index 0 = fundamental) at morph position t, after tilt and odd/even. */
export function additiveAmps(s: AdditiveSpec, t: number, out: Float64Array): Float64Array {
  for (let i = 0; i < HARMONICS; i++) {
    const h = i + 1;
    const base = s.a[i] + (s.b[i] - s.a[i]) * t;
    // Tilt: ±1 swings the spectrum one full slope (×h up, ÷h down). Odd/even fades out one family.
    const tilt = Math.pow(h, s.tilt);
    const family = h & 1 ? 1 - Math.max(0, -s.oddEven) : 1 - Math.max(0, s.oddEven);
    out[i] = base * tilt * family;
  }
  return out;
}

/** Reads an oscillator's additive settings out of a full parameter array (`osc` is 0-based). */
export function additiveSpec(values: ArrayLike<number>, osc: number): AdditiveSpec {
  const k = `osc${osc + 1}`;
  const a: number[] = [];
  const b: number[] = [];
  for (let h = 1; h <= HARMONICS; h++) {
    a.push(values[pi(`${k}.addA${h}`)]);
    b.push(values[pi(`${k}.addB${h}`)]);
  }
  return { a, b, tilt: values[pi(`${k}.addTilt`)], oddEven: values[pi(`${k}.addOdd`)] };
}

/** An additive oscillator's table: 16 frames morphing from spectrum A to spectrum B. */
export function buildAdditive(s: AdditiveSpec): Float32Array {
  const amps = new Float64Array(HARMONICS);
  return buildFromDef({
    spectrum(t, _cos, sin) {
      additiveAmps(s, t, amps);
      for (let h = 1; h <= HARMONICS; h++) sin[h] = amps[h - 1];
    },
  });
}

/**
 * A custom table from per-frame spectra (see resynth.ts): for each of the FRAMES frames,
 * `harmonics` pairs of cosine and sine amplitudes.
 */
export function buildUser(spectra: Float32Array, harmonics: number): Float32Array {
  return buildFromDef({
    spectrum(t, cos, sin) {
      const base = Math.round(t * (FRAMES - 1)) * harmonics * 2;
      for (let h = 1; h <= harmonics && h < HALF; h++) {
        cos[h] = spectra[base + (h - 1) * 2];
        sin[h] = spectra[base + (h - 1) * 2 + 1];
      }
    },
  });
}

function buildFromDef(def: TableDef): Float32Array {
  const out = new Float32Array(TABLE_LENGTH);
  const cos = new Float64Array(HALF);
  const sin = new Float64Array(HALF);
  const re = new Float64Array(TABLE_SIZE);
  const im = new Float64Array(TABLE_SIZE);

  for (let f = 0; f < FRAMES; f++) {
    const t = f / (FRAMES - 1);
    cos.fill(0);
    sin.fill(0);
    if (def.spectrum) {
      def.spectrum(t, cos, sin);
    } else if (def.wave) {
      for (let i = 0; i < TABLE_SIZE; i++) {
        re[i] = def.wave(t, i / TABLE_SIZE);
        im[i] = 0;
      }
      fft(re, im);
      for (let h = 1; h < HALF; h++) {
        cos[h] = (2 * re[h]) / TABLE_SIZE;
        sin[h] = (-2 * im[h]) / TABLE_SIZE;
      }
    }
    cos[0] = 0;
    sin[0] = 0;

    let scale = 0;
    for (let level = 0; level < LEVELS; level++) {
      const top = levelHarmonics(level);
      re.fill(0);
      im.fill(0);
      for (let h = 1; h <= top && h < HALF; h++) {
        re[h] = (cos[h] * TABLE_SIZE) / 2;
        im[h] = (-sin[h] * TABLE_SIZE) / 2;
        re[TABLE_SIZE - h] = re[h];
        im[TABLE_SIZE - h] = -im[h];
      }
      fft(re, im, true);
      if (level === 0) {
        // Normalise each frame by its full-bandwidth peak so morphing keeps a steady level.
        let peak = 0;
        for (let i = 0; i < TABLE_SIZE; i++) peak = Math.max(peak, Math.abs(re[i]));
        scale = peak > 1e-9 ? 1 / peak : 0;
      }
      const base = (level * FRAMES + f) * FRAME_STRIDE;
      for (let i = 0; i < TABLE_SIZE; i++) out[base + i] = re[i] * scale;
      out[base + TABLE_SIZE] = out[base];
    }
  }
  return out;
}

/** A single sine frame at every level: the fallback while a table is still being built. */
export function sineTable(): Float32Array {
  const out = new Float32Array(TABLE_LENGTH);
  for (let level = 0; level < LEVELS; level++) {
    for (let f = 0; f < FRAMES; f++) {
      const base = (level * FRAMES + f) * FRAME_STRIDE;
      for (let i = 0; i <= TABLE_SIZE; i++) out[base + i] = Math.sin((TWO_PI * i) / TABLE_SIZE);
    }
  }
  return out;
}

/** Mip level to use for a given phase increment (cycles per sample). */
export function levelFor(inc: number): number {
  const allowed = 0.5 / Math.max(inc, 1e-9);
  let level = 0;
  while (level < LEVELS - 1 && levelHarmonics(level) > allowed) level++;
  return level;
}
