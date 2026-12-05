// Overload protection. The worklet reports how long each stretch of audio took to render against
// how long it lasts; when the synth stays close to running out of time for a while, this lowers
// the voice limit a step, and raises it back slowly once there is plenty of room again.
//
// It is deliberately slow to act: a short spike (another app waking up, a garbage collection on
// a busy page) passes without effect, and only a sustained overload, the kind that would crackle,
// costs voices. The player can turn it off entirely (About → Performance).

import { MAX_VOICES } from './params';

export const GUARD = {
  /** Smoothing time for the load reading, in seconds. */
  smooth: 0.5,
  /** Load (share of real time spent rendering) above which the guard starts counting. */
  high: 0.9,
  /**
   * The same, when the only clock is Date.now (whole milliseconds, as in audio worklets without
   * performance.now). Audio is rendered in bursts tied to the device's buffer, often a whole
   * number of milliseconds, so the rounding need not average out: a 10 ms buffer can read up to a
   * tenth too high for as long as it likes. Only a reading past real time then counts.
   */
  highCoarse: 1.1,
  /** How long the load must stay above `high` before a step down, in seconds. */
  holdHigh: 1.5,
  /** Load below which the guard starts counting towards a step back up. */
  low: 0.55,
  /** How long the load must stay below `low` before each step up, in seconds. */
  holdLow: 6,
  /** The guard never limits below this many voices. */
  floor: 2,
};

export class LoadGuard {
  /** Smoothed load: the share of real time spent rendering (1 = no time to spare). */
  load = 0;
  /** The voice limit it currently imposes, or 0 for none. */
  cap = 0;
  enabled = true;
  private over = 0;
  private under = 0;

  /** @param coarse whether readings come from a whole-millisecond clock (see GUARD.highCoarse). */
  constructor(readonly coarse = false) {}

  /**
   * One reading: `busy` seconds spent rendering `span` seconds of audio, with `sounding` voices
   * playing. Returns the voice limit to apply (0 for none).
   */
  update(busy: number, span: number, sounding: number): number {
    if (!(span > 0) || !Number.isFinite(busy)) return this.cap;
    const a = 1 - Math.exp(-span / GUARD.smooth);
    this.load += a * (Math.max(0, busy / span) - this.load);
    if (!this.enabled) {
      this.cap = 0;
      this.over = this.under = 0;
      return 0;
    }
    if (this.load > (this.coarse ? GUARD.highCoarse : GUARD.high)) {
      this.over += span;
      this.under = 0;
    } else if (this.load < GUARD.low) {
      this.under += span;
      this.over = 0;
    } else this.over = this.under = 0;
    if (this.over >= GUARD.holdHigh) {
      // A quarter fewer voices than are sounding (or than the limit already is).
      const from = this.cap > 0 ? Math.min(this.cap, Math.max(sounding, GUARD.floor)) : Math.max(sounding, GUARD.floor);
      this.cap = Math.max(GUARD.floor, Math.floor(from * 0.75));
      this.over = 0;
    } else if (this.cap > 0 && this.under >= GUARD.holdLow) {
      this.cap = this.cap + 1 >= MAX_VOICES ? 0 : this.cap + 1;
      this.under = 0;
    }
    return this.cap;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.cap = 0;
      this.over = this.under = 0;
    }
  }
}
