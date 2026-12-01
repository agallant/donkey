// Stereo multimode filter for one voice: zero-delay-feedback state-variable filters, a
// four-pole ladder with soft-clipped feedback, comb filters and a three-band vowel filter.
// Coefficients are recomputed once per small block; audio runs sample by sample.

import { FT } from './params';

// Room for a 20 Hz comb at up to 160 kHz, plus interpolation headroom.
const MAX_COMB = 8192;

/** Cheap tanh-like soft clipper, exact enough for saturation. */
export function softClip(x: number): number {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/** Simper's TPT state-variable filter, coefficients only. */
class SvfCoef {
  k = 1;
  a1 = 0;
  a2 = 0;
  a3 = 0;
  set(fc: number, sr: number, k: number): void {
    const g = Math.tan((Math.PI * Math.min(fc, sr * 0.45)) / sr);
    this.k = k;
    this.a1 = 1 / (1 + g * (g + k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }
}

/** SVF state for one channel; tick() leaves low/band/high in fields. */
class SvfState {
  ic1 = 0;
  ic2 = 0;
  low = 0;
  band = 0;
  tick(x: number, c: SvfCoef): void {
    const v3 = x - this.ic2;
    const v1 = c.a1 * this.ic1 + c.a2 * v3;
    const v2 = this.ic2 + c.a2 * this.ic1 + c.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    this.low = v2;
    this.band = v1;
  }
  reset(): void {
    this.ic1 = this.ic2 = this.low = this.band = 0;
  }
}

export const VOWELS = [
  [800, 1150, 2900],
  [400, 1700, 2600],
  [300, 2300, 3000],
  [450, 800, 2830],
  [325, 700, 2530],
];
export const FORMANT_GAIN = [1, 0.7, 0.45];

export class Filter {
  type: number = FT.off;
  private drive = 1;
  private driveOut = 1;
  private c1 = new SvfCoef();
  private c2 = new SvfCoef();
  private fc = [new SvfCoef(), new SvfCoef(), new SvfCoef()];
  private sL = [new SvfState(), new SvfState(), new SvfState()];
  private sR = [new SvfState(), new SvfState(), new SvfState()];
  // Ladder
  private G = 0;
  private lk = 0;
  private ladL = new Float64Array(4);
  private ladR = new Float64Array(4);
  // Comb
  private combL: Float32Array | null = null;
  private combR: Float32Array | null = null;
  private combPos = 0;
  private combDelay = 1;
  private combFb = 0;
  private dampL = 0;
  private dampR = 0;

  reset(): void {
    for (const s of this.sL) s.reset();
    for (const s of this.sR) s.reset();
    this.ladL.fill(0);
    this.ladR.fill(0);
    this.combL?.fill(0);
    this.combR?.fill(0);
    this.dampL = this.dampR = 0;
  }

  /** False once any state has gone non-finite. */
  healthy(): boolean {
    let sum = this.dampL + this.dampR;
    for (let i = 0; i < 3; i++) sum += this.sL[i].ic1 + this.sL[i].ic2 + this.sR[i].ic1 + this.sR[i].ic2;
    for (let i = 0; i < 4; i++) sum += this.ladL[i] + this.ladR[i];
    return Number.isFinite(sum);
  }

  /**
   * @param cutoffNorm cutoff as a 0..1 knob position (20 Hz .. 20 kHz, exponential); used by
   *   the formant filter to pick its vowel.
   */
  set(type: number, cutoff: number, cutoffNorm: number, res: number, drive: number, sr: number): void {
    if (type !== this.type) {
      this.type = type;
      this.reset();
    }
    this.drive = 1 + drive * drive * 24;
    this.driveOut = 1 / (1 + drive * 1.5);
    const fc = Math.max(10, Math.min(cutoff, sr * 0.45));
    switch (type) {
      case FT.lp24: {
        const g = Math.tan((Math.PI * fc) / sr);
        this.G = g / (1 + g);
        this.lk = res * 4.1;
        break;
      }
      case FT.hp24:
        this.c1.set(fc, sr, 1.414);
        this.c2.set(fc, sr, 2 - 1.98 * res);
        break;
      case FT.combPos:
      case FT.combNeg: {
        if (!this.combL) {
          this.combL = new Float32Array(MAX_COMB);
          this.combR = new Float32Array(MAX_COMB);
        }
        this.combDelay = Math.max(2, Math.min(MAX_COMB - 2, sr / fc));
        this.combFb = (type === FT.combPos ? 1 : -1) * Math.min(0.985, res * 1.05);
        break;
      }
      case FT.formant: {
        const x = Math.max(0, Math.min(1, cutoffNorm)) * (VOWELS.length - 1);
        const i = Math.min(VOWELS.length - 2, Math.floor(x));
        const f = x - i;
        const k = 0.5 - res * 0.42;
        for (let b = 0; b < 3; b++) this.fc[b].set(VOWELS[i][b] + (VOWELS[i + 1][b] - VOWELS[i][b]) * f, sr, k);
        break;
      }
      default:
        this.c1.set(fc, sr, 2 - 1.98 * res);
    }
  }

  /** Filters n samples of L/R in place, starting at offset 0. */
  process(L: Float32Array, R: Float32Array, n: number): void {
    const type = this.type;
    if (type === FT.off) return;
    const drv = this.drive;
    const dOut = this.driveOut;
    const shaped = drv > 1.001;
    switch (type) {
      case FT.lp24:
        this.ladder(L, n, this.ladL, drv, dOut);
        this.ladder(R, n, this.ladR, drv, dOut);
        return;
      case FT.combPos:
      case FT.combNeg:
        this.comb(L, R, n, drv, dOut, shaped);
        return;
      case FT.formant:
        this.formant(L, n, this.sL, drv, dOut, shaped);
        this.formant(R, n, this.sR, drv, dOut, shaped);
        return;
      default:
        this.svf(L, n, this.sL, drv, dOut, shaped);
        this.svf(R, n, this.sR, drv, dOut, shaped);
    }
  }

  private svf(buf: Float32Array, n: number, st: SvfState[], drv: number, dOut: number, shaped: boolean): void {
    const c = this.c1;
    const s = st[0];
    const type = this.type;
    const k = c.k;
    for (let i = 0; i < n; i++) {
      const x = shaped ? softClip(buf[i] * drv) * dOut : buf[i];
      s.tick(x, c);
      let y: number;
      switch (type) {
        case FT.lp12:
          y = s.low;
          break;
        case FT.bp:
          y = s.band * k;
          break;
        case FT.hp12:
          y = x - k * s.band - s.low;
          break;
        case FT.notch:
          y = x - k * s.band;
          break;
        case FT.peak:
          y = 2 * s.low - x + k * s.band;
          break;
        case FT.hp24: {
          const hp = x - k * s.band - s.low;
          st[1].tick(hp, this.c2);
          y = hp - this.c2.k * st[1].band - st[1].low;
          break;
        }
        default:
          y = x;
      }
      buf[i] = y;
    }
  }

  private ladder(buf: Float32Array, n: number, s: Float64Array, drv: number, dOut: number): void {
    const G = this.G;
    const k = this.lk;
    const G2 = G * G;
    const G3 = G2 * G;
    const G4 = G3 * G;
    const b = 1 - G; // = 1 / (1 + g) for the TPT one-pole
    const comp = 1 + k * 0.45;
    for (let i = 0; i < n; i++) {
      const x = buf[i] * drv;
      const S = G3 * b * s[0] + G2 * b * s[1] + G * b * s[2] + b * s[3];
      const y4 = (G4 * x + S) / (1 + k * G4);
      let u = softClip(x - k * y4);
      for (let j = 0; j < 4; j++) {
        const v = (u - s[j]) * G;
        const y = v + s[j];
        s[j] = y + v;
        u = y;
      }
      buf[i] = u * comp * dOut;
    }
  }

  private comb(L: Float32Array, R: Float32Array, n: number, drv: number, dOut: number, shaped: boolean): void {
    const bl = this.combL!;
    const br = this.combR!;
    const d = this.combDelay;
    const fb = this.combFb;
    const norm = 1 - Math.abs(fb) * 0.6;
    let pos = this.combPos;
    let dl = this.dampL;
    let dr = this.dampR;
    for (let i = 0; i < n; i++) {
      let rp = pos - d;
      if (rp < 0) rp += MAX_COMB;
      const ri = rp | 0;
      const f = rp - ri;
      const ri1 = ri + 1 === MAX_COMB ? 0 : ri + 1;
      const tl = bl[ri] + (bl[ri1] - bl[ri]) * f;
      const tr = br[ri] + (br[ri1] - br[ri]) * f;
      dl += (tl - dl) * 0.7;
      dr += (tr - dr) * 0.7;
      const xl = shaped ? softClip(L[i] * drv) * dOut : L[i];
      const xr = shaped ? softClip(R[i] * drv) * dOut : R[i];
      const yl = softClip(xl + fb * dl);
      const yr = softClip(xr + fb * dr);
      bl[pos] = yl;
      br[pos] = yr;
      L[i] = yl * norm;
      R[i] = yr * norm;
      pos = pos + 1 === MAX_COMB ? 0 : pos + 1;
    }
    this.combPos = pos;
    this.dampL = dl;
    this.dampR = dr;
  }

  private formant(buf: Float32Array, n: number, st: SvfState[], drv: number, dOut: number, shaped: boolean): void {
    const [c0, c1, c2] = this.fc;
    for (let i = 0; i < n; i++) {
      const x = shaped ? softClip(buf[i] * drv) * dOut : buf[i];
      st[0].tick(x, c0);
      st[1].tick(x, c1);
      st[2].tick(x, c2);
      buf[i] =
        (st[0].band * c0.k * FORMANT_GAIN[0] + st[1].band * c1.k * FORMANT_GAIN[1] + st[2].band * c2.k * FORMANT_GAIN[2]) * 1.6;
    }
  }
}
