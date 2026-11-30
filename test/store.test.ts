import { afterEach, describe, expect, it, vi } from 'vitest';
import { pi } from '../src/dsp/params';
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
