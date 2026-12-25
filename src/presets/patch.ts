// Patch (preset) format and conversion to and from the flat value array.
// Choice parameters are stored by label ("LP 24"), not index, so presets survive reordering.

import { OSC_COUNT, PARAMS, PARAM_COUNT, defaultValues, hasParam, paramDef, sanitize } from '../dsp/params';
import { decodeSample } from '../dsp/grains';
import { decodeUserTable } from '../dsp/resynth';

export type PatchValues = Record<string, number | string>;

export interface Patch {
  name: string;
  /** What kind of sound it is (one of CATEGORIES). */
  category: string;
  /** Up to MAX_TAGS words for how it sounds or behaves; see TAGS. Optional for older patches. */
  tags?: string[];
  /** Names for Macro 1–4 that say what each does in this patch. */
  macros?: string[];
  /** Only parameters that differ from the defaults need to be listed. */
  values: PatchValues;
  /**
   * Each oscillator's own sound, by oscillator ("osc1"…): a custom wavetable made from a sound (packed
   * by resynth.ts) or a recorded sound for the Sample type (packed by grains.ts).
   */
  tables?: Record<string, string>;
  /**
   * The sound this one morphs into (Morph and Morph By say how far): its name and its settings,
   * listed as `values` are. Its custom tables and recorded sounds aren't kept: the morph plays this
   * patch's own.
   */
  morph?: PatchMorph;
}

export interface PatchMorph {
  name: string;
  values: PatchValues;
}

/** A morph target from untrusted input, or undefined for none (or a malformed one). */
export function cleanMorph(m: unknown): PatchMorph | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  if (!o.values || typeof o.values !== 'object') return undefined;
  const values: PatchValues = {};
  for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
    if ((typeof v === 'number' || typeof v === 'string') && hasParam(k)) values[k] = v;
  }
  return { name: typeof o.name === 'string' ? o.name.slice(0, 60) : 'Morph', values };
}

export const CATEGORIES = ['Init', 'Multi', 'Bass', 'Lead', 'Keys', 'Pad', 'Pluck', 'Brass & Strings', 'Sequence', 'FX & Drums', 'User'] as const;

export const TAGS = [
  'Warm', 'Bright', 'Dark', 'Soft', 'Punchy', 'Aggressive', 'Gritty', 'Clean', 'Wide', 'Mono', 'Evolving',
  'Plucky', 'Sustained', 'Vintage', 'Modern', 'Vocal', 'Bell', 'Rhythmic', 'Ambient', 'Funky', 'Lo-fi', 'Percussive',
] as const;
export const MAX_TAGS = 6;

