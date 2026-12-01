import { describe, expect, it } from 'vitest';
import { Arp, ArpMode } from '../src/dsp/arp';
import { Envelope, Stage } from '../src/dsp/envelope';
import { fft } from '../src/dsp/fft';
import { Filter } from '../src/dsp/filter';
import { type Complex, filterResponse, magnitude } from '../src/dsp/response';
import { FT, PARAMS, TABLE_NAMES, formatValue, fromNorm, paramDef, toNorm } from '../src/dsp/params';
import { FRAMES, FRAME_STRIDE, TABLE_SIZE, levelFor, levelHarmonics } from '../src/dsp/wavetables';
import { table } from './helpers';

describe('params', () => {
  it('maps knob positions to values and back', () => {
    for (const d of PARAMS) {
      for (const n of [0, 0.25, 0.5, 1]) {
        const v = fromNorm(d, n);
        expect(v).toBeGreaterThanOrEqual(d.min - 1e-9);
        expect(v).toBeLessThanOrEqual(d.max + 1e-9);
        if (d.kind === 'lin' || d.kind === 'exp' || d.kind === 'pow') expect(toNorm(d, v)).toBeCloseTo(n, 6);
      }
      expect(d.def).toBeGreaterThanOrEqual(d.min);
      expect(d.def).toBeLessThanOrEqual(d.max);
    }
  });

  it('formats values for people', () => {
    expect(formatValue(paramDef('f1.cutoff'), 1200)).toBe('1.20 kHz');
    expect(formatValue(paramDef('env1.attack'), 0.35)).toBe('350 ms');
    expect(formatValue(paramDef('osc1.pan'), -0.5)).toBe('L50');
    expect(formatValue(paramDef('f1.type'), 2)).toBe('LP 24');
  });
});

describe('fft', () => {
  it('inverts', () => {
    const re = Float64Array.from({ length: 64 }, (_, i) => Math.sin(i) + (i % 3));
    const im = new Float64Array(64);
    const orig = re.slice();
    fft(re, im);
    fft(re, im, true);
    for (let i = 0; i < 64; i++) expect(re[i]).toBeCloseTo(orig[i], 9);
  });
});

describe('wavetables', () => {
  it('every table is normalised and band-limited per level', () => {
    for (let t = 0; t < TABLE_NAMES.length; t++) {
      const data = table(t);
      for (let f = 0; f < FRAMES; f += 5) {
        let peak = 0;
        for (let i = 0; i < TABLE_SIZE; i++) peak = Math.max(peak, Math.abs(data[f * FRAME_STRIDE + i]));
        expect(peak, `${TABLE_NAMES[t]} frame ${f}`).toBeGreaterThan(0.5);
        expect(peak).toBeLessThanOrEqual(1.0001);
        // Highest level: only the fundamental may remain, so it must look like one sine cycle.
        const top = 9;
        const re = new Float64Array(TABLE_SIZE);
        const im = new Float64Array(TABLE_SIZE);
        for (let i = 0; i < TABLE_SIZE; i++) re[i] = data[(top * FRAMES + f) * FRAME_STRIDE + i];
        fft(re, im);
        for (let h = 2; h < 64; h++) expect(Math.hypot(re[h], im[h]) / TABLE_SIZE).toBeLessThan(1e-6);
      }
    }
  });

  it('picks a level whose harmonics stay below Nyquist', () => {
    for (const hz of [30, 110, 440, 1760, 7040]) {
      const inc = hz / 48000;
      const l = levelFor(inc);
      expect(levelHarmonics(l) * hz).toBeLessThanOrEqual(24000 + 1e-6);
    }
  });
});

