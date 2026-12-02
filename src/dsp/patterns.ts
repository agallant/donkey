// Step patterns: a compact notation for sequences of steps, and the factory pattern library.
// Pure data and parsing with no imports, so the audio engine, the parameter list and the UI can
// all use it.
//
// Notation: one token per step, separated by spaces.
//   .   rest              x  step              X  accent              g  ghost note
//   +7  -5  transpose in semitones            *3  repeats within the step (2–4)
//   ?   50% chance        ?25  25% chance      _  tie into the next step
//   '   short gate        ~  long gate
// For example `X x+12 . g*2 x?_` is five steps.

export const MAX_PATTERN_STEPS = 32;

export interface PatternStep {
  on: boolean;
  tr: number;
  vel: number;
  gate: number;
  prob: number;
  rat: number;
  tie: boolean;
}

const VELOCITY = { x: 0.8, X: 1, g: 0.4 } as const;

/** Parses the step notation. Throws on a token it doesn't understand (patterns are checked by tests). */
export function parseSteps(spec: string): PatternStep[] {
  const steps: PatternStep[] = [];
  for (const token of spec.trim().split(/\s+/)) {
    if (!token) continue;
    const head = token[0];
    const step: PatternStep = { on: head !== '.', tr: 0, vel: 1, gate: 1, prob: 1, rat: 1, tie: false };
    if (head === '.') {
      if (token.length > 1) throw new Error(`Bad step "${token}"`);
      steps.push(step);
      continue;
    }
    if (!(head in VELOCITY)) throw new Error(`Bad step "${token}"`);
    step.vel = VELOCITY[head as keyof typeof VELOCITY];
    const rest = token.slice(1);
    const re = /([+-]\d+)|\*([2-4])|\?(\d{1,2})?|(_)|(')|(~)/y;
    let i = 0;
    while (i < rest.length) {
      re.lastIndex = i;
      const m = re.exec(rest);
      if (!m) throw new Error(`Bad step "${token}"`);
      if (m[1]) step.tr = Number(m[1]);
      else if (m[2]) step.rat = Number(m[2]);
      else if (m[0][0] === '?') step.prob = m[3] ? Number(m[3]) / 100 : 0.5;
      else if (m[4]) step.tie = true;
      else if (m[5]) step.gate = 0.4;
      else if (m[6]) step.gate = 1;
      i = re.lastIndex;
    }
    steps.push(step);
  }
  if (steps.length < 1 || steps.length > MAX_PATTERN_STEPS) throw new Error(`A pattern needs 1–${MAX_PATTERN_STEPS} steps`);
  return steps;
}

export interface PatternDef {
  name: string;
  /** How it's played: Seq (relative to the lowest key), Chord, or an arpeggio direction. */
  mode: 'Seq' | 'Chord' | 'Up' | 'Down' | 'Up-Down' | 'Random' | 'As Played';
  /** Step length as a note division, e.g. "1/16". */
  rate: string;
  swing?: number;
  /** Gate as a fraction of the step (default 0.6). */
  gate?: number;
  tags: string[];
  steps: string;
}

/** Note divisions patterns may use, in beats. */
export const PATTERN_RATES: Record<string, number> = {
  '1/4': 1,
  '1/8': 0.5,
  '1/8.': 0.75,
  '1/8T': 1 / 3,
  '1/16': 0.25,
  '1/16T': 1 / 6,
  '1/32': 0.125,
};

export const PATTERN_TAGS = ['Bass', 'Lead', 'Pad', 'Arp', 'Drums', 'Funky', 'Driving', 'Sparse', 'Swing', 'Ratchet', 'Chance', 'Odd', 'Slow', 'Climbing'] as const;

const P = (name: string, mode: PatternDef['mode'], rate: string, tags: string[], steps: string, extra: Partial<PatternDef> = {}): PatternDef => ({
  name,
  mode,
  rate,
  tags,
  steps,
  ...extra,
});

export const FACTORY_PATTERNS: PatternDef[] = [
  // ---- Bass lines (Seq: relative to the lowest key held) -----------------------------------
  P('Four on the Floor', 'Seq', '1/16', ['Bass', 'Driving'], 'X . . . X . . . X . . . X . . .', { gate: 0.5 }),
  P('Offbeat Pump', 'Seq', '1/16', ['Bass', 'Driving'], '. . X . . . X . . . X . . . X .', { gate: 0.45 }),
  P('Gallop', 'Seq', '1/16', ['Bass', 'Driving'], "X . x x X . x x X . x x X . x x", { gate: 0.4 }),
  P('Hee-Haw Syncopation', 'Seq', '1/16', ['Bass', 'Funky'], 'X . . x . . X . . x . X . . x .', { gate: 0.5 }),
  P('Octave Bounce', 'Seq', '1/16', ['Bass', 'Driving'], "X x+12' X x+12' X x+12' X x+12'", { gate: 0.6 }),
  P('Acid Trot', 'Seq', '1/16', ['Bass', 'Funky'], "X x+12' . x+7 X . x+12' x+10? X x+12 . x+7' X . x+5 x+12?", { gate: 0.55, swing: 0.1 }),
  P('Sub Walk', 'Seq', '1/16', ['Bass', 'Sparse'], 'X . . . x+7 . . . x+5 . . . x+3 . . .', { gate: 0.9 }),
  P('Rolling Hills', 'Seq', '1/16', ['Bass', 'Driving'], 'X x x x X x x x X x x x X x+12 x+10 x+7', { gate: 0.5 }),
  P('Ghost Stable', 'Seq', '1/16', ['Bass', 'Funky'], 'X g . x g . g x X g . x . g x g', { gate: 0.35, swing: 0.2 }),
  P('Mule Kick Ratchet', 'Seq', '1/16', ['Bass', 'Ratchet'], 'X . x*3 . X . x*2 x X . x*3 . X*2 . x .', { gate: 0.45 }),
  P('Dub Step Back', 'Seq', '1/8', ['Bass', 'Sparse', 'Slow'], 'X . . . . x . . X . . . . . x .', { gate: 0.85 }),
  P('Long Ear Groove', 'Seq', '1/8', ['Bass', 'Funky', 'Swing'], "X . x+12' . X . x+7 x+10' X . x+12' . x+7 . X x+5", { gate: 0.55, swing: 0.3 }),
  // ---- Leads and riffs -----------------------------------------------------------------------
  P('Cascade', 'Seq', '1/16', ['Lead', 'Climbing'], 'X x+2 x+4 x+7 x+9 x+12 x+9 x+7', { gate: 0.5 }),
  P('Pentatonic Climb', 'Seq', '1/16', ['Lead', 'Climbing'], 'X x+3 x+5 x+7 x+10 x+12 x+10 x+7 x+5 x+3 x+2 x', { gate: 0.5 }),
  P('Thirds and Fifths', 'Seq', '1/8', ['Lead', 'Climbing'], 'X x+4 x+7 x+12 x+7 x+4 x+7 x+12', { gate: 0.6 }),
  P('Stutter Step', 'Seq', '1/16', ['Lead', 'Ratchet'], 'X*4 . . . x*2 . x*2 . X*3 . . . x+12*2 . x+7*2 .', { gate: 0.35 }),
  P('Chance Encounter', 'Seq', '1/16', ['Lead', 'Chance'], 'X x? x? x? X x? x? x? X x? x?30 x? X x? x?30 x+12?', { gate: 0.5 }),
  P('Skip and Trot', 'Seq', '1/8', ['Lead', 'Swing'], "X . x+7' X+12 . x+5' x+7 . X . x+12' x+10 . x+7 . x", { gate: 0.5, swing: 0.35 }),
  P('Siren Song', 'Seq', '1/8', ['Lead', 'Slow'], 'X_ x+12_ x+7_ x+5 . . x+3_ x', { gate: 0.9 }),
  // ---- Arpeggios over held chords ------------------------------------------------------------
  P('Straight Up', 'Up', '1/16', ['Arp', 'Driving'], 'x x x x x x x x', { gate: 0.55 }),
  P('Up and Over', 'Up-Down', '1/16', ['Arp'], 'X x x x X x x x', { gate: 0.55 }),
  P('Trance Gate Arp', 'Up', '1/16', ['Arp', 'Driving'], "X x' x X x' x X x'", { gate: 0.5 }),
  P('Cantering Arp', 'Up', '1/8T', ['Arp', 'Swing'], 'X x x X x x', { gate: 0.5 }),
  P('Random Stable', 'Random', '1/16', ['Arp', 'Chance'], 'X x x? x X x? x x?', { gate: 0.45 }),
  P('Broken Down', 'Down', '1/8', ['Arp', 'Slow'], 'X . x x . x X . x x . x', { gate: 0.6 }),
  P('Shimmer', 'Up', '1/32', ['Arp', 'Ratchet'], 'x x x x x x x x X x x x x x x x', { gate: 0.45 }),
  // ---- Chords, pads and stabs ----------------------------------------------------------------
  P('Chord Chops', 'Chord', '1/16', ['Pad', 'Driving'], "X . X . x' . X x'", { gate: 0.35 }),
  P('Pad Pulse', 'Chord', '1/4', ['Pad', 'Slow', 'Sparse'], 'X_ . . .', { gate: 0.95 }),
  P('Slow Bloom', 'Chord', '1/4', ['Pad', 'Slow', 'Sparse'], 'X_ . . . x_ . . .', { gate: 0.95 }),
  P('Offbeat Stabs', 'Chord', '1/8', ['Pad', 'Funky'], ". X . X . X . X'", { gate: 0.3 }),
  P('Reggae Skank', 'Chord', '1/8', ['Pad', 'Swing'], ". X . X . X . X", { gate: 0.25, swing: 0.25 }),
  P('Tie-Dye', 'Chord', '1/8', ['Pad', 'Slow'], 'X_ . x_ . X_ . x . ', { gate: 0.9 }),
  // ---- Rhythmic and odd-meter ----------------------------------------------------------------
  P('Waltz Time', 'Seq', '1/4', ['Odd', 'Slow'], 'X x x', { gate: 0.6 }),
  P('Five Alive', 'Seq', '1/16', ['Odd', 'Driving'], 'X x x X x', { gate: 0.5 }),
  P('Seven Up', 'Seq', '1/16', ['Odd', 'Driving'], 'X . x x . x x', { gate: 0.5 }),
  P('Euclid 3 of 8', 'Seq', '1/16', ['Odd', 'Sparse'], 'X . . X . . X .', { gate: 0.5 }),
  P('Euclid 5 of 8', 'Seq', '1/16', ['Odd', 'Funky'], 'X . X X . X X .', { gate: 0.5 }),
  P('Shuffle', 'Seq', '1/16', ['Swing', 'Funky'], 'X . x X . x X . x X . x', { gate: 0.5, swing: 0.35 }),
  P('Triplet Trot', 'Seq', '1/8T', ['Swing', 'Driving'], 'X x x X x x X x x X x+12 x', { gate: 0.5 }),
  P('Dotted Echo', 'Seq', '1/8', ['Sparse', 'Slow'], 'X . . x . . x . . . x . . . . .', { gate: 0.5 }),
  P('Hoofbeats', 'Seq', '1/16', ['Drums', 'Driving'], 'X . x x . X x . X . x . X . x x', { gate: 0.3 }),
  P('Snare Drag', 'Seq', '1/16', ['Drums', 'Ratchet'], 'X . . . x*3 . . . X . . . x*2 . x*2 .', { gate: 0.3 }),
];

/** One pattern ready for the engine: parallel arrays, as the sequencer reads them. */
export interface PatternData {
  /** How it's played (as in the picker). */
  mode: PatternDef['mode'];
  steps: number;
  beats: number;
  gate: number;
  swing: number;
  on: number[];
  tr: number[];
  vel: number[];
  stepGate: number[];
  prob: number[];
  rat: number[];
  tie: number[];
}

export const PATTERN_NAMES = FACTORY_PATTERNS.map((p) => p.name);

const cache = new Map<string, PatternData>();

/** The factory pattern with this name as engine arrays, or undefined. */
export function patternData(name: string): PatternData | undefined {
  const hit = cache.get(name);
  if (hit) return hit;
  const def = FACTORY_PATTERNS.find((p) => p.name === name);
  if (!def) return undefined;
  const steps = parseSteps(def.steps);
  const data: PatternData = {
    mode: def.mode,
    steps: steps.length,
    beats: PATTERN_RATES[def.rate],
    gate: def.gate ?? 0.6,
    swing: def.swing ?? 0,
    on: steps.map((s) => (s.on ? 1 : 0)),
    tr: steps.map((s) => s.tr),
    vel: steps.map((s) => s.vel),
    stepGate: steps.map((s) => s.gate),
    prob: steps.map((s) => s.prob),
    rat: steps.map((s) => s.rat),
    tie: steps.map((s) => (s.tie ? 1 : 0)),
  };
  cache.set(name, data);
  return data;
}
