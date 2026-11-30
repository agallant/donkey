// DAHDSR envelope with an adjustable curve. Advanced in small blocks by the voice; the amp
// envelope's block values are interpolated sample by sample by the caller.

export enum Stage {
  Idle,
  Delay,
  Attack,
  Hold,
  Decay,
  Sustain,
  Release,
}

export interface EnvParams {
  delay: number;
  attack: number;
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  /** 0 = linear segments, 1 = strongly exponential. */
  curve: number;
}

/** Convex 0..1 → 0..1 curve; k = 0 is a straight line. */
export function shape(x: number, k: number): number {
  if (k < 1e-3) return x;
  return (Math.exp(k * x) - 1) / (Math.exp(k) - 1);
}

export class Envelope {
  stage: Stage = Stage.Idle;
  value = 0;
  /** Seconds spent in the current stage. */
  private t = 0;
  /** Level when the current stage began (attack and release start from wherever we were). */
  private from = 0;

  /** Starts (or restarts, from the current level) the envelope. */
  trigger(): void {
    this.from = this.value;
    this.t = 0;
    this.stage = Stage.Delay;
  }

  release(): void {
    if (this.stage === Stage.Idle || this.stage === Stage.Release) return;
    this.from = this.value;
    this.t = 0;
    this.stage = Stage.Release;
  }

  reset(): void {
    this.stage = Stage.Idle;
    this.value = 0;
    this.t = 0;
    this.from = 0;
  }

  get active(): boolean {
    return this.stage !== Stage.Idle;
  }

  /** Advances by dt seconds and returns the new level. speed > 1 shortens every stage. */
  advance(dt: number, p: EnvParams, speed = 1): number {
    const k = p.curve * 7;
    let left = dt * speed;
    // Each pass either finishes the current stage or uses up the remaining time.
    for (let guard = 0; guard < 8; guard++) {
      switch (this.stage) {
        case Stage.Idle:
          this.value = 0;
          return 0;
        case Stage.Sustain:
          this.value = p.sustain;
          return this.value;
        case Stage.Delay:
        case Stage.Hold: {
          const len = this.stage === Stage.Delay ? p.delay : p.hold;
          if (this.t + left < len) {
            this.t += left;
            return this.value;
          }
          left -= Math.max(0, len - this.t);
          this.t = 0;
          if (this.stage === Stage.Delay) {
            this.stage = Stage.Attack;
          } else {
            this.stage = Stage.Decay;
            this.from = this.value;
          }
          break;
        }
        case Stage.Attack: {
          const len = p.attack;
          if (this.t + left < len) {
            this.t += left;
            const x = this.t / len;
            this.value = this.from + (1 - this.from) * (1 - shape(1 - x, k * 0.6));
            return this.value;
          }
          left -= Math.max(0, len - this.t);
          this.value = 1;
          this.t = 0;
          this.stage = Stage.Hold;
          break;
        }
        case Stage.Decay: {
          const len = p.decay;
          if (this.t + left < len) {
            this.t += left;
            const x = this.t / len;
            this.value = p.sustain + (this.from - p.sustain) * shape(1 - x, k);
            return this.value;
          }
          left -= Math.max(0, len - this.t);
          this.t = 0;
          this.stage = Stage.Sustain;
          break;
        }
        case Stage.Release: {
          const len = p.release;
          if (this.t + left < len) {
            this.t += left;
            const x = this.t / len;
            this.value = this.from * shape(1 - x, k);
            return this.value;
          }
          this.reset();
          return 0;
        }
      }
    }
    return this.value;
  }
}
