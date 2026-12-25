// Renders reference audio from the TypeScript engine for the native plugin's golden tests
// (plugin/dsp/tests/golden.rs), which play the same scenarios through the Rust port and compare
// the two sample by sample. Run with `npm run plugin:golden [dir]`; the default directory is
// plugin/target/golden.

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLASSIC_INDEX, DESTS, DEST_NAMES, OSC_COUNT, OSC_TYPE, PARAMS, SOURCES, SRC, additiveIndex, defaultValues, pi, userIndex } from '../src/dsp/params';
import { encodeUserTable, decodeUserTable, USER_VALUES, USER_HARMONICS } from '../src/dsp/resynth';
import { SAMPLE_RATE, decodeSample, encodeSample } from '../src/dsp/grains';
import { Synth } from '../src/dsp/synth';
import { SCALES, tuningTable } from '../src/dsp/tuning';
import { additiveSpec, buildAdditive, buildTable, buildUser } from '../src/dsp/wavetables';
import { FACTORY } from '../src/presets/factory';
import { patchTables, patchToValues } from '../src/presets/patch';

const dir = resolve(process.argv[2] ?? 'plugin/target/golden');
mkdirSync(dir, { recursive: true });

const SR = 48000;
const QUANTUM = 128;

/** mulberry32, as plugin/dsp/src/rng.rs. */
function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Event =
  | { at: number; t: 'on'; note: number; vel: number; ch?: number }
  | { at: number; t: 'off'; note: number; ch?: number }
  | { at: number; t: 'param'; id: string; v: number }
  | { at: number; t: 'sustain'; on: boolean }
  | { at: number; t: 'bend' | 'wheel' | 'pressure' | 'aux'; v: number }
  | { at: number; t: 'xy'; i: number; v: number }
  | { at: number; t: 'expr'; k: 0 | 1 | 2; ch: number; v: number; note: number }
  | { at: number; t: 'exprReset' }
  | { at: number; t: 'tuning'; pitches: number[] | null }
  | { at: number; t: 'cap'; n: number }
  | { at: number; t: 'panic' }
  | { at: number; t: 'transport'; beat: number | null }
  | { at: number; t: 'morph'; values: number[] | null };

interface Scenario {
  name: string;
  frames: number;
  seed: number;
  values: number[];
  /** Custom tables by oscillator (patch strings), '' for none. */
  tables: string[];
  events: Event[];
}

const ms = (x: number) => Math.round((x / 1000) * SR / QUANTUM) * QUANTUM;

/** The mod-matrix destination for filter 1's cutoff (looked up: destinations get added over time). */
const cutoff = DESTS.findIndex((d) => d.param === 'f1.cutoff');
if (cutoff < 0) throw new Error('No filter 1 cutoff destination');

function values(overrides: Record<string, number> = {}, base?: ArrayLike<number>): number[] {
  const v = base ? Array.from(base) : Array.from(defaultValues());
  for (const [id, x] of Object.entries(overrides)) v[pi(id)] = x;
  return v;
}

const chord = (notes: number[], at: number, len: number, vel = 0.8, ch = 0): Event[] => [
  ...notes.map((note) => ({ at, t: 'on' as const, note, vel, ch })),
  ...notes.map((note) => ({ at: at + len, t: 'off' as const, note, ch })),
];

const mod = (slot: number, src: string, dst: string, amt: number, via = 'None'): Record<string, number> => {
  const ids = [SOURCES.indexOf(src as never), DEST_NAMES.indexOf(dst), SOURCES.indexOf(via as never)];
  if (ids.some((i) => i < 0)) throw new Error(`Bad routing ${src} → ${dst} via ${via}`);
  return { [`mod${slot}.src`]: ids[0], [`mod${slot}.dst`]: ids[1], [`mod${slot}.amt`]: amt, [`mod${slot}.via`]: ids[2] };
};

const scenarios: Scenario[] = [];
const add = (name: string, frames: number, v: number[], events: Event[], tables: string[] = ['', '', '', ''], seed = 1) =>
  scenarios.push({ name, frames, seed, values: v, tables, events });

