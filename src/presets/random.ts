// "Surprise me": mutate the current sound a little, or roll a new one, within the parts of the
// patch you choose. Results stay musical: the amp level and global settings are never touched,
// oscillator levels are kept in proportion, envelopes can't be silent and filters can't choke.

import {
  ADDITIVE_SHAPES,
  DEST_NAMES,
  FM_RATIOS,
  FT,
  HARMONICS,
  MOD_SLOTS,
  OSC_COUNT,
  OSC_TYPE,
  PARAMS,
  SOURCES,
  TABLE_HOME,
  TABLE_NAMES,
  fromNorm,
  pi,
  toNorm,
} from '../dsp/params';

export const SECTIONS = ['osc', 'filter', 'env', 'matrix', 'fx', 'seq'] as const;
export type Section = (typeof SECTIONS)[number];
export const SECTION_LABELS: Record<Section, string> = {
  osc: 'Oscillators',
  filter: 'Filters',
  env: 'Envelopes & LFOs',
  matrix: 'Matrix',
  fx: 'Effects',
  seq: 'Sequence',
};

export interface RandomOptions {
  /** Mutate nudges what is there; Roll builds something new. */
  mode: 'mutate' | 'roll';
  /** 0..1: how far a mutation strays, or how wild a roll can get. */
  amount: number;
  sections: readonly Section[];
}

export const DEFAULT_RANDOM: RandomOptions = { mode: 'mutate', amount: 0.3, sections: ['osc', 'filter', 'env', 'matrix', 'seq'] };

/** Which part of the patch a parameter belongs to; null means randomising never touches it. */
export function sectionOf(id: string): Section | null {
  if (/^osc\d\./.test(id)) return /\.(route|retrig|part)$/.test(id) ? null : 'osc';
  if (id.startsWith('noise.')) return /^noise\.(route|part)$/.test(id) ? null : 'osc';
  if (/^f\d\./.test(id)) return 'filter';
  if (/^(env|lfo)\d\./.test(id)) return 'env';
  if (/^mod\d+\./.test(id)) return 'matrix';
  if (id.startsWith('fx.')) return 'fx';
  if (id === 'arp.steps' || id === 'arp.swing' || /^arp\.s\d+\./.test(id)) return 'seq';
  return null;
}

const MUSICAL_FILTERS = [1, 2, 2, 3, 4, 10];
/** Which oscillator parameters matter for each type (others are left alone). */
function relevantOsc(id: string, values: ArrayLike<number>): boolean {
  const m = /^(osc\d)\.(.+)$/.exec(id);
  if (!m) return true;
  const type = values[pi(`${m[1]}.type`)];
  const name = m[2];
  if (/^(shape|pw)$/.test(name)) return type === OSC_TYPE.basic;
  if (/^fm/.test(name)) return type === OSC_TYPE.fm;
  if (/^add/.test(name)) return type === OSC_TYPE.additive;
  if (/^(grain|density|spray|scan)$/.test(name)) return type === OSC_TYPE.sample;
  if (/^(table|pos)$/.test(name)) return type === OSC_TYPE.table || (name === 'pos' && (type === OSC_TYPE.additive || type === OSC_TYPE.sample));
  if (/^warp/.test(name)) return type !== OSC_TYPE.fm && type !== OSC_TYPE.sample;
  return true;
}

