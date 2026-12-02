// Favourite and recently used presets (by name), kept in localStorage next to the user presets.

import { storage } from '../ui/storage';

const FAV_KEY = 'donkey.v1.favourites';
const RECENT_KEY = 'donkey.v1.recent';
export const RECENT_LIMIT = 10;

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);

export class Favourites {
  private favs: Set<string>;
  private recents: string[];

  constructor() {
    this.favs = new Set(strings(storage.get(FAV_KEY)));
    this.recents = strings(storage.get(RECENT_KEY)).slice(0, RECENT_LIMIT);
  }

  has(name: string): boolean {
    return this.favs.has(name);
  }

  /** Flips a favourite. Returns whether it is one now. */
  toggle(name: string): boolean {
    const on = !this.favs.delete(name);
    if (on) this.favs.add(name);
    storage.set(FAV_KEY, [...this.favs]);
    return on;
  }

  /** Most recently loaded first. */
  get recent(): readonly string[] {
    return this.recents;
  }

  touch(name: string): void {
    this.recents = [name, ...this.recents.filter((n) => n !== name)].slice(0, RECENT_LIMIT);
    storage.set(RECENT_KEY, this.recents);
  }

  /** Keeps the lists tidy when a preset is deleted. */
  forget(name: string): void {
    this.favs.delete(name);
    this.recents = this.recents.filter((n) => n !== name);
    storage.set(FAV_KEY, [...this.favs]);
    storage.set(RECENT_KEY, this.recents);
  }
}

/** Whether a preset matches a search box (name, category, tags: every word must appear somewhere). */
export function matchesSearch(query: string, name: string, category: string, tags: readonly string[] = []): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [name, category, ...tags].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}
