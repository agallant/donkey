import { describe, expect, it } from 'vitest';
import { P } from '../src/dsp/layout';
import { Lfo, LfoShape, drawnValue } from '../src/dsp/lfo';
import { defaultValues, drawnDefault, pi } from '../src/dsp/params';
import { DRAWN_SHAPES } from '../src/ui/drawn';

const shape = (levels: number[], smooth = 0) => {
  const v = defaultValues();
  v[pi('lfo1.steps')] = levels.length;
  v[pi('lfo1.smooth')] = smooth;
  levels.forEach((x, i) => (v[pi(`lfo1.pt${i + 1}`)] = x));
  return v;
};

describe('Drawn LFO shapes', () => {
  const lp = P.lfo[0];

  it('holds each step for its share of the cycle', () => {
    const v = shape([1, -0.5, 0.25, -1]);
    expect(drawnValue(v, lp, 0, false)).toBe(1);
    expect(drawnValue(v, lp, 0.3, false)).toBe(-0.5);
    expect(drawnValue(v, lp, 0.6, false)).toBe(0.25);
    expect(drawnValue(v, lp, 0.99, false)).toBe(-1);
    expect(drawnValue(v, lp, 1, true)).toBe(-1);
  });

  it('glides into the next step for the smooth share of each step', () => {
    const v = shape([0, 1, -1], 0.5);
    const at = (p: number, once = false) => drawnValue(v, lp, p, once);
    expect(at(0.1)).toBe(0); // before the glide
    expect(at(1 / 3 - 1e-9)).toBeCloseTo(1, 6); // reaches the next step at the boundary
    expect(at(0.25)).toBeCloseTo(0.5, 6); // halfway through the glide
    // Looping, the last step glides back to the first; One Shot, it stays.
    expect(at(1 - 1e-9)).toBeCloseTo(0, 6);
    expect(at(1 - 1e-9, true)).toBe(-1);
  });

  it('is a smooth curve through the steps at smooth 1', () => {
    const v = shape([-1, 1], 1);
    let prev = drawnValue(v, lp, 0, false);
    for (let i = 1; i <= 200; i++) {
      const x = drawnValue(v, lp, i / 400, false);
      expect(x).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(Math.abs(x - prev)).toBeLessThan(0.03);
      prev = x;
    }
  });

  it('runs once and holds its end in One Shot mode', () => {
    const v = shape([1, 0.5, -0.25]);
    const lfo = new Lfo(() => 0.5);
    lfo.reset(0);
    for (let i = 0; i < 100; i++) lfo.advance(0.01, 2, true);
    expect(lfo.phase).toBe(1);
    expect(lfo.value(LfoShape.Drawn, v, lp, true)).toBe(-0.25);
    // The other shapes hold their end too: a falling saw ends at the bottom.
    expect(lfo.value(LfoShape.SawDown)).toBe(-1);
  });

  it('starts as a ramp over 8 steps, and ready-made shapes stay in range', () => {
    expect(drawnDefault(1)).toBe(1);
    expect(drawnDefault(8)).toBe(-1);
    expect(drawnDefault(16)).toBe(-1);
    for (const fn of Object.values(DRAWN_SHAPES))
      for (let n = 2; n <= 16; n++)
        for (let s = 0; s < n; s++) {
          const x = fn(s, n);
          expect(x).toBeGreaterThanOrEqual(-1);
          expect(x).toBeLessThanOrEqual(1);
        }
  });
});
