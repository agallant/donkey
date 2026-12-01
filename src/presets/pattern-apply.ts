// Applying a factory step pattern to a patch: only the sequencer's settings change, so any sound
// can wear any pattern.

import { type PatternDef, FACTORY_PATTERNS, PATTERN_RATES, patternData } from '../dsp/patterns';
import { ARP_DEFAULT_STEPS, ARP_MODES, ARP_STEPS, DIVISIONS, PARAMS, defaultValues, pi } from '../dsp/params';
import { type PatchValues, valuesToPatchValues } from './patch';

/** The values with the named pattern's steps, rate, gate, swing and mode laid over them. */
export function applyPattern(values: Float32Array, name: string): Float32Array {
  const def = FACTORY_PATTERNS.find((p) => p.name === name);
  const data = patternData(name);
  if (!def || !data) return values;
  const out = values.slice();
  const set = (id: string, v: number) => {
    out[pi(id)] = v;
  };
  set('arp.mode', ARP_MODES.indexOf(def.mode));
  set('arp.rate', DIVISIONS.findIndex((d) => Math.abs(d[1] - PATTERN_RATES[def.rate]) < 1e-6));
  set('arp.gate', data.gate);
  set('arp.swing', data.swing);
  set('arp.steps', data.steps);
  for (let s = 1; s <= ARP_STEPS; s++) {
    const i = s - 1;
    const inside = i < data.steps;
    set(`arp.s${s}.on`, inside ? data.on[i] : 1);
    set(`arp.s${s}.tr`, inside ? data.tr[i] : 0);
    set(`arp.s${s}.vel`, inside ? data.vel[i] : 1);
    set(`arp.s${s}.gate`, inside ? data.stepGate[i] : 1);
    set(`arp.s${s}.prob`, inside ? data.prob[i] : 1);
    set(`arp.s${s}.rat`, inside ? data.rat[i] : 1);
    set(`arp.s${s}.tie`, inside ? data.tie[i] : 0);
  }
  return out;
}

/** The pattern the sequencer settings currently match exactly, if any. */
export function currentPatternName(values: ArrayLike<number>): string | undefined {
  const blank = new Float32Array(PARAMS.length);
  blank.set(values as ArrayLike<number> as Float32Array);
  return FACTORY_PATTERNS.find((p) => {
    const applied = applyPattern(blank, p.name);
    for (let i = 0; i < PARAMS.length; i++) {
      if (PARAMS[i].id.startsWith('arp.') && !PARAMS[i].id.startsWith('arp.chain') && !/arp\.(octaves|latch)/.test(PARAMS[i].id)) {
        if (Math.abs(applied[i] - blank[i]) > 1e-6) return false;
      }
    }
    return true;
  })?.name;
}

export const defaultPatternSteps = ARP_DEFAULT_STEPS;
export type { PatternDef };

/** A factory pattern as patch values (the sequencer settings only), to spread into a preset. */
export function patternValues(name: string): PatchValues {
  const all = valuesToPatchValues(applyPattern(defaultValues(), name));
  return Object.fromEntries(Object.entries(all).filter(([id]) => id.startsWith('arp.')));
}
