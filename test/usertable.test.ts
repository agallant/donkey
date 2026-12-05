import { describe, expect, it } from 'vitest';
import { CUSTOM_TABLE, OSC_TYPE, pi } from '../src/dsp/params';
import { analyse, encodeUserTable } from '../src/dsp/resynth';
import { INIT } from '../src/presets/factory';
import { parseBank, toBankFile } from '../src/presets/patch';
import { Store } from '../src/ui/store';

const SR = 48000;
const tone = (f: number) => {
  const x = new Float32Array(SR / 2);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * f * i) / SR) + 0.3 * Math.sin((6 * Math.PI * f * i) / SR);
  return x;
};
const TABLE_A = encodeUserTable(analyse(tone(220), SR));
const TABLE_B = encodeUserTable(analyse(tone(330), SR));

describe('custom tables in the patch', () => {
  it('making one switches the oscillator to it, as one undoable step', () => {
    const s = new Store();
    s.load(INIT);
    let heard = -1;
    s.onTables((o) => (heard = o));
    s.setUserTable(1, TABLE_A);
    expect(heard).toBe(1);
    expect(s.userTables[1]).toBe(TABLE_A);
    expect(s.get('osc2.type')).toBe(OSC_TYPE.table);
    expect(s.get('osc2.table')).toBe(CUSTOM_TABLE);
    expect(s.get('osc2.pos')).toBe(0);
    expect(s.dirty).toBe(true);
    s.setUserTable(1, TABLE_B);
    s.undo();
    expect(s.userTables[1]).toBe(TABLE_A);
    s.undo();
    expect(s.userTables[1]).toBe('');
    expect(s.get('osc2.table')).not.toBe(CUSTOM_TABLE);
    s.redo();
    expect(s.userTables[1]).toBe(TABLE_A);
  });

  it('a table arriving mid-drag is its own undo step, apart from the rest of the drag', () => {
    const s = new Store();
    s.load(INIT);
    const cut = pi('f1.cutoff');
    const before = s.values[cut];
    s.beginDrag();
    s.set(cut, before * 0.5);
    const mid = s.values[cut];
    s.setUserTable(0, TABLE_A);
    s.set(cut, before * 0.25);
    s.endDrag();
    s.undo();
    // Undoing the rest of the drag keeps the table.
    expect(s.userTables[0]).toBe(TABLE_A);
    expect(s.values[cut]).toBe(mid);
    expect(mid).not.toBe(before);
  });

  it('travels in saved and exported presets, only while an oscillator plays it', () => {
    const s = new Store();
    s.load(INIT);
    s.setUserTable(0, TABLE_A);
    const patch = s.snapshot('Mine', 'User');
    expect(patch.tables).toEqual({ osc1: TABLE_A });
    const [back] = parseBank(JSON.stringify(toBankFile([patch])));
    expect(back.tables).toEqual({ osc1: TABLE_A });
    const t = new Store();
    t.load(back);
    expect(t.userTables[0]).toBe(TABLE_A);
    // Picking a built-in table again leaves the custom one out of the saved preset.
    s.set(pi('osc1.table'), 0);
    expect(s.snapshot().tables).toBeUndefined();
  });

  it('drops broken or misplaced tables from imported files', () => {
    const bank = { format: 'donkey-bank', version: 1, patches: [{ name: 'X', category: 'User', values: {}, tables: { osc1: 'u1:nope', osc9: TABLE_A, osc2: TABLE_A, osc3: 5 } }] };
    const [p] = parseBank(JSON.stringify(bank));
    expect(p.tables).toEqual({ osc2: TABLE_A });
  });

  it('loading a preset without custom tables clears them', () => {
    const s = new Store();
    s.load(INIT);
    s.setUserTable(2, TABLE_A);
    s.load(INIT);
    expect(s.userTables.every((t) => t === '')).toBe(true);
  });
});
