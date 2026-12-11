// Arpeggiator: turns held keys into a tempo-synced note sequence. Pure logic, clocked in
// samples by the synth, so it can be tested without audio.

export const ArpMode = { off: 0, up: 1, down: 2, upDown: 3, random: 4, played: 5, chord: 6, seq: 7 } as const;

export interface ArpSettings {
  mode: number;
  /** Step length in beats. */
  beats: number;
  octaves: number;
  gate: number;
  swing: number;
  latch: boolean;
  tempo: number;
  /** Pattern length and per-step settings (only the first `steps` are used). */
  steps: number;
  stepOn: ArrayLike<number>;
  stepTranspose: ArrayLike<number>;
  stepVelocity: ArrayLike<number>;
  /** Optional per-step extras (a missing list means no change from the plain step). */
  /** Multiplies the gate length (1 = as long as the global gate). */
  stepGate?: ArrayLike<number>;
  /** Chance the step plays (1 = always); a step that doesn't play acts as a rest. */
  stepProb?: ArrayLike<number>;
  /** Repeats within the step (1 = once). */
  stepRatchet?: ArrayLike<number>;
  /** Holds the note into the next step; a repeated note is not retriggered. */
  stepTie?: ArrayLike<number>;
  /**
   * Called when a new pass through the pattern is about to start (`first` for the very first
   * one after the arp starts). It may swap the pattern in this object, e.g. to chain patterns.
   */
  onCycle?: (first: boolean) => void;
}

export interface ArpOutput {
  /** `channel` is the MIDI channel the key came from (0 when it didn't come from MIDI). */
  on(note: number, velocity: number, channel?: number, key?: number): void;
  off(note: number, channel?: number): void;
  /** A tied note carries on for another key (`key` is the held key a note comes from; a step can transpose it). */
  adopt?(note: number, channel: number, key: number): void;
}

interface Held {
  note: number;
  velocity: number;
  channel: number;
  /** The key this note comes from: `note` itself for a held key; an octave copy or a step's transposition keeps its key's. */
  key: number;
}

/** A key's identity: the same note on two MIDI channels is two keys. */
const keyId = (note: number, channel: number) => channel * 128 + note;

/**
 * Shortest gate, in samples. The synth applies events once per control block (32 samples), so a
 * gate shorter than two blocks could start and end a note before it renders a single sample.
 */
export const MIN_GATE = 64;

export class Arp {
  /** Notes the arpeggio plays, in the order they were pressed. */
  private held: Held[] = [];
  /** Keys physically down right now (differs from held when latched). */
  private down = new Set<number>();
  private sounding: { note: number; channel: number }[] = [];
  /** Pattern position (drives swing and the step pattern). */
  private step = 0;
  /** Position within the pattern (restarts at 0 on each pass, whatever the pattern's length). */
  private pos = 0;
  /** Position in the note sequence (only advances on steps that play). */
  private seqIndex = 0;
  private toNext = 0;
  private toOff = -1;
  /** Repeats still to come in the current step (ratchets), and what they replay. */
  private repeats = 0;
  private repeatLen = 0;
  private repeatGate = 0;
  private repeatNotes: Held[] = [];
  /** Notes held through the step boundary by a tie. */
  private tied = false;
  private running = false;
  /** The pattern step whose notes are starting now (and their ratchet repeats): -1 before the first. */
  playing = -1;
  private cache: Held[] | null = null;
  private cacheKey = '';
  constructor(private rnd: () => number = Math.random) {}

  get active(): boolean {
    return this.held.length > 0;
  }

  keyDown(note: number, velocity: number, latch: boolean, channel = 0): void {
    if (latch && this.down.size === 0) this.held = [];
    this.down.add(keyId(note, channel));
    const existing = this.held.find((h) => h.note === note && h.channel === channel);
    // Pressing a latched note again refreshes its velocity but keeps its place in the order.
    if (existing) existing.velocity = velocity;
    else this.held.push({ note, velocity, channel, key: note });
    this.cache = null;
  }

