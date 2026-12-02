import { describe, expect, it } from 'vitest';
import { Favourites, matchesSearch } from '../src/presets/favourites';
import { FACTORY } from '../src/presets/factory';
import { MAX_TAGS, TAGS, cleanMacros, cleanTags, parseBank, toBankFile } from '../src/presets/patch';
import { FACTORY_META } from '../src/presets/meta';
import { Store } from '../src/ui/store';

describe('tags', () => {
  it('cleans untrusted tags', () => {
    expect(cleanTags(['  Warm ', 'warm', 7, '', 'x'.repeat(40)])).toEqual(['Warm', 'x'.repeat(20)]);
    expect(cleanTags('nope')).toEqual([]);
    // Known tags take their canonical spelling so filters match; custom ones stay as written.
    expect(cleanTags(['warm', 'WIDE', 'my own'])).toEqual(['Warm', 'Wide', 'my own']);
    expect(cleanTags(TAGS.slice(0, 10))).toHaveLength(MAX_TAGS);
    expect(cleanMacros(['A', 3, 'B'.repeat(30), 'D', 'E'])).toEqual(['A', '', 'B'.repeat(14), 'D']);
  });

  it('every factory preset is described with known tags', () => {
    const known = new Set<string>(TAGS);
    for (const name of Object.keys(FACTORY_META)) expect(FACTORY.some((p) => p.name === name), `${name} exists`).toBe(true);
    for (const p of FACTORY) {
      if (p.category === 'Init') continue;
      expect(p.tags?.length, `${p.name} has tags`).toBeGreaterThanOrEqual(2);
      for (const t of p.tags ?? []) expect(known.has(t), `${p.name}: ${t}`).toBe(true);
    }
  });

  it('survives a bank file round trip', () => {
    const [p] = parseBank(JSON.stringify(toBankFile([{ name: 'X', category: 'Pad', tags: ['Warm', 'Wide'], macros: ['Open', ''], values: {} }])));
    expect(p.tags).toEqual(['Warm', 'Wide']);
    expect(p.macros).toEqual(['Open', '']);
  });

  it('keeps tags and macro names through load, undo and save', () => {
    const s = new Store();
    s.load({ name: 'T', category: 'Pad', tags: ['Soft'], macros: ['Open'], values: {} });
    expect(s.tags).toEqual(['Soft']);
    expect(s.snapshot().macros).toEqual(['Open']);
    s.load({ name: 'U', category: 'Lead', values: {} });
    expect(s.tags).toEqual([]);
    s.undo();
    expect(s.tags).toEqual(['Soft']);
    expect(s.macroNames).toEqual(['Open']);
  });
});

describe('search and favourites', () => {
  it('matches every word against name, category and tags', () => {
    expect(matchesSearch('warm pad', 'Savanna Pad', 'Pad', ['Warm'])).toBe(true);
    expect(matchesSearch('warm bass', 'Savanna Pad', 'Pad', ['Warm'])).toBe(false);
    expect(matchesSearch('', 'Anything', 'Lead')).toBe(true);
    expect(matchesSearch('SAV', 'Savanna Pad', 'Pad')).toBe(true);
  });

  it('tracks favourites and a de-duplicated recent list', () => {
    const f = new Favourites();
    expect(f.toggle('A')).toBe(true);
    expect(f.has('A')).toBe(true);
    expect(f.toggle('A')).toBe(false);
    for (const n of ['a', 'b', 'c', 'a']) f.touch(n);
    expect(f.recent.slice(0, 3)).toEqual(['a', 'c', 'b']);
    f.forget('a');
    expect(f.recent).not.toContain('a');
  });
});
