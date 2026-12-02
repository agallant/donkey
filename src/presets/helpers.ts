// Shorthand shared by the factory preset files.

import type { PatchValues } from './patch';

/** Pitch modulation is scaled to ±48 semitones at full amount, so 1 semitone = 1/48. */
export const ST = 1 / 48;

/** Mod-matrix slot shorthand. */
export function mod(slot: number, src: string, dst: string, amt: number, via = 'None'): PatchValues {
  return { [`mod${slot}.src`]: src, [`mod${slot}.dst`]: dst, [`mod${slot}.amt`]: amt, [`mod${slot}.via`]: via };
}

/** Mod wheel vibrato via LFO 4 and pressure-to-brightness: on most presets. */
export const expressive = (first: number): PatchValues => ({
  'lfo4.rate': 5.5,
  ...mod(first, 'LFO 4', 'Pitch (all)', 0.5 * ST, 'Mod Wheel'),
  ...mod(first + 1, 'Pressure', 'F1 Cutoff', 0.2),
});

/** A plain basic-shape oscillator `n`. */
export const basic = (n: number, shape: 'Sine' | 'Triangle' | 'Saw' | 'Square', extra: PatchValues = {}): PatchValues => ({
  [`osc${n}.on`]: 1,
  [`osc${n}.type`]: 'Basic',
  [`osc${n}.shape`]: shape,
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`osc${n}.${k}`, v])),
});

/** A wavetable oscillator `n` (Table type is the default). */
export const table = (n: number, name: string, pos: number, extra: PatchValues = {}): PatchValues => ({
  [`osc${n}.on`]: 1,
  [`osc${n}.table`]: name,
  [`osc${n}.pos`]: pos,
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`osc${n}.${k}`, v])),
});

/** A two-operator FM oscillator `n`: modulator ratio (e.g. '×2'), index 0–1 and feedback 0–1. */
export const fm = (n: number, ratio: string, index: number, feedback = 0, extra: PatchValues = {}): PatchValues => ({
  [`osc${n}.on`]: 1,
  [`osc${n}.type`]: 'FM',
  [`osc${n}.fmRatio`]: ratio,
  [`osc${n}.fmIndex`]: index,
  [`osc${n}.fmFeedback`]: feedback,
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`osc${n}.${k}`, v])),
});

/** An additive oscillator `n` from two spectra (harmonic amplitudes, index 0 = fundamental). */
export const additive = (n: number, a: number[], b: number[], pos = 0, extra: PatchValues = {}): PatchValues => {
  const out: PatchValues = { [`osc${n}.on`]: 1, [`osc${n}.type`]: 'Additive', [`osc${n}.pos`]: pos };
  a.forEach((v, i) => (out[`osc${n}.addA${i + 1}`] = v));
  b.forEach((v, i) => (out[`osc${n}.addB${i + 1}`] = v));
  for (const [k, v] of Object.entries(extra)) out[`osc${n}.${k}`] = v;
  return out;
};

/** Harmonic amplitudes for a few classic spectra, 16 long. */
export const spectrum = (f: (h: number) => number): number[] => Array.from({ length: 16 }, (_, i) => Math.round(f(i + 1) * 100) / 100);
export const SPEC = {
  sine: spectrum((h) => (h === 1 ? 1 : 0)),
  saw: spectrum((h) => 1 / h),
  square: spectrum((h) => (h & 1 ? 1 / h : 0)),
  hollow: spectrum((h) => (h & 1 ? 1 / Math.sqrt(h) : 0)),
  organ: spectrum((h) => ({ 1: 1, 2: 0.8, 3: 0.55, 4: 0.5, 6: 0.35, 8: 0.3 })[h as 1] ?? 0),
  soft: spectrum((h) => Math.exp(-(h - 1) / 2.5)),
  bright: spectrum((h) => 1 / Math.pow(h, 0.5)),
  evens: spectrum((h) => (h & 1 ? (h === 1 ? 1 : 0) : 1 / h)),
};
