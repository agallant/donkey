// Patch (preset) format and conversion to and from the flat value array.
// Choice parameters are stored by label ("LP 24"), not index, so presets survive reordering.

import { PARAMS, PARAM_COUNT, defaultValues, hasParam, paramDef, sanitize } from '../dsp/params';

export type PatchValues = Record<string, number | string>;

export interface Patch {
  name: string;
  category: string;
  /** Only parameters that differ from the defaults need to be listed. */
  values: PatchValues;
}

export const CATEGORIES = ['Init', 'Bass', 'Lead', 'Keys', 'Pad', 'Pluck', 'Brass & Strings', 'Sequence', 'FX & Drums', 'User'] as const;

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
    return { name: o.name.slice(0, 60), category: typeof o.category === 'string' ? o.category.slice(0, 40) : 'User', values };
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