export function randomize(current: Float32Array, opts: RandomOptions = DEFAULT_RANDOM, rnd: () => number = Math.random): Float32Array {
  const v = current.slice();
  const sections = new Set(opts.sections);
  const amount = Math.max(0, Math.min(1, opts.amount));
  // Mutating by nothing changes nothing: no nudges and no safety adjustments either.
  if (opts.mode === 'mutate' && amount === 0) return v;
  const set = (id: string, x: number) => {
    v[pi(id)] = x;
  };
  const get = (id: string) => v[pi(id)];
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const range = (a: number, b: number) => a + (b - a) * rnd();
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const chance = (p: number) => rnd() < p;

  if (opts.mode === 'roll') {
    // Start the chosen parts from their defaults, then build them up.
    PARAMS.forEach((d, i) => {
      const s = sectionOf(d.id);
      if (s && sections.has(s)) v[i] = d.def;
    });
    if (sections.has('osc')) rollOscillators(set, pick, range, chance, rnd, amount);
    if (sections.has('filter')) rollFilter(set, pick, range, amount, rnd);
    if (sections.has('env')) rollEnvelopes(set, range, rnd, chance);
    if (sections.has('matrix')) rollMatrix(set, pick, range, rnd, amount);
    if (sections.has('fx')) rollFx(set, range, chance, pick);
    if (sections.has('seq')) rollSequence(set, pick, range, chance, amount);
  } else {
    // Mutate: nudge each parameter in knob space, so a "small" change sounds small everywhere.
    PARAMS.forEach((d, i) => {
      const s = sectionOf(d.id);
      if (!s || !sections.has(s) || s === 'matrix' || s === 'seq') return;
      if (s === 'osc' && !relevantOsc(d.id, current)) return;
      if (d.kind === 'choice' || d.kind === 'bool') {
        if (/\.on$/.test(d.id) && !d.id.startsWith('fx.')) return; // which oscillators play stays as is
        if (d.kind === 'bool') {
          if (chance(amount * 0.12)) v[i] = v[i] ? 0 : 1;
        } else if (chance(/\.type$/.test(d.id) && d.id.startsWith('osc') ? amount * amount * 0.25 : amount * 0.3)) {
          // An oscillator never becomes a Sample one here: it would have no sound to play.
          v[i] = /^f\d\.type$/.test(d.id)
            ? v[i] === 0
              ? 0
              : pick(MUSICAL_FILTERS)
            : /^osc\d\.type$/.test(d.id)
              ? pickType(rnd)
              : Math.floor(rnd() * (d.max + 1));
        }
        return;
      }
      if (d.kind === 'int') {
        if (chance(amount)) v[i] = fromNorm(d, Math.max(0, Math.min(1, toNorm(d, v[i]) + gauss() * amount * 0.3)));
        return;
      }
      v[i] = fromNorm(d, Math.max(0, Math.min(1, toNorm(d, v[i]) + gauss() * amount * 0.3)));
    });
    if (sections.has('osc')) {
      // An oscillator that changed type needs settings for its new type.
      for (let o = 1; o <= OSC_COUNT; o++) {
        const k = `osc${o}`;
        if (get(`${k}.type`) !== current[pi(`${k}.type`)]) fillType(set, pick, range, chance, rnd, amount, k, get(`${k}.type`));
      }
    }
    if (sections.has('matrix')) mutateMatrix(v, rnd, amount, gauss, pick, chance);
    if (sections.has('seq')) mutateSequence(v, rnd, amount, pick, chance);
  }
  keepMusical(v, sections);
  return v;
}

/** Picks an oscillator type: mostly wavetables, with a fair share of the others. */
function pickType(rnd: () => number): number {
  const r = rnd();
  return r < 0.6 ? OSC_TYPE.table : r < 0.75 ? OSC_TYPE.basic : r < 0.9 ? OSC_TYPE.fm : OSC_TYPE.additive;
}

/** Gives an oscillator a type and sensible settings for it. */
function fillType(
  set: (id: string, x: number) => void,
  pick: <T>(xs: readonly T[]) => T,
  range: (a: number, b: number) => number,
  chance: (p: number) => boolean,
  rnd: () => number,
  amount: number,
  k: string,
  type: number,
): void {
  set(`${k}.type`, type);
  if (type === OSC_TYPE.table) {
    const t = Math.floor(rnd() * TABLE_NAMES.length);
    set(`${k}.table`, t);
    set(`${k}.pos`, chance(0.5) ? (TABLE_HOME[t] ?? 0.5) : rnd());
  } else if (type === OSC_TYPE.basic) {
    set(`${k}.shape`, pick([0, 1, 2, 2, 3]));
    set(`${k}.pw`, range(0.2, 0.8));
  } else if (type === OSC_TYPE.fm) {
    set(`${k}.fmRatio`, FM_RATIOS.indexOf(pick([1, 2, 2, 3, 3.5, 4, 1.41])));
    set(`${k}.fmIndex`, range(0.1, 0.35 + amount * 0.35));
    set(`${k}.fmFeedback`, chance(0.3) ? range(0, 0.4) : 0);
  } else {
    const shapes = Object.values(ADDITIVE_SHAPES);
    const a = pick(shapes);
    const b = pick(shapes);
    for (let h = 1; h <= HARMONICS; h++) {
      set(`${k}.addA${h}`, Math.max(0, Math.min(1, a(h) * range(0.7, 1.15))));
      set(`${k}.addB${h}`, Math.max(0, Math.min(1, b(h) * range(0.7, 1.15))));
    }
    set(`${k}.pos`, rnd());
    set(`${k}.addTilt`, range(-0.4, 0.4));
  }
}

