import { CLASSIC_INDEX, OSC_TYPE, additiveIndex, pi } from '../src/dsp/params';
import { Synth } from '../src/dsp/synth';
import { additiveSpec, buildAdditive, buildTable } from '../src/dsp/wavetables';

/** Deterministic random source for repeatable renders. */
export function seededRandom(seed = 1): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const tableCache = new Map<number, Float32Array>();
export function table(i: number): Float32Array {
  let t = tableCache.get(i);
  if (!t) {
    t = buildTable(i);
    tableCache.set(i, t);
  }
  return t;
}

export function makeSynth(params: Record<string, number> = {}, sr = 48000): Synth {
  const s = new Synth(sr, seededRandom(7));
  for (const [id, v] of Object.entries(params)) s.setParam(pi(id), v);
  loadTables(s);
  return s;
}

/** Hands the synth every table its current patch needs (what the engine does after a patch load). */
export function loadTables(s: Synth): void {
  s.setTable(CLASSIC_INDEX, table(CLASSIC_INDEX));
  for (let o = 1; o <= 4; o++) {
    const t = s.params[pi(`osc${o}.table`)];
    s.setTable(t, table(t));
    if (s.params[pi(`osc${o}.type`)] === OSC_TYPE.additive) s.setTable(additiveIndex(o - 1), buildAdditive(additiveSpec(s.params, o - 1)));
  }
}

/**
 * Loudest 100 ms window (dB re full scale, mean of both channels) of a two-note chord played with a
 * patch. The factory loudness trims (src/presets/meta.ts) are computed with this exact function by
 * tools/levels.ts: if you change it (chord, length, render path), re-run `npm run levels`.
 */
export function loudness(values: Float32Array): number {
  const s = makeSynth();
  // Judge a slow pad by how loud it is once it has opened, not by its first second.
  const quick = values.slice();
  for (let e = 1; e <= 4; e++) {
    quick[pi(`env${e}.delay`)] = 0;
    quick[pi(`env${e}.attack`)] = Math.min(quick[pi(`env${e}.attack`)], 0.02);
  }
  s.setAll(quick);
  loadTables(s);
  s.noteOn(55, 0.8);
  s.noteOn(62, 0.8);
  const { L, R } = render(s, 1.6);
  let best = 1e-6;
  const w = 4800;
  for (let a = 0; a + w <= L.length; a += 2400) best = Math.max(best, (rms(L.subarray(a, a + w)) + rms(R.subarray(a, a + w))) / 2);
  return 20 * Math.log10(best);
}

/** Loudness every factory preset is trimmed to (dB), and how far a preset may stray from it. */
export const TARGET_DB = -28;
export const TOLERANCE_DB = 2.5;

/** Renders `seconds` of audio in 128-sample quanta, like the worklet does. */
export function render(s: Synth, seconds: number, each?: (block: number) => void): { L: Float32Array; R: Float32Array } {
  const total = Math.round(seconds * s.sr);
  const L = new Float32Array(total);
  const R = new Float32Array(total);
  const bl = new Float32Array(128);
  const br = new Float32Array(128);
  for (let off = 0, b = 0; off < total; off += 128, b++) {
    each?.(b);
    const n = Math.min(128, total - off);
    s.process(bl, br, n);
    L.set(bl.subarray(0, n), off);
    R.set(br.subarray(0, n), off);
  }
  return { L, R };
}

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

export function peak(x: Float32Array): number {
  let p = 0;
  for (const v of x) p = Math.max(p, Math.abs(v));
  return p;
}

export function allFinite(x: Float32Array): boolean {
  for (const v of x) if (!Number.isFinite(v)) return false;
  return true;
}

/** Estimated fundamental from upward zero crossings. */
export function zeroCrossFreq(x: Float32Array, sr: number, from = 0): number {
  let first = -1;
  let last = -1;
  let count = 0;
  for (let i = from + 1; i < x.length; i++) {
    if (x[i - 1] <= 0 && x[i] > 0) {
      if (first < 0) first = i;
      else count++;
      last = i;
    }
  }
  return count > 0 ? (count * sr) / (last - first) : 0;
}
