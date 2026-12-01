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
