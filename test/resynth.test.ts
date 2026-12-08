import { describe, expect, it } from 'vitest';
import { USER_HARMONICS, USER_VALUES, analyse, decodeUserTable, detectPeriod, encodeUserTable } from '../src/dsp/resynth';
import { FRAMES, TABLE_LENGTH, buildUser } from '../src/dsp/wavetables';
import { seededRandom } from './helpers';

const SR = 48000;
/** Harmonic h's amplitude in frame f. */
const amp = (s: Float32Array, f: number, h: number) => Math.hypot(s[(f * USER_HARMONICS + h - 1) * 2], s[(f * USER_HARMONICS + h - 1) * 2 + 1]);

function tone(seconds: number, fn: (t: number) => number): Float32Array {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i++) x[i] = fn(i / SR);
  return x;
}
const saw = (f: number) => (t: number) => {
  let y = 0;
  for (let h = 1; h <= 40 && h * f < SR / 2; h++) y += Math.sin(2 * Math.PI * h * f * t) / h;
  return 0.5 * y;
};

describe('custom wavetables from a sound', () => {
  it('finds the period of a pitched sound, to a fraction of a sample', () => {
    const x = tone(0.5, saw(261.63));
    expect(detectPeriod(x, 1000, SR)).toBeCloseTo(SR / 261.63, 1);
  });

  it('a saw becomes saw frames: harmonics fall as 1/h', () => {
    const s = analyse(tone(1, saw(220)), SR);
    for (const f of [0, 7, 15]) {
      const a1 = amp(s, f, 1);
      for (let h = 2; h <= 12; h++) expect(amp(s, f, h) / a1).toBeCloseTo(1 / h, 1);
    }
  });

  it('a pure tone at an awkward pitch stays pure (the loop point is clean)', () => {
    const s = analyse(tone(1, (t) => 0.8 * Math.sin(2 * Math.PI * 261.63 * t)), SR);
    for (let f = 0; f < FRAMES; f++) {
      expect(amp(s, f, 1)).toBeCloseTo(1, 2);
      let rest = 0;
      for (let h = 2; h <= USER_HARMONICS; h++) rest += amp(s, f, h) ** 2;
      expect(Math.sqrt(rest)).toBeLessThan(0.02);
    }
  });

  it('frames follow the sound from start to end', () => {
    // Half a second of sine, then half a second of square.
    const sq = (t: number) => (Math.sin(2 * Math.PI * 220 * t) >= 0 ? 0.5 : -0.5);
    const s = analyse(tone(1, (t) => (t < 0.5 ? 0.5 * Math.sin(2 * Math.PI * 220 * t) : sq(t))), SR);
    expect(amp(s, 0, 3)).toBeLessThan(0.02);
    expect(amp(s, FRAMES - 1, 3) / amp(s, FRAMES - 1, 1)).toBeCloseTo(1 / 3, 1);
  });

  it('lines frames up in phase, so morphing between them does not cancel', () => {
    // The same saw starting at a different point of its cycle in each half.
    const s = analyse(tone(1, (t) => saw(220)(t < 0.5 ? t : t + 0.37 / 220)), SR);
    for (const f of [0, FRAMES - 1]) {
      const at = (f * USER_HARMONICS) * 2;
      expect(Math.abs(s[at])).toBeLessThan(0.02); // fundamental: no cosine part, a plain sine
      expect(s[at + 1]).toBeGreaterThan(0.9);
    }
  });

  it('spreads the frames through a short sound too', () => {
    // 30 ms of sine, then 30 ms of square: the last frames must reach the square.
    const sq = (t: number) => (Math.sin(2 * Math.PI * 220 * t) >= 0 ? 0.5 : -0.5);
    const s = analyse(tone(0.06, (t) => (t < 0.03 ? 0.5 * Math.sin(2 * Math.PI * 220 * t) : sq(t))), SR);
    expect(amp(s, 0, 3)).toBeLessThan(0.02);
    expect(amp(s, FRAMES - 1, 3) / amp(s, FRAMES - 1, 1)).toBeCloseTo(1 / 3, 1);
  });

  it('a short low note stays pure to the last frame (pitch is found near the end too)', () => {
    // 60 ms of 100 Hz is barely six cycles; at 280 ms a late frame has less than two cycles after it.
    // 30 Hz puts the period exactly at the edge of the pitch search.
    for (const [seconds, hz] of [[0.06, 100], [0.28, 100], [0.5, 30]]) {
      const s = analyse(tone(seconds, (t) => 0.8 * Math.sin(2 * Math.PI * hz * t)), SR);
      for (let f = 0; f < FRAMES; f++) {
        let rest = 0;
        for (let h = 2; h <= USER_HARMONICS; h++) rest += amp(s, f, h) ** 2;
        expect(Math.sqrt(rest)).toBeLessThan(0.02);
      }
    }
  });

  it('the last frames find the pitch the end of the sound has', () => {
    // 70 ms at 200 Hz, then 30 ms at 400 Hz (phase-continuous): the end must not read as two cycles.
    const ph = (t: number) => (t < 0.07 ? 200 * t : 200 * 0.07 + 400 * (t - 0.07));
    const s = analyse(tone(0.1, (t) => 0.8 * Math.sin(2 * Math.PI * ph(t))), SR);
    expect(amp(s, FRAMES - 1, 1)).toBeGreaterThan(0.9);
    expect(amp(s, FRAMES - 1, 2)).toBeLessThan(0.05);
  });

  it('frames still move through a short sound with no pitch', () => {
    // 30 ms of a curve with no repeating cycle.
    const s = analyse(tone(0.03, (t) => (t / 0.03) ** 3), SR);
    let diff = 0;
    for (let i = 0; i < USER_HARMONICS * 2; i++) diff += Math.abs(s[i] - s[(FRAMES - 1) * USER_HARMONICS * 2 + i]);
    expect(diff).toBeGreaterThan(0.1);
  });

  it('lines frames up even when the fundamental is missing', () => {
    // 750 Hz and 1125 Hz: a 375 Hz cycle with nothing at 375 Hz. The second half starts elsewhere in it.
    const pair = (t: number) => 0.4 * Math.sin(2 * Math.PI * 750 * t) + 0.4 * Math.sin(2 * Math.PI * 1125 * t + 1);
    const s = analyse(tone(1, (t) => pair(t < 0.5 ? t : t + 0.37 / 375)), SR);
    const c = (f: number, h: number) => [s[(f * USER_HARMONICS + h - 1) * 2], s[(f * USER_HARMONICS + h - 1) * 2 + 1]];
    for (const h of [2, 3]) {
      const [a0, b0] = c(0, h);
      const [a1, b1] = c(FRAMES - 1, h);
      expect(Math.hypot(a1 - a0, b1 - b0)).toBeLessThan(0.05);
    }
  });

  it('copes with noise and refuses silence or a click', () => {
    const r = seededRandom(5);
    const s = analyse(tone(0.5, () => r() * 2 - 1), SR);
    expect(s.every(Number.isFinite)).toBe(true);
    expect(() => analyse(new Float32Array(48000), SR)).toThrow(/silent/);
    const click = new Float32Array(48000);
    click[100] = 1;
    expect(() => analyse(click, SR)).toThrow(/short/);
  });

  it('packs into a patch string and back', () => {
    const s = analyse(tone(0.5, saw(110)), SR);
    const str = encodeUserTable(s);
    expect(str.startsWith('u1:')).toBe(true);
    expect(str.length).toBeLessThan(23000);
    const back = decodeUserTable(str)!;
    expect(back.length).toBe(USER_VALUES);
    for (let i = 0; i < USER_VALUES; i += 37) expect(back[i]).toBeCloseTo(s[i], 4);
    for (const bad of [null, 42, '', 'u1:', 'u1:abc', 'x1:' + str.slice(3), str.slice(0, -8), 'u1:%%%%']) expect(decodeUserTable(bad)).toBeNull();
  });

  it('builds a playable table', () => {
    const t = buildUser(analyse(tone(0.5, saw(110)), SR), USER_HARMONICS);
    expect(t.length).toBe(TABLE_LENGTH);
    let peak = 0;
    for (const v of t) peak = Math.max(peak, Math.abs(v));
    expect(t.every(Number.isFinite)).toBe(true);
    expect(peak).toBeCloseTo(1, 2);
  });
});