/** Tags from untrusted input: short trimmed strings, no repeats, at most MAX_TAGS. */
export function cleanTags(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  const out: string[] = [];
  for (const t of x) {
    const raw = typeof t === 'string' ? t.trim().slice(0, 20) : '';
    // A known tag takes its canonical spelling, so "warm" matches the Warm filter; others stay as written.
    const s = TAGS.find((k) => k.toLowerCase() === raw.toLowerCase()) ?? raw;
    if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Macro names from untrusted input: up to four short strings (blank = default name). */
export function cleanMacros(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  return x.slice(0, 4).map((m) => (typeof m === 'string' ? m.trim().slice(0, 14) : ''));
}

/** Custom tables and recorded sounds from untrusted input: only well-formed ones, on real oscillators. */
export function cleanTables(x: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!x || typeof x !== 'object') return out;
  for (let o = 1; o <= OSC_COUNT; o++) {
    const v = (x as Record<string, unknown>)[`osc${o}`];
    if (typeof v === 'string' && (decodeUserTable(v) || decodeSample(v))) out[`osc${o}`] = v;
  }
  return out;
}

/** A patch's custom tables as one string per oscillator ('' for none). */
export function patchTables(patch: Pick<Patch, 'tables'>): string[] {
  const t = cleanTables(patch.tables);
  return Array.from({ length: OSC_COUNT }, (_, o) => t[`osc${o + 1}`] ?? '');
}

function resolve(id: string, v: number | string): number | undefined {
  if (!hasParam(id)) return undefined;
  const d = paramDef(id);
  if (typeof v === 'string') {
    if (d.kind === 'bool') return v === 'On' || v === 'true' ? 1 : 0;
    const i = d.choices?.indexOf(v) ?? -1;
    if (i >= 0) return i;
    const n = Number(v);
    return Number.isFinite(n) ? sanitize(d, n) : undefined;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return sanitize(d, v);
}

/** Full value array for a patch: defaults overlaid with its values. Unknown ids are ignored. */
export function patchToValues(patch: Pick<Patch, 'values'>): Float32Array {
  const out = defaultValues();
  for (const [id, v] of Object.entries(patch.values ?? {})) {
    const r = resolve(id, v);
    if (r !== undefined) out[PARAMS.findIndex((d) => d.id === id)] = r;
  }
  return out;
}

/** Sparse patch values (only non-defaults), choices as labels. */
export function valuesToPatchValues(values: ArrayLike<number>): PatchValues {
  const out: PatchValues = {};
  for (let i = 0; i < PARAM_COUNT; i++) {
    const d = PARAMS[i];
    const v = values[i];
    if (Math.abs(v - d.def) < 1e-6) continue;
    out[d.id] = d.kind === 'choice' ? (d.choices?.[v] ?? v) : Math.round(v * 1e5) / 1e5;
  }
  return out;
}

export interface BankFile {
  format: 'donkey-bank';
  version: 1;
  patches: Patch[];
}

export function toBankFile(patches: Patch[]): BankFile {
  return { format: 'donkey-bank', version: 1, patches };
}

/** Parses an exported bank or single patch. Throws a readable Error on bad input. */
export function parseBank(text: string): Patch[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  const asPatch = (p: unknown): Patch | null => {
    if (!p || typeof p !== 'object') return null;
    const o = p as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.values || typeof o.values !== 'object') return null;
    const values: PatchValues = {};
    for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
      if ((typeof v === 'number' || typeof v === 'string') && hasParam(k)) values[k] = v;
    }
    const patch: Patch = { name: o.name.slice(0, 60), category: typeof o.category === 'string' ? o.category.slice(0, 40) : 'User', values };
    const tags = cleanTags(o.tags);
    const macros = cleanMacros(o.macros);
    const tables = cleanTables(o.tables);
    if (tags.length) patch.tags = tags;
    if (macros.some(Boolean)) patch.macros = macros;
    if (Object.keys(tables).length) patch.tables = tables;
    const morph = cleanMorph(o.morph);
    if (morph) patch.morph = morph;
    return patch;
  };
  const d = data as Record<string, unknown>;
  if (d && d.format === 'donkey-bank' && Array.isArray(d.patches)) {
    const out = d.patches.map(asPatch).filter((p): p is Patch => p !== null);
    if (!out.length) throw new Error('The bank has no usable patches.');
    return out;
  }
  const single = asPatch(d && d.format === 'donkey-patch' ? d.patch : d);
  if (single) return [single];
  throw new Error('This is not a Donkey patch or bank file.');
}

/** Problems with a patch's values (unknown ids, unknown labels). Empty when it's clean. */
export function checkPatch(patch: Pick<Patch, 'values'>): string[] {
  const problems: string[] = [];
  for (const [id, v] of Object.entries(patch.values)) {
    if (!hasParam(id)) problems.push(`unknown parameter ${id}`);
    else if (resolve(id, v) === undefined) problems.push(`bad value ${String(v)} for ${id}`);
    else if (typeof v === 'number') {
      const d = paramDef(id);
      if (v < d.min || v > d.max) problems.push(`${id} = ${v} is out of range`);
    }
  }
  return problems;
}

/** How many parts a patch plays: the distinct parts its sounding oscillators and noise are in. */
export function partsUsed(patch: Pick<Patch, 'values'>): number {
  const v = patchToValues(patch);
  const at = (id: string) => v[PARAMS.findIndex((d) => d.id === id)];
  const parts = new Set<number>();
  for (let o = 1; o <= OSC_COUNT; o++) if (at(`osc${o}.on`) > 0.5) parts.add(at(`osc${o}.part`));
  if (at('noise.level') > 0) parts.add(at('noise.part'));
  return Math.max(1, parts.size);
}
