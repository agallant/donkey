import { describe, expect, it } from 'vitest';
import { P } from '../src/dsp/layout';
import { encodeSample } from '../src/dsp/grains';
import { OSC_TYPE, defaultValues, morphKeeps, morphPosition, morphValue, paramDef, pi } from '../src/dsp/params';
import { parseBank } from '../src/presets/patch';
import { blend } from '../src/ui/morph';
import { Store } from '../src/ui/store';
import { makeSynth, render } from './helpers';

const target = (set: Record<string, number>) => {
  const v = defaultValues();
  for (const [id, x] of Object.entries(set)) v[pi(id)] = x;
  return v;
};

describe('Preset morph', () => {
  it('glides knobs (exponential ones by the knob) and switches choices halfway', () => {
    const cut = paramDef('f1.cutoff');
    expect(morphValue(cut, 100, 10000, 0.5)).toBeCloseTo(1000, 3); // halfway in pitch, not in Hz
    expect(morphValue(paramDef('amp.pan'), -1, 1, 0.25)).toBeCloseTo(-0.5, 9);
    const type = paramDef('osc1.type');
    expect(morphValue(type, 1, 3, 0.49)).toBe(1);
    expect(morphValue(type, 1, 3, 0.5)).toBe(3);
    expect(morphValue(cut, 100, 10000, 0)).toBe(100);
    expect(morphValue(cut, 100, 10000, 1)).toBe(10000);
  });

  it('leaves the macros, tempo, scale keys and its own settings alone', () => {
    for (const id of ['macro1', 'global.tempo', 'key.scale', 'morph.amount', 'morph.src']) expect(morphKeeps(id)).toBe(true);
    for (const id of ['f1.cutoff', 'osc1.type', 'fx.reverb.mix', 'lfo1.pt3']) expect(morphKeeps(id)).toBe(false);
  });

  it('plays the blend, follows its control and lets later edits change its own side', () => {
    const s = makeSynth({ 'f1.cutoff': 200, 'morph.amount': 0.5 });
    s.setMorph(target({ 'f1.cutoff': 2000, macro1: 1, 'global.tempo': 60 }));
    render(s, 128 / s.sr);
    expect(s.morph).toBe(0.5);
    expect(s.params[P.filter[0].cutoff]).toBeCloseTo(Math.sqrt(200 * 2000), 0);
    expect(s.params[P.macro[0]]).toBe(0); // kept
    expect(s.params[P.tempo]).toBe(120); // kept
    // Morph By the mod wheel adds to the knob.
    s.setParam(P.morphSrc, 1);
    s.modWheel = 0.5;
    render(s, 128 / s.sr);
    expect(s.morph).toBe(1);
    expect(s.params[P.filter[0].cutoff]).toBeCloseTo(2000, 2);
    // An edit changes the sound's own side of the blend.
    s.modWheel = 0;
    s.setParam(P.filter[0].cutoff, 2000);
    render(s, 128 / s.sr);
    expect(s.params[P.filter[0].cutoff]).toBeCloseTo(2000, 2);
    // No target: the sound's own settings.
    s.setParam(P.filter[0].cutoff, 300);
    s.setMorph(null);
    expect(s.morph).toBe(0);
    expect(s.params[P.filter[0].cutoff]).toBeCloseTo(300, 3);
  });

  it('is saved with the patch, undone like any edit, and read back from files', () => {
    const store = new Store();
    store.setMorph({ name: 'Bright', values: target({ 'f1.cutoff': 9000 }) });
    const patch = store.snapshot();
    expect(patch.morph?.name).toBe('Bright');
    expect(patch.morph?.values['f1.cutoff']).toBe(9000);
    const [back] = parseBank(JSON.stringify(patch));
    expect(back.morph?.values['f1.cutoff']).toBe(9000);
    store.undo();
    expect(store.morph).toBe(null);
    store.redo();
    expect(store.morph?.name).toBe('Bright');
    store.load(back);
    expect(store.morph?.values[pi('f1.cutoff')]).toBe(9000);
    // Keeping a blend makes it the sound, with no target left.
    store.keepMorph(blend(store.values, store.morph!.values, 1));
    expect(store.morph).toBe(null);
    expect(store.get('f1.cutoff')).toBe(9000);
  });

  it('starts a note under the voice mode the morph has just moved to', () => {
    // Poly into Mono: moving the morph and playing a note before the next block must not start the
    // note in Poly and then cut it off when the block applies Mono.
    const s = makeSynth({ 'voice.mode': 0 });
    s.setMorph(target({ 'voice.mode': 1 }));
    render(s, 128 / s.sr);
    s.setParam(P.morphAmount, 1);
    s.noteOn(60, 1);
    render(s, 128 / s.sr);
    expect(s.params[P.voiceMode]).toBe(1);
    expect(s.activeVoices).toBe(1);
  });

  it('keeps a recording the target plays when saving, though this side moved off it', () => {
    const snd = encodeSample(Float32Array.from({ length: 4000 }, (_, i) => Math.sin(i / 10)));
    const store = new Store();
    store.setUserTable(0, snd);
    store.set(pi('osc1.type'), OSC_TYPE.basic);
    expect(store.snapshot().tables).toBeUndefined();
    store.setMorph({ name: 'Grains', values: target({ 'osc1.type': OSC_TYPE.sample }) });
    expect(store.snapshot().tables).toEqual({ osc1: snd });
  });

  it('is as far in as the knob plus what Morph By follows', () => {
    const v = target({ 'morph.amount': 0.25, 'morph.src': 2, macro1: 0.5 });
    expect(morphPosition(v, { wheel: 0, aux: 0, xy: [0.5, 0.5] })).toBe(0.75);
    v[pi('morph.src')] = 1;
    expect(morphPosition(v, { wheel: 1, aux: 0, xy: [0.5, 0.5] })).toBe(1);
    v[pi('morph.src')] = 0;
    expect(morphPosition(v, { wheel: 1, aux: 1, xy: [1, 1] })).toBe(0.25);
  });
});
