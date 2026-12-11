// Which parameters the matrix modulates, and how far: drives the teal rings on knobs. While a
// note plays, also where the modulation has them right now (a dot on the ring).

import { DESTS, LFO_COUNT, MOD_SLOTS, SRC, pi, syncBeats } from '../dsp/params';
import type { Store } from './store';

export interface ModRange {
  /** Lowest and highest offset from the knob position, in knob units (0..1 span). */
  lo: number;
  hi: number;
}

const BIPOLAR_ALWAYS = new Set<number>([SRC.key, SRC.bend, SRC.random, SRC.alternate, SRC.stepA, SRC.stepB]);

export class ModMap {
  private ranges = new Map<number, ModRange>();
  private listeners = new Map<number, Set<(r: ModRange | undefined) => void>>();
  private queued = false;
  /** Each slot's knob (or -1), as of the last recompute. */
  private slotTarget: number[] = new Array<number>(MOD_SLOTS).fill(-1);
  /** Live offsets by knob, from the engine's latest report. */
  private live = new Map<number, number>();
  private liveListeners = new Map<number, Set<(offset: number | undefined) => void>>();

  constructor(private store: Store) {
    const watched = [] as number[];
    for (let s = 1; s <= MOD_SLOTS; s++) for (const f of ['src', 'dst', 'amt', 'via']) watched.push(pi(`mod${s}.${f}`));
    for (let l = 1; l <= LFO_COUNT; l++) watched.push(pi(`lfo${l}.polarity`), pi(`lfo${l}.mode`), pi(`lfo${l}.sync`));
    for (const i of watched) store.watch(i, () => this.schedule());
    this.recompute();
  }

  /** Range [min, max] a source can take. */
  private sourceRange(src: number): [number, number] {
    if (src === SRC.none) return [0, 0];
    if (src >= SRC.lfo1 && src < SRC.lfo1 + LFO_COUNT) {
      return this.store.values[pi(`lfo${src - SRC.lfo1 + 1}.polarity`)] === 1 ? [0, 1] : [-1, 1];
    }
    return BIPOLAR_ALWAYS.has(src) ? [-1, 1] : [0, 1];
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.recompute();
    });
  }

  /**
   * The knob a destination moves, or null. LFO rate targets move the LFO's Rate knob in
   * knob units (its exponential range matches the modulation scale), but only in Retrigger
   * mode: a Free LFO is shared by all voices and ignores per-voice rate modulation.
   */
  private targetOf(dest: (typeof DESTS)[number]): number | null {
    if (dest.kind === 'param' && dest.param) return pi(dest.param);
    if (dest.kind === 'lfoRate') {
      // The Rate knob is the base only for a free-running LFO: synced, the tempo sets it.
      const l = dest.index + 1;
      const v = this.store.values;
      return v[pi(`lfo${l}.mode`)] === 0 && syncBeats(v[pi(`lfo${l}.sync`)]) === 0 ? pi(`lfo${l}.rate`) : null;
    }
    return null;
  }

  private recompute(): void {
    const v = this.store.values;
    const next = new Map<number, ModRange>();
    this.slotTarget.fill(-1);
    for (let s = 1; s <= MOD_SLOTS; s++) {
      const src = v[pi(`mod${s}.src`)];
      const dest = DESTS[v[pi(`mod${s}.dst`)]];
      const amt = v[pi(`mod${s}.amt`)];
      if (!src || !dest || amt === 0) continue;
      const target = this.targetOf(dest);
      if (target === null) continue;
      const [a, b] = this.sourceRange(src);
      const via = v[pi(`mod${s}.via`)];
      const [c, d] = via ? this.sourceRange(via) : [1, 1];
      const products = [a * c, a * d, b * c, b * d].map((x) => x * amt);
      const index = target;
      this.slotTarget[s - 1] = target;
      const r = next.get(index) ?? { lo: 0, hi: 0 };
      r.lo += Math.min(...products);
      r.hi += Math.max(...products);
      next.set(index, r);
    }
    const changed = new Set<number>([...this.ranges.keys(), ...next.keys()]);
    this.ranges = next;
    for (const i of changed) this.listeners.get(i)?.forEach((l) => l(next.get(i)));
  }

  /**
   * The engine's latest report of what each slot adds (null when no note plays, or an engine
   * that doesn't report it): moves the live dots.
   */
  setLive(slots: ArrayLike<number> | null): void {
    const next = new Map<number, number>();
    if (slots) {
      for (let s = 0; s < MOD_SLOTS; s++) {
        const t = this.slotTarget[s];
        if (t >= 0) next.set(t, (next.get(t) ?? 0) + (slots[s] ?? 0));
      }
    }
    for (const i of new Set([...this.live.keys(), ...next.keys()])) {
      const v = next.get(i);
      if (v !== this.live.get(i)) this.liveListeners.get(i)?.forEach((l) => l(v));
    }
    this.live = next;
  }

  /** Calls back now and whenever the live offset of a parameter changes (undefined: none). */
  watchLive(index: number, l: (offset: number | undefined) => void): void {
    let set = this.liveListeners.get(index);
    if (!set) this.liveListeners.set(index, (set = new Set()));
    set.add(l);
    l(this.live.get(index));
  }

  /** Calls back now and whenever the modulation range of a parameter changes. */
  watch(index: number, l: (r: ModRange | undefined) => void): void {
    let set = this.listeners.get(index);
    if (!set) this.listeners.set(index, (set = new Set()));
    set.add(l);
    l(this.ranges.get(index));
  }
}

let shared: ModMap | null = null;
export const setModMap = (m: ModMap) => {
  shared = m;
};
export const modMap = () => shared;
