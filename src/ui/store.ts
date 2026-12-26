// The patch being edited: values, change notifications and auto-save to localStorage.

import { isSample } from '../dsp/grains';
import { CUSTOM_TABLE, OSC_COUNT, OSC_TYPE, PARAMS, PARAM_COUNT, PERFORMANCE_PARAMS, defaultValues, pi, sanitize } from '../dsp/params';
import { INIT } from '../presets/factory';
import { type Patch, cleanMacros, cleanMorph, cleanTags, patchTables, patchToValues, valuesToPatchValues } from '../presets/patch';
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
  tables: string[];
  morph: Morph | null;
  dirty: boolean;
}

/** A sound to morph into (Patch.morph), with every setting. */
export interface Morph {
  name: string;
  values: Float32Array;
}

/** A patch's morph target, with every setting, or null for none. */
export function patchMorph(patch: Pick<Patch, 'morph'>): Morph | null {
  const m = cleanMorph(patch.morph);
  return m ? { name: m.name, values: patchToValues(m) } : null;
}

/** Indices of the settings for how you play (scale and chord keys), which presets leave alone. */
const PERFORMANCE = new Set(PERFORMANCE_PARAMS.map(pi));
const noTables = (): string[] => Array.from({ length: OSC_COUNT }, () => '');

export class Store {
  readonly values: Float32Array = defaultValues();
  name = INIT.name;
  category = INIT.category;
  tags: string[] = [];
  /** Names for Macro 1–4 (blank = the default "Macro n"). */
  macroNames: string[] = [];
  /** Each oscillator's custom wavetable (resynth.ts), '' for none. */
  userTables: string[] = noTables();
  /** The sound this one morphs into, or null. */
  morph: Morph | null = null;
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
  private tableHooks = new Set<(osc: number) => void>();
  private saveHooks = new Set<(patch: Patch & { dirty: boolean }) => void>();
  private changeHooks = new Set<() => void>();
  private morphHooks = new Set<() => void>();

