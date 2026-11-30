// User presets, kept in localStorage. Exporting a bank file is the durable backup (Safari may
// clear storage for sites that aren't added to the home screen).

import { storage } from '../ui/storage';
import type { Patch } from './patch';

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

  remove(name: string): void {
    this.items = this.items.filter((p) => p.name !== name);
    storage.set(KEY, this.items);
  }

  /** Adds imported patches, renaming on clashes. Returns how many were added. */
  import(patches: Patch[]): number {
    for (const p of patches) {
      let name = p.name || 'Imported';
      for (let n = 2; this.has(name); n++) name = `${p.name} ${n}`;
      this.items.push({ ...p, name, category: p.category || 'User' });
    }
    this.items.sort((a, b) => a.name.localeCompare(b.name));
    storage.set(KEY, this.items);
    return patches.length;
  }
}