describe('envelope', () => {
  const p = { delay: 0, attack: 0.01, hold: 0, decay: 0.1, sustain: 0.5, release: 0.2, curve: 0.5 };
  it('runs attack → decay → sustain → release → idle', () => {
    const e = new Envelope();
    e.trigger();
    e.advance(0.005, p);
    expect(e.stage).toBe(Stage.Attack);
    e.advance(0.2, p);
    expect(e.stage).toBe(Stage.Sustain);
    expect(e.value).toBeCloseTo(0.5);
    e.release();
    e.advance(0.1, p);
    expect(e.value).toBeGreaterThan(0);
    expect(e.value).toBeLessThan(0.5);
    e.advance(0.2, p);
    expect(e.stage).toBe(Stage.Idle);
  });
  it('honours the delay stage', () => {
    const e = new Envelope();
    e.trigger();
    e.advance(0.05, { ...p, delay: 0.1 });
    expect(e.value).toBe(0);
  });
});

describe('arpeggiator', () => {
  const settings = {
    mode: ArpMode.up,
    beats: 0.25,
    octaves: 1,
    gate: 0.5,
    swing: 0,
    latch: false,
    tempo: 120,
    steps: 16,
    stepOn: new Array(16).fill(1),
    stepTranspose: new Array(16).fill(0),
    stepVelocity: new Array(16).fill(1),
  };
  it('builds up, down and up-down sequences across octaves', () => {
    const a = new Arp();
    a.keyDown(64, 1, false);
    a.keyDown(60, 1, false);
    expect(a.sequence(ArpMode.up, 2).map((h) => h.note)).toEqual([60, 64, 72, 76]);
    expect(a.sequence(ArpMode.down, 1).map((h) => h.note)).toEqual([64, 60]);
    expect(a.sequence(ArpMode.played, 1).map((h) => h.note)).toEqual([64, 60]);
    expect(a.sequence(ArpMode.upDown, 2).map((h) => h.note)).toEqual([60, 64, 72, 76, 72, 64]);
  });
  it('climbs steadily across octaves for wide chords', () => {
    const a = new Arp();
    a.keyDown(60, 1, false);
    a.keyDown(76, 1, false);
    expect(a.sequence(ArpMode.up, 2).map((h) => h.note)).toEqual([60, 72, 76, 88]);
    expect(a.sequence(ArpMode.down, 2).map((h) => h.note)).toEqual([88, 76, 72, 60]);
  });

  it('refreshes the velocity of a latched note pressed again', () => {
    const a = new Arp();
    a.keyDown(60, 0.2, true);
    a.keyDown(64, 0.5, true);
    a.keyUp(60, true);
    a.keyDown(60, 0.9, true);
    expect(a.sequence(ArpMode.played, 1)).toEqual([
      { note: 60, velocity: 0.9 },
      { note: 64, velocity: 0.5 },
    ]);
  });

  it('applies the step pattern: rests hold the sequence, steps transpose and accent', () => {
    const a = new Arp();
    const played: [number, number][] = [];
    const out = { on: (n: number, v: number) => played.push([n, v]), off: () => undefined };
    a.keyDown(60, 1, false);
    a.keyDown(64, 1, false);
    const stepOn = [1, 0, 1, 1];
    const stepTranspose = [0, 0, 12, 0];
    const stepVelocity = [1, 1, 1, 0.5];
    // 4 steps of 1/16 at 120 bpm = 0.5 s; render a little under two cycles.
    a.process(Math.round(48000 * 0.95), 48000, { ...settings, steps: 4, stepOn, stepTranspose, stepVelocity }, out);
    expect(played).toEqual([
      [60, 1],
      [76, 1], // step 3: next note of the sequence, an octave up (step 2 was a rest)
      [60, 0.5], // step 4: accent at half velocity
      [64, 1], // pattern restarts; sequence carries on
      [72, 1],
      [64, 0.5],
    ]);
  });

  it('keeps a zero-velocity step silent without turning it into a rest', () => {
    const a = new Arp();
    const played: number[] = [];
    const out = { on: (n: number) => played.push(n), off: () => undefined };
    a.keyDown(60, 1, false);
    a.keyDown(64, 1, false);
    a.keyDown(67, 1, false);
    // Step 2 at velocity 0: silent, but it still consumes note 64.
    a.process(Math.round(48000 * 0.4), 48000, { ...settings, steps: 3, stepVelocity: [1, 0, 1] }, out); // four 125 ms steps
    expect(played).toEqual([60, 67, 60]);
  });

  it('keeps playing after release when latched', () => {
    const a = new Arp();
    const events: string[] = [];
    const out = { on: (n: number) => events.push(`on${n}`), off: (n: number) => events.push(`off${n}`) };
    a.keyDown(60, 1, true);
    a.keyUp(60, true);
    a.process(48000, 48000, { ...settings, latch: true }, out);
    expect(events.filter((e) => e === 'on60').length).toBe(8); // 1 s of 1/16 at 120 bpm
    a.keyDown(62, 1, true); // new chord replaces the latched one
    expect(a.sequence(ArpMode.up, 1).map((h) => h.note)).toEqual([62]);
  });
});