function rollOscillators(
  set: (id: string, x: number) => void,
  pick: <T>(xs: readonly T[]) => T,
  range: (a: number, b: number) => number,
  chance: (p: number) => boolean,
  rnd: () => number,
  amount: number,
): void {
  const oscs = 1 + Math.min(OSC_COUNT - 1, Math.floor(rnd() * (1.5 + amount * 2.5)));
  for (let o = 1; o <= oscs; o++) {
    const k = `osc${o}`;
    set(`${k}.on`, 1);
    set(`${k}.level`, o === 1 ? 0.75 : range(0.3, 0.6));
    set(`${k}.octave`, o === 1 ? 0 : pick([-1, 0, 0, 1]));
    set(`${k}.semi`, o === 1 ? 0 : pick([0, 0, 0, 7, -5, 12]));
    set(`${k}.fine`, o === 1 ? 0 : range(-12, 12));
    fillType(set, pick, range, chance, rnd, amount, k, pickType(rnd));
    if (chance(0.25 + amount * 0.25)) {
      set(`${k}.warpMode`, 1 + Math.floor(rnd() * 4));
      set(`${k}.warp`, range(0, 0.3 + amount * 0.3));
    }
    if (chance(0.4)) {
      set(`${k}.unison`, pick([2, 3, 4]));
      set(`${k}.detune`, range(0.05, 0.35));
    }
  }
}

function rollFilter(
  set: (id: string, x: number) => void,
  pick: <T>(xs: readonly T[]) => T,
  range: (a: number, b: number) => number,
  amount: number,
  rnd: () => number,
): void {
  set('f1.type', pick(MUSICAL_FILTERS));
  set('f1.cutoff', 200 * Math.pow(40, rnd()));
  set('f1.res', range(0, 0.3 + amount * 0.4));
  set('f1.env', range(-0.1, 0.5));
}

function rollEnvelopes(
  set: (id: string, x: number) => void,
  range: (a: number, b: number) => number,
  rnd: () => number,
  chance: (p: number) => boolean,
): void {
  const pluck = chance(0.4);
  const pad = !pluck && chance(0.5);
  set('env1.attack', pad ? range(0.2, 1.5) : range(0.001, 0.03));
  set('env1.decay', range(0.1, 1.5));
  set('env1.sustain', pluck ? 0 : range(0.4, 1));
  set('env1.release', pad ? range(0.8, 3) : range(0.05, 0.6));
  set('env2.decay', range(0.1, 1));
  set('env2.sustain', range(0, 0.6));
  set('env3.decay', range(0.1, 1.2));
  set('env3.sustain', range(0, 0.4));
  for (let l = 1; l <= 2; l++) {
    set(`lfo${l}.rate`, 0.05 * Math.pow(160, rnd()));
    set(`lfo${l}.shape`, Math.floor(rnd() * 7));
  }
}

const MOD_SOURCES = ['Env 3', 'LFO 1', 'LFO 2', 'Velocity', 'X 1', 'Y 1', 'Mod Wheel', 'Random'];
const MOD_TARGETS = DEST_NAMES.filter((n) => /Position|Warp|Cutoff|Resonance|Pan|FM Index|Pulse Width/.test(n) && !/Osc 4|F2/.test(n));

