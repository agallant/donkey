// Multis: ensemble patches in the spirit of an orchestral section player. Each one gives every
// part its own sound, envelope, voice mode and arp pattern, so a single held chord plays a whole
// band: a bass line here, a chord stab there, a bell figure on top. Parts that play the keys as
// they are pressed (pads, leads) sit next to parts that run their own pattern.

import { SPEC, additive, basic, expressive, fm, mod, ST } from '../helpers';
import type { Patch, PatchValues } from '../patch';

/** Makes a macro the level of an oscillator: silent at 0, `full` at 1 (macros start at 1). */
const macroLevel = (slot: number, macro: number, osc: number, full: number): PatchValues => ({
  [`osc${osc}.level`]: 0,
  [`macro${macro}`]: 1,
  ...mod(slot, `Macro ${macro}`, `Osc ${osc} Level`, full),
});

/** Settings of part `q` (1 = A). */
const part = (q: number, extra: PatchValues): PatchValues => Object.fromEntries(Object.entries(extra).map(([k, v]) => [`part${q}.${k}`, v]));

/** A part that runs its own arp pattern from the held keys. */
const own = (q: number, pat: string, extra: PatchValues = {}): PatchValues => part(q, { arp: 'Own arp', pat, ...extra });

/** A part that plays the keys as they are pressed. */
const played = (q: number, extra: PatchValues = {}): PatchValues => part(q, { arp: 'Direct', ...extra });

/** Envelope `n` (2–4) as attack, decay, sustain, release: the part envelopes that shape each part. */
const env = (n: number, a: number, d: number, s: number, r: number): PatchValues => ({
  [`env${n}.attack`]: a,
  [`env${n}.decay`]: d,
  [`env${n}.sustain`]: s,
  [`env${n}.release`]: r,
});

/** The amp envelope for a patch whose parts each bring their own envelope: it just holds the note. */
const hold = (release = 0.5): PatchValues => env(1, 0.002, 1, 1, release);

const PLUCK = env(2, 0.002, 0.28, 0, 0.2);
const SWELL = env(3, 0.6, 1, 1, 1.2);

