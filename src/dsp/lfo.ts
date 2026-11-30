// Low-frequency oscillator. One instance per voice per LFO for "Retrigger" mode, plus one
// shared instance per LFO for "Free" mode, which keeps every voice in step.

export enum LfoShape {
  Sine,
  Triangle,
  SawUp,
  SawDown,
  Square,
  SampleHold,
  SmoothRandom,
}

export class Lfo {
  phase = 0;
  /** Seconds since the note started, for delay and fade-in. */
  private age = 0;
  private held = 0;
  private prev = 0;
  private next = 0;
  constructor(private rnd: () => number = Math.random) {
    this.held = this.rnd() * 2 - 1;
    this.next = this.rnd() * 2 - 1;
  }

  reset(phase: number): void {
    this.phase = phase - Math.floor(phase);
    this.age = 0;
    this.prev = this.next;
    this.next = this.rnd() * 2 - 1;
    this.held = this.rnd() * 2 - 1;
  }

  /** Bipolar output (-1..1) for the current phase. */
  value(shape: number): number {
    const p = this.phase;
    switch (shape) {
      case LfoShape.Sine:
        return Math.sin(2 * Math.PI * p);
      case LfoShape.Triangle:
        return p < 0.25 ? p * 4 : p < 0.75 ? 2 - p * 4 : p * 4 - 4;
      case LfoShape.SawUp:
        return p * 2 - 1;
      case LfoShape.SawDown:
        return 1 - p * 2;
      case LfoShape.Square:
        return p < 0.5 ? 1 : -1;
      case LfoShape.SampleHold:
        return this.held;
      default: {
        const x = 0.5 - 0.5 * Math.cos(Math.PI * p);
        return this.prev + (this.next - this.prev) * x;
      }
    }
  }

  /** Advances by dt seconds at the given rate (Hz). */
  advance(dt: number, rate: number): void {
    this.age += dt;
    this.phase += rate * dt;
    if (this.phase >= 1) {
      this.phase -= Math.floor(this.phase);
      this.held = this.rnd() * 2 - 1;
      this.prev = this.next;
      this.next = this.rnd() * 2 - 1;
    }
  }

  /** 0..1 gain from the delay and fade-in settings. */
  fadeGain(delay: number, fade: number): number {
    const t = this.age - delay;
    if (t <= 0) return 0;
    if (fade <= 0 || t >= fade) return 1;
    return t / fade;
  }
}
