import { describe, expect, it } from 'vitest';
import { Arp, ArpMode } from '../src/dsp/arp';
import { FACTORY_PATTERNS, PATTERN_NAMES, PATTERN_RATES, PATTERN_TAGS, parseSteps, patternData } from '../src/dsp/patterns';
import { Envelope, Stage } from '../src/dsp/envelope';
import { fft } from '../src/dsp/fft';
import { Filter } from '../src/dsp/filter';
import { type Complex, filterResponse, magnitude } from '../src/dsp/response';
import {
  CHAIN_PATTERNS,
  CLASSIC_INDEX,
  defaultValues,
  FT,
  HARMONICS,
  OSC_TYPE,
  PARAMS,
  SHAPE,
  TABLE_HOME,
  TABLE_NAMES,
  TABLE_WAYPOINTS,
  formatValue,
  fromNorm,
  paramDef,
  tableCaption,
  toNorm,
} from '../src/dsp/params';
import {
  FRAMES,
  FRAME_STRIDE,
  TABLE_SIZE,
  additiveAmps,
  additiveSpec,
  buildAdditive,
  levelFor,
  levelHarmonics,
} from '../src/dsp/wavetables';
import { INIT } from '../src/presets/factory';
import { patchToValues } from '../src/presets/patch';
import { allFinite, loadTables, makeSynth, peak, render, rms, seededRandom, table } from './helpers';
import { pi } from '../src/dsp/params';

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
      { note: 60, velocity: 0.9, channel: 0, key: 60 },
      { note: 64, velocity: 0.5, channel: 0, key: 64 },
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

  it('plays keys that transpose onto the same note once, in every ratchet', () => {
    const a = new Arp();
    const played: number[] = [];
    const out = { on: (n: number) => played.push(n), off: () => undefined };
    a.keyDown(116, 1, false);
    a.keyDown(117, 1, false);
    a.keyDown(60, 1, false);
    // One chord step up an octave, ratcheted twice: 116 and 117 both land on 127.
    const step = { ...settings, mode: ArpMode.chord, steps: 1, stepOn: [1], stepTranspose: [12], stepVelocity: [1], stepRatchet: [2] };
    a.process(Math.round(48000 * 0.12), 48000, step, out);
    expect(played).toEqual([127, 72, 127, 72]);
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

describe('wavetable character', () => {
  const spectrum = (t: number, pos: number) => {
    const d = table(t);
    const fpos = pos * (FRAMES - 1);
    const fi = Math.min(FRAMES - 2, Math.floor(fpos));
    const fr = fpos - fi;
    const re = new Float64Array(TABLE_SIZE);
    const im = new Float64Array(TABLE_SIZE);
    for (let i = 0; i < TABLE_SIZE; i++) re[i] = d[fi * FRAME_STRIDE + i] * (1 - fr) + d[(fi + 1) * FRAME_STRIDE + i] * fr;
    fft(re, im);
    return Array.from({ length: 40 }, (_, k) => Math.hypot(re[k + 1], im[k + 1]));
  };
  const sineShare = (a: number[]) => a[0] ** 2 / a.reduce((s, x) => s + x * x, 0);
  const cosine = (a: number[], f: (k: number) => number) => {
    const b = a.map((_, i) => f(i + 1));
    return a.reduce((s, x, i) => s + x * b[i], 0) / Math.sqrt(a.reduce((s, x) => s + x * x, 0) * b.reduce((s, x) => s + x * x, 0));
  };

  it('only Analog starts as a plain sine', () => {
    TABLE_NAMES.forEach((name, t) => {
      if (name === 'Analog') return;
      expect(sineShare(spectrum(t, 0)), `${name} at 0%`).toBeLessThan(0.9);
    });
  });

  it('keeps pure sine, triangle, saw and square at the Analog landmarks', () => {
    expect(sineShare(spectrum(0, 0))).toBeGreaterThan(0.99);
    expect(cosine(spectrum(0, 0.25), (k) => (k % 2 ? 1 / (k * k) : 0))).toBeGreaterThan(0.99);
    expect(cosine(spectrum(0, 0.5), (k) => 1 / k)).toBeGreaterThan(0.99);
    expect(cosine(spectrum(0, 0.75), (k) => (k % 2 ? 1 / k : 0))).toBeGreaterThan(0.99);
  });

  it('opens up steadily from mellow to blaring in the Brass table', () => {
    const t = TABLE_NAMES.indexOf('Brass');
    const centroid = (p: number) => {
      const a = spectrum(t, p);
      const e = a.reduce((s, x) => s + x * x, 0);
      return a.reduce((s, x, k) => s + (k + 1) * x * x, 0) / e;
    };
    let prev = 0;
    for (const p of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const c = centroid(p);
      expect(c).toBeGreaterThan(prev);
      prev = c;
    }
    expect(centroid(1)).toBeGreaterThan(centroid(0) * 1.5);
  });

  it('has a home position and landmarks for every table', () => {
    expect(TABLE_HOME.length).toBe(TABLE_NAMES.length + 1); // and Custom, which starts at the start of its sound
    expect(TABLE_WAYPOINTS.length).toBe(TABLE_NAMES.length);
    TABLE_HOME.forEach((h) => expect(h >= 0 && h <= 1).toBe(true));
    TABLE_WAYPOINTS.forEach((pts, i) => {
      expect(pts.length, TABLE_NAMES[i]).toBeGreaterThan(1);
      pts.forEach((p, k) => k > 0 && expect(p.at).toBeGreaterThan(pts[k - 1].at));
    });
  });

  it('captions a position by the nearest landmark, or the span it is between', () => {
    expect(tableCaption(0, 0.5)).toBe('Saw');
    expect(tableCaption(0, 0.62)).toBe('Saw → Square');
    expect(tableCaption(3, 0.26)).toBe('E');
  });
});

describe('basic oscillator type', () => {
  const classic = () => table(CLASSIC_INDEX);
  /** Harmonic amplitudes of one frame (level 0). */
  const harmonics = (frame: number) => {
    const re = new Float64Array(TABLE_SIZE);
    const im = new Float64Array(TABLE_SIZE);
    const base = frame * FRAME_STRIDE;
    for (let i = 0; i < TABLE_SIZE; i++) re[i] = classic()[base + i];
    fft(re, im);
    return (h: number) => Math.hypot(re[h], im[h]) / (TABLE_SIZE / 2);
  };

  it('defaults to Table so older patches are unchanged', () => {
    expect(paramDef('osc1.type').def).toBe(OSC_TYPE.table);
    expect(paramDef('osc3.type').def).toBe(OSC_TYPE.table);
  });

  it('has a pure sine, triangle and saw', () => {
    const sine = harmonics(0);
    expect(sine(1)).toBeCloseTo(1, 3);
    expect(sine(2)).toBeLessThan(1e-4);
    const tri = harmonics(1);
    expect(tri(2)).toBeLessThan(1e-4);
    expect(tri(3) / tri(1)).toBeCloseTo(1 / 9, 3);
    const saw = harmonics(2);
    for (const k of [2, 3, 5, 8]) expect(saw(k) / saw(1)).toBeCloseTo(1 / k, 3);
  });

  it('builds a square from two saws, with only odd harmonics at 50%', () => {
    const s = makeSynth({ 'osc1.type': OSC_TYPE.basic, 'osc1.shape': SHAPE.square, 'osc1.pw': 0.5, 'f1.type': FT.off });
    s.noteOn(57, 1);
    const { L } = render(s, 0.3);
    expect(allFinite(L)).toBe(true);
    expect(peak(L)).toBeGreaterThan(0.05);
    // A 50% square spends equal time above and below zero.
    let pos = 0;
    let neg = 0;
    for (let i = 4800; i < L.length; i++) (L[i] > 0 ? pos++ : neg++);
    expect(Math.abs(pos - neg) / (pos + neg)).toBeLessThan(0.05);
  });

  it('pulse width changes the duty cycle without adding DC', () => {
    const duty = (pw: number) => {
      const s = makeSynth({ 'osc1.type': OSC_TYPE.basic, 'osc1.shape': SHAPE.square, 'osc1.pw': pw, 'f1.type': FT.off, 'amp.vel': 0 });
      s.noteOn(48, 1);
      const { L } = render(s, 0.5);
      let hi = 0;
      let sum = 0;
      const from = 12000;
      for (let i = from; i < L.length; i++) {
        if (L[i] > 0) hi++;
        sum += L[i];
      }
      return { fraction: hi / (L.length - from), mean: sum / (L.length - from) / peak(L) };
    };
    const narrow = duty(0.1);
    const wide = duty(0.9);
    expect(narrow.fraction).toBeLessThan(0.3);
    expect(wide.fraction).toBeGreaterThan(0.7);
    expect(Math.abs(narrow.mean)).toBeLessThan(0.15);
  });

  it('renders every shape cleanly at a high note', () => {
    for (const shape of [SHAPE.sine, SHAPE.triangle, SHAPE.saw, SHAPE.square]) {
      const s = makeSynth({ 'osc1.type': OSC_TYPE.basic, 'osc1.shape': shape, 'f1.type': FT.off });
      s.noteOn(108, 1);
      const { L } = render(s, 0.2);
      expect(allFinite(L), `shape ${shape}`).toBe(true);
      expect(peak(L)).toBeGreaterThan(0.02);
    }
  });

  it('the Init patch is an audible plain saw', () => {
    const s = makeSynth();
    s.setAll(patchToValues(INIT));
    loadTables(s);
    s.noteOn(60, 1);
    const { L } = render(s, 0.5);
    expect(rms(L)).toBeGreaterThan(0.02);
    expect(s.params[pi('osc1.type')]).toBe(OSC_TYPE.basic);
    expect(s.params[pi('osc1.shape')]).toBe(SHAPE.saw);
  });
});

describe('FM oscillator type', () => {
  /** Level of one frequency in a mono signal (single-bin DFT over a Hann window). */
  const level = (x: Float32Array, freq: number, sr = 48000) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < x.length; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / x.length);
      re += x[i] * w * Math.cos((2 * Math.PI * freq * i) / sr);
      im -= x[i] * w * Math.sin((2 * Math.PI * freq * i) / sr);
    }
    return (2 * Math.hypot(re, im)) / x.length;
  };
  const voice = (extra: Record<string, number>, note = 57) => {
    const s = makeSynth({
      'osc1.type': OSC_TYPE.fm,
      'f1.type': FT.off,
      'amp.vel': 0,
      'env1.attack': 0.001,
      'env1.sustain': 1,
      ...extra,
    });
    s.noteOn(note, 1);
    const { L } = render(s, 0.6);
    return L.subarray(12000);
  };
  const f0 = 220; // note 57

  it('is a pure sine at index 0, whatever the ratio', () => {
    for (const ratio of [1, 3.5]) {
      const x = voice({ 'osc1.fmRatio': ratio === 1 ? 1 : 5, 'osc1.fmIndex': 0 });
      const fund = level(x, f0);
      expect(fund).toBeGreaterThan(0.01);
      expect(level(x, 2 * f0) / fund).toBeLessThan(0.01);
      expect(level(x, 3 * f0) / fund).toBeLessThan(0.01);
    }
  });

  it('adds sidebands spaced at the modulator frequency as the index rises', () => {
    // Ratio ×2: sidebands at f0 ± 2·f0 …, so energy lands on 2·f0 and 3·f0 etc.
    const clean = voice({ 'osc1.fmRatio': 3, 'osc1.fmIndex': 0 });
    const bright = voice({ 'osc1.fmRatio': 3, 'osc1.fmIndex': 0.6 });
    const side = level(bright, 3 * f0);
    expect(side).toBeGreaterThan(level(clean, 3 * f0) * 20);
    expect(level(bright, 2 * f0), 'no energy off the sideband lattice').toBeLessThan(side * 0.05);
  });

  it('feedback changes the sound, with everything else the same', () => {
    const without = voice({ 'osc1.fmIndex': 0.5, 'osc1.fmFeedback': 0 });
    const withFb = voice({ 'osc1.fmIndex': 0.5, 'osc1.fmFeedback': 0.9 });
    expect(allFinite(withFb)).toBe(true);
    let diff = 0;
    for (let i = 0; i < without.length; i++) diff += Math.abs(without[i] - withFb[i]);
    expect(diff / without.length).toBeGreaterThan(0.002);
  });

  it('ignores a leftover ring-mod warp setting instead of going silent', () => {
    const x = voice({ 'osc1.warpMode': 6, 'osc1.warp': 1, 'osc4.on': 0, 'osc1.fmIndex': 0.3 });
    expect(peak(x)).toBeGreaterThan(0.02);
  });

  it('fades the index out on high notes so it cannot alias', () => {
    const x = voice({ 'osc1.fmRatio': 8, 'osc1.fmIndex': 1, 'osc1.fmFeedback': 1 }, 108);
    expect(allFinite(x)).toBe(true);
    const f = 440 * Math.pow(2, (108 - 69) / 12);
    // The index has faded away entirely, leaving the clean carrier (a full-scale sine reads ~0.025 through the window).
    expect(level(x, f)).toBeGreaterThan(0.02);
    // Nothing folded back below the fundamental.
    expect(level(x, f / 2)).toBeLessThan(0.002);
    expect(level(x, f * 1.5)).toBeLessThan(0.002);
  });

  it('stays finite and bounded at maximum settings with unison', () => {
    const x = voice({ 'osc1.fmIndex': 1, 'osc1.fmFeedback': 1, 'osc1.unison': 8, 'osc1.fmRatio': 12 }, 36);
    expect(allFinite(x)).toBe(true);
    expect(peak(x)).toBeLessThan(2);
  });
});

