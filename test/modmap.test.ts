import { describe, expect, it } from 'vitest';
import { DEST_NAMES, SOURCES, pi } from '../src/dsp/params';
import { ModMap } from '../src/ui/modmap';
import { slotValues } from '../src/dsp/voice';
import { SRC } from '../src/dsp/params';
import { makeSynth, render } from './helpers';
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

  it('leaves an LFO rate knob alone while that LFO is synced to the tempo', async () => {
    const s = new Store();
    for (let k = 1; k <= 16; k++) s.set(pi(`mod${k}.src`), 0);
    const m = new ModMap(s);
    let seen: { lo: number; hi: number } | undefined;
    let live: number | undefined;
    m.watch(pi('lfo2.rate'), (r) => (seen = r));
    m.watchLive(pi('lfo2.rate'), (o) => (live = o));
    s.set(pi('lfo2.mode'), 0);
    s.set(pi('lfo2.sync'), 0);
    s.set(pi('mod1.src'), SOURCES.indexOf('Mod Wheel'));
    s.set(pi('mod1.dst'), DEST_NAMES.indexOf('LFO 2 Rate (retrig)'));
    s.set(pi('mod1.amt'), 0.25);
    await Promise.resolve();
    const slots = new Array<number>(16).fill(0);
    slots[0] = 0.1;
    m.setLive(slots);
    expect(seen?.hi).toBeCloseTo(0.25);
    expect(live).toBeCloseTo(0.1);
    // Synced, the tempo sets the base rate: the knob's own value isn't what's modulated.
    s.set(pi('lfo2.sync'), 3);
    await Promise.resolve();
    m.setLive(slots);
    expect(seen).toBeUndefined();
    expect(live).toBeUndefined();
    s.set(pi('lfo2.sync'), 0);
    await Promise.resolve();
    m.setLive(slots);
    expect(seen?.hi).toBeCloseTo(0.25);
    expect(live).toBeCloseTo(0.1);
  });

  it('places the live dot where the slots that move a knob have it, and hides it with no note', async () => {
    const s = new Store();
    for (let k = 1; k <= 16; k++) s.set(pi(`mod${k}.src`), 0);
    const m = new ModMap(s);
    let live: number | undefined = 99;
    m.watchLive(pi('f1.cutoff'), (o) => (live = o));
    s.set(pi('mod1.src'), SOURCES.indexOf('LFO 1'));
    s.set(pi('mod1.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod1.amt'), 0.3);
    s.set(pi('mod3.src'), SOURCES.indexOf('Env 2'));
    s.set(pi('mod3.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod3.amt'), 0.2);
    await Promise.resolve();
    const slots = new Array<number>(16).fill(0);
    slots[0] = 0.1;
    slots[1] = 5; // a slot with no target: ignored
    slots[2] = -0.05;
    m.setLive(slots);
    expect(live).toBeCloseTo(0.05);
    m.setLive(null);
    expect(live).toBeUndefined();
  });

  it('reports what each slot adds, as the voice sums it', () => {
    const synth = makeSynth({
      'mod1.src': SRC.velocity, 'mod1.dst': DEST_NAMES.indexOf('F1 Cutoff'), 'mod1.amt': 0.5,
      'mod2.src': SRC.constant, 'mod2.dst': DEST_NAMES.indexOf('F1 Cutoff'), 'mod2.amt': -0.25, 'mod2.via': SRC.velocity,
    });
    synth.noteOn(60, 0.8);
    render(synth, 0.02);
    const out = new Array<number>(16).fill(1);
    slotValues(synth.params, synth.voices.find((v) => v.active)!.src, out);
    expect(out[0]).toBeCloseTo(0.4);
    expect(out[1]).toBeCloseTo(-0.2);
    expect(out.slice(2)).toEqual(new Array(14).fill(0));
    slotValues(synth.params, null, out);
    expect(out).toEqual(new Array(16).fill(0));
  });
});
