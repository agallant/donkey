import { describe, expect, it } from 'vitest';
import { MAX_STEPS, SCALES, builtinIndex, cleanScale, parseScl, tuningTable } from '../src/dsp/tuning';
import { makeSynth } from './helpers';

const JUST = SCALES.find((s) => s.name === 'Just intonation')!;
const QUARTER = SCALES.find((s) => s.name.startsWith('Quarter'))!;

describe('Scala files', () => {
  it('reads cents, ratios and whole numbers, skipping comments and trailing text', () => {
    const s = parseScl('! test.scl\n!\nA test scale\n 4\n!\n 100.0 a semitone\n 3/2\n 7/4\n 2\n');
    expect(s.name).toBe('A test scale');
    expect(s.cents[0]).toBeCloseTo(100);
    expect(s.cents[1]).toBeCloseTo(701.955, 2);
    expect(s.cents[2]).toBeCloseTo(968.826, 2);
    expect(s.cents[3]).toBeCloseTo(1200);
  });

  it('uses the file name when the description is blank', () => {
    expect(parseScl('\n1\n2/1\n', 'octave').name).toBe('octave');
  });

  it('refuses what is not a usable scale', () => {
    expect(() => parseScl('hello')).toThrow();
    expect(() => parseScl('x\n0\n')).toThrow(/steps/);
    expect(() => parseScl(`x\n${MAX_STEPS + 1}\n`)).toThrow(/steps/);
    expect(() => parseScl('x\n3\n100.0\n200.0\n')).toThrow(/missing/);
    expect(() => parseScl('x\n1\nabc\n')).toThrow(/step/);
    expect(() => parseScl('x\n1\n0/1\n')).toThrow();
    expect(() => parseScl('x\n1\n-100.0\n')).toThrow(/period/);
  });

  it('cleans stored scales', () => {
    expect(cleanScale(JUST)).toEqual(JUST);
    expect(cleanScale({ name: 'x', cents: [] })).toBeNull();
    expect(cleanScale({ name: 'x', cents: [100, 'y'] })).toBeNull();
    expect(cleanScale({ name: 'x', cents: [100, -5] })).toBeNull();
    expect(cleanScale('x')).toBeNull();
  });
});

describe('built-in scales', () => {
  it('are recognised by their steps, not just their name', () => {
    SCALES.forEach((s, i) => expect(builtinIndex(cleanScale(JSON.parse(JSON.stringify(s)))!)).toBe(i));
    // A one-step file that calls itself "Just intonation" isn't the built-in.
    const impostor = parseScl('Just intonation\n1\n2/1\n', 'x');
    expect(impostor.name).toBe(SCALES.find((s) => s.name === 'Just intonation')?.name);
    expect(builtinIndex(impostor)).toBe(-1);
  });
});

describe('tuning table', () => {
  it('is the key itself for equal temperament', () => {
    const t = tuningTable(null);
    for (let k = 0; k < 128; k++) expect(t[k]).toBe(k);
  });

  it('keeps the root at its usual pitch and repeats at the period', () => {
    const t = tuningTable(JUST, 0);
    expect(t[60]).toBeCloseTo(60);
    expect(t[64]).toBeCloseTo(60 + 3.8631, 3); // a pure major third
    expect(t[67]).toBeCloseTo(60 + 7.01955, 4); // a pure fifth
    expect(t[72]).toBeCloseTo(72);
    expect(t[52]).toBeCloseTo(52 - 0.1369, 3); // the E an octave down is pure too
  });

  it('moves with the root', () => {
    const t = tuningTable(JUST, 2);
    expect(t[62]).toBeCloseTo(62);
    expect(t[66]).toBeCloseTo(62 + 3.8631, 3);
    expect(t[50]).toBeCloseTo(50);
  });

  it('walks a scale of another size one step per key', () => {
    const t = tuningTable(QUARTER, 0);
    expect(t[61]).toBeCloseTo(60.5);
    expect(t[84]).toBeCloseTo(72);
    expect(t[36]).toBeCloseTo(48);
  });

  it('every built-in scale ends at the octave and rises', () => {
    for (const s of SCALES) {
      expect(s.cents.at(-1)).toBeCloseTo(1200, 3);
      for (let i = 1; i < s.cents.length; i++) expect(s.cents[i]).toBeGreaterThan(s.cents[i - 1]);
    }
  });
});

describe('a tuned synth', () => {
  it('plays tuned pitches, glides between them, and goes back to equal', () => {
    const s = makeSynth({ 'voice.glide': 0 });
    s.setTuning(tuningTable(JUST, 0));
    s.noteOn(64, 1);
    const v = s.voices.find((x) => x.active)!;
    expect(v.target).toBeCloseTo(63.8631, 3);
    expect(v.pitch).toBeCloseTo(63.8631, 3);
    s.noteOff(64);
    s.setTuning(null);
    s.noteOn(64, 1);
    expect(s.voices.find((x) => x.active && x.gate)!.target).toBe(64);
  });

  it('ignores a malformed table', () => {
    const s = makeSynth({});
    s.setTuning([1, 2, 3]);
    expect(Array.from(s.tuning)).toEqual(Array.from(tuningTable(null)));
    const bad = Array.from(tuningTable(JUST, 0));
    bad[64] = NaN;
    s.setTuning(bad);
    expect(s.tuning[64]).toBe(64);
    expect(s.tuning[67]).toBeCloseTo(67.01955, 4);
  });

  it('a mono legato glide heads for the tuned pitch', () => {
    const s = makeSynth({ 'voice.mode': 2, 'voice.glide': 0.2 });
    s.setTuning(tuningTable(JUST, 0));
    s.noteOn(60, 1);
    s.noteOn(67, 1);
    const v = s.voices.find((x) => x.active)!;
    expect(v.target).toBeCloseTo(67.01955, 4);
    expect(v.pitch).toBeCloseTo(60);
    s.noteOff(67);
    expect(v.target).toBeCloseTo(60);
  });
});