describe('additive oscillator type', () => {
  const frameHarmonics = (data: Float32Array, frame: number) => {
    const re = new Float64Array(TABLE_SIZE);
    const im = new Float64Array(TABLE_SIZE);
    for (let i = 0; i < TABLE_SIZE; i++) re[i] = data[frame * FRAME_STRIDE + i];
    fft(re, im);
    const out: number[] = [];
    for (let n = 1; n <= HARMONICS + 2; n++) out.push(Math.hypot(re[n], im[n]) / (TABLE_SIZE / 2));
    return out;
  };
  const flat = (f: (h: number) => number) => Array.from({ length: HARMONICS }, (_, i) => f(i + 1));

  it('A starts as a sine and B as a saw', () => {
    const spec = additiveSpec(defaultValues(), 0);
    expect(spec.a[0]).toBe(1);
    expect(Array.from(spec.a).slice(1).every((x) => x === 0)).toBe(true);
    expect(spec.b[1] / spec.b[0]).toBeCloseTo(0.5, 6);
  });

  it('renders exactly the harmonics asked for, and nothing above them', () => {
    const data = buildAdditive({ a: flat((h) => (h === 3 ? 1 : h === 5 ? 0.5 : 0)), b: flat(() => 0), tilt: 0, oddEven: 0 });
    const hs = frameHarmonics(data, 0);
    expect(hs[2]).toBeGreaterThan(0.5);
    expect(hs[4] / hs[2]).toBeCloseTo(0.5, 3);
    expect(hs[0] + hs[1] + hs[3]).toBeLessThan(1e-3);
    expect(hs[HARMONICS] + hs[HARMONICS + 1]).toBeLessThan(1e-3);
  });

  it('Position morphs between the two spectra', () => {
    const data = buildAdditive({ a: flat((h) => (h === 1 ? 1 : 0)), b: flat((h) => (h === 2 ? 1 : 0)), tilt: 0, oddEven: 0 });
    const start = frameHarmonics(data, 0);
    const end = frameHarmonics(data, FRAMES - 1);
    expect(start[1]).toBeLessThan(1e-3);
    expect(end[0]).toBeLessThan(1e-3);
    const mid = frameHarmonics(data, 7);
    expect(mid[0]).toBeGreaterThan(0.2);
    expect(mid[1]).toBeGreaterThan(0.2);
  });

  it('tilt and odd/even reshape the spectrum', () => {
    const a = flat(() => 1);
    const dark = additiveAmps({ a, b: a, tilt: -1, oddEven: 0 }, 0, new Float64Array(HARMONICS));
    expect(dark[3] / dark[0]).toBeCloseTo(1 / 4, 6);
    const odd = additiveAmps({ a, b: a, tilt: 0, oddEven: 1 }, 0, new Float64Array(HARMONICS));
    expect(odd[1]).toBe(0);
    expect(odd[2]).toBe(1);
    const even = additiveAmps({ a, b: a, tilt: 0, oddEven: -1 }, 0, new Float64Array(HARMONICS));
    expect(even[0]).toBe(0);
    expect(even[1]).toBe(1);
  });

  it('Position 1 plays spectrum B exactly, with nothing left over from A', () => {
    const spec = (a: number[], b: number[]) => {
      const vals: Record<string, number> = { 'osc1.type': OSC_TYPE.additive, 'osc1.pos': 1, 'f1.type': FT.off, 'amp.vel': 0 };
      for (let h = 1; h <= HARMONICS; h++) {
        vals[`osc1.addA${h}`] = a[h - 1] ?? 0;
        vals[`osc1.addB${h}`] = b[h - 1] ?? 0;
      }
      return vals;
    };
    const s = makeSynth(spec([1], [0, 1]));
    loadTables(s);
    s.noteOn(57, 1);
    const { L } = render(s, 0.4);
    const x = L.subarray(9600);
    const bin = (f: number) => {
      let re = 0;
      let im = 0;
      for (let i = 0; i < x.length; i++) {
        re += x[i] * Math.cos((2 * Math.PI * f * i) / 48000);
        im -= x[i] * Math.sin((2 * Math.PI * f * i) / 48000);
      }
      return Math.hypot(re, im) / x.length;
    };
    expect(bin(440)).toBeGreaterThan(0.01); // B's second harmonic (note 57 is 220 Hz)
    expect(bin(220)).toBeLessThan(bin(440) * 0.02); // none of A's fundamental
  });

  it('plays through the synth as a clean tone', () => {
    const s = makeSynth({ 'osc1.type': OSC_TYPE.additive, 'osc1.pos': 1, 'f1.type': FT.off });
    loadTables(s);
    s.noteOn(48, 1);
    const { L } = render(s, 0.4);
    expect(allFinite(L)).toBe(true);
    expect(rms(L)).toBeGreaterThan(0.02);
  });
});

