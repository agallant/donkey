import { describe, expect, it } from 'vitest';
import { GUARD, LoadGuard } from '../src/dsp/guard';
import { MAX_VOICES } from '../src/dsp/params';
import { PARAMS } from '../src/dsp/params';
import { makeSynth, seededRandom } from './helpers';

const paramIndex = (id: string) => PARAMS.findIndex((d) => d.id === id);

const WINDOW = 0.032; // one stats message from the worklet

/** Feeds the guard `seconds` of readings at this load; returns the last cap. */
function run(g: LoadGuard, load: number | (() => number), seconds: number, sounding = 8): number {
  let cap = g.cap;
  for (let t = 0; t < seconds; t += WINDOW) cap = g.update((typeof load === 'number' ? load : load()) * WINDOW, WINDOW, sounding);
  return cap;
}

describe('overload protection', () => {
  it('ignores a short spike', () => {
    const g = new LoadGuard();
    run(g, 0.3, 2);
    run(g, 1.5, 1); // a second of overload
    expect(run(g, 0.3, 10)).toBe(0);
  });

  it('ignores a load hovering just under the limit, even with noisy readings', () => {
    const g = new LoadGuard();
    const r = seededRandom(3);
    // A 1 ms clock rounds each 32 ms reading by up to a millisecond either way.
    expect(run(g, () => 0.84 + (r() * 2 - 1) * (1 / 32), 60)).toBe(0);
  });

  it('sheds a quarter of the voices after a sustained overload, and more if it lasts', () => {
    const g = new LoadGuard();
    expect(run(g, 1.2, 1.2 + GUARD.holdHigh, 8)).toBe(6);
    expect(run(g, 1.2, GUARD.holdHigh + 0.1, 6)).toBe(4);
    expect(run(g, 1.5, 20, 4)).toBe(GUARD.floor); // never below the floor
  });

  it('gives voices back one at a time once there is room, then lets go', () => {
    const g = new LoadGuard();
    run(g, 1.2, 4, 8);
    const capped = g.cap;
    expect(capped).toBeGreaterThan(0);
    expect(run(g, 0.3, GUARD.holdLow + 1)).toBe(capped + 1);
    expect(run(g, 0.3, GUARD.holdLow * MAX_VOICES * 2)).toBe(0);
  });

  it('does nothing when turned off, and turning it off lifts a limit', () => {
    const g = new LoadGuard();
    run(g, 1.2, 4);
    expect(g.cap).toBeGreaterThan(0);
    g.setEnabled(false);
    expect(g.cap).toBe(0);
    expect(run(g, 2, 30)).toBe(0);
    expect(g.load).toBeGreaterThan(1.5); // the meter still reads
  });

  it('the synth keeps to the limit and fades out the voices above it', () => {
    const s = makeSynth({ 'voice.count': 8 });
    for (let n = 60; n < 68; n++) s.noteOn(n, 1);
    expect(s.voices.filter((v) => v.gate).length).toBe(8);
    s.setVoiceCap(3);
    expect(s.voices.filter((v) => v.gate).length).toBe(3);
    for (let n = 70; n < 75; n++) s.noteOn(n, 1);
    expect(s.voices.filter((v) => v.gate).length).toBeLessThanOrEqual(3);
    expect(s.alloc.check()).toEqual([]);
    s.setVoiceCap(0);
    for (let n = 80; n < 88; n++) s.noteOn(n, 1);
    expect(s.voices.filter((v) => v.gate).length).toBe(8);
  });

  it('a whole-millisecond clock needs a reading past real time before it acts', () => {
    const g = new LoadGuard(true);
    // Up to a tenth too high for as long as it likes (a 10 ms buffer locked to the millisecond grid).
    expect(run(g, 1.0, 10)).toBe(0);
    expect(run(g, 1.2, 2)).toBe(6);
    expect(new LoadGuard(false).coarse).toBe(false);
  });

  it('a limit keeps the poly voices it allows when a global mono voice holds voice 0', () => {
    // Global Mono with Voices 1: part 2 plays Poly in the pool after the mono voice.
    const s = makeSynth({ 'voice.mode': 1, 'voice.count': 1, 'osc2.on': 1, 'osc2.part': 1, 'part2.voice': 1 });
    s.noteOn(60, 1);
    const poly = s.voices.findIndex((v) => v.gate && v.partMask === 2);
    expect(poly).toBe(1);
    s.setVoiceCap(2);
    expect(s.voices[1].gate).toBe(true);
    expect(s.alloc.check()).toEqual([]);
  });

  it('turning Voices down keeps the poly voice after a global mono voice', () => {
    const s = makeSynth({ 'voice.mode': 1, 'voice.count': 2, 'osc2.on': 1, 'osc2.part': 1, 'part2.voice': 1 });
    s.noteOn(60, 1);
    expect(s.voices[1].gate && s.voices[1].partMask === 2).toBe(true);
    s.setParam(paramIndex('voice.count'), 1);
    expect(s.voices[1].gate).toBe(true);
    expect(s.alloc.check()).toEqual([]);
  });
});

