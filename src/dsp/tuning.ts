// Microtuning: which pitch each key plays. A scale is a list of steps in cents above its root,
// the last being the period (usually 1200, the octave). Keys walk through the scale one step
// each, so a 12-note scale keeps the keyboard's layout, and the root key keeps its usual pitch
// (Fine Tune still sets the reference). Scales come built in or from a Scala .scl file.

export interface Scale {
  name: string;
  /** Steps in cents above the root; the last is the period the scale repeats at. */
  cents: number[];
}

/** The most steps a scale may have (Scala files can be long; few useful ones exceed this). */
export const MAX_STEPS = 256;

const ratio = (a: number, b: number) => 1200 * Math.log2(a / b);
const fromRatios = (name: string, r: [number, number][]): Scale => ({ name, cents: r.map(([a, b]) => ratio(a, b)) });
const equal = (name: string, n: number): Scale => ({ name, cents: Array.from({ length: n }, (_, i) => ((i + 1) * 1200) / n) });

/** Built-in scales, after 12-tone equal temperament (which is no scale: the default). */
export const SCALES: Scale[] = [
  fromRatios('Just intonation', [[16, 15], [9, 8], [6, 5], [5, 4], [4, 3], [45, 32], [3, 2], [8, 5], [5, 3], [9, 5], [15, 8], [2, 1]]),
  fromRatios('Pythagorean', [[256, 243], [9, 8], [32, 27], [81, 64], [4, 3], [729, 512], [3, 2], [128, 81], [27, 16], [16, 9], [243, 128], [2, 1]]),
  { name: 'Meantone (¼ comma)', cents: [76.049, 193.157, 310.265, 386.314, 503.422, 579.471, 696.578, 772.627, 889.735, 1006.843, 1082.892, 1200] },
  { name: 'Werckmeister III', cents: [90.225, 192.18, 294.135, 390.225, 498.045, 588.27, 696.09, 792.18, 888.27, 996.09, 1092.18, 1200] },
  equal('19 equal', 19),
  equal('Quarter tones (24 equal)', 24),
];

/** A scale from untrusted input (storage), or null when it isn't usable. */
export function cleanScale(x: unknown): Scale | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.name !== 'string' || !Array.isArray(o.cents)) return null;
  const cents = o.cents;
  if (cents.length < 1 || cents.length > MAX_STEPS || !cents.every((c) => typeof c === 'number' && Number.isFinite(c) && Math.abs(c) < 1e5)) return null;
  if (!(cents[cents.length - 1] > 0)) return null;
  return { name: o.name.slice(0, 60), cents: cents as number[] };
}

/**
 * Reads a Scala .scl file: "!" lines are comments, then a description, the number of steps, and
 * one step per line, either in cents (with a ".") or as a ratio ("3/2", or a whole number).
 * Throws a readable Error when it isn't one.
 */
export function parseScl(text: string, fallbackName = 'Scale'): Scale {
  const lines = text.split(/\r?\n/).filter((l) => !l.startsWith('!'));
  if (lines.length < 2) throw new Error('That isn’t a Scala scale file.');
  const description = lines[0].trim();
  const count = Number.parseInt(lines[1].trim(), 10);
  if (!(count >= 1 && count <= MAX_STEPS)) throw new Error(`A scale needs 1 to ${MAX_STEPS} steps.`);
  const cents: number[] = [];
  for (const line of lines.slice(2)) {
    const word = line.trim().split(/\s+/)[0];
    if (!word) continue;
    let c: number;
    if (word.includes('.')) c = Number(word);
    else {
      const [a, b = '1'] = word.split('/');
      const n = Number(a);
      const d = Number(b);
      c = n > 0 && d > 0 ? ratio(n, d) : NaN;
    }
    if (!Number.isFinite(c) || Math.abs(c) >= 1e5) throw new Error(`Can’t read the step “${word}”.`);
    cents.push(c);
    if (cents.length === count) break;
  }
  if (cents.length < count) throw new Error('The scale file is missing some steps.');
  if (!(cents[count - 1] > 0)) throw new Error('The scale’s last step (its period) must be above the root.');
  return { name: (description || fallbackName).slice(0, 60), cents };
}

/** Keys whose pitch a tuning maps (MIDI notes). */
export const KEYS = 128;

/**
 * The pitch (in semitones, as a MIDI note number) of every key, for a scale rooted on pitch
 * class `root` (0 = C). The root's key in the middle octave keeps its usual pitch. No scale is
 * equal temperament: each key plays itself.
 */
export function tuningTable(scale: Scale | null, root = 0): Float32Array {
  const out = new Float32Array(KEYS);
  const rootKey = 60 + (((Math.round(root) % 12) + 12) % 12);
  const n = scale?.cents.length ?? 0;
  for (let k = 0; k < KEYS; k++) {
    if (!scale || !n) {
      out[k] = k;
      continue;
    }
    const off = k - rootKey;
    const step = ((off % n) + n) % n;
    const period = Math.floor(off / n);
    const cents = period * scale.cents[n - 1] + (step === 0 ? 0 : scale.cents[step - 1]);
    // Far-out scales (a tiny period, or a huge one) stay within what the oscillators can play.
    out[k] = Math.max(-36, Math.min(160, rootKey + cents / 100));
  }
  return out;
}

/** Which built-in scale this is, or -1. Name and steps must both match: a file may borrow a name. */
export function builtinIndex(scale: Scale): number {
  return SCALES.findIndex(
    (s) => s.name === scale.name && s.cents.length === scale.cents.length && s.cents.every((c, i) => Math.abs(c - scale.cents[i]) < 1e-6),
  );
}