/** Cutoff is easy to close completely, so routings to it stay moderate. */
function safeAmount(dst: number, amt: number): number {
  return /Cutoff/.test(DEST_NAMES[dst] ?? '') ? Math.max(-0.3, Math.min(0.3, amt)) : amt;
}

function rollMatrix(
  set: (id: string, x: number) => void,
  pick: <T>(xs: readonly T[]) => T,
  range: (a: number, b: number) => number,
  rnd: () => number,
  amount: number,
): void {
  const slots = 1 + Math.floor(rnd() * (2 + amount * 4));
  for (let s = 1; s <= slots; s++) {
    set(`mod${s}.src`, SOURCES.indexOf(pick(MOD_SOURCES) as (typeof SOURCES)[number]));
    const dst = DEST_NAMES.indexOf(pick(MOD_TARGETS));
    set(`mod${s}.dst`, dst);
    set(`mod${s}.amt`, safeAmount(dst, range(-0.3 - amount * 0.3, 0.3 + amount * 0.3)));
  }
}

function mutateMatrix(
  v: Float32Array,
  rnd: () => number,
  amount: number,
  gauss: () => number,
  pick: <T>(xs: readonly T[]) => T,
  chance: (p: number) => boolean,
): void {
  const amt = (s: number) => pi(`mod${s}.amt`);
  let active = 0;
  for (let s = 1; s <= MOD_SLOTS; s++) {
    if (v[amt(s)] === 0) continue;
    active++;
    v[amt(s)] = Math.max(-1, Math.min(1, v[amt(s)] + gauss() * amount * 0.4));
    if (chance(amount * 0.2)) v[pi(`mod${s}.dst`)] = DEST_NAMES.indexOf(pick(MOD_TARGETS));
    if (amount > 0) v[amt(s)] = safeAmount(v[pi(`mod${s}.dst`)], v[amt(s)]);
    if (chance(amount * 0.1)) v[amt(s)] = 0; // drop a routing
  }
  // A big mutation may add a routing in a free slot.
  if (chance(amount * 0.4) && active < MOD_SLOTS) {
    for (let s = 1; s <= MOD_SLOTS; s++) {
      if (v[amt(s)] !== 0) continue;
      v[pi(`mod${s}.src`)] = SOURCES.indexOf(pick(MOD_SOURCES) as (typeof SOURCES)[number]);
      v[pi(`mod${s}.dst`)] = DEST_NAMES.indexOf(pick(MOD_TARGETS));
      v[amt(s)] = safeAmount(v[pi(`mod${s}.dst`)], (rnd() * 2 - 1) * (0.2 + amount * 0.3));
      break;
    }
  }
}

function rollFx(
  set: (id: string, x: number) => void,
  range: (a: number, b: number) => number,
  chance: (p: number) => boolean,
  pick: <T>(xs: readonly T[]) => T,
): void {
  // Zero to two effects, with mixes that leave the dry sound in charge.
  const chosen = new Set<string>();
  for (let i = 0; i < 2; i++) if (chance(0.6)) chosen.add(pick(['chorus', 'phaser', 'delay', 'reverb']));
  for (const fx of chosen) {
    set(`fx.${fx}.on`, 1);
    set(`fx.${fx}.mix`, range(0.15, 0.4));
  }
}

function rollSequence(
  set: (id: string, x: number) => void,
  pick: <T>(xs: readonly T[]) => T,
  range: (a: number, b: number) => number,
  chance: (p: number) => boolean,
  amount: number,
): void {
  const steps = pick([8, 12, 16, 16, 24, 32]);
  set('arp.steps', steps);
  let on = 0;
  for (let s = 1; s <= steps; s++) {
    const play = s === 1 || chance(0.7);
    set(`arp.s${s}.on`, play ? 1 : 0);
    if (play) on++;
    set(`arp.s${s}.tr`, chance(0.3 + amount * 0.3) ? pick([-12, -5, 5, 7, 12]) : 0);
    set(`arp.s${s}.vel`, s % 4 === 1 ? 1 : range(0.5, 0.9));
  }
  if (on < 3) set('arp.s5.on', 1);
}