// ---- Every factory preset: a chord, held then released -------------------------------------
FACTORY.forEach((p, i) => {
  const t = patchTables(p);
  add(`preset ${i} ${p.name}`, ms(450), Array.from(patchToValues(p)), chord([48, 60, 64, 67], 0, ms(300)), [0, 1, 2, 3].map((o) => t[o] ?? ''), 100 + i);
});

// ---- Targeted features ----------------------------------------------------------------------
const filterTypes = PARAMS[pi('f1.type')].choices!.length;
for (let t = 1; t < filterTypes; t++) {
  add(`filter type ${t}`, ms(300), values({ 'f1.type': t, 'f1.res': 0.75, 'f1.drive': 0.4, 'f1.cutoff': 900, 'f1.env': 0.3, 'osc1.table': 0, 'noise.level': 0.2 }), chord([45, 57], 0, ms(200)));
  add(`filter 2 type ${t} parallel`, ms(250), values({ 'f2.type': t, 'filter.routing': 1, 'osc2.on': 1, 'osc2.route': 2, 'f2.res': 0.5, 'f2.cutoff': 2500 }), chord([52], 0, ms(150)));
}
for (let w = 1; w <= 6; w++) {
  add(`warp mode ${w}`, ms(250), values({ 'osc1.warpMode': w, 'osc1.warp': 0.55, 'osc4.on': 1, 'osc4.semi': 7, 'osc1.unison': 3, 'osc1.detune': 0.4 }), chord([50, 62], 0, ms(150)));
}
for (const [type, extra] of [
  [0, { 'osc1.shape': 0 }],
  [0, { 'osc1.shape': 1 }],
  [0, { 'osc1.shape': 2 }],
  [0, { 'osc1.shape': 3, 'osc1.pw': 0.2 }],
  [2, { 'osc1.fmIndex': 0.7, 'osc1.fmRatio': 3, 'osc1.fmFeedback': 0.4 }],
  [3, { 'osc1.addA3': 0.8, 'osc1.addTilt': -0.3, 'osc1.addOdd': 0.5, 'osc1.pos': 0.3 }],
] as [number, Record<string, number>][]) {
  add(`osc type ${type} ${JSON.stringify(extra)}`, ms(250), values({ 'osc1.type': type, ...extra, 'osc1.unison': 4, 'osc1.spread': 0.8 }), chord([36, 60, 84, 100], 0, ms(150)));
}
for (let table = 0; table < CLASSIC_INDEX; table++) {
  add(`table ${table}`, ms(160), values({ 'osc1.table': table, 'osc1.pos': (table % 5) / 4, 'osc1.warpMode': table % 7, 'osc1.warp': 0.3 }), chord([40, 76], 0, ms(100)));
}
// Modulation: every source into a few destinations, with via.
add(
  'mod matrix',
  ms(600),
  values({
    ...mod(1, 'LFO 1', 'Osc 1 Position', 0.6),
    ...mod(2, 'Env 2', 'F1 Cutoff', -0.4, 'Velocity'),
    ...mod(3, 'Mod Wheel', 'Pitch (all)', 0.3),
    ...mod(4, 'Random', 'Osc 1 Level', 0.5),
    ...mod(5, 'LFO 2', 'Amp Pan', 0.5),
    ...mod(6, 'LFO 3', 'LFO 1 Rate (retrig)', 0.4),
    ...mod(7, 'Pressure', 'Osc 1 Pitch', 0.2),
    ...mod(8, 'Slide', 'Osc 1 Warp', 0.3),
    ...mod(9, 'Aux', 'Env 1 Speed', 0.3),
    ...mod(10, 'X 1', 'F1 Resonance', 0.5, 'Macro 1'),
    ...mod(11, 'Alternate', 'Noise Level', 0.2),
    ...mod(12, 'Key', 'Osc 1 Detune', 0.5),
    'macro1': 0.6,
    'lfo1.rate': 7, 'lfo2.shape': 5, 'lfo2.mode': 1, 'lfo3.shape': 6, 'lfo3.sync': 7, 'lfo3.polarity': 1, 'lfo1.delay': 0.05, 'lfo1.fade': 0.1,
    'osc2.on': 1, 'osc2.table': 3, 'noise.level': 0.1, 'noise.color': 0.5, 'voice.drift': 0.4,
  }),
  [
    ...chord([55, 59, 62], 0, ms(400)),
    { at: ms(100), t: 'wheel', v: 0.7 },
    { at: ms(150), t: 'bend', v: -0.5 },
    { at: ms(200), t: 'pressure', v: 0.4 },
    { at: ms(220), t: 'aux', v: 0.9 },
    { at: ms(250), t: 'xy', i: 0, v: 0.2 },
    { at: ms(300), t: 'param', id: 'osc1.pos', v: 0.9 },
  ],
);
add('mono glide', ms(700), values({ 'voice.mode': 1, 'voice.glide': 0.15 }), [
  { at: 0, t: 'on', note: 48, vel: 0.9 },
  { at: ms(150), t: 'on', note: 60, vel: 0.5 },
  { at: ms(300), t: 'off', note: 60 },
  { at: ms(450), t: 'off', note: 48 },
]);
add('legato', ms(600), values({ 'voice.mode': 2, 'voice.glide': 0.05, 'env1.attack': 0.1 }), [
  { at: 0, t: 'on', note: 50, vel: 0.9 },
  { at: ms(100), t: 'on', note: 53, vel: 0.5 },
  { at: ms(200), t: 'on', note: 57, vel: 0.5 },
  { at: ms(250), t: 'off', note: 53 },
  { at: ms(300), t: 'off', note: 57 },
  { at: ms(400), t: 'off', note: 50 },
]);
add('sustain pedal', ms(600), values({ 'env1.release': 0.2 }), [
  { at: 0, t: 'sustain', on: true },
  ...chord([60, 64], 0, ms(100)),
  { at: ms(300), t: 'sustain', on: false },
]);
add('voice stealing and cap', ms(500), values({ 'voice.count': 6 }), [
  ...Array.from({ length: 10 }, (_, i) => ({ at: ms(i * 20), t: 'on' as const, note: 40 + i * 3, vel: 0.5 + i * 0.04 })),
  { at: ms(250), t: 'cap', n: 3 },
  { at: ms(350), t: 'cap', n: 0 },
  { at: ms(400), t: 'panic' },
]);
add('MPE expression', ms(500), values({ 'mod1.src': 26, 'mod1.dst': cutoff, 'mod1.amt': 0.5, 'f1.cutoff': 500 }), [
  { at: 0, t: 'expr', k: 0, ch: 2, v: 0.5, note: -1 },
  { at: 0, t: 'on', note: 60, vel: 0.8, ch: 2 },
  { at: 0, t: 'on', note: 67, vel: 0.8, ch: 3 },
  { at: ms(100), t: 'expr', k: 1, ch: 2, v: 0.8, note: -1 },
  { at: ms(150), t: 'expr', k: 2, ch: 3, v: 0.6, note: -1 },
  { at: ms(200), t: 'expr', k: 1, ch: 3, v: 0.3, note: 67 },
  { at: ms(250), t: 'exprReset' },
  { at: ms(300), t: 'off', note: 60, ch: 2 },
  { at: ms(300), t: 'off', note: 67, ch: 3 },
]);
add('per-note expression on arpeggiated keys', ms(600), values({ 'arp.mode': 1, 'mod1.src': 26, 'mod1.dst': cutoff, 'mod1.amt': 0.5, 'f1.cutoff': 500 }), [
  // Sent with the note-on, before the arp's first step makes a voice: the arp's voices take it.
  { at: 0, t: 'on', note: 60, vel: 0.8, ch: 2 },
  { at: 0, t: 'expr', k: 0, ch: 2, v: 0.5, note: 60 },
  { at: 0, t: 'expr', k: 2, ch: 2, v: 0.7, note: 60 },
  { at: 0, t: 'on', note: 64, vel: 0.8, ch: 2 },
  { at: ms(250), t: 'expr', k: 0, ch: 2, v: -1, note: -1 },
  { at: ms(400), t: 'off', note: 60, ch: 2 },
  { at: ms(400), t: 'off', note: 64, ch: 2 },
]);
add('per-note expression on a latched arp key', ms(700), values({ 'arp.mode': 1, 'arp.latch': 1, 'mod1.src': 26, 'mod1.dst': cutoff, 'mod1.amt': 0.5, 'f1.cutoff': 500 }), [
  // Let go between steps: the latch keeps the key, and its later steps keep its bend and slide.
  { at: 0, t: 'on', note: 60, vel: 0.8, ch: 2 },
  { at: 0, t: 'expr', k: 0, ch: 2, v: 0.5, note: 60 },
  { at: 0, t: 'expr', k: 2, ch: 2, v: 0.7, note: 60 },
  { at: ms(90), t: 'off', note: 60, ch: 2 },
]);
add('per-note expression follows transposed and tied arp notes', ms(700), values({ 'arp.mode': 1, 'arp.steps': 2, 'arp.s1.tr': 12, 'arp.s1.tie': 1, 'mod1.src': 26, 'mod1.dst': cutoff, 'mod1.amt': 0.5, 'f1.cutoff': 500 }), [
  // Key 60's notes sound an octave up and take its bend; tied into a step of key 72, the note
  // follows key 72 from then on.
  { at: 0, t: 'on', note: 60, vel: 0.8, ch: 2 },
  { at: 0, t: 'expr', k: 0, ch: 2, v: 0.5, note: 60 },
  { at: 0, t: 'on', note: 72, vel: 0.8, ch: 2 },
  { at: ms(160), t: 'expr', k: 2, ch: 2, v: 0.6, note: 72 },
  { at: ms(200), t: 'expr', k: 0, ch: 2, v: -0.5, note: 60 },
  { at: ms(500), t: 'off', note: 60, ch: 2 },
  { at: ms(500), t: 'off', note: 72, ch: 2 },
]);
add('microtuning', ms(400), values({}), [
  { at: 0, t: 'tuning', pitches: Array.from(tuningTable(SCALES[0], 2)) },
  ...chord([60, 64, 67, 71], 0, ms(150)),
  { at: ms(200), t: 'tuning', pitches: null },
  ...chord([60, 64], ms(200), ms(100)),
]);
// Scale and chord keys: chords that fit the scale, a key pressed twice, a shared note held by
// two keys, the chord changing while keys are down, per-note expression and an arpeggiated chord.
add('scale and chord keys', ms(900), values({ 'key.root': 2, 'key.scale': 1, 'key.chord': 4 }), [
  ...chord([62, 63], 0, ms(200)),
  { at: ms(250), t: 'on', note: 64, vel: 0.7, ch: 3 },
  { at: ms(300), t: 'expr', k: 1, ch: 3, v: 0.8, note: 64 },
  { at: ms(320), t: 'param', id: 'key.chord', v: 3 },
  { at: ms(340), t: 'param', id: 'key.scale', v: 9 },
  { at: ms(360), t: 'on', note: 64, vel: 0.5, ch: 3 },
  { at: ms(450), t: 'off', note: 64, ch: 3 },
  { at: ms(500), t: 'sustain', on: true },
  ...chord([0, 1, 127], ms(500), ms(100)),
  { at: ms(700), t: 'sustain', on: false },
]);
add('arpeggiated chord keys', ms(900), values({ 'key.scale': 2, 'key.chord': 7, 'arp.mode': 3, 'arp.rate': 12, 'global.tempo': 160 }), chord([57], 0, ms(700)));
// On a clock (a DAW's transport): a late key waits for the grid, swing stays on it, a part's own
// arp follows it too, the clock jumps, and it stops (the arp runs on free).
add('arp on a clock', ms(1400), values({ 'arp.mode': 1, 'arp.rate': 12, 'arp.swing': 0.3, 'global.tempo': 133, 'part1.arp': 2, 'osc2.on': 1, 'osc2.part': 1 }), [
  { at: 0, t: 'transport', beat: 7.1 },
  ...chord([48, 55, 60], ms(10), ms(900)),
  { at: ms(400), t: 'transport', beat: 16.93 },
  { at: ms(700), t: 'param', id: 'global.tempo', v: 97 },
  { at: ms(1000), t: 'transport', beat: null },
]);
// A chain on a clock: its first pattern's grid decides the first step, steps (ratchets too) stay
// on their beats while the tempo moves under them, and the clock jumps back.
add('arp chain on a clock through tempo changes', ms(1500), values({ 'arp.mode': 1, 'arp.rate': 12, 'arp.chain.on': 1, 'arp.chain.len': 2, 'arp.chain.s1.pat': 20, 'arp.chain.s2.pat': 5, 'global.tempo': 140, 'arp.s3.rat': 3 }), [
  { at: 0, t: 'transport', beat: 2.3 },
  ...chord([50, 57, 62], ms(5), ms(1200)),
  { at: ms(330), t: 'param', id: 'global.tempo', v: 70 },
  { at: ms(700), t: 'param', id: 'global.tempo', v: 190 },
  { at: ms(900), t: 'transport', beat: 1.05 },
]);
// A clock that joins notes already playing, ratchets through a tempo change, and short jumps
// back and forward.
add('arp joining a clock, ratchets and jumps', ms(1400), values({ 'arp.mode': 1, 'arp.rate': 12, 'arp.s1.rat': 3, 'arp.s3.rat': 2, 'arp.swing': 0.2, 'global.tempo': 120 }), [
  ...chord([48, 55, 60], 0, ms(1300)),
  { at: ms(150), t: 'transport', beat: 3.1 },
  { at: ms(420), t: 'param', id: 'global.tempo', v: 230 },
  { at: ms(700), t: 'transport', beat: 3.5 },
  { at: ms(1000), t: 'transport', beat: 6.4 },
]);
add('arp gates on a clock through tempo changes', ms(1400), values({ 'arp.mode': 1, 'arp.rate': 10, 'arp.gate': 0.8, 'arp.s1.rat': 3, 'arp.s2.gate': 0.5, 'arp.swing': 0.1, 'global.tempo': 90 }), [
  ...chord([48, 55, 60], 0, ms(1300)),
  { at: ms(20), t: 'transport', beat: 0 },
  ...[110, 260, 330, 470, 610, 690, 820, 950, 1080].map((t, i) => ({ at: ms(t), t: 'param' as const, id: 'global.tempo', v: i % 2 ? 70 : 170 })),
]);
add('arp shortest gates on a clock through tempo rises', ms(900), values({ 'arp.mode': 1, 'arp.rate': 12, 'arp.gate': 0.05, 'arp.s2.rat': 4, 'global.tempo': 60 }), [
  ...chord([48, 55, 60], 0, ms(850)),
  { at: ms(5), t: 'transport', beat: 0 },
  // Tempo changes at every ms() step (they land on 128-sample quanta, so each block takes the last
  // one), alternating 100 and the knob's 240 BPM maximum.
  ...Array.from({ length: 700 }, (_, i) => ({ at: ms(100 + i), t: 'param' as const, id: 'global.tempo', v: i % 2 ? 100 : 240 })),
]);
// Drawn LFO shapes: stepped, gliding, looping and One Shot (a drawn envelope), and free-running.
const pts = (l: number, levels: number[]) => Object.fromEntries(levels.map((v, i) => [`lfo${l}.pt${i + 1}`, v]));
add(
  'drawn lfo shapes',
  ms(900),
  values({
    ...mod(1, 'LFO 1', 'F1 Cutoff', 0.6),
    ...mod(2, 'LFO 2', 'Osc 1 Pitch', 0.3),
    ...mod(3, 'LFO 3', 'Amp Pan', 0.8),
    ...mod(4, 'LFO 4', 'Osc 1 Warp', 0.5),
    'osc1.warpMode': 1,
    'lfo1.shape': 7, 'lfo1.rate': 6, 'lfo1.steps': 5, 'lfo1.smooth': 0, ...pts(1, [1, -0.5, 0.25, -1, 0.6]),
    'lfo2.shape': 7, 'lfo2.rate': 3, 'lfo2.steps': 3, 'lfo2.smooth': 0.6, 'lfo2.mode': 2, ...pts(2, [0, 1, -0.4]),
    'lfo3.shape': 7, 'lfo3.sync': 10, 'lfo3.steps': 16, 'lfo3.smooth': 1, 'lfo3.mode': 1, 'lfo3.polarity': 1,
    'lfo4.shape': 3, 'lfo4.rate': 4, 'lfo4.mode': 2, 'lfo4.delay': 0.05,
  }),
  [...chord([52, 59], 0, ms(300)), ...chord([57], ms(350), ms(700)), { at: ms(500), t: 'param', id: 'lfo1.smooth', v: 0.5 }],
);
// Morph: knobs glide (exponential ones by the knob), switches change halfway, the macros and the
// mod wheel move it, and a setting changed during it changes the sound's own side.
const morphTo = Array.from(
  values({
    'f1.cutoff': 400, 'f1.res': 0.7, 'osc1.pos': 0.9, 'osc1.semi': 7, 'osc2.on': 1, 'env1.attack': 0.3, 'amp.pan': -0.6,
    'lfo1.rate': 9, 'voice.glide': 0.2, 'macro1': 1, 'global.tempo': 90,
    ...mod(1, 'LFO 1', 'F1 Cutoff', 0.5),
  }),
);
add(
  'morph between two sounds',
  ms(1200),
  values({ 'f1.cutoff': 6000, 'morph.amount': 0.3, 'morph.src': 1, 'osc1.pos': 0.1 }),
  [
    { at: 0, t: 'morph', values: morphTo },
    ...chord([48, 55], 0, ms(1000)),
    { at: ms(200), t: 'wheel', v: 0.15 },
    { at: ms(400), t: 'wheel', v: 0.6 },
    { at: ms(500), t: 'param', id: 'osc1.pos', v: 0.5 },
    { at: ms(600), t: 'param', id: 'morph.src', v: 2 },
    { at: ms(700), t: 'param', id: 'macro1', v: 0.2 },
    { at: ms(900), t: 'morph', values: null },
  ],
);
// Arpeggiator: every mode, with the step pattern's extras.
const steps: Record<string, number> = { 'arp.steps': 6, 'arp.s2.on': 0, 'arp.s3.tr': 12, 'arp.s4.rat': 3, 'arp.s5.tie': 1, 'arp.s6.prob': 0.5, 'arp.s6.vel': 0.4, 'arp.s1.gate': 0.5 };
for (let mode = 1; mode <= 7; mode++) {
  add(`arp mode ${mode}`, ms(900), values({ 'arp.mode': mode, 'arp.rate': 12, 'arp.octaves': 2, 'arp.swing': 0.2, 'global.tempo': 150, ...steps }), chord([48, 55, 60, 64], 0, ms(700)), undefined, 7 + mode);
}
// Step lanes: each step's values reach the notes it starts, ratchets and ties included, and the
// part arps (which have no lanes) leave them at zero.
const lanes: Record<string, number> = { 'arp.s1.la': 1, 'arp.s2.la': -0.5, 'arp.s3.la': 0.25, 'arp.s4.la': -1, 'arp.s5.la': 0.75, 'arp.s6.la': 0.1, 'arp.s1.lb': -1, 'arp.s3.lb': 0.6, 'arp.s4.lb': 1, 'arp.s6.lb': -0.3 };
add('arp step lanes', ms(900), values({ 'arp.mode': 7, 'arp.rate': 12, 'global.tempo': 150, ...steps, ...lanes, 'mod1.src': SRC.stepA, 'mod1.dst': cutoff, 'mod1.amt': 0.6, 'mod2.src': SRC.stepB, 'mod2.dst': cutoff, 'mod2.amt': 0.3, 'mod2.via': SRC.velocity, 'f1.cutoff': 800 }), chord([48, 55], 0, ms(700)));
add('arp step lanes with a part arp', ms(900), values({ 'arp.mode': 1, 'part1.arp': 1, 'osc2.on': 1, 'osc2.part': 1, ...lanes, 'mod1.src': SRC.stepA, 'mod1.dst': cutoff, 'mod1.amt': 0.6, 'f1.cutoff': 800 }), chord([48, 55, 60], 0, ms(700)));
add('arp latch and chain', ms(1500), values({ 'arp.mode': 1, 'arp.latch': 1, 'arp.chain.on': 1, 'arp.chain.len': 3, 'arp.chain.s1.pat': 5, 'arp.chain.s2.pat': 20, 'arp.chain.s2.rep': 2, 'arp.chain.s3.pat': 0, 'global.tempo': 180 }), [
  ...chord([50, 57, 62], 0, ms(100)),
  { at: ms(800), t: 'param', id: 'arp.latch', v: 0 },
]);
add('parts with own arps', ms(1200), values({
  'osc2.on': 1, 'osc2.part': 1, 'osc3.on': 1, 'osc3.part': 2, 'osc3.type': 0,
  'part1.hi': 59, 'part2.lo': 60, 'part2.arp': 2, 'part2.pat': 4, 'part2.rate': 10, 'part2.voice': 2,
  'part3.arp': 2, 'part3.pat': 26, 'part3.fx': 0.5, 'part3.tone': -0.4, 'part1.tone': 0.3, 'part1.env': 2,
  'arp.mode': 1, 'part1.arp': 1, 'noise.level': 0.1, 'noise.part': 2,
}), [
  ...chord([40, 64, 67], 0, ms(900)),
  { at: ms(400), t: 'param', id: 'part1.arp', v: 0 },
  { at: ms(600), t: 'param', id: 'part2.arp', v: 1 },
]);
// Arps picking up keys already held: the shared arp switched on, and a part switched to its own
// arp after its range moved off one of the keys.
add('arp switched on over held keys', ms(900), values({
  'osc2.on': 1, 'osc2.part': 1, 'osc3.on': 1, 'osc3.part': 2, 'part1.hi': 59, 'part2.lo': 60, 'part1.arp': 0,
  'part3.arp': 0, 'part3.pat': 4, 'global.tempo': 180,
}), [
  ...chord([48, 52, 67, 72], 0, ms(800)),
  { at: ms(150), t: 'param', id: 'arp.mode', v: 1 },
  { at: ms(300), t: 'param', id: 'part3.lo', v: 60 },
  { at: ms(320), t: 'param', id: 'part3.arp', v: 2 },
]);
add('arp chord at the top of the range', ms(500), values({
  'arp.mode': 6, 'arp.steps': 1, 'arp.s1.tr': 12, 'arp.s1.rat': 3, 'global.tempo': 150,
}), chord([60, 116, 117], 0, ms(400)));
// A custom table from a made-up spectrum.
{
  const rnd = seeded(77);
  const spectra = new Float32Array(USER_VALUES);
  for (let f = 0; f < 16; f++) for (let h = 0; h < USER_HARMONICS; h++) {
    spectra[(f * USER_HARMONICS + h) * 2] = (rnd() - 0.5) / (h + 1);
    spectra[(f * USER_HARMONICS + h) * 2 + 1] = (rnd() - 0.5) / (h + 1);
  }
  add('custom table', ms(250), values({ 'osc1.table': 14, 'osc1.pos': 0.4 }), chord([45, 69], 0, ms(150)), [encodeUserTable(spectra), '', '', '']);
}
// Sample oscillators playing grains of a made-up sound (a falling tone with noise in it).
{
  const rnd = seeded(91);
  const x = new Float32Array(Math.round(SAMPLE_RATE * 0.4));
  for (let i = 0; i < x.length; i++) {
    const t = i / SAMPLE_RATE;
    x[i] = 0.6 * Math.sin(2 * Math.PI * (300 - 200 * t) * t) * Math.exp(-3 * t) + 0.2 * (rnd() - 0.5);
  }
  const snd = encodeSample(x);
  const sample = { 'osc1.type': OSC_TYPE.sample, 'osc1.grain': 0.06, 'osc1.density': 4, 'osc1.spray': 0.3, 'osc1.scan': 0.5, 'osc1.pos': 0.2 };
  add('sample grains', ms(400), values({ ...sample, ...mod(1, 'LFO 1', 'Osc 1 Position', 0.4) }), chord([48, 67], 0, ms(300)), [snd, '', '', '']);
  add('sample grains, dense, ring and glide', ms(400), values({
    ...sample, 'osc1.grain': 0.015, 'osc1.density': 8, 'osc1.spray': 1, 'osc1.scan': -1, 'osc1.pos': 0.95,
    'osc1.warpMode': 6, 'osc1.warp': 0.5, 'osc4.on': 1, 'osc4.type': OSC_TYPE.sample, 'osc4.grain': 0.3, 'osc4.density': 1.5,
    'voice.mode': 1, 'voice.glide': 0.1, 'osc1.unison': 4,
  }), [...chord([40], 0, ms(150)), ...chord([64], ms(100), ms(250)), { at: ms(200), t: 'bend', v: 0.7 }], [snd, '', '', snd]);
}

