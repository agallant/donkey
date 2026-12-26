// The patch format: every sound-shaping parameter, its range and how a knob maps onto it.
// Shared by the audio worklet (which reads values by index) and the UI (which builds controls
// from these definitions), so the two can't drift apart.

import { CHORD_NAMES, KEY_NAMES, SCALE_NAMES } from './keys';
import { PATTERN_NAMES } from './patterns';

export type ParamKind = 'lin' | 'exp' | 'pow' | 'int' | 'choice' | 'bool';

export interface ParamDef {
  id: string;
  label: string;
  kind: ParamKind;
  min: number;
  max: number;
  def: number;
  /** Labels for 'choice' params; the value is the index. */
  choices?: readonly string[];
  unit?: string;
  /** Exponent for 'pow' params: plain = min + (max - min) * norm^power. */
  power?: number;
  /** Centre-detented knob (pan, bipolar amounts). */
  bipolar?: boolean;
}

export const OSC_COUNT = 4;
export const FILTER_COUNT = 2;
export const ENV_COUNT = 4;
export const LFO_COUNT = 4;
export const MOD_SLOTS = 16;
export const MAX_VOICES = 16;
export const MAX_UNISON = 8;
/** Longest step pattern; patterns default to 16 steps. */
export const ARP_STEPS = 32;
/** Pattern chain: up to this many slots, each a pattern played for some number of passes. */
export const CHAIN_SLOTS = 8;
export const CHAIN_PATTERNS = ['Current', ...PATTERN_NAMES] as const;
export const ARP_DEFAULT_STEPS = 16;

/** How an oscillator makes its sound. Table is the default so older patches are unchanged. */
export const OSC_TYPES = ['Basic', 'Table', 'FM', 'Additive', 'Sample'] as const;
export const OSC_TYPE = { basic: 0, table: 1, fm: 2, additive: 3, sample: 4 } as const;
/** Harmonics an additive oscillator can shape, in each of its two snapshots (A and B). */
export const HARMONICS = 16;
/** Spectra for the shape chips (index 0 = fundamental). */
export const ADDITIVE_SHAPES: Record<string, (h: number) => number> = {
  Sine: (h) => (h === 1 ? 1 : 0),
  Saw: (h) => 1 / h,
  Square: (h) => (h & 1 ? 1 / h : 0),
  Triangle: (h) => (h & 1 ? 1 / (h * h) : 0),
  Organ: (h) => ({ 1: 1, 2: 0.8, 3: 0.55, 4: 0.5, 6: 0.35, 8: 0.3 })[h as 1] ?? 0,
  Hollow: (h) => (h & 1 ? 1 / Math.sqrt(h) : 0),
};
/** Modulator-to-carrier frequency ratios for FM oscillators (whole numbers sound harmonic, the rest clangy). */
export const FM_RATIOS = [0.5, 1, 1.41, 2, 3, 3.5, 4, 5, 6, 7, 8, 10, 12] as const;
/** Index at full travel, in radians of phase deviation. The knob is squared so the low end is fine-grained. */
export const FM_MAX_INDEX = 12;
export const BASIC_SHAPES = ['Sine', 'Triangle', 'Saw', 'Square'] as const;
export const SHAPE = { sine: 0, triangle: 1, saw: 2, square: 3 } as const;

export const TABLE_NAMES = [
  'Analog',
  'Pulse Width',
  'Harmonic Sweep',
  'Formant',
  'Organ',
  'Sync Sweep',
  'Fold',
  'Phase Dist',
  'Odd / Even',
  'Partials',
  'Digital',
  'Comb Saw',
  'Grit',
  'Brass',
] as const;

/** Where a table sounds best to start from: applied when you pick the table. */
export const TABLE_HOME: readonly number[] = [
  0.5, // Analog: a saw
  0, // Pulse Width: a square
  0.6, // Harmonic Sweep: fairly bright
  0.25, // Formant: "E"
  0.5, // Organ: full
  0.3, // Sync Sweep
  0.35, // Fold
  0.3, // Phase Dist
  0.25, // Odd / Even
  0.35, // Partials
  0.5, // Digital
  0.4, // Comb Saw
  0.2, // Grit
  0.55, // Brass
  0, // Custom: the start of the sound
];