export const MULTI_PACK: Patch[] = [
  {
    name: 'Barn Raising',
    category: 'Multi',
    tags: ['Warm', 'Wide', 'Rhythmic'],
    macros: ['Bass', 'Pad', 'Pluck', 'Bells'],
    values: {
      // Hold a chord low on the keyboard. A: a rolling mono bass. B: a pad on the held chord.
      // C: plucks climbing the chord. D: bells falling through it.
      'voice.count': 12,
      ...basic(1, 'Saw', { octave: -2, part: 'A' }),
      ...basic(2, 'Saw', { unison: 4, detune: 0.3, spread: 0.9, part: 'B' }),
      ...fm(3, '×2', 0.3, 0, { octave: 1, part: 'C' }),
      ...fm(4, '×3', 0.45, 0, { octave: 2, part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 7000,
      ...hold(0.6),
      ...PLUCK,
      ...SWELL,
      ...env(4, 0.002, 1.2, 0, 0.6),
      ...own(1, 'Rolling Hills', { voice: 'Mono', fx: 0.15, tone: -0.35 }),
      ...played(2, { env: 'Env 3', tone: -0.15 }),
      ...own(3, 'Up and Over', { rate: '1/8', octaves: 2, env: 'Env 2', pan: 0.3 }),
      ...own(4, 'Broken Down', { octaves: 2, env: 'Env 4', pan: -0.35 }),
      ...macroLevel(1, 1, 1, 0.9),
      ...macroLevel(2, 2, 2, 0.5),
      ...macroLevel(3, 3, 3, 0.8),
      ...macroLevel(4, 4, 4, 0.5),
      'fx.chorus.on': 1,
      'fx.chorus.mix': 0.25,
      'fx.reverb.on': 1,
      'fx.reverb.mix': 0.3,
      ...expressive(5),
    },
  },
  {
    name: 'Mule Train Rhythm',
    category: 'Multi',
    tags: ['Rhythmic', 'Punchy', 'Funky'],
    macros: ['Kick', 'Bass', 'Skank'],
    values: {
      // A whole rhythm section from one key: kick, bass line, hats and an offbeat chord skank.
      // The kick, bass and skank follow the lowest key; hold a chord to hear the skank.
      'voice.count': 12,
      ...basic(1, 'Sine', { octave: -2, part: 'A' }),
      ...basic(2, 'Saw', { octave: -1, part: 'B' }),
      ...fm(4, '×1', 0.25, 0, { part: 'D' }),
      'noise.level': 0.5,
      'noise.color': 0.9,
      'noise.part': 'C',
      'f1.type': 'LP 12',
      'f1.cutoff': 5000,
      ...hold(0.15),
      ...PLUCK,
      ...env(4, 0.001, 0.08, 0, 0.05),
      ...mod(5, 'Env 2', 'Osc 1 Pitch', 18 * ST),
      ...own(1, 'Four on the Floor', { voice: 'Mono', fx: 0.15, env: 'Env 2' }),
      ...own(2, 'Acid Trot', { voice: 'Mono', fx: 0.15, tone: -0.2 }),
      ...own(3, 'Hoofbeats', { env: 'Env 4', pan: 0.25 }),
      ...own(4, 'Reggae Skank', { env: 'Env 2', pan: -0.25 }),
      ...macroLevel(1, 1, 1, 0.9),
      ...macroLevel(2, 2, 2, 0.6),
      ...macroLevel(3, 3, 4, 0.5),
      'fx.reverb.on': 1,
      'fx.reverb.size': 0.8,
      'fx.reverb.mix': 0.12,
    },
  },
  {
    name: 'Hee-Haw Symphony',
    category: 'Multi',
    tags: ['Warm', 'Wide', 'Sustained'],
    macros: ['Low', 'Strings', 'Pizzicato', 'Brass'],
    values: {
      // Play slow chords. A: low strings in legato. B: a string section. C: pizzicato figures
      // running up the chord. D: brass stabs on the offbeats.
      'voice.count': 14,
      ...basic(1, 'Saw', { octave: -1, unison: 2, detune: 0.15, part: 'A' }),
      ...basic(2, 'Saw', { unison: 5, detune: 0.35, spread: 0.9, part: 'B' }),
      ...basic(3, 'Triangle', { octave: 1, part: 'C' }),
      ...additive(4, SPEC.saw, SPEC.bright, 0.3, { part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 6000,
      ...hold(0.8),
      ...PLUCK,
      ...env(3, 0.35, 1, 1, 0.9),
      ...env(4, 0.04, 0.35, 0.55, 0.3),
      ...played(1, { voice: 'Legato', env: 'Env 3', tone: -0.3 }),
      ...played(2, { env: 'Env 3', tone: -0.1 }),
      ...own(3, 'Straight Up', { rate: '1/8', octaves: 2, env: 'Env 2', pan: 0.35 }),
      ...own(4, 'Offbeat Stabs', { env: 'Env 4', tone: -0.1, pan: -0.25 }),
      ...macroLevel(1, 1, 1, 0.7),
      ...macroLevel(2, 2, 2, 0.5),
      ...macroLevel(3, 3, 3, 0.8),
      ...macroLevel(4, 4, 4, 0.5),
      'fx.chorus.on': 1,
      'fx.chorus.mix': 0.2,
      'fx.reverb.on': 1,
      'fx.reverb.size': 3.5,
      'fx.reverb.mix': 0.3,
      ...expressive(5),
    },
  },
  {
    name: 'Midnight Hayride',
    category: 'Multi',
    tags: ['Ambient', 'Evolving', 'Soft'],
    macros: ['Drone', 'Pad', 'Pluck', 'Chime'],
    values: {
      // A slow ambient bed: a sub drone and a pad on the held keys, a triplet arp drifting
      // through the chord, and a sparse chime figure above.
      'voice.count': 14,
      ...basic(1, 'Sine', { octave: -2, part: 'A' }),
      ...additive(2, SPEC.soft, SPEC.organ, 0.5, { unison: 3, detune: 0.3, spread: 1, part: 'B' }),
      ...fm(3, '×1', 0.2, 0, { octave: 1, part: 'C' }),
      ...basic(4, 'Sine', { octave: 2, part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 4500,
      ...hold(1.5),
      ...PLUCK,
      ...env(3, 1.2, 1, 1, 2.5),
      ...env(4, 0.002, 1.6, 0, 1.2),
      ...played(1, { voice: 'Legato', env: 'Env 3', tone: -0.2 }),
      ...played(2, { env: 'Env 3' }),
      ...own(3, 'Cantering Arp', { octaves: 3, env: 'Env 2', pan: 0.4 }),
      ...own(4, 'Siren Song', { env: 'Env 4', pan: -0.4 }),
      ...macroLevel(1, 1, 1, 0.6),
      ...macroLevel(2, 2, 2, 0.6),
      ...macroLevel(3, 3, 3, 0.7),
      ...macroLevel(4, 4, 4, 0.4),
      'fx.delay.on': 1,
      'fx.delay.mix': 0.3,
      'fx.reverb.on': 1,
      'fx.reverb.size': 5,
      'fx.reverb.mix': 0.45,
      ...expressive(5),
    },
  },
  {
    name: 'Straw Boss Funk',
    category: 'Multi',
    tags: ['Funky', 'Rhythmic', 'Punchy'],
    macros: ['Bass', 'Clav', 'Scratch', 'Lead'],
    values: {
      // A split. Left hand (below C4): a funk band from the keys you hold: slap bass, clav stabs
      // and a scratchy guitar. Right hand (C4 and up): a gliding mono lead.
      'voice.count': 12,
      'part1.hi': 59,
      'part2.hi': 59,
      'part3.hi': 59,
      'part4.lo': 60,
      ...basic(1, 'Square', { octave: -1, pw: 0.4, part: 'A' }),
      ...fm(2, '×3', 0.35, 0, { part: 'B' }),
      ...basic(3, 'Saw', { octave: 1, part: 'C' }),
      ...basic(4, 'Saw', { unison: 2, detune: 0.12, part: 'D' }),
      'f1.type': 'LP 24',
      'f1.cutoff': 3500,
      'f1.res': 0.2,
      'voice.glide': 0.08,
      ...hold(0.2),
      ...PLUCK,
      ...env(3, 0.002, 0.12, 0, 0.1),
      ...env(4, 0.01, 0.6, 0.7, 0.25),
      ...own(1, 'Hee-Haw Syncopation', { voice: 'Mono', fx: 0.15, env: 'Env 2', tone: -0.2 }),
      ...own(2, 'Offbeat Stabs', { env: 'Env 2', pan: -0.3 }),
      ...own(3, 'Skip and Trot', { env: 'Env 3', tone: 0.4, pan: 0.3 }),
      ...played(4, { voice: 'Legato', env: 'Env 4' }),
      ...macroLevel(1, 1, 1, 0.9),
      ...macroLevel(2, 2, 2, 0.5),
      ...macroLevel(3, 3, 3, 0.4),
      ...macroLevel(4, 4, 4, 0.6),
      'fx.chorus.on': 1,
      'fx.chorus.mix': 0.15,
      ...expressive(5),
    },
  },
  {
    name: 'Polyrhythm Pasture',
    category: 'Multi',
    tags: ['Rhythmic', 'Evolving', 'Percussive'],
    macros: ['Bass', 'Pluck', 'Bell', 'Block'],
    values: {
      // Four patterns of different lengths (5, 7, 8 and 12 steps) play from the same key and
      // drift in and out of step, so the groove keeps changing without anyone touching anything.
      'voice.count': 12,
      ...basic(1, 'Saw', { octave: -1, part: 'A' }),
      ...basic(2, 'Triangle', { octave: 1, part: 'B' }),
      ...fm(3, '×3', 0.4, 0, { octave: 1, part: 'C' }),
      ...basic(4, 'Square', { pw: 0.3, part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 5500,
      ...hold(0.2),
      ...PLUCK,
      ...env(3, 0.002, 0.45, 0, 0.3),
      ...env(4, 0.002, 0.1, 0, 0.1),
      ...own(1, 'Five Alive', { voice: 'Mono', fx: 0.15, tone: -0.3 }),
      ...own(2, 'Seven Up', { env: 'Env 2', pan: 0.35 }),
      ...own(3, 'Euclid 5 of 8', { env: 'Env 3', pan: -0.35 }),
      ...own(4, 'Waltz Time', { env: 'Env 4', tone: 0.3 }),
      ...macroLevel(1, 1, 1, 0.9),
      ...macroLevel(2, 2, 2, 0.8),
      ...macroLevel(3, 3, 3, 0.6),
      ...macroLevel(4, 4, 4, 0.5),
      'fx.delay.on': 1,
      'fx.delay.mix': 0.2,
      'fx.reverb.on': 1,
      'fx.reverb.mix': 0.2,
    },
  },
  {
    name: 'Lullaby for a Donkey',
    category: 'Multi',
    tags: ['Soft', 'Ambient', 'Bell'],
    macros: ['Sub', 'Pad', 'Music Box', 'Bell'],
    values: {
      // Soft and slow: a sub and a breathing pad, a music box falling through the chord and
      // a single bell echoing above.
      'voice.count': 14,
      ...basic(1, 'Sine', { octave: -2, part: 'A' }),
      ...additive(2, SPEC.soft, SPEC.hollow, 0.4, { unison: 3, detune: 0.2, spread: 0.9, part: 'B' }),
      ...additive(3, SPEC.sine, SPEC.soft, 0, { octave: 2, part: 'C' }),
      ...fm(4, '×4', 0.3, 0, { octave: 1, part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 5000,
      ...hold(1.2),
      ...env(2, 0.002, 0.9, 0, 0.8),
      ...env(3, 0.8, 1, 1, 2),
      ...env(4, 0.002, 1.4, 0, 1),
      ...played(1, { voice: 'Legato', env: 'Env 3', tone: -0.3 }),
      ...own(2, 'Pad Pulse', { env: 'Env 3', tone: -0.1 }),
      ...own(3, 'Broken Down', { rate: '1/4', octaves: 2, env: 'Env 2', pan: 0.35 }),
      ...own(4, 'Dotted Echo', { env: 'Env 4', pan: -0.35 }),
      ...macroLevel(1, 1, 1, 0.6),
      ...macroLevel(2, 2, 2, 0.5),
      ...macroLevel(3, 3, 3, 0.7),
      ...macroLevel(4, 4, 4, 0.4),
      'fx.chorus.on': 1,
      'fx.chorus.mix': 0.2,
      'fx.reverb.on': 1,
      'fx.reverb.size': 4.5,
      'fx.reverb.mix': 0.4,
      ...expressive(5),
    },
  },
  {
    name: 'Hoedown Showdown',
    category: 'Multi',
    tags: ['Plucky', 'Rhythmic', 'Warm'],
    macros: ['Bass', 'Strum', 'Banjo', 'Fiddle'],
    values: {
      // A split. Left hand (below C4): a walking bass and an offbeat strum. Right hand (C4 and
      // up): a banjo rolling through the chord and a fiddle on the top of it.
      'voice.count': 12,
      'part1.hi': 59,
      'part2.hi': 59,
      'part3.lo': 60,
      'part4.lo': 60,
      ...basic(1, 'Triangle', { octave: -1, part: 'A' }),
      ...basic(2, 'Square', { pw: 0.35, part: 'B' }),
      ...fm(3, '×2', 0.35, 0, { part: 'C' }),
      ...basic(4, 'Saw', { unison: 2, detune: 0.2, spread: 0.5, part: 'D' }),
      'f1.type': 'LP 12',
      'f1.cutoff': 5500,
      'voice.glide': 0.05,
      ...hold(0.3),
      ...PLUCK,
      ...env(3, 0.002, 0.18, 0, 0.12),
      ...env(4, 0.08, 0.5, 0.8, 0.3),
      ...own(1, 'Skip and Trot', { voice: 'Mono', fx: 0.15, env: 'Env 2', tone: -0.2 }),
      ...own(2, 'Reggae Skank', { env: 'Env 3', pan: -0.3 }),
      ...own(3, 'Cantering Arp', { octaves: 2, env: 'Env 2', pan: 0.3 }),
      ...played(4, { voice: 'Legato', env: 'Env 4', tone: 0.1 }),
      ...mod(5, 'LFO 4', 'Pitch (all)', 0.3 * ST, 'Mod Wheel'),
      'lfo4.rate': 5.5,
      ...macroLevel(1, 1, 1, 0.9),
      ...macroLevel(2, 2, 2, 0.4),
      ...macroLevel(3, 3, 3, 0.8),
      ...macroLevel(4, 4, 4, 0.5),
      'fx.reverb.on': 1,
      'fx.reverb.mix': 0.2,
    },
  },
];