// ---- Render ---------------------------------------------------------------------------------

const builtins = Array.from({ length: CLASSIC_INDEX + 1 }, (_, i) => buildTable(i));

function loadTables(s: Synth, v: ArrayLike<number>, tables: string[]): void {
  builtins.forEach((t, i) => s.setTable(i, t));
  for (let o = 0; o < OSC_COUNT; o++) {
    if (v[pi(`osc${o + 1}.type`)] === OSC_TYPE.additive) s.setTable(additiveIndex(o), buildAdditive(additiveSpec(v, o)));
    const spectra = decodeUserTable(tables[o]);
    if (spectra) s.setTable(userIndex(o), buildUser(spectra, USER_HARMONICS));
    s.setSample(o, decodeSample(tables[o]));
  }
}

const manifest: (Scenario & { file: string })[] = [];
scenarios.forEach((sc, k) => {
  const s = new Synth(SR, seeded(sc.seed));
  s.setAll(sc.values);
  loadTables(s, s.params, sc.tables);
  const out = new Float32Array(sc.frames * 4);
  const L = new Float32Array(QUANTUM);
  const R = new Float32Array(QUANTUM);
  const dL = new Float32Array(QUANTUM);
  const dR = new Float32Array(QUANTUM);
  const events = [...sc.events].sort((a, b) => a.at - b.at);
  let e = 0;
  for (let f = 0; f < sc.frames; f += QUANTUM) {
    while (e < events.length && events[e].at <= f) {
      const ev = events[e++];
      switch (ev.t) {
        case 'on': s.noteOn(ev.note, ev.vel, ev.ch ?? 0); break;
        case 'off': s.noteOff(ev.note, ev.ch ?? 0); break;
        case 'param': s.setParam(pi(ev.id), ev.v); loadTables(s, s.params, sc.tables); break;
        case 'sustain': s.setSustain(ev.on); break;
        case 'bend': s.bend = ev.v; break;
        case 'wheel': s.modWheel = ev.v; break;
        case 'pressure': s.pressure = ev.v; break;
        case 'aux': s.aux = ev.v; break;
        case 'xy': s.xy[ev.i] = ev.v; break;
        case 'expr': s.expression(ev.k === 0 ? 'bend' : ev.k === 1 ? 'pressure' : 'slide', ev.ch, ev.v, ev.note); break;
        case 'exprReset': s.resetExpression(); break;
        case 'tuning': s.setTuning(ev.pitches); break;
        case 'cap': s.setVoiceCap(ev.n); break;
        case 'panic': s.allNotesOff(true); s.resetExpression(); break;
        case 'transport': s.setTransport(ev.beat); break;
        case 'morph': s.setMorph(ev.values); break;
      }
    }
    s.process(L, R, QUANTUM, dL, dR);
    for (let i = 0; i < QUANTUM; i++) {
      out[(f + i) * 4] = L[i];
      out[(f + i) * 4 + 1] = R[i];
      out[(f + i) * 4 + 2] = dL[i];
      out[(f + i) * 4 + 3] = dR[i];
    }
  }
  const file = `scenario-${k}.f32`;
  writeFileSync(resolve(dir, file), Buffer.from(out.buffer));
  manifest.push({ ...sc, events, file });
});

builtins.forEach((t, i) => writeFileSync(resolve(dir, `table-${i}.f32`), Buffer.from(t.buffer)));
writeFileSync(resolve(dir, 'manifest.json'), JSON.stringify({ sr: SR, quantum: QUANTUM, tables: builtins.length, scenarios: manifest }));
console.log(`Wrote ${manifest.length} scenarios and ${builtins.length} tables to ${dir}`);
