// The patch being edited: values, change notifications and auto-save to localStorage.

import { PARAMS, PARAM_COUNT, defaultValues, pi, sanitize } from '../dsp/params';
import { INIT } from '../presets/factory';
import { type Patch, cleanMacros, cleanTags, patchToValues, valuesToPatchValues } from '../presets/patch';
import { storage } from './storage';

type Listener = (value: number) => void;

const CURRENT_KEY = 'donkey.v1.current';
const HISTORY_LIMIT = 100;
/** Edits closer together than this (e.g. one knob drag) undo as one step. */
const GESTURE_MS = 600;

interface Snapshot {
  values: Float32Array;
  name: string;
  category: string;
  tags: string[];
  macros: string[];
  dirty: boolean;
}

export class Store {
  readonly values: Float32Array = defaultValues();
  name = INIT.name;
  category = INIT.category;
  tags: string[] = [];
  /** Names for Macro 1–4 (blank = the default "Macro n"). */
  macroNames: string[] = [];
  /** Edited since load/save. */
  dirty = false;
  private subs = new Map<number, Set<Listener>>();
  private paramHooks = new Set<(index: number) => void>();
  private patchHooks = new Set<() => void>();
  private saveTimer = 0;
  private past: Snapshot[] = [];
  private future: Snapshot[] = [];
  private gestureTimer = 0;
  private inGesture = false;
  /** Controls currently being dragged (several fingers can drag at once). */
  private drags = 0;
  private heldCaptured = false;
  private historyHooks = new Set<() => void>();

  constructor() {
    const saved = storage.get<Patch>(CURRENT_KEY);
    if (saved && saved.values) {
      this.values.set(patchToValues(saved));
      this.name = String(saved.name ?? 'Init');
      this.category = String(saved.category ?? 'User');
      this.tags = cleanTags(saved.tags);
      this.macroNames = cleanMacros(saved.macros);
      this.dirty = Boolean((saved as Patch & { dirty?: boolean }).dirty);
    } else {
      this.values.set(patchToValues(INIT));
    }
  }

  get(id: string): number {
    return this.values[pi(id)];
  }

  set(index: number, value: number): void {
    const v = sanitize(PARAMS[index], value);
    if (this.values[index] === v) return;
    this.checkpoint(true);
    this.values[index] = v;
    this.dirty = true;
    this.subs.get(index)?.forEach((l) => l(v));
    this.paramHooks.forEach((h) => h(index));
    this.scheduleSave();
  }

  setId(id: string, value: number): void {
    this.set(pi(id), value);
  }

  /** Subscribe to one parameter; the listener is called right away with the current value. */
  watch(index: number, l: Listener): () => void {
    let set = this.subs.get(index);
    if (!set) this.subs.set(index, (set = new Set()));
    set.add(l);
    l(this.values[index]);
    return () => set.delete(l);
  }

  onParam(h: (index: number) => void): void {
    this.paramHooks.add(h);
  }

  onPatch(h: () => void): void {
    this.patchHooks.add(h);
  }

  load(patch: Patch): void {
    this.loadValues(patchToValues(patch), patch.name, patch.category, patch.tags, patch.macros);
  }

  /** Replaces every value at once (one engine update instead of hundreds). Undoable. */
  loadValues(values: ArrayLike<number>, name: string, category: string, tags: string[] = [], macros: string[] = []): void {
    this.checkpoint(false);
    this.apply({ values: Float32Array.from(values), name, category, tags: cleanTags(tags), macros: cleanMacros(macros), dirty: false });
  }

  /** Replaces every value as one undoable edit that leaves the preset marked as changed. */
  edit(values: ArrayLike<number>, name = this.name, category = this.category): void {
    this.checkpoint(false);
    this.apply({ values: Float32Array.from(values), name, category, tags: this.tags, macros: this.macroNames, dirty: true });
  }

