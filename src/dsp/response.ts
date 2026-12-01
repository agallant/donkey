// Frequency response of the voice filters, for drawing. Mirrors the coefficient maths in
// filter.ts: the SVF and ladder are bilinear (TPT) designs, so evaluating their analog
// prototypes at the pre-warped frequency gives the exact digital response. Drive and the
// ladder's soft clipping are left out (they're level-dependent).

import { FORMANT_GAIN, VOWELS } from './filter';
import { FT } from './params';

/** A complex number as [re, im]. */
export type Complex = [number, number];

const mul = (a: Complex, b: Complex): Complex => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const div = (a: Complex, b: Complex): Complex => {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
};
const add = (a: Complex, b: Complex): Complex => [a[0] + b[0], a[1] + b[1]];
const scale = (a: Complex, k: number): Complex => [a[0] * k, a[1] * k];

/** Pre-warped normalised frequency s = jΩ for a TPT filter with cutoff fc. */
function sAt(freq: number, fc: number, sr: number): Complex {
  const w = Math.tan((Math.PI * Math.min(freq, sr * 0.499)) / sr) / Math.tan((Math.PI * Math.min(Math.max(fc, 10), sr * 0.45)) / sr);
  return [0, w];
}

/** s² + k·s + 1 */
function svfDen(s: Complex, k: number): Complex {
  const s2 = mul(s, s);
  return add(add(s2, scale(s, k)), [1, 0]);
}

/** Complex response of one filter at `freq` Hz. `cutoffNorm` is the 0..1 cutoff knob position. */
export function filterResponse(type: number, cutoff: number, cutoffNorm: number, res: number, freq: number, sr: number): Complex {
  const k = 2 - 1.98 * res;
  switch (type) {
    case FT.off:
      return [1, 0];
    case FT.lp12: {
      const s = sAt(freq, cutoff, sr);
      return div([1, 0], svfDen(s, k));
    }
    case FT.bp: {
      const s = sAt(freq, cutoff, sr);
      return div(scale(s, k), svfDen(s, k));
    }
    case FT.hp12: {
      const s = sAt(freq, cutoff, sr);
      return div(mul(s, s), svfDen(s, k));
    }
    case FT.notch: {
      const s = sAt(freq, cutoff, sr);
      return div(add(mul(s, s), [1, 0]), svfDen(s, k));
    }
    case FT.peak: {
      const s = sAt(freq, cutoff, sr);
      return div([1 - mul(s, s)[0], 0], svfDen(s, k));
    }
    case FT.hp24: {
      const s = sAt(freq, cutoff, sr);
      const s2 = mul(s, s);
      return mul(div(s2, svfDen(s, 1.414)), div(s2, svfDen(s, k)));
    }
    case FT.lp24: {
      const s = sAt(freq, cutoff, sr);
      const lk = res * 4.1;
      const p = add([1, 0], s);
      const p4 = mul(mul(p, p), mul(p, p));
      return div([1 + lk * 0.45, 0], add(p4, [lk, 0]));
    }
    case FT.combPos:
    case FT.combNeg: {
      const d = Math.max(2, Math.min(8190, sr / Math.max(cutoff, 10)));
      const fb = (type === FT.combPos ? 1 : -1) * Math.min(0.985, res * 1.05);
      const w = (2 * Math.PI * freq) / sr;
      // The filter reads its delay line with linear interpolation between floor(d) and
      // floor(d) + 1 samples, so model exactly that rather than an ideal fractional delay.
      const di = Math.floor(d);
      const fr = d - di;
      const zD: Complex = add(
        scale([Math.cos(-w * di), Math.sin(-w * di)], 1 - fr),
        scale([Math.cos(-w * (di + 1)), Math.sin(-w * (di + 1))], fr),
      );
      const z1: Complex = [Math.cos(-w), Math.sin(-w)];
      // The loop's damping: y += (x - y) * 0.7  →  0.7 / (1 - 0.3 z⁻¹)
      const damp = div([0.7, 0], add([1, 0], scale(z1, -0.3)));
      const loop = scale(mul(damp, zD), fb);
      return scale(div([1, 0], add([1, 0], scale(loop, -1))), 1 - Math.abs(fb) * 0.6);
    }
    case FT.formant: {
      const x = Math.max(0, Math.min(1, cutoffNorm)) * (VOWELS.length - 1);
      const i = Math.min(VOWELS.length - 2, Math.floor(x));
      const f = x - i;
      const kf = 0.5 - res * 0.42;
      let sum: Complex = [0, 0];
      for (let b = 0; b < 3; b++) {
        const fc = VOWELS[i][b] + (VOWELS[i + 1][b] - VOWELS[i][b]) * f;
        const s = sAt(freq, fc, sr);
        sum = add(sum, scale(div(scale(s, kf), svfDen(s, kf)), FORMANT_GAIN[b]));
      }
      return scale(sum, 1.6);
    }
    default:
      return [1, 0];
  }
}

export function magnitude(c: Complex): number {
  return Math.hypot(c[0], c[1]);
}

/** Combined response of both filters as routed: serial multiplies, parallel adds. */
export function combine(f1: Complex, f2: Complex, parallel: boolean): Complex {
  return parallel ? add(f1, f2) : mul(f1, f2);
}
