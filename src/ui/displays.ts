// Canvas displays: the wavetable view on each oscillator and the envelope shape view.

import { Envelope, type EnvParams } from '../dsp/envelope';
import { WARP, pi } from '../dsp/params';
import { FRAMES, FRAME_STRIDE, TABLE_SIZE } from '../dsp/wavetables';
import type { Compute } from '../audio/engine';
import { cssVar, fitCanvas, h } from './dom';
import type { Store } from './store';

/** Redraws on the next animation frame, at most once per frame, and on resize. */
function drawer(canvas: HTMLCanvasElement, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void): () => void {
  let queued = false;
  const run = () => {
    queued = false;
    if (!canvas.isConnected || canvas.clientWidth === 0) return;
    const ctx = fitCanvas(canvas);
    if (ctx) draw(ctx, canvas.clientWidth, canvas.clientHeight);
  };
  const request = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(run);
    }
  };
  new ResizeObserver(request).observe(canvas);
  return request;
}

function warpPhase(mode: number, warp: number, p: number): number {
  switch (mode) {
    case WARP.bend: {
      const k = 1 + warp * 15;
      return p / (p + k * (1 - p));
    }
    case WARP.squeeze:
      return Math.min(0.99999, p / (1 - warp * 0.95));
    case WARP.sync: {
      const q = p * (1 + warp * 7);
      return q - Math.floor(q);
    }
    case WARP.quantize: {
      const steps = Math.pow(2, Math.round(10 - warp * 9));
      return Math.floor(p * steps) / steps;
    }
    default:
      return p;
  }
}

/** Stacked view of a wavetable's frames with the current (warped) frame highlighted. */
export function waveView(store: Store, compute: Compute, osc: number): HTMLElement {
  const k = `osc${osc}`;
  const ids = ['table', 'pos', 'warp', 'warpMode', 'on'].map((p) => pi(`${k}.${p}`));
  const canvas = h('canvas', { class: 'wave-view', 'aria-hidden': 'true' });
  const POINTS = 160;
  const redraw = drawer(canvas, (ctx, w, hh) => {
    ctx.clearRect(0, 0, w, hh);
    const tableIndex = store.values[ids[0]];
    const data = compute.peekTable(tableIndex);
    const on = store.values[ids[4]] > 0.5;
    if (!data) return;
    const pos = store.values[ids[1]];
    const warp = store.values[ids[2]];
    const mode = store.values[ids[3]];
    const depthX = Math.min(48, w * 0.15);
    const depthY = hh * 0.32;
    const plotW = w - depthX - 4;
    const amp = (hh - depthY) * 0.42;
    const sample = (frameBase: number, ph: number) => data[frameBase + Math.floor(ph * TABLE_SIZE)];
    // Back frames first.
    ctx.lineWidth = 1;
    ctx.strokeStyle = cssVar('--wave-back');
    for (let f = FRAMES - 1; f >= 0; f--) {
      const ox = (f / (FRAMES - 1)) * depthX;
      const oy = hh - amp - 4 - (f / (FRAMES - 1)) * depthY;
      const base = f * FRAME_STRIDE;
      ctx.beginPath();
      for (let i = 0; i <= POINTS; i++) {
        const x = ox + (i / POINTS) * plotW;
        const y = oy - sample(base, (i / POINTS) % 1) * amp * 0.9;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    // Current frame, morphed and warped.
    const fpos = pos * (FRAMES - 1);
    const fi = Math.min(FRAMES - 2, Math.floor(fpos));
    const fr = fpos - fi;
    const ox = pos * depthX;
    const oy = hh - amp - 4 - pos * depthY;
    ctx.lineWidth = 2;
    ctx.strokeStyle = on ? cssVar('--accent') : cssVar('--muted');
    ctx.beginPath();
    for (let i = 0; i <= POINTS; i++) {
      const p = warpPhase(mode, warp, (i / POINTS) % 1);
      const a = sample(fi * FRAME_STRIDE, p);
      const b = sample((fi + 1) * FRAME_STRIDE, p);
      const x = ox + (i / POINTS) * plotW;
      const y = oy - (a + (b - a) * fr) * amp * 0.9;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  });
  for (const i of ids) store.watch(i, redraw);
  compute.onTable(() => redraw());
  return canvas;
}

/** Envelope shape (gate held for a moment, then released). */
export function envView(store: Store, env: number): HTMLElement {
  const k = `env${env}`;
  const names = ['delay', 'attack', 'hold', 'decay', 'sustain', 'release', 'curve'] as const;
  const ids = names.map((n) => pi(`${k}.${n}`));
  const canvas = h('canvas', { class: 'env-view', 'aria-hidden': 'true' });
  const redraw = drawer(canvas, (ctx, w, hh) => {
    ctx.clearRect(0, 0, w, hh);
    const p = Object.fromEntries(names.map((n, i) => [n, store.values[ids[i]]])) as unknown as EnvParams;
    const pre = p.delay + p.attack + p.hold + p.decay;
    const hold = Math.max(0.15, pre * 0.35);
    const total = pre + hold + p.release;
    const steps = 200;
    const dt = total / steps;
    const e = new Envelope();
    e.trigger();
    const pad = 4;
    ctx.beginPath();
    ctx.moveTo(pad, hh - pad);
    let released = false;
    for (let i = 1; i <= steps; i++) {
      if (!released && i * dt >= pre + hold) {
        e.release();
        released = true;
      }
      const v = e.advance(dt, p);
      ctx.lineTo(pad + (i / steps) * (w - pad * 2), hh - pad - v * (hh - pad * 2));
    }
    ctx.lineTo(w - pad, hh - pad);
    ctx.fillStyle = cssVar('--accent-dim');
    ctx.fill();
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 1.5;
    ctx.stroke();
    const relX = pad + ((pre + hold) / total) * (w - pad * 2);
    ctx.strokeStyle = cssVar('--line');
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(relX, pad);
    ctx.lineTo(relX, hh - pad);
    ctx.stroke();
    ctx.setLineDash([]);
  });
  for (const i of ids) store.watch(i, redraw);
  return canvas;
}

/** Oscilloscope fed by the output analyser, triggered on a rising zero crossing. */
export class Scope {
  readonly el = h('canvas', { class: 'scope', 'aria-hidden': 'true' });
  private analyser: AnalyserNode | null = null;
  private buf: Float32Array<ArrayBuffer> = new Float32Array(2048);
  private running = false;

  attach(analyser: AnalyserNode): void {
    this.analyser = analyser;
    this.buf = new Float32Array(analyser.fftSize);
    this.start();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const frame = () => {
      if (!this.running) return;
      this.draw();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  stop(): void {
    this.running = false;
  }

  private draw(): void {
    const c = this.el;
    if (!this.analyser || c.clientWidth === 0) return;
    const ctx = fitCanvas(c);
    if (!ctx) return;
    const w = c.clientWidth;
    const hh = c.clientHeight;
    this.analyser.getFloatTimeDomainData(this.buf);
    const b = this.buf;
    let start = 0;
    for (let i = 1; i < b.length / 2; i++) {
      if (b[i - 1] <= 0 && b[i] > 0) {
        start = i;
        break;
      }
    }
    const span = Math.min(b.length - start, 1024);
    ctx.clearRect(0, 0, w, hh);
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let x = 0; x < w; x++) {
      const v = b[start + Math.floor((x / w) * span)];
      const y = hh / 2 - Math.max(-1, Math.min(1, v)) * (hh / 2 - 2);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
