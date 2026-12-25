import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHORD_NAMES, SCALE_NAMES } from '../src/dsp/keys';
import { pi } from '../src/dsp/params';
import type { Patch } from '../src/presets/patch';
import { FACTORY } from '../src/presets/factory';
import { Store } from '../src/ui/store';

describe('Store undo / redo', () => {
  afterEach(() => vi.useRealTimers());

  it('undoes a knob gesture as one step and redoes it', () => {
    vi.useFakeTimers();
    const s = new Store();
    const cutoff = pi('f1.cutoff');
    const start = s.values[cutoff];
    for (const v of [1000, 1500, 2000]) s.set(cutoff, v); // one drag
    vi.advanceTimersByTime(1000);
    s.set(cutoff, 5000); // a separate edit
    s.undo();
    expect(s.values[cutoff]).toBe(2000);
    s.undo();
    expect(s.values[cutoff]).toBe(start);
    expect(s.canUndo).toBe(false);
    s.redo();
    s.redo();
    expect(s.values[cutoff]).toBe(5000);
    expect(s.canRedo).toBe(false);
  });

  it('keeps a whole drag as one step even when it pauses', () => {
    vi.useFakeTimers();
    const s = new Store();
    const res = pi('f1.res');
    const start = s.values[res];
    s.beginDrag();
    s.set(res, 0.3);
    vi.advanceTimersByTime(2000); // finger rests mid-drag
    s.set(res, 0.6);
    s.endDrag();
    s.set(res, 0.9); // a separate edit after the drag
    s.undo();
    expect(s.values[res]).toBeCloseTo(0.6);
    s.undo();
    expect(s.values[res]).toBeCloseTo(start);
  });

  it('checkpoints again after an undo in the middle of a drag', () => {
    const s = new Store();
    const res = pi('f1.res');
    const start = s.values[res];
    s.beginDrag();
    s.set(res, 0.3);
    s.undo(); // back to start, redo available
    s.set(res, 0.5); // still dragging
    expect(s.canRedo).toBe(false);
    s.endDrag();
    s.undo();
    expect(s.values[res]).toBeCloseTo(start);
  });

  it('keeps one step when a second finger taps another knob mid-drag', () => {
    const s = new Store();
    const res = pi('f1.res');
    const start = s.values[res];
    s.beginDrag(); // finger A
    s.set(res, 0.3);
    s.beginDrag(); // finger B touches another knob…
    s.endDrag(); // …and lifts without moving
    s.set(res, 0.6); // finger A carries on
    s.endDrag();
    s.undo();
    expect(s.values[res]).toBeCloseTo(start);
  });

  it('undoes a preset change, restoring the name', () => {
    const s = new Store();
    const before = s.name;
    s.load(FACTORY[3]);
    expect(s.name).toBe(FACTORY[3].name);
    s.undo();
    expect(s.name).toBe(before);
  });

  it('drops the redo branch after a new edit', () => {
    vi.useFakeTimers();
    const s = new Store();
    s.set(pi('f1.res'), 0.5);
    vi.advanceTimersByTime(1000);
    s.undo();
    s.set(pi('f1.res'), 0.7);
    expect(s.canRedo).toBe(false);
  });
});

describe('Store.editParams', () => {
  it('changes only what differs, reports each as a parameter change (not a new patch), and undoes', () => {
    const s = new Store();
    const next = Float32Array.from(s.values);
    const cutoff = pi('f1.cutoff');
    next[cutoff] = 1234;
    const changed: number[] = [];
    let patches = 0;
    s.onParam((i) => changed.push(i));
    s.onPatch(() => patches++);
    s.editParams(next);
    expect(changed).toEqual([cutoff]);
    expect(patches).toBe(0);
    expect(s.values[cutoff]).toBe(1234);
    s.editParams(next); // nothing differs: no change, no undo step
    expect(changed).toHaveLength(1);
    s.undo();
    expect(s.values[cutoff]).not.toBe(1234);
  });
});

describe('Store inside the plugin', () => {
  afterEach(() => vi.useRealTimers());

  it('tells of every change at once, not only once changes settle', () => {
    vi.useFakeTimers();
    const s = new Store();
    let changes = 0;
    let saves = 0;
    s.onChange(() => changes++);
    s.onSave(() => saves++);
    s.set(pi('f1.cutoff'), 1234);
    s.markSaved('Mine', 'Bass');
    expect(changes).toBe(2);
    expect(saves).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(saves).toBe(1);
  });

  it('takes the custom tables from the plugin over the saved state\'s', () => {
    const s = new Store();
    const patch = { ...FACTORY[0], tables: { osc1: 'stale' } };
    s.adopt(patch, s.values, ['fresh', '', '', '']);
    expect(s.userTables).toEqual(['fresh', '', '', '']);
  });
});

describe('Store scale and chord keys', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps them through preset loads and undo, without marking the preset edited', () => {
    vi.useFakeTimers();
    const s = new Store();
    s.load(FACTORY[1]);
    s.setId('key.scale', 2);
    s.setId('key.chord', 3);
    expect(s.dirty).toBe(false);
    expect(s.canUndo).toBe(true); // only the preset load
    s.load(FACTORY[2]);
    expect(s.get('key.scale')).toBe(2);
    expect(s.get('key.chord')).toBe(3);
    s.undo();
    expect(s.name).toBe(FACTORY[1].name);
    expect(s.get('key.scale')).toBe(2);
    s.setId('key.scale', 0);
    s.redo();
    expect(s.name).toBe(FACTORY[2].name);
    expect(s.get('key.scale')).toBe(0);
    expect(s.get('key.chord')).toBe(3);
  });

  it('leaves them out of presets, files and links, but reopens the session with them', () => {
    vi.useFakeTimers();
    const s = new Store();
    s.setId('key.root', 2);
    s.setId('key.scale', 2);
    s.setId('key.chord', 3);
    const patch = s.snapshot();
    expect(Object.keys(patch.values).filter((k) => k.startsWith('key.'))).toEqual([]);
    // The session's own save (what reopens the app as it was) keeps them.
    let saved: Patch | null = null;
    s.onSave((state) => (saved = state));
    s.setId('key.chord', 4);
    vi.advanceTimersByTime(1000);
    expect(saved!.values).toMatchObject({ 'key.root': 'D', 'key.scale': SCALE_NAMES[2], 'key.chord': CHORD_NAMES[4] });
    // And a new session opens with them (Node has no localStorage: a stand-in for this test).
    const kept = new Map<string, string>();
    const local = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    vi.stubGlobal('localStorage', local);
    try {
      s.setId('key.chord', 3);
      vi.advanceTimersByTime(1000);
      const reopened = new Store();
      expect(reopened.get('key.root')).toBe(2);
      expect(reopened.get('key.scale')).toBe(2);
      expect(reopened.get('key.chord')).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