describe('sequencer steps', () => {
  const base = {
    mode: ArpMode.seq as number,
    beats: 0.25,
    octaves: 1,
    gate: 0.5,
    swing: 0,
    latch: false,
    tempo: 120,
    steps: 4,
    stepOn: [1, 1, 1, 1],
    stepTranspose: [0, 0, 0, 0],
    stepVelocity: [1, 1, 1, 1],
  };
  // At 120 bpm a 1/16 step is 125 ms = 6000 samples.
  const SR = 48000;
  const STEP = 6000;
  const run = (s: Partial<typeof base> & Record<string, unknown>, samples: number, rnd?: () => number) => {
    const a = new Arp(rnd);
    const events: string[] = [];
    let at = 0;
    const out = { on: (n: number, v: number) => events.push(`on ${n} ${at}${v < 1 ? ` v${v}` : ''}`), off: (n: number) => events.push(`off ${n} ${at}`) };
    a.keyDown(48, 1, false);
    a.keyDown(55, 1, false);
    // Advance in small blocks so event times are measured, as the synth does.
    for (; at < samples; at += 32) a.process(32, SR, { ...base, ...s }, out);
    return events;
  };

  it('Seq mode plays the lowest held key, transposed per step', () => {
    const ev = run({ stepTranspose: [0, 7, 12, -12] }, STEP * 4 - 100);
    expect(ev.filter((e) => e.startsWith('on')).map((e) => Number(e.split(' ')[1]))).toEqual([48, 55, 60, 36]);
  });

  it('a ratcheted step repeats its note within the step', () => {
    const ev = run({ steps: 1, stepOn: [1], stepTranspose: [0], stepVelocity: [1], stepRatchet: [3] }, STEP - 100);
    const ons = ev.filter((e) => e.startsWith('on'));
    expect(ons).toHaveLength(3);
    const times = ons.map((e) => Number(e.split(' ')[2]));
    expect(times[1] - times[0]).toBeGreaterThan(STEP / 3 - 40);
    expect(times[1] - times[0]).toBeLessThan(STEP / 3 + 40);
    // Each repeat ends before the next begins.
    expect(ev.filter((e) => e.startsWith('off')).length).toBeGreaterThanOrEqual(2);
  });

  it('a tied step holds the note, and a repeated pitch is not retriggered', () => {
    const ev = run({ steps: 2, stepOn: [1, 1], stepTranspose: [0, 0], stepVelocity: [1, 1], stepTie: [1, 0] }, STEP * 2 - 100);
    expect(ev.filter((e) => e.startsWith('on'))).toHaveLength(1); // one note across both steps
    const off = ev.find((e) => e.startsWith('off'));
    // It lets go at the end of step 2's gate, not step 1's.
    expect(Number(off?.split(' ')[2])).toBeGreaterThan(STEP);
  });

  it('a tie into a different pitch releases the held note', () => {
    const ev = run({ steps: 2, stepOn: [1, 1], stepTranspose: [0, 7], stepVelocity: [1, 1], stepTie: [1, 0] }, STEP * 2 - 100);
    expect(ev.filter((e) => e.startsWith('on')).map((e) => Number(e.split(' ')[1]))).toEqual([48, 55]);
    expect(ev.filter((e) => e.startsWith('off'))).toHaveLength(2);
  });

  it('chance skips steps like rests, deterministically with a seeded random', () => {
    const none = run({ steps: 4, stepProb: [0, 0, 0, 0] }, STEP * 4 - 100);
    expect(none.filter((e) => e.startsWith('on'))).toHaveLength(0);
    const all = run({ steps: 4, stepProb: [1, 1, 1, 1] }, STEP * 4 - 100);
    expect(all.filter((e) => e.startsWith('on'))).toHaveLength(4);
    const half = run({ steps: 4, stepProb: [0.5, 0.5, 0.5, 0.5] }, STEP * 40, seededRandom(4));
    const n = half.filter((e) => e.startsWith('on')).length;
    expect(n).toBeGreaterThan(40 * 0.3);
    expect(n).toBeLessThan(40 * 0.7);
  });

  it('per-step gate scales the note length', () => {
    const short = run({ steps: 1, stepOn: [1], stepTranspose: [0], stepVelocity: [1], stepGate: [0.2] }, STEP - 100);
    const long = run({ steps: 1, stepOn: [1], stepTranspose: [0], stepVelocity: [1], stepGate: [1] }, STEP - 100);
    const offAt = (ev: string[]) => Number(ev.find((e) => e.startsWith('off'))?.split(' ')[2]);
    expect(offAt(short)).toBeLessThan(offAt(long) * 0.5);
  });
});

