// MIDI learn: tie a hardware knob or fader (a MIDI controller number) to any knob on screen. It
// only appears once a MIDI device is connected. In learn mode, tap a knob and move a control;
// the pairing is remembered on this device, whatever patch is loaded.

import { fromNorm, hasParam, paramDef } from '../dsp/params';
import { validAuxCc } from './midi';
import { storage } from './storage';

const KEY = 'donkey.midiMap';

const GROUPS: Record<string, string> = { osc: 'Osc', f: 'Filter', env: 'Env', lfo: 'LFO', part: 'Part', fx: 'FX', amp: 'Amp', arp: 'Arp', noise: 'Noise', master: 'Master', global: '', voice: '' };
const PART_LETTERS = 'ABCD';

/** A readable name for a parameter, with its section: "Osc 1 Position", "Filter 2 Cutoff". */
export function paramName(id: string): string {
  if (!hasParam(id)) return id;
  const label = paramDef(id).label;
  const head = id.split('.')[0];
  const m = /^([a-z]+)(\d*)$/.exec(head);
  if (!m || id.indexOf('.') < 0) return label;
  const [, word, n] = m;
  if (word === 'part' && n) return `Part ${PART_LETTERS[Number(n) - 1] ?? n} ${label}`;
  const group = GROUPS[word] ?? word;
  return [group, n, label].filter(Boolean).join(' ');
}

export class MidiLearn {
  /** Controller number → parameter id. */
  readonly map = new Map<number, string>();
  /** Learn mode is on: the next controller moved is tied to `target`. */
  active = false;
  target: string | null = null;
  /** The last pairing made, for the learn bar to confirm. */
  last: { cc: number; id: string } | null = null;
  private hooks = new Set<() => void>();

  constructor(
    private setParam: (id: string, value: number) => void,
    private auxCc: () => number,
  ) {
    const saved = storage.get<Record<string, unknown>>(KEY);
    if (saved && typeof saved === 'object') {
      for (const [k, v] of Object.entries(saved)) {
        const cc = Number(k);
        if (validAuxCc(cc) && typeof v === 'string' && hasParam(v) && paramDef(v).kind !== 'choice' && paramDef(v).kind !== 'bool') this.map.set(cc, v);
      }
    }
  }

  onChange(h: () => void): void {
    this.hooks.add(h);
  }

  private changed(): void {
    this.hooks.forEach((h) => h());
  }

  private save(): void {
    storage.set(KEY, Object.fromEntries(this.map));
  }

  /** Controllers that can be learned: not ones with a fixed meaning, nor the Aux controller. */
  learnable(cc: number): boolean {
    return validAuxCc(cc) && cc !== this.auxCc();
  }

  setActive(on: boolean): void {
    this.active = on;
    this.target = null;
    this.last = null;
    this.changed();
  }

  /** In learn mode: the knob the next controller moved is tied to. */
  select(id: string): void {
    if (!this.active || !hasParam(id)) return;
    this.target = id;
    this.changed();
  }

  forget(cc: number): void {
    if (this.map.delete(cc)) {
      this.save();
      this.changed();
    }
  }

  clear(): void {
    this.map.clear();
    this.save();
    this.changed();
  }

  /** A controller moved (value 0..127). Returns whether learn mode or a pairing used it. */
  handle(cc: number, value: number): boolean {
    if (!this.learnable(cc)) return false;
    if (this.active && this.target) {
      this.map.set(cc, this.target);
      this.last = { cc, id: this.target };
      this.target = null;
      this.save();
      this.changed();
    }
    const id = this.map.get(cc);
    if (!id) return false;
    this.setParam(id, fromNorm(paramDef(id), Math.max(0, Math.min(127, value)) / 127));
    return true;
  }
}
