// Arpeggiator: turns held keys into a tempo-synced note sequence. Pure logic, clocked in
// samples by the synth, so it can be tested without audio.

export const ArpMode = { off: 0, up: 1, down: 2, upDown: 3, random: 4, played: 5, chord: 6 } as const;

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
}

export interface ArpOutput {
  on(note: number, velocity: number): void;
  off(note: number): void;
}

interface Held {
  note: number;
  velocity: number;
}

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
  private sounding: number[] = [];
  /** Pattern position (drives swing and the step pattern). */
  private step = 0;
  /** Position in the note sequence (only advances on steps that play). */
  private seqIndex = 0;
  private toNext = 0;
  private toOff = -1;
  private running = false;
  private cache: Held[] | null = null;
  private cacheKey = '';
  constructor(private rnd: () => number = Math.random) {}

  get active(): boolean {
    return this.held.length > 0;
  }

  keyDown(note: number, velocity: number, latch: boolean): void {
    if (latch && this.down.size === 0) this.held = [];
    this.down.add(note);
    const existing = this.held.find((h) => h.note === note);
    // Pressing a latched note again refreshes its velocity but keeps its place in the order.
    if (existing) existing.velocity = velocity;
    else this.held.push({ note, velocity });
    this.cache = null;
  }

  keyUp(note: number, latch: boolean): void {
    this.down.delete(note);
    if (!latch) {
      this.held = this.held.filter((h) => h.note !== note);
      this.cache = null;
    }
  }

  /** Latch switched off: drop notes whose keys are no longer down. */
  unlatch(): void {
    this.held = this.held.filter((h) => this.down.has(h.note));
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
    for (const n of this.sounding) out.off(n);
    this.sounding = [];
    this.toOff = -1;
  }

  /** The note pattern for one cycle, across octaves. */
  sequence(mode: number, octaves: number): Held[] {
    const key = `${mode}:${octaves}`;
    if (this.cache && this.cacheKey === key) return this.cache;
    const all: Held[] = [];
    for (let o = 0; o < octaves; o++) for (const h of this.held) all.push({ note: h.note + 12 * o, velocity: h.velocity });
    let seq: Held[];
    if (mode === ArpMode.played) {
      // Press order, repeated an octave up for each extra octave.
      seq = all;
    } else {
      // Sort after expanding, so wide chords still climb steadily across octaves.
      const up = all.sort((a, b) => a.note - b.note).filter((h, i, xs) => i === 0 || xs[i - 1].note !== h.note);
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
      if (this.sounding.length) this.silence(out);
      this.running = false;
      return;
    }
    const stepLen = (60 / s.tempo) * s.beats * sr;
    if (!this.running) {
      this.running = true;
      this.step = 0;
      this.seqIndex = 0;
      this.toNext = 0;
    }
    let left = n;
    while (left > 0) {
      if (this.toOff >= 0 && this.toOff <= this.toNext && this.toOff < left) {
        left -= this.toOff;
        this.toNext -= this.toOff;
        this.silence(out);
        continue;
      }
      if (this.toNext >= left) {
        this.toNext -= left;
        if (this.toOff >= 0) this.toOff -= left;
        return;
      }
      left -= this.toNext;
      if (this.toOff >= 0) this.toOff -= this.toNext;
      this.silence(out);
      this.fire(s, out);
      const swing = this.step % 2 === 1 ? 1 + s.swing : 1 - s.swing;
      const len = Math.max(1, stepLen * swing);
      this.toNext = len;
      this.toOff = Math.min(len - 1, Math.max(MIN_GATE, len * s.gate - 1));
    }
  }

  private fire(s: ArpSettings, out: ArpOutput): void {
    const ps = this.step % Math.max(1, s.steps);
    this.step++;
    if (!s.stepOn[ps]) return; // a rest: the sequence waits for the next playing step
    const tr = s.stepTranspose[ps];
    const accent = s.stepVelocity[ps];
    const play = (note: number, velocity: number) => {
      // A step at zero velocity plays silently: it still uses its note (unlike a rest).
      if (accent <= 0) return;
      const n = Math.max(0, Math.min(127, note + tr));
      out.on(n, Math.max(0.01, velocity * accent));
      this.sounding.push(n);
    };
    if (s.mode === ArpMode.chord) {
      for (let o = 0; o < s.octaves; o++) for (const h of this.held) play(h.note + 12 * o, h.velocity);
      return;
    }
    const seq = this.sequence(s.mode, s.octaves);
    if (seq.length === 0) return;
    const h = s.mode === ArpMode.random ? seq[Math.floor(this.rnd() * seq.length)] : seq[this.seqIndex % seq.length];
    this.seqIndex++;
    play(h.note, h.velocity);
  }
}