function mutateSequence(v: Float32Array, rnd: () => number, amount: number, pick: <T>(xs: readonly T[]) => T, chance: (p: number) => boolean): void {
  const steps = Math.round(v[pi('arp.steps')]);
  let on = 0;
  for (let s = 1; s <= steps; s++) {
    const onId = pi(`arp.s${s}.on`);
    if (s > 1 && chance(amount * 0.4)) v[onId] = v[onId] ? 0 : 1;
    if (v[onId]) on++;
    const tr = pi(`arp.s${s}.tr`);
    if (chance(amount * 0.4)) v[tr] = chance(0.4) ? 0 : pick([-12, -7, -5, 5, 7, 12]);
    const vel = pi(`arp.s${s}.vel`);
    if (chance(amount * 0.5)) v[vel] = Math.max(0.3, Math.min(1, v[vel] + (rnd() - 0.5) * amount));
  }
  // Never leave a pattern that is nearly all rests.
  for (let s = 1; on < Math.min(2, steps) && s <= steps; s++) {
    if (!v[pi(`arp.s${s}.on`)]) {
      v[pi(`arp.s${s}.on`)] = 1;
      on++;
    }
  }
  v[pi('arp.swing')] = Math.max(0, Math.min(0.75, v[pi('arp.swing')] + (rnd() - 0.5) * amount * 0.3));
}

/** Keeps a randomised patch playable: something sounds, in proportion, and the filter isn't shut. */
function keepMusical(v: Float32Array, sections: ReadonlySet<Section>): void {
  const get = (id: string) => v[pi(id)];
  const set = (id: string, x: number) => {
    v[pi(id)] = x;
  };
  if (sections.has('osc')) {
    let sum = 0;
    let any = false;
    for (let o = 1; o <= OSC_COUNT; o++) {
      if (get(`osc${o}.on`) > 0.5) {
        any = true;
        sum += get(`osc${o}.level`);
        // FM can be harsh at full tilt.
        if (get(`osc${o}.type`) === OSC_TYPE.fm) {
          set(`osc${o}.fmIndex`, Math.min(0.8, get(`osc${o}.fmIndex`)));
          set(`osc${o}.fmFeedback`, Math.min(0.7, get(`osc${o}.fmFeedback`)));
        }
      }
    }
    if (!any) {
      set('osc1.on', 1);
      sum = get('osc1.level');
    }
    // If what is playing is nearly silent, lift the first oscillator that is actually on.
    const first = [1, 2, 3, 4].find((o) => get(`osc${o}.on`) > 0.5) ?? 1;
    if (get(`osc${first}.level`) < 0.3 && sum < 0.6) {
      sum += 0.6 - get(`osc${first}.level`);
      set(`osc${first}.level`, 0.6);
    }
    if (sum > 1.5) {
      const k = 1.5 / sum;
      for (let o = 1; o <= OSC_COUNT; o++) if (get(`osc${o}.on`) > 0.5) set(`osc${o}.level`, get(`osc${o}.level`) * k);
    }
  }
  if (sections.has('filter')) {
    for (const f of ['f1', 'f2']) {
      const type = get(`${f}.type`);
      if (type === 0) continue;
      set(`${f}.res`, Math.min(0.9, get(`${f}.res`)));
      // Keep the cutoff where it leaves something to hear: a low-pass shut tight, or a band-pass or
      // high-pass parked above most of a note's energy, would silence the patch.
      const cutoff = get(`${f}.cutoff`);
      if ((type === FT.lp12 || type === FT.lp24) && cutoff < 150) set(`${f}.cutoff`, 150);
      if (type === FT.bp && cutoff > 2500) set(`${f}.cutoff`, 2500);
      if ((type === FT.hp12 || type === FT.hp24) && cutoff > 1500) set(`${f}.cutoff`, 1500);
    }
  }
  if (sections.has('env')) {
    // An amp envelope that never opens or dies at once would be silent.
    if (get('env1.sustain') < 0.05 && get('env1.decay') < 0.08) set('env1.decay', 0.25);
    if (get('env1.attack') > 2) set('env1.attack', 2);
  }
}