  constructor() {
    const saved = storage.get<Patch>(CURRENT_KEY);
    if (saved && saved.values) {
      this.values.set(patchToValues(saved));
      this.name = String(saved.name ?? 'Init');
      this.category = String(saved.category ?? 'User');
      this.tags = cleanTags(saved.tags);
      this.macroNames = cleanMacros(saved.macros);
      this.userTables = patchTables(saved);
      this.morph = patchMorph(saved);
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
    // How you play (scale and chord keys) isn't part of the sound: no undo step, no edited preset.
    if (PERFORMANCE.has(index)) return this.setFromHost(index, v);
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

  /**
   * A value changed outside the app (a DAW's automation, when the app runs inside the plugin):
   * shown at once, but neither an undo step nor an edit of the preset.
   */
  setFromHost(index: number, value: number): void {
    const v = sanitize(PARAMS[index], value);
    if (this.values[index] === v) return;
    this.values[index] = v;
    this.subs.get(index)?.forEach((l) => l(v));
    this.paramHooks.forEach((h) => h(index));
    this.scheduleSave();
  }

  /**
   * Takes over a saved state without making it an undo step: the plugin's project state when the
   * app opens inside it. `values` are the host's and `tables` the plugin's, which win over the
   * patch's own.
   */
  adopt(patch: Patch & { dirty?: boolean }, values: ArrayLike<number>, tables: string[] = patchTables(patch), morph: Morph | null = patchMorph(patch)): void {
    this.past = [];
    this.future = [];
    this.apply({
      values: Float32Array.from(values),
      name: String(patch.name ?? 'Init'),
      category: String(patch.category ?? 'User'),
      tags: cleanTags(patch.tags),
      macros: cleanMacros(patch.macros),
      tables,
      morph,
      dirty: Boolean(patch.dirty),
    });
  }

  /** Called when the morph target changes (loads, undo and redo included). */
  onMorph(h: () => void): void {
    this.morphHooks.add(h);
  }

  /** Makes `values` (a blend) the sound itself, without a morph target: one undoable edit. */
  keepMorph(values: ArrayLike<number>): void {
    this.checkpoint(false);
    this.apply({ ...this.capture(), values: Float32Array.from(values), morph: null, dirty: true });
  }

  /** Sets the sound to morph into (null for none), as an undoable edit. */
  setMorph(morph: Morph | null): void {
    this.checkpoint(false);
    this.apply({ ...this.capture(), morph: morph ? { name: morph.name, values: morph.values.slice() } : null, dirty: true });
  }

  /** Called with the state each time it is saved (shortly after changes settle). */
  onSave(h: (patch: Patch & { dirty: boolean }) => void): void {
    this.saveHooks.add(h);
  }

  /** Called right after every change (onSave waits for changes to settle). */
  onChange(h: () => void): void {
    this.changeHooks.add(h);
  }

  onPatch(h: () => void): void {
    this.patchHooks.add(h);
  }

  load(patch: Patch): void {
    this.loadValues(patchToValues(patch), patch.name, patch.category, patch.tags, patch.macros, patchTables(patch), patchMorph(patch));
  }

  /** Replaces every value at once (one engine update instead of hundreds). Undoable. */
  loadValues(values: ArrayLike<number>, name: string, category: string, tags: string[] = [], macros: string[] = [], tables: string[] = noTables(), morph: Morph | null = null): void {
    this.checkpoint(false);
    const next = Float32Array.from(values);
    for (const i of PERFORMANCE) next[i] = this.values[i];
    this.apply({ values: next, name, category, tags: cleanTags(tags), macros: cleanMacros(macros), tables: tables.slice(), morph, dirty: false });
  }

  /** Replaces every value as one undoable edit that leaves the preset marked as changed. */
  edit(values: ArrayLike<number>, name = this.name, category = this.category): void {
    this.checkpoint(false);
    this.apply({ values: Float32Array.from(values), name, category, tags: this.tags, macros: this.macroNames, tables: this.userTables, morph: this.morph, dirty: true });
  }

  onTables(h: (osc: number) => void): void {
    this.tableHooks.add(h);
  }

  /**
   * Gives oscillator `osc` (0-based) its own sound and switches it to that, at the start of the
   * sound: a custom wavetable (Table type, Custom table) or a recording (Sample type). One undoable edit.
   */
  setUserTable(osc: number, data: string): void {
    this.checkpoint(false);
    // Like editParams: a drag still held afterwards starts a new undo step that includes this table.
    this.heldCaptured = false;
    this.userTables = this.userTables.slice();
    this.userTables[osc] = data;
    const k = `osc${osc + 1}`;
    const changes: [number, number][] = isSample(data)
      ? [
          [pi(`${k}.type`), OSC_TYPE.sample],
          [pi(`${k}.pos`), 0],
        ]
      : [
          [pi(`${k}.type`), OSC_TYPE.table],
          [pi(`${k}.table`), CUSTOM_TABLE],
          [pi(`${k}.pos`), 0],
        ];
    this.dirty = true;
    this.tableHooks.forEach((h) => h(osc));
    for (const [i, v] of changes) {
      if (this.values[i] === v) continue;
      this.values[i] = v;
      this.subs.get(i)?.forEach((l) => l(v));
      this.paramHooks.forEach((h) => h(i));
    }
    this.historyHooks.forEach((h) => h());
    this.scheduleSave();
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
    this.apply(this.keepPerformance(prev));
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.endGesture();
    this.past.push(this.capture());
    this.apply(this.keepPerformance(next));
  }

  /** A snapshot with the scale and chord keys as they are now (they aren't undone). */
  private keepPerformance(snap: Snapshot): Snapshot {
    const values = snap.values.slice();
    for (const i of PERFORMANCE) values[i] = this.values[i];
    return { ...snap, values };
  }

  private capture(): Snapshot {
    return { values: this.values.slice(), name: this.name, category: this.category, tags: this.tags, macros: this.macroNames, tables: this.userTables, morph: this.morph, dirty: this.dirty };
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
    const tablesChanged = snap.tables.some((t, o) => t !== this.userTables[o]);
    this.userTables = snap.tables;
    const morphChanged = snap.morph !== this.morph;
    this.morph = snap.morph;
    this.dirty = snap.dirty;
    this.historyHooks.forEach((h) => h());
    for (let i = 0; i < PARAM_COUNT; i++) this.subs.get(i)?.forEach((l) => l(this.values[i]));
    this.patchHooks.forEach((h) => h());
    if (tablesChanged) for (let o = 0; o < OSC_COUNT; o++) this.tableHooks.forEach((h) => h(o));
    if (morphChanged) this.morphHooks.forEach((h) => h());
    this.scheduleSave();
  }

  /** The current state as a patch: what presets, files and share links keep, without the key settings. */
  snapshot(name = this.name, category = this.category, tags = this.tags): Patch {
    const patch = this.state(name, category, tags);
    for (const id of PERFORMANCE_PARAMS) delete patch.values[id];
    return patch;
  }

  /** The current state as a patch, the key settings too (for the session to reopen as it was). */
  private state(name = this.name, category = this.category, tags = this.tags): Patch {
    const patch: Patch = { name, category, values: valuesToPatchValues(this.values) };
    if (tags.length) patch.tags = tags.slice();
    if (this.macroNames.some(Boolean)) patch.macros = this.macroNames.slice();
    // Only sounds in use are kept: one an oscillator moved away from isn't saved with it.
    const tables: Record<string, string> = {};
    for (let o = 0; o < OSC_COUNT; o++) {
      const k = `osc${o + 1}`;
      const t = this.userTables[o];
      // The morph target plays this sound's own recordings and custom tables too, so one it uses is kept.
      const uses = (v: ArrayLike<number>) => {
        const type = v[pi(`${k}.type`)];
        return isSample(t) ? type === OSC_TYPE.sample : type === OSC_TYPE.table && v[pi(`${k}.table`)] === CUSTOM_TABLE;
      };
      if (t && (uses(this.values) || (this.morph && uses(this.morph.values)))) tables[k] = t;
    }
    if (Object.keys(tables).length) patch.tables = tables;
    if (this.morph) patch.morph = { name: this.morph.name, values: valuesToPatchValues(this.morph.values) };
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
    this.changeHooks.forEach((h) => h());
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const state = { ...this.state(), dirty: this.dirty };
      storage.set(CURRENT_KEY, state);
      this.saveHooks.forEach((h) => h(state));
    }, 400);
  }
}
