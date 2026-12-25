// Scale and chord keys: a played key can be moved onto a scale (so no key is a wrong note) and
// can play a whole chord. Applied where notes enter the synth, so it works the same for the
// on-screen keys, a MIDI keyboard and a DAW's notes.
//
// Kept in step with plugin/dsp/src/keys.rs.

export const KEY_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const;

export const SCALE_NAMES = [
  'Off',
  'Major',
  'Minor',
  'Dorian',
  'Phrygian',
  'Lydian',
  'Mixolydian',
  'Harmonic Minor',
  'Major Pentatonic',
  'Minor Pentatonic',
  'Blues',
] as const;

/** Semitones above the root in each scale (index 0, Off, plays every key). */
export const SCALES: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  [0, 2, 4, 5, 7, 9, 11],
  [0, 2, 3, 5, 7, 8, 10],
  [0, 2, 3, 5, 7, 9, 10],
  [0, 1, 3, 5, 7, 8, 10],
  [0, 2, 4, 6, 7, 9, 11],
  [0, 2, 4, 5, 7, 9, 10],
  [0, 2, 3, 5, 7, 8, 11],
  [0, 2, 4, 7, 9],
  [0, 3, 5, 7, 10],
  [0, 3, 5, 6, 7, 10],
];

export const CHORD_NAMES = ['Off', 'Octave', 'Fifth', 'Triad', 'Seventh', 'Sus 2', 'Sus 4', 'Ninth'] as const;

/**
 * Each chord's notes above the key played, as major-scale intervals. With a scale on, every note
 * but the key itself moves down onto the scale, so the chord fits it (in C major, a Triad on D is
 * D minor and a Seventh on G is G7). With no scale, Seventh and Ninth are dominant chords.
 */
const CHORDS_IN_SCALE: readonly (readonly number[])[] = [[0], [0, 12], [0, 7], [0, 4, 7], [0, 4, 7, 11], [0, 2, 7], [0, 5, 7], [0, 4, 7, 11, 14]];
const CHORDS_FREE: readonly (readonly number[])[] = [[0], [0, 12], [0, 7], [0, 4, 7], [0, 4, 7, 10], [0, 2, 7], [0, 5, 7], [0, 4, 7, 10, 14]];

/** Most notes one key can play. */
export const MAX_CHORD = 5;

/**
 * Moves a note down onto the scale (it stays where it is if it's in the scale already). At the
 * very bottom, where there's nothing below, it moves up instead.
 */
export function snap(note: number, root: number, scale: number): number {
  const steps = SCALES[scale] ?? SCALES[0];
  if (steps.length === 12) return note;
  for (let d = 0; d < 12; d++) {
    if (note - d < 0) break;
    if (steps.includes((((note - d - root) % 12) + 12) % 12)) return note - d;
  }
  for (let d = 1; d < 12; d++) if (steps.includes((((note + d - root) % 12) + 12) % 12)) return note + d;
  return note;
}

/**
 * The notes a key plays, lowest first, written into `out`; returns how many. Notes outside
 * 0–127 are left out, as are repeats (a chord note that lands on another one).
 */
export function keyNotes(note: number, root: number, scale: number, chord: number, out: number[]): number {
  const base = snap(note, root, scale);
  const scaled = scale > 0 && (SCALES[scale]?.length ?? 12) < 12;
  const shape = (scaled ? CHORDS_IN_SCALE : CHORDS_FREE)[chord] ?? [0];
  let n = 0;
  for (const iv of shape) {
    const m = iv === 0 ? base : scaled ? snap(base + iv, root, scale) : base + iv;
    if (m < 0 || m > 127) continue;
    let dup = false;
    for (let i = 0; i < n; i++) if (out[i] === m) dup = true;
    if (!dup) out[n++] = m;
  }
  return n;
}

/** Is this key in the scale? (Every key is, with no scale.) */
export function inScale(note: number, root: number, scale: number): boolean {
  return snap(note, root, scale) === note;
}