describe('step patterns', () => {
  it('parses the step notation', () => {
    expect(parseSteps('X x+12 . g*2 x?_')).toEqual([
      { on: true, tr: 0, vel: 1, gate: 1, prob: 1, rat: 1, tie: false },
      { on: true, tr: 12, vel: 0.8, gate: 1, prob: 1, rat: 1, tie: false },
      { on: false, tr: 0, vel: 1, gate: 1, prob: 1, rat: 1, tie: false },
      { on: true, tr: 0, vel: 0.4, gate: 1, prob: 1, rat: 2, tie: false },
      { on: true, tr: 0, vel: 0.8, gate: 1, prob: 0.5, rat: 1, tie: true },
    ]);
    expect(parseSteps("x-5' X?25~").map((s) => [s.tr, s.gate, s.prob])).toEqual([
      [-5, 0.4, 1],
      [0, 1, 0.25],
    ]);
    for (const bad of ['', 'q', 'x*9', 'x+', '..', 'X!']) expect(() => parseSteps(bad), bad).toThrow();
  });

  it('has 40 or more valid factory patterns with unique names and known tags', () => {
    expect(FACTORY_PATTERNS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(PATTERN_NAMES).size).toBe(PATTERN_NAMES.length);
    const tags = new Set<string>(PATTERN_TAGS);
    for (const p of FACTORY_PATTERNS) {
      expect(() => parseSteps(p.steps), p.name).not.toThrow();
      expect(PATTERN_RATES[p.rate], `${p.name} rate`).toBeGreaterThan(0);
      expect(p.tags.length, `${p.name} tags`).toBeGreaterThan(0);
      for (const t of p.tags) expect(tags.has(t), `${p.name}: ${t}`).toBe(true);
      expect(patternData(p.name)?.steps).toBe(parseSteps(p.steps).length);
    }
  });

  it('chains patterns, switching at the end of each pass', () => {
    const s = makeSynth({
      'arp.mode': ArpMode.seq,
      'arp.chain.on': 1,
      'arp.chain.len': 2,
      'arp.chain.s1.pat': CHAIN_PATTERNS.indexOf('Four on the Floor'),
      'arp.chain.s2.pat': CHAIN_PATTERNS.indexOf('Waltz Time'),
      'arp.chain.s1.rep': 1,
      'arp.chain.s2.rep': 2,
      'global.tempo': 120,
    });
    const velocities: number[] = [];
    // Record what the arpeggiator plays (the key press itself goes to un-arpeggiated parts only).
    (s as unknown as { play: (n: number, v: number, src: string) => void }).play = (_n, v, src) => {
      if (src === 'arp') velocities.push(Math.round(v * 100) / 100);
    };
    s.noteOn(48, 1);
    // Four on the Floor: 16 × 125 ms = 2 s (4 notes). Waltz Time: 3 × 500 ms = 1.5 s (3 notes), twice.
    render(s, 2 + 3 + 0.2);
    // ...and then it loops back to the first pattern (the last note, at 5 s).
    expect(velocities).toEqual([1, 1, 1, 1, 1, 0.8, 0.8, 1, 0.8, 0.8, 1]);
  });

  it('a chain slot plays in its own pattern mode', () => {
    const s = makeSynth({
      'arp.mode': ArpMode.seq,
      'arp.chain.on': 1,
      'arp.chain.len': 1,
      'arp.chain.s1.pat': CHAIN_PATTERNS.indexOf('Chord Chops'),
      'arp.chain.s1.rep': 1,
      'global.tempo': 120,
    });
    const notes: number[] = [];
    (s as unknown as { play: (n: number, v: number) => void }).play = (n) => void notes.push(n);
    s.noteOn(48, 1);
    s.noteOn(55, 1);
    render(s, 1);
    // Chord Chops is a Chord pattern: both held notes sound, not just the lowest.
    expect(notes).toContain(48);
    expect(notes).toContain(55);
  });

  it('turning the chain on mid-pass starts slot A at the next pass boundary and counts it in full', () => {
    const s = makeSynth({
      'arp.mode': ArpMode.seq,
      'arp.chain.len': 2,
      'arp.chain.s1.pat': CHAIN_PATTERNS.indexOf('Four on the Floor'),
      'arp.chain.s2.pat': CHAIN_PATTERNS.indexOf('Waltz Time'),
      'arp.chain.s1.rep': 1,
      'arp.chain.s2.rep': 1,
      'global.tempo': 120,
    });
    const chain = s as unknown as { chainWaiting: boolean; chainSlot: number };
    s.noteOn(48, 1);
    render(s, 0.5); // part-way through the arpeggiator's own pattern
    s.setParam(pi('arp.chain.on'), 1);
    let boundary = -1;
    let slotB = -1;
    for (let t = 0; t < 8; t += 0.05) {
      render(s, 0.05);
      if (boundary < 0 && !chain.chainWaiting && t > 0) boundary = t;
      if (boundary >= 0 && slotB < 0 && chain.chainSlot === 1) slotB = t;
    }
    expect(boundary).toBeGreaterThan(0);
    // Slot A (Four on the Floor, 16 × 125 ms) plays its full pass before slot B.
    expect(slotB - boundary).toBeGreaterThan(1.8);
    expect(slotB - boundary).toBeLessThan(2.3);
  });
});
