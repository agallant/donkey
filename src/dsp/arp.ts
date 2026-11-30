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
}

export interface ArpOutput {
  on(note: number, velocity: number): void;
  off(note: number): void;
}

interface Held {
  note: number;
  velocity: number;
}

export class Arp {
  /** Notes the arpeggio plays, in the order they were pressed. */
  private held: Held[] = [];
  /** Keys physically down right now (differs from held when latched). */
  private down = new Set<number>();
  private sounding: number[] = [];
  private step = 0;
  private toNext = 0;
  private toOff = -1;
  private running = false;
  constructor(private rnd: () => number = Math.random) {}

  get active(): boolean {
    return this.held.length > 0;
  }

  keyDown(note: number, velocity: number, latch: boolean): void {
    if (latch && this.down.size === 0) this.held = [];
    this.down.add(note);
    if (!this.held.some((h) => h.note === note)) this.held.push({ note, velocity });
  }

  keyUp(note: number, latch: boolean): void {
    this.down.delete(note);
    if (!latch) this.held = this.held.filter((h) => h.note !== note);
  }

  /** Latch switched off: drop notes whose keys are no longer down. */
  unlatch(): void {
    this.held = this.held.filter((h) => this.down.has(h.note));
  }

  /** Stops everything (arp switched off, panic). */
  clear(out: ArpOutput): void {
    this.held = [];
    this.down.clear();
    this.silence(out);
    this.running = false;
  }

  private silence(out: ArpOutput): void {
    for (const n of this.sounding) out.off(n);
    this.sounding = [];
    this.toOff = -1;
  }

  /** The note pattern for one cycle, before octaves. */
  sequence(mode: number, octaves: number): Held[] {
    const base = mode === ArpMode.played ? this.held.slice() : this.held.slice().sort((a, b) => a.note - b.note);
    const up: Held[] = [];
    for (let o = 0; o < octaves; o++) for (const h of base) up.push({ note: h.note + 12 * o, velocity: h.velocity });
    if (mode === ArpMode.down) return up.reverse();
    if (mode === ArpMode.upDown && up.length > 2) return up.concat(up.slice(1, -1).reverse());
    return up;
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
      this.toOff = Math.max(1, len * s.gate - 1);
    }
  }

  private fire(s: ArpSettings, out: ArpOutput): void {
    if (s.mode === ArpMode.chord) {
      for (let o = 0; o < s.octaves; o++)
        for (const h of this.held) {
          out.on(h.note + 12 * o, h.velocity);
          this.sounding.push(h.note + 12 * o);
        }
      this.step++;
      return;
    }
    const seq = this.sequence(s.mode, s.octaves);
    if (seq.length === 0) return;
    const h = s.mode === ArpMode.random ? seq[Math.floor(this.rnd() * seq.length)] : seq[this.step % seq.length];
    out.on(h.note, h.velocity);
    this.sounding.push(h.note);
    this.step++;
  }
}