describe('filter response', () => {
  const sr = 48000;
  const db = (c: Complex) => 20 * Math.log10(magnitude(c));
  it('matches the textbook shapes', () => {
    // LP 12 at zero resonance (k = 2): unity at DC, -6 dB at cutoff, ~-12 dB/oct above.
    expect(db(filterResponse(FT.lp12, 1000, 0.5, 0, 20, sr))).toBeCloseTo(0, 1);
    expect(db(filterResponse(FT.lp12, 1000, 0.5, 0, 1000, sr))).toBeCloseTo(-6.02, 1);
    expect(db(filterResponse(FT.lp12, 1000, 0.5, 0, 8000, sr))).toBeLessThan(-30);
    // HP mirrors it.
    expect(db(filterResponse(FT.hp12, 1000, 0.5, 0, 15000, sr))).toBeCloseTo(0, 0);
    // Resonance raises the peak at cutoff.
    expect(db(filterResponse(FT.lp24, 1000, 0.5, 0.9, 1000, sr))).toBeGreaterThan(db(filterResponse(FT.lp24, 1000, 0.5, 0, 1000, sr)) + 6);
    // Notch removes the cutoff frequency.
    expect(db(filterResponse(FT.notch, 1000, 0.5, 0.2, 1000, sr))).toBeLessThan(-60);
  });

  it('models the comb filter, including fractional delays', () => {
    // 48000 / 1100 Hz = 43.6 samples: a fractional delay, read with linear interpolation.
    for (const [type, freq] of [[FT.combPos, 700], [FT.combNeg, 1650], [FT.combPos, 3000]] as const) {
      const f = new Filter();
      f.set(type, 1100, 0.5, 0.6, 0, sr);
      const n = 24000;
      const L = Float32Array.from({ length: n }, (_, i) => 0.02 * Math.sin((2 * Math.PI * freq * i) / sr));
      const R = L.slice();
      for (let o = 0; o < n; o += 32) f.process(L.subarray(o, o + 32), R.subarray(o, o + 32), 32);
      let pk = 0;
      for (let i = n / 2; i < n; i++) pk = Math.max(pk, Math.abs(L[i]));
      expect(pk / 0.02, `${type} @ ${freq}`).toBeCloseTo(magnitude(filterResponse(type, 1100, 0.5, 0.6, freq, sr)), 1);
    }
  });

  it('agrees with the running filter', () => {
    // Drive a sine through the real filter and compare its steady-state gain.
    for (const type of [FT.lp12, FT.lp24, FT.bp, FT.hp24]) {
      const f = new Filter();
      f.set(type, 1200, 0.5, 0.3, 0, sr);
      const n = 4800;
      const L = Float32Array.from({ length: n }, (_, i) => 0.05 * Math.sin((2 * Math.PI * 800 * i) / sr));
      const R = L.slice();
      for (let o = 0; o < n; o += 32) {
        const l = L.subarray(o, o + 32);
        const r = R.subarray(o, o + 32);
        f.process(l, r, 32);
      }
      let pk = 0;
      for (let i = n / 2; i < n; i++) pk = Math.max(pk, Math.abs(L[i]));
      expect(pk / 0.05, `type ${type}`).toBeCloseTo(magnitude(filterResponse(type, 1200, 0.5, 0.3, 800, sr)), 1);
    }
  });
});
