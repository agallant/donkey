import { describe, expect, it } from 'vitest';
import { OSC_TYPE, PARAMS, pi, toNorm } from '../src/dsp/params';
import { INIT } from '../src/presets/factory';
import { patchToValues } from '../src/presets/patch';
import { DEFAULT_RANDOM, SECTIONS, type Section, randomize, sectionOf } from '../src/presets/random';
import { allFinite, loadTables, makeSynth, peak, render, rms, seededRandom } from './helpers';

const base = () => patchToValues(INIT);
const changed = (a: Float32Array, b: Float32Array) => PARAMS.filter((_, i) => Math.abs(a[i] - b[i]) > 1e-6).map((d) => d.id);
const only = (s: Section) => ({ mode: 'mutate' as const, amount: 0.8, sections: [s] });

describe('randomizer', () => {
  it('sorts parameters into sections and never touches level, voice or global settings', () => {
    expect(sectionOf('osc2.fmIndex')).toBe('osc');
    expect(sectionOf('f1.cutoff')).toBe('filter');
    expect(sectionOf('lfo3.rate')).toBe('env');
    expect(sectionOf('mod4.amt')).toBe('matrix');
    expect(sectionOf('arp.s3.tr')).toBe('seq');
    for (const id of ['amp.level', 'amp.pan', 'voice.mode', 'global.tempo', 'master.volume', 'arp.mode', 'osc1.route', 'macro1']) {
      expect(sectionOf(id), id).toBeNull();
    }
  });

  for (const mode of ['mutate', 'roll'] as const) {
    for (const section of SECTIONS) {
      it(`${mode} of "${section}" changes only that section`, () => {
        const start = base();
        const out = randomize(start, { mode, amount: 0.8, sections: [section] }, seededRandom(5));
        const touched = changed(start, out);
        expect(touched.length, 'something changed').toBeGreaterThan(0);
        for (const id of touched) expect(sectionOf(id), id).toBe(section);
      });
    }
  }

  it('mutating by 0 changes nothing', () => {
    const start = patchToValues({ values: { 'f1.cutoff': 900, 'osc1.table': 'Formant', 'mod1.amt': 0.4, 'mod1.dst': 'F1 Cutoff' } });
    const out = randomize(start, { mode: 'mutate', amount: 0, sections: [...SECTIONS] }, seededRandom(3));
    expect(changed(start, out)).toEqual([]);
  });

  it('mutating by 0 leaves even an empty sequence and a silent patch alone', () => {
    const silent = patchToValues({ values: { 'osc1.on': 0, 'osc2.on': 1, 'osc2.level': 0, 'osc1.level': 0.75 } });
    for (let s = 1; s <= 16; s++) silent[pi(`arp.s${s}.on`)] = 0;
    const out = randomize(silent, { mode: 'mutate', amount: 0, sections: [...SECTIONS] }, seededRandom(2));
    expect(changed(silent, out)).toEqual([]);
  });

  it('lifts the oscillator that is actually on when everything playing is silent', () => {
    const silent = patchToValues({ values: { 'osc1.on': 0, 'osc1.level': 0.75, 'osc2.on': 1, 'osc2.level': 0 } });
    const out = randomize(silent, { mode: 'mutate', amount: 0.01, sections: ['osc'] }, seededRandom(2));
    expect(out[pi('osc2.level')]).toBeGreaterThan(0.2);
  });

  it('a bigger amount strays further', () => {
    const start = patchToValues({ values: { 'f1.cutoff': 900, 'f1.res': 0.3, 'env1.attack': 0.2, 'env1.decay': 0.5, 'lfo1.rate': 2 } });
    const distance = (amount: number) => {
      let total = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const out = randomize(start, { mode: 'mutate', amount, sections: ['filter', 'env'] }, seededRandom(seed));
        PARAMS.forEach((d, i) => {
          if (d.kind !== 'choice' && d.kind !== 'bool') total += Math.abs(toNorm(d, out[i]) - toNorm(d, start[i]));
        });
      }
      return total;
    };
    expect(distance(0.8)).toBeGreaterThan(distance(0.2) * 2);
  });

  it('leaves the parts of an oscillator its type does not use alone', () => {
    const start = patchToValues({ values: { 'osc1.type': 'Basic', 'osc1.shape': 'Square' } });
    for (let seed = 1; seed <= 20; seed++) {
      const out = randomize(start, only('osc'), seededRandom(seed));
      // (A mutation that switches the type rightly sets up the new type's settings.)
      if (out[pi('osc1.type')] !== start[pi('osc1.type')]) continue;
      for (const id of changed(start, out)) expect(id, id).not.toMatch(/osc1\.(fm|add|table)/);
    }
  });

  it('mutating the sequence keeps it playable', () => {
    const start = base();
    for (let seed = 1; seed <= 30; seed++) {
      const out = randomize(start, only('seq'), seededRandom(seed));
      let on = 0;
      for (let s = 1; s <= 16; s++) on += out[pi(`arp.s${s}.on`)];
      expect(on).toBeGreaterThanOrEqual(2);
    }
  });

  it('every roll is in range, finite and makes sound', () => {
    const rnd = seededRandom(99);
    for (let n = 0; n < 40; n++) {
      const out = randomize(base(), { ...DEFAULT_RANDOM, mode: 'roll', amount: n % 2 ? 1 : 0.4, sections: [...SECTIONS] }, rnd);
      PARAMS.forEach((d, i) => {
        expect(out[i], d.id).toBeGreaterThanOrEqual(d.min - 1e-6);
        expect(out[i], d.id).toBeLessThanOrEqual(d.max + 1e-6);
      });
      const s = makeSynth();
      s.setAll(out);
      loadTables(s);
      s.noteOn(52, 0.9);
      const { L } = render(s, 2);
      expect(allFinite(L)).toBe(true);
      // Slow attacks make the first moments quiet, so judge by the loudest part.
      expect(peak(L), `roll ${n} audible`).toBeGreaterThan(0.01);
      expect(peak(L)).toBeLessThan(3);
      expect(rms(L), `roll ${n} sustained`).toBeGreaterThan(0.0005);
    }
  }, 30_000); // 40 full renders: close to the default 5 s on a loaded machine

  it('rolling oscillators can pick every oscillator type', () => {
    const seen = new Set<number>();
    for (let seed = 1; seed <= 200; seed++) {
      const out = randomize(base(), { mode: 'roll', amount: 0.6, sections: ['osc'] }, seededRandom(seed));
      for (let o = 1; o <= 4; o++) if (out[pi(`osc${o}.on`)] > 0.5) seen.add(out[pi(`osc${o}.type`)]);
    }
    expect([...seen].sort()).toEqual([OSC_TYPE.basic, OSC_TYPE.table, OSC_TYPE.fm, OSC_TYPE.additive]);
  });
});