/** Named points along each table's Position travel, for the caption under the wave view. */
export const TABLE_WAYPOINTS: readonly (readonly { at: number; name: string }[])[] = [
  [{ at: 0, name: 'Sine' }, { at: 0.25, name: 'Triangle' }, { at: 0.5, name: 'Saw' }, { at: 0.75, name: 'Square' }, { at: 1, name: 'Narrow pulse' }],
  [{ at: 0, name: 'Square 50%' }, { at: 0.5, name: 'Pulse 26%' }, { at: 1, name: 'Pulse 2%' }],
  [{ at: 0, name: 'Dark' }, { at: 1, name: 'Bright' }],
  [{ at: 0, name: 'A' }, { at: 0.25, name: 'E' }, { at: 0.5, name: 'I' }, { at: 0.75, name: 'O' }, { at: 1, name: 'U' }],
  [{ at: 0, name: 'Mellow' }, { at: 0.25, name: 'Hollow' }, { at: 0.5, name: 'Full' }, { at: 0.75, name: 'Rock' }, { at: 1, name: 'Bright' }],
  [{ at: 0, name: 'Saw' }, { at: 1, name: 'Hard sync ×8' }],
  [{ at: 0, name: 'Soft fold' }, { at: 1, name: 'Heavy fold' }],
  [{ at: 0, name: 'Soft' }, { at: 1, name: 'Resonant' }],
  [{ at: 0, name: 'Odd harmonics' }, { at: 0.5, name: 'All (saw)' }, { at: 1, name: 'Even harmonics' }],
  [{ at: 0, name: 'Low partials' }, { at: 1, name: 'High partials' }],
  [{ at: 0, name: 'Fine steps' }, { at: 1, name: 'Coarse steps' }],
  [{ at: 0, name: 'Dense comb' }, { at: 1, name: 'Sparse comb' }],
  [{ at: 0, name: 'Rough A' }, { at: 0.33, name: 'Rough B' }, { at: 0.67, name: 'Rough C' }, { at: 1, name: 'Rough D' }],
  [{ at: 0, name: 'Mellow' }, { at: 0.5, name: 'Open' }, { at: 1, name: 'Blaring' }],
];

/** "Saw" when the position is on a named point, otherwise "Saw → Square". */
export function tableCaption(table: number, pos: number): string {
  const pts = TABLE_WAYPOINTS[table] ?? [];
  if (!pts.length) return '';
  let nearest = pts[0];
  for (const p of pts) if (Math.abs(p.at - pos) < Math.abs(nearest.at - pos)) nearest = p;
  if (Math.abs(nearest.at - pos) <= 0.035) return nearest.name;
  const before = [...pts].reverse().find((p) => p.at < pos) ?? pts[0];
  const after = pts.find((p) => p.at > pos) ?? pts[pts.length - 1];
  return before === after ? before.name : `${before.name} → ${after.name}`;
}

export const WARP_MODES = ['Off', 'Bend', 'Squeeze', 'Sync', 'Quantize', 'FM ← prev', 'Ring ← prev'] as const;
export const WARP = { off: 0, bend: 1, squeeze: 2, sync: 3, quantize: 4, fm: 5, ring: 6 } as const;
export const OSC_ROUTES = ['Filter 1', 'Filter 2', 'Both', 'Direct'] as const;
export const OSC_RETRIG = ['Free', 'Reset', 'Random'] as const;

export const FILTER_TYPES = [
  'Off',
  'LP 12',
  'LP 24',
  'BP',
  'HP 12',
  'HP 24',
  'Notch',
  'Peak',
  'Comb +',
  'Comb −',
  'Formant',
] as const;
export const FT = {
  off: 0,
  lp12: 1,
  lp24: 2,
  bp: 3,
  hp12: 4,
  hp24: 5,
  notch: 6,
  peak: 7,
  combPos: 8,
  combNeg: 9,
  formant: 10,
} as const;
export const FILTER_ROUTING = ['Serial', 'Parallel'] as const;

/** What can move the morph, on top of its knob. */
export const MORPH_SOURCES = ['Knob only', 'Mod Wheel', 'Macro 1', 'Macro 2', 'Macro 3', 'Macro 4', 'X 1', 'Y 1', 'Aux'] as const;
export const LFO_SHAPES = ['Sine', 'Triangle', 'Saw Up', 'Saw Down', 'Square', 'S & H', 'Smooth Rnd', 'Drawn'] as const;
/** One Shot runs through the shape once from each note and holds its end: an envelope. */
export const LFO_MODES = ['Retrigger', 'Free', 'One Shot'] as const;
/** Steps a Drawn LFO shape can have. */
export const DRAWN_STEPS = 16;
/** A new Drawn shape: a ramp down over its first 8 steps (a saw, or a decay in One Shot). */
export const drawnDefault = (step: number): number => Math.max(-1, Math.round((1 - (2 * (step - 1)) / 7) * 1000) / 1000);
export const POLARITY = ['Bipolar', 'Unipolar'] as const;

/** Tempo divisions and their length in beats (quarter notes). */
export const DIVISIONS: readonly (readonly [string, number])[] = [
  ['4/1', 16],
  ['2/1', 8],
  ['1/1', 4],
  ['1/2', 2],
  ['1/2.', 3],
  ['1/2T', 4 / 3],
  ['1/4', 1],
  ['1/4.', 1.5],
  ['1/4T', 2 / 3],
  ['1/8', 0.5],
  ['1/8.', 0.75],
  ['1/8T', 1 / 3],
  ['1/16', 0.25],
  ['1/16.', 0.375],
  ['1/16T', 1 / 6],
  ['1/32', 0.125],
];
export const DIVISION_NAMES = DIVISIONS.map((d) => d[0]);
/** 'Off' followed by the divisions: index 0 means free-running Hz / ms. */
export const SYNC_CHOICES = ['Off', ...DIVISION_NAMES];
/** Beats for a SYNC_CHOICES index (0 = not synced). */
export function syncBeats(index: number): number {
  return index <= 0 ? 0 : DIVISIONS[Math.min(index - 1, DIVISIONS.length - 1)][1];
}

