import { describe, expect, it } from 'vitest';
import { PARAMS, pi } from '../src/dsp/params';
import { FACTORY } from '../src/presets/factory';
import { checkPatch, parseBank, patchToValues, toBankFile, valuesToPatchValues } from '../src/presets/patch';
import { TARGET_DB, TOLERANCE_DB, allFinite, loadTables, loudness, makeSynth, peak, render, rms } from './helpers';

describe('factory presets', () => {
  it('have unique names and only valid values', () => {
    expect(new Set(FACTORY.map((p) => p.name)).size).toBe(FACTORY.length);
    for (const p of FACTORY) expect(checkPatch(p), p.name).toEqual([]);
  });

  for (const p of FACTORY) {
    it(`"${p.name}" makes a sane sound`, () => {
      const s = makeSynth();
      const values = patchToValues(p);
      s.setAll(values);
      loadTables(s);
      for (const n of [48, 55, 60, 64]) s.noteOn(n, 0.9);
      const { L, R } = render(s, 1.2);
      expect(allFinite(L) && allFinite(R)).toBe(true);
      expect(rms(L) + rms(R), 'audible').toBeGreaterThan(0.002);
      expect(Math.max(peak(L), peak(R)), 'not clipping wildly').toBeLessThan(3);
    });

    it(`"${p.name}" is about as loud as the others`, () => {
      // If this fails after editing a preset, run `npm run levels` to re-trim.
      expect(Math.abs(loudness(patchToValues(p)) - TARGET_DB)).toBeLessThan(TOLERANCE_DB);
    });
  }
});

describe('patch files', () => {
  it('round-trips through a bank file', () => {
    const values = patchToValues(FACTORY[3]);
    const text = JSON.stringify(toBankFile([{ name: 'X', category: 'User', values: valuesToPatchValues(values) }]));
    const [back] = parseBank(text);
    const again = patchToValues(back);
    for (let i = 0; i < PARAMS.length; i++) expect(again[i], PARAMS[i].id).toBeCloseTo(values[i], 4);
  });

  it('rejects junk with a readable error', () => {
    expect(() => parseBank('nope')).toThrow(/JSON/);
    expect(() => parseBank('{"hello":1}')).toThrow(/not a Donkey/);
  });

  it('ignores unknown parameters and clamps values', () => {
    const v = patchToValues({ values: { 'no.such': 3, 'f1.res': 7, 'f1.type': 'Comb +' } });
    expect(v[pi('f1.res')]).toBe(1);
    expect(v[pi('f1.type')]).toBe(8);
  });
});

describe('multis', () => {
  it('counts the parts a patch plays', async () => {
    const { partsUsed } = await import('../src/presets/patch');
    expect(partsUsed({ values: {} })).toBe(1);
    expect(partsUsed({ values: { 'osc2.on': 1, 'osc2.part': 'B' } })).toBe(2);
    // An oscillator that is off doesn't make a part; noise does.
    expect(partsUsed({ values: { 'osc2.on': 0, 'osc2.part': 'B', 'noise.level': 0.3, 'noise.part': 'C' } })).toBe(2);
  });

  it('the band pack lives in the Multi category and every multi really uses several parts', async () => {
    const { FACTORY } = await import('../src/presets/factory');
    const { partsUsed } = await import('../src/presets/patch');
    const multis = FACTORY.filter((p) => p.category === 'Multi');
    expect(multis.length).toBeGreaterThan(0);
    for (const p of multis) expect(partsUsed(p), p.name).toBeGreaterThan(1);
  });

  it('every part of every multi sounds when a chord spanning the keyboard is held', async () => {
    const { FACTORY } = await import('../src/presets/factory');
    const { partsUsed } = await import('../src/presets/patch');
    for (const p of FACTORY.filter((x) => x.category === 'Multi')) {
      const s = makeSynth();
      s.setAll(patchToValues(p));
      loadTables(s);
      for (const n of [48, 55, 60, 64, 67]) s.noteOn(n, 0.9);
      let heard = 0;
      render(s, 2, () => {
        for (const v of s.voices) if (v.gate) heard |= v.partMask;
      });
      let bits = 0;
      while (heard) {
        bits += heard & 1;
        heard >>= 1;
      }
      expect(bits, p.name).toBe(partsUsed(p));
    }
  });
});
