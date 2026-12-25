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
  Drawn,
}

/** Where a Drawn shape's settings are in the parameter array. */
export interface DrawnLayout {
  readonly steps: number;
  readonly smooth: number;
  readonly points: readonly number[];
}

/**
 * A Drawn shape at phase `phase` (0..1; 1 is its end): its steps' levels, held (smooth 0) or
 * gliding into the next with a cosine for the last `smooth` of each step (1: a curve through them).
 * Looping, the last step glides back to the first; `once` (One Shot), it stays on the last.
 */
export function drawnValue(p: ArrayLike<number>, d: DrawnLayout, phase: number, once: boolean): number {
  const n = Math.max(2, Math.min(d.points.length, Math.round(p[d.steps])));
  const pos = phase * n;
  const i = Math.floor(pos);
  if (i >= n) return p[d.points[n - 1]];
  const a = p[d.points[i]];
  const smooth = p[d.smooth];
  const f = pos - i;
  if (smooth <= 0 || f < 1 - smooth) return a;
  const b = i + 1 < n ? p[d.points[i + 1]] : once ? a : p[d.points[0]];
  const x = (f - (1 - smooth)) / smooth;
  return a + (b - a) * (0.5 - 0.5 * Math.cos(Math.PI * x));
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

  /** Bipolar output (-1..1) for the current phase. A Drawn shape reads its steps from `params`. */
  value(shape: number, params?: ArrayLike<number>, drawn?: DrawnLayout, once = false): number {
    const p = this.phase;
    switch (shape) {
      case LfoShape.Drawn:
        return params && drawn ? drawnValue(params, drawn, p, once) : 0;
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
      case LfoShape.SmoothRandom: {
        const x = 0.5 - 0.5 * Math.cos(Math.PI * p);
        return this.prev + (this.next - this.prev) * x;
      }
      default:
        return 0;
    }
  }

  /** Advances by dt seconds at the given rate (Hz). `once` (One Shot) stops at the shape's end. */
  advance(dt: number, rate: number, once = false): void {
    this.age += dt;
    this.phase += rate * dt;
    if (this.phase >= 1 && once) this.phase = 1;
    else if (this.phase >= 1) {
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