export const VOICE_MODES = ['Poly', 'Mono', 'Legato'] as const;
/** Parts: groups of oscillators with their own level, pan, key range, MIDI channel and arp. */
export const PART_COUNT = 4;
export const PART_NAMES = ['A', 'B', 'C', 'D'] as const;
export const PART_ENVS = ['Amp only', 'Env 2', 'Env 3', 'Env 4'] as const;
export const MIDI_CHANNELS = ['Omni', ...Array.from({ length: 16 }, (_, i) => String(i + 1))] as const;

/** How a part takes the keys: as they are played, through the shared arp, or through its own arp pattern. */
export const PART_ARPS = ['Direct', 'Shared arp', 'Own arp'] as const;
export const PART_ARP = { direct: 0, shared: 1, own: 2 } as const;

/** Rate choices for a part's own arp: the pattern's own, or a division. */
export const PART_RATES = ['Pattern', ...DIVISION_NAMES] as const;

/** A part's voice mode: follow the patch's, or its own (a mono bass under a poly pad). */
export const PART_VOICES = ['Global', 'Poly', 'Mono', 'Legato'] as const;

export const ARP_MODES = ['Off', 'Up', 'Down', 'Up-Down', 'Random', 'As Played', 'Chord', 'Seq'] as const;

export const DIST_TYPES = ['Soft', 'Hard', 'Fold', 'Tube', 'Crush'] as const;

export const SOURCES = [
  'None',
  'Env 1',
  'Env 2',
  'Env 3',
  'Env 4',
  'LFO 1',
  'LFO 2',
  'LFO 3',
  'LFO 4',
  'Velocity',
  'Key',
  'Mod Wheel',
  'Pitch Bend',
  'Pressure',
  'X 1',
  'Y 1',
  'X 2',
  'Y 2',
  'Random',
  'Alternate',
  'Gate',
  'Constant',
  'Macro 1',
  'Macro 2',
  'Macro 3',
  'Macro 4',
  // Expressive MIDI: per-note slide (CC 74) and a mappable controller (a ribbon, say).
  'Slide',
  'Aux',
  // The step sequencer's two modulation lanes: each step sets a value the notes it plays carry.
  'Step A',
  'Step B',
] as const;
export const SRC = {
  none: 0,
  env1: 1,
  lfo1: 5,
  velocity: 9,
  key: 10,
  modWheel: 11,
  bend: 12,
  pressure: 13,
  x1: 14,
  y1: 15,
  x2: 16,
  y2: 17,
  random: 18,
  alternate: 19,
  gate: 20,
  constant: 21,
  macro1: 22,
  slide: 26,
  aux: 27,
  stepA: 28,
  stepB: 29,
} as const;
/** The step sequencer's modulation lanes (sources Step A and Step B). */
export const STEP_LANES = 2;
export const MACRO_COUNT = 4;

export type DestKind = 'none' | 'pitch' | 'oscPitch' | 'param' | 'lfoRate' | 'envSpeed';
export interface DestDef {
  label: string;
  kind: DestKind;
  /** Oscillator / LFO / envelope index for the kinds that need one. */
  index: number;
  /** For kind 'param': the modulated parameter (modulation adds to its 0..1 knob position). */
  param?: string;
}

/** Full-scale modulation of a pitch destination, in semitones. */
export const PITCH_MOD_RANGE = 48;