  /**
   * Like edit(), but only the values that differ are changed and sent to the engine one by one,
   * so held notes keep sounding. Use it for changes that aren't a whole new sound.
   */
  editParams(values: ArrayLike<number>): void {
    const changed: number[] = [];
    for (let i = 0; i < PARAM_COUNT; i++) if (sanitize(PARAMS[i], values[i]) !== this.values[i]) changed.push(i);
    if (!changed.length) return;
    this.checkpoint(false);
    this.heldCaptured = false;
    for (const i of changed) this.values[i] = sanitize(PARAMS[i], values[i]);
    this.dirty = true;
    this.historyHooks.forEach((h) => h());
    for (const i of changed) {
      this.subs.get(i)?.forEach((l) => l(this.values[i]));
      this.paramHooks.forEach((h) => h(i));
    }
    this.scheduleSave();
  }

  // ---- Undo / redo ----------------------------------------------------------------------------

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  onHistory(h: () => void): void {
    this.historyHooks.add(h);
  }

  undo(): void {
    const prev = this.past.pop();
    if (!prev) return;
    this.endGesture();
    this.future.push(this.capture());
    this.apply(prev);
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.endGesture();
    this.past.push(this.capture());
    this.apply(next);
  }

  private capture(): Snapshot {
    return { values: this.values.slice(), name: this.name, category: this.category, tags: this.tags, macros: this.macroNames, dirty: this.dirty };
  }

  /**
   * Records the state before a change. Successive knob moves within GESTURE_MS share one
   * checkpoint; a patch load always gets its own.
   */
  private checkpoint(gesture: boolean): void {
    if (gesture && this.drags > 0) {
      // Inside an explicit drag: one checkpoint for the whole drag, however long it pauses.
      if (!this.heldCaptured) {
        this.heldCaptured = true;
        this.push();
      }
      return;
    }
    if (!gesture || !this.inGesture) this.push();
    if (gesture) {
      this.inGesture = true;
      clearTimeout(this.gestureTimer);
      this.gestureTimer = setTimeout(() => this.endGesture(), GESTURE_MS);
    } else {
      this.endGesture();
    }
  }

  private push(): void {
    this.past.push(this.capture());
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
    this.historyHooks.forEach((h) => h());
  }

  /**
   * A control is being dragged: everything until the matching endDrag() undoes as one step.
   * Overlapping drags (two fingers) share that step; it closes when the last one ends.
   */
  beginDrag(): void {
    if (this.drags++ === 0) {
      this.endGesture();
      this.heldCaptured = false;
    }
  }

  endDrag(): void {
    if (this.drags === 0) return;
    if (--this.drags === 0) {
      this.heldCaptured = false;
      this.endGesture();
    }
  }

  private endGesture(): void {
    clearTimeout(this.gestureTimer);
    this.inGesture = false;
  }

  private apply(snap: Snapshot): void {
    // After an undo, redo or load mid-drag, the next movement needs a fresh checkpoint.
    this.heldCaptured = false;
    for (let i = 0; i < PARAM_COUNT; i++) this.values[i] = sanitize(PARAMS[i], snap.values[i]);
    this.name = snap.name;
    this.category = snap.category;
    this.tags = snap.tags;
    this.macroNames = snap.macros;
    this.dirty = snap.dirty;
    this.historyHooks.forEach((h) => h());
    for (let i = 0; i < PARAM_COUNT; i++) this.subs.get(i)?.forEach((l) => l(this.values[i]));
    this.patchHooks.forEach((h) => h());
    this.scheduleSave();
  }

  /** The current state as a patch. */
  snapshot(name = this.name, category = this.category, tags = this.tags): Patch {
    const patch: Patch = { name, category, values: valuesToPatchValues(this.values) };
    if (tags.length) patch.tags = tags.slice();
    if (this.macroNames.some(Boolean)) patch.macros = this.macroNames.slice();
    return patch;
  }

  markSaved(name: string, category: string, tags = this.tags): void {
    this.name = name;
    this.category = category;
    this.tags = cleanTags(tags);
    this.dirty = false;
    this.patchHooks.forEach((h) => h());
    this.scheduleSave();
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      storage.set(CURRENT_KEY, { ...this.snapshot(), dirty: this.dirty });
    }, 400);
  }
}
