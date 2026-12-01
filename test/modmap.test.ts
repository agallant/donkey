import { describe, expect, it } from 'vitest';
import { DEST_NAMES, SOURCES, pi } from '../src/dsp/params';
import { ModMap } from '../src/ui/modmap';
import { Store } from '../src/ui/store';

describe('ModMap', () => {
  it('reports the range the matrix can move a parameter', async () => {
    const s = new Store();
    for (let k = 1; k <= 16; k++) s.set(pi(`mod${k}.src`), 0);
    const m = new ModMap(s);
    const cutoff = pi('f1.cutoff');
    let seen: { lo: number; hi: number } | undefined;
    m.watch(cutoff, (r) => (seen = r));
    expect(seen).toBeUndefined();
    s.set(pi('mod1.src'), SOURCES.indexOf('LFO 1')); // bipolar
    s.set(pi('mod1.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod1.amt'), 0.3);
    s.set(pi('mod2.src'), SOURCES.indexOf('Env 2')); // unipolar
    s.set(pi('mod2.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod2.amt'), -0.2);
    await Promise.resolve();
    expect(seen?.lo).toBeCloseTo(-0.5);
    expect(seen?.hi).toBeCloseTo(0.3);
  });

  it('rings an LFO rate knob only while that LFO retriggers', async () => {
    const s = new Store();
    for (let k = 1; k <= 16; k++) s.set(pi(`mod${k}.src`), 0);
    const m = new ModMap(s);
    let seen: { lo: number; hi: number } | undefined;
    m.watch(pi('lfo2.rate'), (r) => (seen = r));
    s.set(pi('lfo2.mode'), 0);
    s.set(pi('mod1.src'), SOURCES.indexOf('Mod Wheel'));
    s.set(pi('mod1.dst'), DEST_NAMES.indexOf('LFO 2 Rate (retrig)'));
    s.set(pi('mod1.amt'), 0.25);
    await Promise.resolve();
    expect(seen?.hi).toBeCloseTo(0.25);
    s.set(pi('lfo2.mode'), 1); // Free
    await Promise.resolve();
    expect(seen).toBeUndefined();
  });
});
