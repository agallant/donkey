// User presets, kept in localStorage. Exporting a bank file is the durable backup (Safari may
// clear storage for sites that aren't added to the home screen).

import { storage } from '../ui/storage';
import { FACTORY } from './factory';
import type { Patch } from './patch';

const FACTORY_NAMES = new Set(FACTORY.map((p) => p.name));

const KEY = 'donkey.v1.user';

export class Library {
  private items: Patch[];
  constructor() {
    const saved = storage.get<Patch[]>(KEY);
    this.items = Array.isArray(saved) ? saved.filter((p) => p && typeof p.name === 'string' && p.values) : [];
  }

  get all(): readonly Patch[] {
    return this.items;
  }

  has(name: string): boolean {
    return this.items.some((p) => p.name === name);
  }

  /** Adds or replaces (by name). Returns false if storage is unavailable or full. */
  save(patch: Patch): boolean {
    const i = this.items.findIndex((p) => p.name === patch.name);
    if (i >= 0) this.items[i] = patch;
    else this.items.push(patch);
    this.items.sort((a, b) => a.name.localeCompare(b.name));
    return storage.set(KEY, this.items);
  }

  /** Removes a preset. Returns false if the change couldn't be stored (it then lasts only this session). */
  remove(name: string): boolean {
    this.items = this.items.filter((p) => p.name !== name);
    return storage.set(KEY, this.items);
  }

  /**
   * Adds imported patches, renaming any that clash with a factory or user preset.
   * @returns the patches as added (with their final names) and whether they were stored.
   */
  import(patches: Patch[]): { added: Patch[]; stored: boolean } {
    const added: Patch[] = [];
    for (const p of patches) {
      const base = p.name.trim() || 'Imported';
      let name = base;
      for (let n = 2; this.has(name) || FACTORY_NAMES.has(name); n++) name = `${base} ${n}`;
      const patch = { ...p, name, category: p.category || 'User' };
      this.items.push(patch);
      added.push(patch);
    }
    this.items.sort((a, b) => a.name.localeCompare(b.name));
    return { added, stored: storage.set(KEY, this.items) };
  }
}
