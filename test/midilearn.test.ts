import { beforeEach, describe, expect, it } from 'vitest';
import { fromNorm, paramDef } from '../src/dsp/params';
import type { InputSink } from '../src/ui/input';
import { MidiParser } from '../src/ui/midi';
import { MidiLearn, paramName } from '../src/ui/midilearn';

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  } as Storage;
});

function setup(aux = 0) {
  const set: [string, number][] = [];
  const learn = new MidiLearn((id, v) => set.push([id, v]), () => aux);
  return { learn, set };
}

describe('MIDI learn', () => {
  it('ties the next controller moved to the picked knob, then follows it', () => {
    const { learn, set } = setup();
    expect(learn.handle(21, 64)).toBe(false); // nothing learned yet: not used
    learn.setActive(true);
    learn.select('f1.cutoff');
    expect(learn.handle(21, 0)).toBe(true);
    expect(learn.map.get(21)).toBe('f1.cutoff');
    expect(learn.target).toBeNull();
    learn.setActive(false);
    learn.handle(21, 127);
    expect(set.at(-1)).toEqual(['f1.cutoff', paramDef('f1.cutoff').max]);
    learn.handle(21, 64);
    // Through the knob's own curve, so a fader feels like the knob does.
    expect(set.at(-1)![1]).toBeCloseTo(fromNorm(paramDef('f1.cutoff'), 64 / 127));
  });

  it('never takes controllers with a fixed meaning, or the Aux controller', () => {
    const { learn } = setup(16);
    learn.setActive(true);
    for (const cc of [1, 64, 74, 6, 38, 100, 101, 120, 121, 123, 16]) {
      learn.select('osc1.pos');
      expect(learn.handle(cc, 10)).toBe(false);
      expect(learn.map.has(cc)).toBe(false);
    }
  });

  it('remembers pairings on the device, and forgets them on request', () => {
    const a = setup().learn;
    a.setActive(true);
    a.select('macro1');
    a.handle(30, 1);
    a.select('osc2.level');
    a.handle(31, 1);
    expect(setup().learn.map).toEqual(new Map([[30, 'macro1'], [31, 'osc2.level']]));
    a.forget(30);
    expect(setup().learn.map).toEqual(new Map([[31, 'osc2.level']]));
    a.clear();
    expect(setup().learn.map.size).toBe(0);
  });

  it('ignores junk in storage', () => {
    store.set('donkey.midiMap', JSON.stringify({ 21: 'nope', 1: 'macro1', abc: 'macro1', 40: 'osc1.type', 41: 'macro2' }));
    expect(setup().learn.map).toEqual(new Map([[41, 'macro2']]));
  });

  it('the parser offers spare controllers to learn, after its own', () => {
    const seen: number[] = [];
    const sink = { noteOn() {}, noteOff() {}, bend() {}, wheel() {}, pressure() {}, aux() {}, sustain() {}, expression() {} } as unknown as InputSink;
    const parser = new MidiParser(sink, () => {}, () => ({ mpe: 'off', auxCc: 16 }), (cc) => (seen.push(cc), true));
    for (const cc of [1, 16, 21, 64, 74]) parser.handle([0xb0, cc, 5]);
    expect(seen).toEqual([21]);
  });

  it('names parameters with their section', () => {
    expect(paramName('osc2.pos')).toBe('Osc 2 Position');
    expect(paramName('f1.cutoff')).toBe('Filter 1 Cutoff');
    expect(paramName('part3.fx')).toBe('Part C FX Send');
    expect(paramName('macro1')).toBe('Macro 1');
  });
});
