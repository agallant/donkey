// The patch being edited: values, change notifications and auto-save to localStorage.

import { PARAMS, PARAM_COUNT, defaultValues, pi, sanitize } from '../dsp/params';
import { INIT } from '../presets/factory';
import { type Patch, patchToValues, valuesToPatchValues } from '../presets/patch';
import { storage } from './storage';

type Listener = (value: number) => void;

const CURRENT_KEY = 'donkey.v1.current';

export class Store {
  readonly values: Float32Array = defaultValues();
  name = INIT.name;
  category = INIT.category;
  /** Edited since load/save. */
  dirty = false;
  private subs = new Map<number, Set<Listener>>();
  private paramHooks = new Set<(index: number) => void>();
  private patchHooks = new Set<() => void>();
  private saveTimer = 0;

  constructor() {
    const saved = storage.get<Patch>(CURRENT_KEY);
    if (saved && saved.values) {
      this.values.set(patchToValues(saved));
      this.name = String(saved.name ?? 'Init');
      this.category = String(saved.category ?? 'User');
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
    this.loadValues(patchToValues(patch), patch.name, patch.category);
  }

  /** Replaces every value at once (one engine update instead of hundreds). */
  loadValues(values: ArrayLike<number>, name: string, category: string): void {
    for (let i = 0; i < PARAM_COUNT; i++) this.values[i] = sanitize(PARAMS[i], values[i]);
    this.name = name;
    this.category = category;
    this.dirty = false;
    for (let i = 0; i < PARAM_COUNT; i++) this.subs.get(i)?.forEach((l) => l(this.values[i]));
    this.patchHooks.forEach((h) => h());
    this.scheduleSave();
  }

  /** The current state as a patch. */
  snapshot(name = this.name, category = this.category): Patch {
    return { name, category, values: valuesToPatchValues(this.values) };
  }

  markSaved(name: string, category: string): void {
    this.name = name;
    this.category = category;
    this.dirty = false;
    this.patchHooks.forEach((h) => h());
    this.scheduleSave();
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      storage.set(CURRENT_KEY, { ...this.snapshot(), dirty: this.dirty });
    }, 400);
  }
}