  keyUp(note: number, latch: boolean, channel = 0): void {
    this.down.delete(keyId(note, channel));
    if (!latch) {
      this.held = this.held.filter((h) => !(h.note === note && h.channel === channel));
      this.cache = null;
    }
  }

  /** Whether the arp still plays this key (held, or kept by the latch). */
  holds(note: number, channel = 0): boolean {
    return this.held.some((h) => h.note === note && h.channel === channel);
  }

  /** Latch switched off: drop notes whose keys are no longer down. */
  unlatch(): void {
    this.held = this.held.filter((h) => this.down.has(keyId(h.note, h.channel)));
    this.cache = null;
  }

  /** Stops everything (arp switched off, panic). */
  clear(out: ArpOutput): void {
    this.held = [];
    this.down.clear();
    this.cache = null;
    this.silence(out);
    this.running = false;
  }

  private silence(out: ArpOutput): void {
    for (const n of this.sounding) out.off(n.note, n.channel);
    this.sounding = [];
    this.toOff = -1;
    this.tied = false;
    this.repeats = 0;
  }

  /** The note pattern for one cycle, across octaves. */
  sequence(mode: number, octaves: number): Held[] {
    const key = `${mode}:${octaves}`;
    if (this.cache && this.cacheKey === key) return this.cache;
    const all: Held[] = [];
    for (let o = 0; o < octaves; o++) for (const h of this.held) all.push({ note: h.note + 12 * o, velocity: h.velocity, channel: h.channel, key: h.key });
    let seq: Held[];
    if (mode === ArpMode.played) {
      // Press order, repeated an octave up for each extra octave.
      seq = all;
    } else {
      // Sort after expanding, so wide chords still climb steadily across octaves.
      const up = all
        .sort((a, b) => a.note - b.note || a.channel - b.channel)
        .filter((h, i, xs) => i === 0 || xs[i - 1].note !== h.note || xs[i - 1].channel !== h.channel);
      if (mode === ArpMode.down) seq = up.reverse();
      else if (mode === ArpMode.upDown && up.length > 2) seq = up.concat(up.slice(1, -1).reverse());
      else seq = up;
    }
    this.cache = seq;
    this.cacheKey = key;
    return seq;
  }

  /** Advances the clock by n samples, emitting note events that fall in this span. */
  process(n: number, sr: number, s: ArpSettings, out: ArpOutput): void {
    if (s.mode === ArpMode.off || this.held.length === 0) {
      this.silence(out);
      this.running = false;
      return;
    }
    if (!this.running) {
      this.running = true;
      this.step = 0;
      this.pos = 0;
      this.seqIndex = 0;
      this.toNext = 0;
    }
    let left = n;
    while (left > 0) {
      if (this.toOff >= 0 && this.toOff <= this.toNext && this.toOff < left) {
        left -= this.toOff;
        this.toNext -= this.toOff;
        // End of a gate: let go of the notes but keep any ratchet repeats still to come.
        this.release(out);
        this.toOff = -1;
        continue;
      }
      if (this.toNext >= left) {
        this.toNext -= left;
        if (this.toOff >= 0) this.toOff -= left;
        return;
      }
      left -= this.toNext;
      if (this.toOff >= 0) this.toOff -= this.toNext;
      if (this.repeats > 0) {
        // The next repeat of a ratcheted step: same notes again.
        this.repeats--;
        for (const n of this.sounding) out.off(n.note, n.channel);
        this.sounding = [];
        for (const h of this.repeatNotes) {
          out.on(h.note, h.velocity, h.channel, h.key);
          this.sounding.push({ note: h.note, channel: h.channel });
        }
        this.toNext = this.repeatLen;
        // The last repeat of a tied step stays open across the step boundary.
        this.toOff =
          this.repeats === 0 && this.tied
            ? -1
            : Math.min(this.repeatLen - 1, Math.max(MIN_GATE, this.repeatLen * this.repeatGate - 1));
        continue;
      }
      if (this.pos % Math.max(1, s.steps) === 0) {
        s.onCycle?.(this.step === 0);
        // A new pattern may have a different length: always begin it at its first step.
        this.pos = 0;
      }
      const stepLen = (60 / s.tempo) * s.beats * sr; // after onCycle, which may change the step length
      const ps = this.pos % Math.max(1, s.steps);
      const fired = this.fire(s, out);
      const swing = this.step % 2 === 1 ? 1 + s.swing : 1 - s.swing;
      const len = Math.max(1, stepLen * swing);
      const ratchet = fired ? Math.max(1, Math.min(4, Math.round(s.stepRatchet?.[ps] ?? 1))) : 1;
      const gate = s.gate * (s.stepGate?.[ps] ?? 1);
      const slice = len / ratchet;
      this.repeats = ratchet - 1;
      this.repeatLen = slice;
      this.repeatGate = gate;
      this.toNext = slice;
      // A tied step keeps sounding until the next step decides what to do with it.
      this.toOff = fired && this.tied ? -1 : Math.min(slice - 1, Math.max(MIN_GATE, slice * gate - 1));
    }
  }

