import { describe, expect, it } from 'vitest';
import { bounceLength, renderSynthSteps, wrapLoop } from '../src/audio/bounce';
import { ArpMode } from '../src/dsp/arp';
import { defaultValues, pi } from '../src/dsp/params';
import { Synth } from '../src/dsp/synth';
import { makeSynth } from './helpers';

describe('Bounce to WAV', () => {
  it('lays the tail over the start of the loop', () => {
    const ch = Float32Array.from([1, 2, 3, 4, 10, 20, 30, 40, 100]);
    expect(Array.from(wrapLoop(ch, 4))).toEqual([111, 22, 33, 44]);
    expect(Array.from(wrapLoop(Float32Array.from([1, 2]), 2))).toEqual([1, 2]);
  });

  it('is as long as the bars at the patch tempo, with room for the tails', () => {
    const v = defaultValues();
    v[pi('global.tempo')] = 120;
    const { loop, tail } = bounceLength(v, 2, 48000);
    expect(loop).toBe(4 * 48000);
    expect(tail).toBeGreaterThan(0.25 * 48000);
    expect(tail).toBeLessThanOrEqual(8 * 48000);
  });

  it('plays the pattern from the top of the beat, and lets go at the loop end', () => {
    const synth: Synth = makeSynth({ 'arp.mode': ArpMode.up, 'global.tempo': 120, 'env1.release': 0.05 });
    const loop = 48000; // two beats at 120
    const run = renderSynthSteps(synth, [60, 64, 67], loop, 24000);
    let r = run.next();
    while (!r.done) r = run.next();
    const { left, right } = r.value;
    const energy = (a: Float32Array, from: number, to: number) => {
      let e = 0;
      for (let i = from; i < to; i++) e += a[i] * a[i];
      return e;
    };
    // Sound from the very first block: the first step starts on the beat, not after a wait.
    expect(energy(left, 0, 1024) + energy(right, 0, 1024)).toBeGreaterThan(0);
    expect(energy(left, 0, loop)).toBeGreaterThan(0);
    // Released at the end: well past the release, nothing is left.
    expect(energy(left, loop + 12000, loop + 24000)).toBeLessThan(1e-6);
    expect(synth.transport).toBe(null);
  });
});