function buildDests(): DestDef[] {
  const d: DestDef[] = [{ label: 'None', kind: 'none', index: 0 }];
  d.push({ label: 'Pitch (all)', kind: 'pitch', index: 0 });
  for (let o = 1; o <= OSC_COUNT; o++) {
    d.push({ label: `Osc ${o} Pitch`, kind: 'oscPitch', index: o - 1 });
    d.push({ label: `Osc ${o} Position`, kind: 'param', index: o - 1, param: `osc${o}.pos` });
    d.push({ label: `Osc ${o} Warp`, kind: 'param', index: o - 1, param: `osc${o}.warp` });
    d.push({ label: `Osc ${o} Level`, kind: 'param', index: o - 1, param: `osc${o}.level` });
    d.push({ label: `Osc ${o} Pan`, kind: 'param', index: o - 1, param: `osc${o}.pan` });
    d.push({ label: `Osc ${o} Detune`, kind: 'param', index: o - 1, param: `osc${o}.detune` });
    d.push({ label: `Osc ${o} FM Index`, kind: 'param', index: o - 1, param: `osc${o}.fmIndex` });
    d.push({ label: `Osc ${o} Pulse Width`, kind: 'param', index: o - 1, param: `osc${o}.pw` });
  }
  d.push({ label: 'Noise Level', kind: 'param', index: 0, param: 'noise.level' });
  for (let f = 1; f <= FILTER_COUNT; f++) {
    d.push({ label: `F${f} Cutoff`, kind: 'param', index: f - 1, param: `f${f}.cutoff` });
    d.push({ label: `F${f} Resonance`, kind: 'param', index: f - 1, param: `f${f}.res` });
    d.push({ label: `F${f} Drive`, kind: 'param', index: f - 1, param: `f${f}.drive` });
  }
  d.push({ label: 'Amp Level', kind: 'param', index: 0, param: 'amp.level' });
  d.push({ label: 'Amp Pan', kind: 'param', index: 0, param: 'amp.pan' });
  // A Free LFO is shared by all voices, so per-voice rate modulation only applies in Retrigger mode.
  for (let l = 1; l <= LFO_COUNT; l++) d.push({ label: `LFO ${l} Rate (retrig)`, kind: 'lfoRate', index: l - 1 });
  for (let e = 1; e <= ENV_COUNT; e++) d.push({ label: `Env ${e} Speed`, kind: 'envSpeed', index: e - 1 });
  return d;
}
/** Table slot holding the plain sine / triangle / saw frames used by Basic oscillators. */
export const CLASSIC_INDEX = TABLE_NAMES.length;
/** Table slot holding an additive oscillator's own (rebuilt on edit) wavetable; `osc` is 0-based. */
export const additiveIndex = (osc: number): number => CLASSIC_INDEX + 1 + osc;
/** Table slot holding an oscillator's custom table, made from a sound (resynth.ts); `osc` is 0-based. */
export const userIndex = (osc: number): number => CLASSIC_INDEX + 1 + OSC_COUNT + osc;
/** The wavetable choices: the built-in tables, then Custom (each oscillator's own, from a sound). */
export const TABLE_CHOICES = [...TABLE_NAMES, 'Custom'] as const;
export const CUSTOM_TABLE = TABLE_NAMES.length;
/** The table slot an oscillator set to wavetable `table` reads (its own slot for Custom). */
export const tableSlot = (table: number, osc: number): number => (table === CUSTOM_TABLE ? userIndex(osc) : table);
export const DESTS: readonly DestDef[] = buildDests();
export const DEST_NAMES = DESTS.map((d) => d.label);

function p(id: string, label: string, kind: ParamKind, min: number, max: number, def: number, extra: Partial<ParamDef> = {}): ParamDef {
  return { id, label, kind, min, max, def, ...extra };
}
function choice(id: string, label: string, choices: readonly string[], def = 0): ParamDef {
  return { id, label, kind: 'choice', min: 0, max: choices.length - 1, def, choices };
}
function bool(id: string, label: string, def: boolean): ParamDef {
  return { id, label, kind: 'bool', min: 0, max: 1, def: def ? 1 : 0 };
}
const time = (id: string, label: string, max: number, def: number) => p(id, label, 'pow', 0, max, def, { power: 3, unit: 's' });