  /** Releases the sounding notes, except any the next step keeps going because of a tie. */
  private release(out: ArpOutput, keep: ReadonlySet<number> = new Set()): void {
    this.sounding = this.sounding.filter((n) => {
      if (keep.has(keyId(n.note, n.channel))) return true;
      out.off(n.note, n.channel);
      return false;
    });
  }

  /** Plays the next pattern step. Returns whether it played anything (false for rests). */
  private fire(s: ArpSettings, out: ArpOutput): boolean {
    const ps = this.pos % Math.max(1, s.steps);
    this.playing = ps;
    this.pos = ps + 1;
    this.step++;
    const wasTied = this.tied;
    this.tied = false;
    const rest = () => {
      this.release(out);
      return false;
    };
    if (!s.stepOn[ps]) return rest(); // a rest: the sequence waits for the next playing step
    const prob = s.stepProb?.[ps] ?? 1;
    if (prob < 1 && this.rnd() >= prob) return rest();
    const tr = s.stepTranspose[ps];
    const accent = s.stepVelocity[ps];
    const notes: Held[] = [];
    const add = (note: number, velocity: number, channel: number, key: number) => {
      // A step at zero velocity plays silently: it still uses its note (unlike a rest).
      if (accent <= 0) return;
      const n = Math.max(0, Math.min(127, note + tr));
      // Keys that land on the same note (at the edge of the range) play it once, as do its ratchets.
      if (notes.some((x) => x.note === n && x.channel === channel)) return;
      notes.push({ note: n, velocity: Math.max(0.01, velocity * accent), channel, key });
    };
    if (s.mode === ArpMode.chord) {
      for (let o = 0; o < s.octaves; o++) for (const h of this.held) add(h.note + 12 * o, h.velocity, h.channel, h.key);
    } else if (s.mode === ArpMode.seq) {
      // Step sequencer: every step is relative to the lowest held key.
      const root = this.held.reduce((a, b) => (b.note < a.note ? b : a), this.held[0]);
      add(root.note, root.velocity, root.channel, root.key);
    } else {
      const seq = this.sequence(s.mode, s.octaves);
      if (seq.length === 0) return rest();
      const h = s.mode === ArpMode.random ? seq[Math.floor(this.rnd() * seq.length)] : seq[this.seqIndex % seq.length];
      this.seqIndex++;
      add(h.note, h.velocity, h.channel, h.key);
    }
    const tie = Boolean(s.stepTie?.[ps]) && notes.length > 0;
    // Tied notes carry over when the next step plays the same pitch; anything else is released.
    const keep = wasTied ? new Set(notes.map((n) => keyId(n.note, n.channel))) : new Set<number>();
    this.release(out, keep);
    for (const n of notes) {
      if (!this.sounding.some((s) => s.note === n.note && s.channel === n.channel)) {
        out.on(n.note, n.velocity, n.channel, n.key);
        this.sounding.push({ note: n.note, channel: n.channel });
      } else {
        // Still sounding: a tied note, which carries on for the key this step plays it for.
        out.adopt?.(n.note, n.channel, n.key);
      }
    }
    this.repeatNotes = notes;
    this.tied = tie;
    return notes.length > 0;
  }
}
