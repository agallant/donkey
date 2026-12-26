import { describe, expect, it } from 'vitest';
import { bounceLength, renderSynthSteps, wrapLoop } from '../src/audio/bounce';
import { ArpMode } from '../src/dsp/arp';
import { DIVISIONS, defaultValues, pi } from '../src/dsp/params';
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

  it('leaves room for a long synced delay and its feedback', () => {
    const v = defaultValues();
    v[pi('global.tempo')] = 60;
    for (let e = 1; e <= 4; e++) v[pi(`env${e}.release`)] = 0.01;
    v[pi('fx.reverb.on')] = 0;
    v[pi('fx.delay.on')] = 1;
    v[pi('fx.delay.sync')] = DIVISIONS.findIndex(([n]) => n === '1/1') + 1; // four seconds at 60
    v[pi('fx.delay.feedback')] = 0;
    expect(bounceLength(v, 1, 1000).tail).toBeGreaterThanOrEqual(4000);
    v[pi('fx.delay.feedback')] = 0.9;
    expect(bounceLength(v, 1, 1000).tail).toBe(8000);
    // A shorter delay whose feedback fades inside the cap: 1/4 at 120 is 0.5 s, and feedback 0.5
    // falls 60 dB in about ten repeats.
    v[pi('global.tempo')] = 120;
    v[pi('fx.delay.sync')] = DIVISIONS.findIndex(([n]) => n === '1/4') + 1;
    v[pi('fx.delay.feedback')] = 0.5;
    const repeats = Math.log(0.001) / Math.log(0.5);
    expect(bounceLength(v, 1, 1000).tail).toBe(Math.round((0.25 + 0.01 + 0.5 * (1 + repeats)) * 1000));
  });

  it('starts no new notes in the tail, even with the arp latched', () => {
    const synth: Synth = makeSynth({ 'arp.mode': ArpMode.up, 'arp.latch': 1, 'global.tempo': 120, 'env1.release': 0.05 });
    const run = renderSynthSteps(synth, [60, 64, 67], 48000, 24000);
    let r = run.next();
    while (!r.done) r = run.next();
    let e = 0;
    for (let i = 48000 + 12000; i < 72000; i++) e += r.value.left[i] * r.value.left[i];
    expect(e).toBeLessThan(1e-6);
  });
});