function buildParams(): ParamDef[] {
  const out: ParamDef[] = [];
  // Voice / global
  out.push(choice('voice.mode', 'Mode', VOICE_MODES, 0));
  out.push(p('voice.count', 'Voices', 'int', 1, MAX_VOICES, 8));
  out.push(time('voice.glide', 'Glide', 3, 0));
  out.push(p('voice.bend', 'Bend Range', 'int', 0, 24, 2, { unit: 'st' }));
  out.push(p('voice.transpose', 'Transpose', 'int', -24, 24, 0, { unit: 'st', bipolar: true }));
  out.push(p('voice.tune', 'Fine Tune', 'lin', -100, 100, 0, { unit: 'ct', bipolar: true }));
  out.push(p('voice.drift', 'Drift', 'lin', 0, 1, 0.1));
  // Scale and chord keys (keys.ts): how you play rather than the sound, so presets leave them alone.
  out.push(choice('key.root', 'Key', KEY_NAMES, 0));
  out.push(choice('key.scale', 'Scale', SCALE_NAMES, 0));
  out.push(choice('key.chord', 'Chord', CHORD_NAMES, 0));
  out.push(p('global.tempo', 'Tempo', 'int', 40, 240, 120, { unit: 'bpm' }));

  for (let o = 1; o <= OSC_COUNT; o++) {
    const k = `osc${o}`;
    out.push(bool(`${k}.on`, 'On', o === 1));
    out.push(choice(`${k}.type`, 'Type', OSC_TYPES, OSC_TYPE.table));
    out.push(choice(`${k}.shape`, 'Shape', BASIC_SHAPES, 2));
    out.push(p(`${k}.pw`, 'Pulse Width', 'lin', 0, 1, 0.5));
    out.push(choice(`${k}.fmRatio`, 'Ratio', FM_RATIOS.map((r) => `×${r}`), 1));
    out.push(p(`${k}.fmIndex`, 'FM Index', 'lin', 0, 1, 0));
    out.push(p(`${k}.fmFeedback`, 'Feedback', 'lin', 0, 1, 0));
    // Additive: two spectra (A and B) that Position morphs between. A starts as a sine, B as a saw.
    for (let h = 1; h <= HARMONICS; h++) {
      out.push(p(`${k}.addA${h}`, `A${h}`, 'lin', 0, 1, ADDITIVE_SHAPES.Sine(h)));
      out.push(p(`${k}.addB${h}`, `B${h}`, 'lin', 0, 1, ADDITIVE_SHAPES.Saw(h)));
    }
    out.push(p(`${k}.addTilt`, 'Tilt', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(p(`${k}.addOdd`, 'Even ↔ Odd', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(choice(`${k}.table`, 'Wavetable', TABLE_CHOICES, 0));
    out.push(p(`${k}.pos`, 'Position', 'lin', 0, 1, 0.5));
    // Sample: grains of a recorded sound (grains.ts). Position is where in the sound they start.
    out.push(p(`${k}.grain`, 'Grain Size', 'pow', 0.01, 0.5, 0.08, { power: 2, unit: 's' }));
    out.push(p(`${k}.density`, 'Density', 'lin', 1, 8, 3));
    out.push(p(`${k}.spray`, 'Spray', 'lin', 0, 1, 0.05));
    out.push(p(`${k}.scan`, 'Scan', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(choice(`${k}.warpMode`, 'Warp Mode', WARP_MODES, 0));
    out.push(p(`${k}.warp`, 'Warp', 'lin', 0, 1, 0));
    out.push(p(`${k}.octave`, 'Octave', 'int', -3, 3, 0, { bipolar: true }));
    out.push(p(`${k}.semi`, 'Semi', 'int', -12, 12, 0, { unit: 'st', bipolar: true }));
    out.push(p(`${k}.fine`, 'Fine', 'lin', -100, 100, 0, { unit: 'ct', bipolar: true }));
    out.push(p(`${k}.level`, 'Level', 'lin', 0, 1, 0.7));
    out.push(p(`${k}.pan`, 'Pan', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(p(`${k}.unison`, 'Unison', 'int', 1, MAX_UNISON, 1));
    out.push(p(`${k}.detune`, 'Detune', 'lin', 0, 1, 0.2));
    out.push(p(`${k}.spread`, 'Spread', 'lin', 0, 1, 0.5));
    out.push(choice(`${k}.retrig`, 'Phase', OSC_RETRIG, 1));
    out.push(choice(`${k}.route`, 'Route', OSC_ROUTES, 0));
    out.push(choice(`${k}.part`, 'Part', PART_NAMES, 0));
  }
  out.push(p('noise.level', 'Noise', 'lin', 0, 1, 0));
  out.push(p('noise.color', 'Color', 'lin', 0, 1, 0));
  out.push(choice('noise.route', 'Route', OSC_ROUTES, 0));
  out.push(choice('noise.part', 'Part', PART_NAMES, 0));
  for (let q = 1; q <= PART_COUNT; q++) {
    const k = `part${q}`;
    out.push(p(`${k}.level`, 'Level', 'lin', 0, 1, 1));
    out.push(p(`${k}.pan`, 'Pan', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(bool(`${k}.mute`, 'Mute', false));
    out.push(choice(`${k}.env`, 'Envelope', PART_ENVS, 0));
    out.push(p(`${k}.lo`, 'Low Key', 'int', 0, 127, 0));
    out.push(p(`${k}.hi`, 'High Key', 'int', 0, 127, 127));
    out.push(choice(`${k}.chan`, 'MIDI Ch', MIDI_CHANNELS, 0));
    out.push(choice(`${k}.voice`, 'Voices', PART_VOICES, 0));
    out.push(p(`${k}.tone`, 'Tone', 'lin', -1, 1, 0, { bipolar: true }));
    // How much of the part goes through the effects rack; the rest goes straight to the EQ and master.
    out.push(p(`${k}.fx`, 'FX Send', 'lin', 0, 1, 1));
    out.push(choice(`${k}.arp`, 'Arp', PART_ARPS, 1));
    // The part's own arp: a factory pattern (it sets the mode, step grid, gate and swing) at its own rate.
    out.push(choice(`${k}.pat`, 'Pattern', PATTERN_NAMES, 0));
    out.push(choice(`${k}.rate`, 'Rate', PART_RATES, 0));
    out.push(p(`${k}.octaves`, 'Octaves', 'int', 1, 4, 1));
    out.push(bool(`${k}.latch`, 'Latch', false));
  }

  out.push(choice('filter.routing', 'Routing', FILTER_ROUTING, 0));
  for (let f = 1; f <= FILTER_COUNT; f++) {
    const k = `f${f}`;
    out.push(choice(`${k}.type`, 'Type', FILTER_TYPES, f === 1 ? FT.lp24 : FT.off));
    out.push(p(`${k}.cutoff`, 'Cutoff', 'exp', 20, 20000, f === 1 ? 4000 : 1000, { unit: 'Hz' }));
    out.push(p(`${k}.res`, 'Resonance', 'lin', 0, 1, 0.15));
    out.push(p(`${k}.drive`, 'Drive', 'lin', 0, 1, 0));
    out.push(p(`${k}.key`, 'Key Track', 'lin', 0, 1, 0.5));
    out.push(p(`${k}.env`, 'Env 2 Amt', 'lin', -1, 1, 0, { bipolar: true }));
  }

  out.push(p('amp.level', 'Level', 'lin', 0, 1, 0.75));
  out.push(p('amp.pan', 'Pan', 'lin', -1, 1, 0, { bipolar: true }));
  out.push(p('amp.vel', 'Velocity', 'lin', 0, 1, 0.5));

  for (let e = 1; e <= ENV_COUNT; e++) {
    const k = `env${e}`;
    out.push(time(`${k}.delay`, 'Delay', 5, 0));
    out.push(time(`${k}.attack`, 'Attack', 10, e === 1 ? 0.004 : 0.01));
    out.push(time(`${k}.hold`, 'Hold', 5, 0));
    out.push(time(`${k}.decay`, 'Decay', 10, e === 1 ? 0.3 : 0.6));
    out.push(p(`${k}.sustain`, 'Sustain', 'lin', 0, 1, e === 1 ? 0.8 : 0.3));
    out.push(time(`${k}.release`, 'Release', 10, e === 1 ? 0.25 : 0.4));
    out.push(p(`${k}.curve`, 'Curve', 'lin', 0, 1, 0.6));
    out.push(p(`${k}.vel`, 'Velocity', 'lin', 0, 1, 0));
  }

  for (let l = 1; l <= LFO_COUNT; l++) {
    const k = `lfo${l}`;
    out.push(choice(`${k}.shape`, 'Shape', LFO_SHAPES, 0));
    out.push(p(`${k}.rate`, 'Rate', 'exp', 0.01, 50, 2, { unit: 'Hz' }));
    out.push(choice(`${k}.sync`, 'Sync', SYNC_CHOICES, 0));
    out.push(time(`${k}.delay`, 'Delay', 5, 0));
    out.push(time(`${k}.fade`, 'Fade In', 5, 0));
    out.push(p(`${k}.phase`, 'Phase', 'lin', 0, 1, 0));
    out.push(choice(`${k}.mode`, 'Mode', LFO_MODES, 0));
    out.push(choice(`${k}.polarity`, 'Polarity', POLARITY, 0));
    // The Drawn shape: its steps' levels, how many of them it uses, and how smoothly it glides
    // from one to the next (0 = stepped, 1 = a curve through them).
    out.push(p(`${k}.steps`, 'Steps', 'int', 2, DRAWN_STEPS, 8));
    out.push(p(`${k}.smooth`, 'Smooth', 'lin', 0, 1, 0));
    for (let s = 1; s <= DRAWN_STEPS; s++) out.push(p(`${k}.pt${s}`, `Step ${s}`, 'lin', -1, 1, drawnDefault(s), { bipolar: true }));
  }

  for (let m = 1; m <= MOD_SLOTS; m++) {
    const k = `mod${m}`;
    out.push(choice(`${k}.src`, 'Source', SOURCES, 0));
    out.push(choice(`${k}.dst`, 'Target', DEST_NAMES, 0));
    out.push(p(`${k}.amt`, 'Amount', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(choice(`${k}.via`, 'Via', SOURCES, 0));
  }

  out.push(choice('arp.mode', 'Arp', ARP_MODES, 0));
  out.push(choice('arp.rate', 'Rate', DIVISION_NAMES, 12));
  out.push(p('arp.octaves', 'Octaves', 'int', 1, 4, 1));
  out.push(p('arp.gate', 'Gate', 'lin', 0.05, 1, 0.6));
  out.push(p('arp.swing', 'Swing', 'lin', 0, 0.75, 0));
  out.push(bool('arp.latch', 'Latch', false));
  // Step pattern laid over the arpeggio: rests, per-step transpose and accent.
  out.push(p('arp.steps', 'Steps', 'int', 1, ARP_STEPS, ARP_DEFAULT_STEPS));
  for (let s = 1; s <= ARP_STEPS; s++) {
    out.push(bool(`arp.s${s}.on`, 'Play', true));
    out.push(p(`arp.s${s}.tr`, 'Transpose', 'int', -24, 24, 0, { unit: 'st', bipolar: true }));
    out.push(p(`arp.s${s}.vel`, 'Velocity', 'lin', 0, 1, 1));
    out.push(p(`arp.s${s}.gate`, 'Gate', 'lin', 0.1, 1, 1));
    out.push(p(`arp.s${s}.prob`, 'Chance', 'lin', 0, 1, 1));
    out.push(p(`arp.s${s}.rat`, 'Repeats', 'int', 1, 4, 1));
    out.push(bool(`arp.s${s}.tie`, 'Tie', false));
    // Modulation lanes: a value per step, which notes the step plays carry as Step A / Step B.
    out.push(p(`arp.s${s}.la`, 'Lane A', 'lin', -1, 1, 0, { bipolar: true }));
    out.push(p(`arp.s${s}.lb`, 'Lane B', 'lin', -1, 1, 0, { bipolar: true }));
  }

  // Pattern chain: switch between patterns at the start of each pass through the pattern.
  out.push(bool('arp.chain.on', 'Chain', false));
  out.push(p('arp.chain.len', 'Slots', 'int', 1, CHAIN_SLOTS, 4));
  for (let s = 1; s <= CHAIN_SLOTS; s++) {
    out.push(choice(`arp.chain.s${s}.pat`, 'Pattern', CHAIN_PATTERNS, 0));
    out.push(p(`arp.chain.s${s}.rep`, 'Plays', 'int', 1, 8, 1));
  }

  // Effects run on the main thread's audio graph, not in the worklet.
  out.push(bool('fx.dist.on', 'On', false));
  out.push(choice('fx.dist.type', 'Type', DIST_TYPES, 0));
  out.push(p('fx.dist.drive', 'Drive', 'lin', 0, 1, 0.3));
  out.push(p('fx.dist.tone', 'Tone', 'exp', 500, 20000, 12000, { unit: 'Hz' }));
  out.push(p('fx.dist.mix', 'Mix', 'lin', 0, 1, 1));

  out.push(bool('fx.chorus.on', 'On', false));
  out.push(p('fx.chorus.rate', 'Rate', 'exp', 0.05, 8, 0.6, { unit: 'Hz' }));
  out.push(p('fx.chorus.depth', 'Depth', 'lin', 0, 1, 0.5));
  out.push(p('fx.chorus.mix', 'Mix', 'lin', 0, 1, 0.5));

  out.push(bool('fx.phaser.on', 'On', false));
  out.push(p('fx.phaser.rate', 'Rate', 'exp', 0.02, 8, 0.3, { unit: 'Hz' }));
  out.push(p('fx.phaser.depth', 'Depth', 'lin', 0, 1, 0.7));
  out.push(p('fx.phaser.feedback', 'Feedback', 'lin', 0, 0.9, 0.5));
  out.push(p('fx.phaser.mix', 'Mix', 'lin', 0, 1, 0.5));

  out.push(bool('fx.delay.on', 'On', false));
  out.push(choice('fx.delay.sync', 'Sync', SYNC_CHOICES, 11));
  out.push(p('fx.delay.time', 'Time', 'exp', 10, 2000, 350, { unit: 'ms' }));
  out.push(p('fx.delay.feedback', 'Feedback', 'lin', 0, 0.95, 0.4));
  out.push(bool('fx.delay.pingpong', 'Ping-Pong', true));
  out.push(p('fx.delay.tone', 'Tone', 'exp', 500, 20000, 6000, { unit: 'Hz' }));
  out.push(p('fx.delay.mix', 'Mix', 'lin', 0, 1, 0.25));

  out.push(bool('fx.reverb.on', 'On', false));
  out.push(p('fx.reverb.size', 'Decay', 'exp', 0.3, 8, 2.5, { unit: 's' }));
  out.push(p('fx.reverb.damp', 'Damping', 'lin', 0, 1, 0.5));
  out.push(p('fx.reverb.predelay', 'Pre-Delay', 'lin', 0, 200, 20, { unit: 'ms' }));
  out.push(p('fx.reverb.mix', 'Mix', 'lin', 0, 1, 0.25));

  out.push(bool('fx.eq.on', 'On', false));
  out.push(p('fx.eq.low', 'Low', 'lin', -15, 15, 0, { unit: 'dB', bipolar: true }));
  out.push(p('fx.eq.mid', 'Mid', 'lin', -15, 15, 0, { unit: 'dB', bipolar: true }));
  out.push(p('fx.eq.midFreq', 'Mid Freq', 'exp', 150, 8000, 1000, { unit: 'Hz' }));
  out.push(p('fx.eq.high', 'High', 'lin', -15, 15, 0, { unit: 'dB', bipolar: true }));

  out.push(bool('fx.comp.on', 'On', true));
  out.push(p('fx.comp.amount', 'Amount', 'lin', 0, 1, 0.3));

  // Macros: performance knobs saved with the patch, used as mod sources.
  for (let m = 1; m <= MACRO_COUNT; m++) out.push(p(`macro${m}`, `Macro ${m}`, 'lin', 0, 1, 0));

  out.push(p('master.volume', 'Volume', 'lin', 0, 1, 0.7));

  // Morph: how far the sound has blended into its morph target (Patch.morph), and a control that
  // adds to that.
  out.push(p('morph.amount', 'Morph', 'lin', 0, 1, 0));
  out.push(choice('morph.src', 'Morph By', MORPH_SOURCES, 0));
  return out;
}

export const PARAMS: readonly ParamDef[] = buildParams();
/** Settings for how you play, kept when a preset is loaded and not saved in presets. */
export const PERFORMANCE_PARAMS: readonly string[] = ['key.root', 'key.scale', 'key.chord'];

/**
 * Settings a morph leaves as the sound has them: the morph's own, the macros (which can drive
 * the morph), the scale keys (a performance setting) and the tempo (which a clock can set).
 */
export function morphKeeps(id: string): boolean {
  return id.startsWith('morph.') || /^macro\d$/.test(id) || id.startsWith('key.') || id === 'global.tempo';
}

/**
 * A setting `x` (0..1) of the way from `a` to `b`: knobs glide (exponential ones evenly in pitch
 * or time, as the knob turns), and switches, choices and whole numbers change halfway.
 */
export function morphValue(d: ParamDef, a: number, b: number, x: number): number {
  if (x <= 0 || a === b) return a;
  if (x >= 1) return b;
  if (d.kind === 'lin') return a + (b - a) * x;
  if (d.kind === 'exp' || d.kind === 'pow') {
    const na = toNorm(d, a);
    return fromNorm(d, na + (toNorm(d, b) - na) * x);
  }
  return x < 0.5 ? a : b;
}
export const PARAM_COUNT = PARAMS.length;
const INDEX = new Map(PARAMS.map((d, i) => [d.id, i]));

/** Every setting `at` (0..1) of the way from `a` into the morph target `b`, as the synth blends them. */
export function morphBlend(a: ArrayLike<number>, b: ArrayLike<number>, at: number): Float32Array {
  return Float32Array.from(a, (x, i) => (morphKeeps(PARAMS[i].id) ? x : morphValue(PARAMS[i], x, b[i], at)));
}

/** The performance controls Morph By can follow besides the macros (as the synth holds them). */
export interface MorphControls {
  wheel: number;
  aux: number;
  xy: ArrayLike<number>;
}

/** How far into its morph target a sound is: the Morph knob plus what Morph By follows (see Synth.updateMorph). */
export function morphPosition(v: ArrayLike<number>, c: MorphControls): number {
  const src = v[pi('morph.src')];
  const add = src === 1 ? c.wheel : src >= 2 && src <= 5 ? v[pi(`macro${src - 1}`)] : src === 6 ? c.xy[0] : src === 7 ? c.xy[1] : src === 8 ? c.aux : 0;
  return Math.max(0, Math.min(1, v[pi('morph.amount')] + add));
}

/** Index of a parameter in PARAMS (and in the worklet's value array). Throws on unknown ids. */
export function pi(id: string): number {
  const i = INDEX.get(id);
  if (i === undefined) throw new Error(`Unknown parameter ${id}`);
  return i;
}
export function hasParam(id: string): boolean {
  return INDEX.has(id);
}
export function paramDef(id: string): ParamDef {
  return PARAMS[pi(id)];
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Knob position (0..1) for a plain value. */
export function toNorm(d: ParamDef, v: number): number {
  switch (d.kind) {
    case 'exp':
      return clamp01(Math.log(Math.max(v, d.min) / d.min) / Math.log(d.max / d.min));
    case 'pow':
      return clamp01(Math.pow(Math.max(0, (v - d.min) / (d.max - d.min)), 1 / (d.power ?? 2)));
    default:
      return d.max === d.min ? 0 : clamp01((v - d.min) / (d.max - d.min));
  }
}

/** Plain value for a knob position (0..1). Discrete kinds snap to whole numbers. */
export function fromNorm(d: ParamDef, n: number): number {
  n = clamp01(n);
  switch (d.kind) {
    case 'exp':
      return d.min * Math.pow(d.max / d.min, n);
    case 'pow':
      return d.min + (d.max - d.min) * Math.pow(n, d.power ?? 2);
    case 'lin':
      return d.min + (d.max - d.min) * n;
    default:
      return Math.round(d.min + (d.max - d.min) * n);
  }
}

/** Clamp (and for discrete kinds, round) a plain value into the parameter's range. */
export function sanitize(d: ParamDef, v: number): number {
  if (!Number.isFinite(v)) return d.def;
  const c = v < d.min ? d.min : v > d.max ? d.max : v;
  return d.kind === 'lin' || d.kind === 'exp' || d.kind === 'pow' ? c : Math.round(c);
}

/** Human-readable value, e.g. "1.20 kHz", "350 ms", "Saw Up". */
export function formatValue(d: ParamDef, v: number): string {
  if (d.kind === 'choice') return d.choices?.[Math.round(v)] ?? String(v);
  if (d.kind === 'bool') return v >= 0.5 ? 'On' : 'Off';
  const u = d.unit;
  if (u === 's') {
    if (v < 0.001) return '0 ms';
    if (v < 1) return `${(v * 1000).toFixed(v < 0.01 ? 1 : 0)} ms`;
    return `${v.toFixed(2)} s`;
  }
  if (u === 'Hz') {
    if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz`;
    if (v < 1) return `${v.toFixed(2)} Hz`;
    return `${v.toFixed(v < 10 ? 1 : 0)} Hz`;
  }
  if (u === 'ms') return `${Math.round(v)} ms`;
  if (u === 'dB') return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
  if (d.kind === 'int') return `${d.bipolar && v > 0 ? '+' : ''}${v}${u ? ` ${u}` : ''}`;
  if (u === 'ct') return `${v > 0 ? '+' : ''}${v.toFixed(0)} ct`;
  if (d.bipolar) {
    if (d.id.endsWith('pan')) return Math.abs(v) < 0.005 ? 'C' : `${v < 0 ? 'L' : 'R'}${Math.round(Math.abs(v) * 100)}`;
    return `${v > 0 ? '+' : ''}${(v * 100).toFixed(0)}%`;
  }
  if (d.min >= 0 && d.max <= 1) return `${(v * 100).toFixed(0)}%`;
  return v.toFixed(2);
}

/** Default value of every parameter, in PARAMS order. */
export function defaultValues(): Float32Array {
  return Float32Array.from(PARAMS, (d) => d.def);
}
