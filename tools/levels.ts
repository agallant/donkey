// Works out the loudness trims for the factory presets and rewrites FACTORY_LEVELS in
// src/presets/meta.ts. Run with `npm run levels` after adding or changing presets.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pi } from '../src/dsp/params';
import { FACTORY_BASE } from '../src/presets/factory';
import { type Patch, patchToValues } from '../src/presets/patch';
import { TARGET_DB, loudness } from '../test/helpers';

const AMP = 'amp.level';
/** A parameter's value in the patch as written (labels resolved, defaults filled in). */
const baseOf = (p: Patch, id: string): number => patchToValues(p)[pi(id)];

const levels: Record<string, Record<string, number>> = {};
const short: string[] = [];
for (const base of FACTORY_BASE) {
  const oscs = [1, 2, 3, 4].filter((o) => baseOf(base, `osc${o}.on`) > 0.5);
  let gain = 1;
  let trim: Record<string, number> = {};
  let db = 0;
  for (let pass = 0; pass < 5; pass++) {
    const values = patchToValues({ values: { ...base.values, ...trim } });
    db = loudness(values);
    if (process.env.DEBUG_LEVELS) console.log(base.name, pass, db.toFixed(1), JSON.stringify(trim));
    if (Math.abs(db - TARGET_DB) < 0.3) break;
    gain *= Math.pow(10, (TARGET_DB - db) / 20);
    // The amp stage squares its level, so a linear gain G needs amp = base·√G.
    const ampBase = baseOf(base, AMP);
    const amp = Math.min(1, ampBase * Math.sqrt(gain));
    // Past a fully open amp, the rest of the boost goes to the oscillators (linear).
    const extra = gain / Math.pow(amp / ampBase, 2);
    trim = { [AMP]: Math.round(amp * 1000) / 1000 };
    if (extra > 1.001) for (const o of oscs) trim[`osc${o}.level`] = Math.round(Math.min(1, baseOf(base, `osc${o}.level`) * extra) * 1000) / 1000;
  }
  // The last pass may have computed a new trim without measuring it: measure what is actually written.
  db = loudness(patchToValues({ values: { ...base.values, ...trim } }));
  levels[base.name] = trim;
  if (Math.abs(db - TARGET_DB) > 1) short.push(`${base.name}: ${db.toFixed(1)} dB`);
}

const path = resolve(process.cwd(), 'src/presets/meta.ts');
const text = readFileSync(path, 'utf8');
const body = Object.entries(levels)
  .filter(([, t]) => Object.keys(t).length)
  .map(([name, t]) => `  ${JSON.stringify(name)}: ${JSON.stringify(t)},`)
  .join('\n');
const pattern = /export const FACTORY_LEVELS[^=]*=\s*\{[\s\S]*?\n\};\n/;
if (!pattern.test(text)) throw new Error('Could not find FACTORY_LEVELS in src/presets/meta.ts: nothing was written.');
const out = text.replace(pattern, `export const FACTORY_LEVELS: Record<string, Record<string, number>> = {\n${body}\n};\n`);
writeFileSync(path, out);
console.log(short.length ? `Not within 1 dB of the target:\n${short.join('\n')}` : 'All presets within 1 dB of the target.');
