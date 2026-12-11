// Standard MIDI files: what a sequencer pattern plays, written as a one-track (format 0) file a
// DAW can import. Pure, so it can be tested without a browser.

/** A note as played: MIDI note number, velocity 0..1, start and end in seconds. */
export interface PlayedNote {
  note: number;
  velocity: number;
  start: number;
  end: number;
}

/** Ticks per quarter note. */
export const PPQ = 480;

/** A variable-length quantity, as MIDI files store delta times. */
function vlq(n: number): number[] {
  n = Math.max(0, Math.floor(n));
  const out = [n & 0x7f];
  while ((n >>= 7) > 0) out.unshift((n & 0x7f) | 0x80);
  return out;
}

const text = (s: string) => Array.from(new TextEncoder().encode(s));

/** `s` as UTF-8, cut to at most `max` bytes at a character boundary (a meta event's length is one byte here). */
function textUpTo(s: string, max: number): number[] {
  const enc = new TextEncoder();
  const out: number[] = [];
  for (const ch of s) {
    const b = enc.encode(ch);
    if (out.length + b.length > max) break;
    out.push(...b);
  }
  return out;
}

/**
 * The notes as a format 0 MIDI file at `tempo` (beats per minute) in 4/4, on `channel` (0..15).
 * Times are rounded to the nearest tick; a note at least one tick long always keeps a tick.
 * `length` (seconds) is where the track ends, so a DAW imports the whole span even when it ends in
 * silence; the track never ends before its last note does.
 */
export function midiFile(notes: readonly PlayedNote[], tempo: number, name = 'Donkey pattern', channel = 0, length = 0): Uint8Array {
  const ticksPerSecond = (PPQ * tempo) / 60;
  const ch = Math.max(0, Math.min(15, Math.floor(channel)));
  // Events as [tick, order, bytes]: at the same tick, note-offs go before note-ons, so a repeated
  // note ends before it starts again.
  const events: [number, number, number[]][] = [];
  for (const n of notes) {
    if (!(n.note >= 0 && n.note <= 127) || !(n.end > n.start)) continue;
    const on = Math.round(n.start * ticksPerSecond);
    const off = Math.max(on + 1, Math.round(n.end * ticksPerSecond));
    const vel = Math.max(1, Math.min(127, Math.round(n.velocity * 127)));
    events.push([on, 1, [0x90 | ch, n.note, vel]], [off, 0, [0x80 | ch, n.note, 0]]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const usPerBeat = Math.round(60_000_000 / tempo);
  const title = textUpTo(name, 127);
  const track: number[] = [
    // Track name, tempo and time signature (4/4, 24 clocks per click, 8 32nds per quarter).
    0, 0xff, 0x03, title.length, ...title,
    0, 0xff, 0x51, 3, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff,
    0, 0xff, 0x58, 4, 4, 2, 24, 8,
  ];
  let at = 0;
  for (const [tick, , bytes] of events) {
    track.push(...vlq(tick - at), ...bytes);
    at = tick;
  }
  track.push(...vlq(Math.max(0, Math.round(length * ticksPerSecond) - at)), 0xff, 0x2f, 0);
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const header = [...text('MThd'), ...u32(6), 0, 0, 0, 1, (PPQ >> 8) & 0xff, PPQ & 0xff];
  return Uint8Array.from([...header, ...text('MTrk'), ...u32(track.length), ...track]);
}
