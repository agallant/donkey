// Canvas displays: the wavetable view on each oscillator and the envelope shape view.

import { Envelope, type EnvParams } from '../dsp/envelope';
import { BASIC_SHAPES, CLASSIC_INDEX, CUSTOM_TABLE, FM_MAX_INDEX, FM_RATIOS, HARMONICS, OSC_TYPE, SHAPE, WARP, paramDef, pi, tableCaption, toNorm } from '../dsp/params';
import { combine, filterResponse, magnitude } from '../dsp/response';
import { FRAMES, FRAME_STRIDE, TABLE_SIZE, additiveAmps, additiveSpec } from '../dsp/wavetables';
import { MAX_SAMPLE_LENGTH, SAMPLE_RATE, decodeSample, isSample } from '../dsp/grains';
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
  const ids = ['table', 'pos', 'warp', 'warpMode', 'on', 'type', 'shape', 'pw', 'fmRatio', 'fmIndex', 'fmFeedback', 'grain', 'spray'].map((p) => pi(`${k}.${p}`));
  // The last recording drawn, decoded once.
  let shown: { s: string; peaks: Float32Array } | null = null;
  const peaksOf = (s: string): Float32Array | null => {
    if (shown?.s === s) return shown.peaks;
    const x = decodeSample(s);
    if (!x) return null;
    // Loudest sample in each of 400 slices: enough for any width the view gets.
    const peaks = new Float32Array(400);
    for (let i = 0; i < x.length; i++) {
      const j = Math.floor((i / x.length) * peaks.length);
      peaks[j] = Math.max(peaks[j], Math.abs(x[i]));
    }
    shown = { s, peaks };
    return peaks;
  };
  const canvas = h('canvas', { class: 'wave-view', 'aria-hidden': 'true' });
  const POINTS = 160;
  const redraw = drawer(canvas, (ctx, w, hh) => {
    ctx.clearRect(0, 0, w, hh);
    const basic = store.values[ids[5]] === OSC_TYPE.basic;
    const isFm = store.values[ids[5]] === OSC_TYPE.fm;
    const isAdd = store.values[ids[5]] === OSC_TYPE.additive;
    if (store.values[ids[5]] === OSC_TYPE.sample) {
      // The whole recording, with the stretch grains start from (Position, widened by Spray) and one grain's length.
      const s = store.userTables[osc - 1];
      const peaks = isSample(s) ? peaksOf(s) : null;
      if (!peaks) return;
      const mid = hh / 2;
      const len = (s.length - 3) * 0.375; // samples in the recording (base64 of 16-bit)
      // Where grains start, as playback has it: Position 100% is the beginning again.
      const pos = store.values[ids[1]] % 1;
      const spray = store.values[ids[12]] * 0.25;
      const grainW = Math.min(1, (store.values[ids[11]] * SAMPLE_RATE) / Math.max(1, Math.min(len, MAX_SAMPLE_LENGTH)));
      const x0 = 2;
      const pw = w - 4;
      // A stretch of the recording from `a` for `span` (0..1 of it), wrapping round to the start as playback does.
      const stretch = (a: number, span: number, y: number, height: number) => {
        if (span >= 1) return ctx.fillRect(x0, y, pw, height);
        const from = a - Math.floor(a);
        const first = Math.min(span, 1 - from);
        ctx.fillRect(x0 + from * pw, y, Math.max(2, first * pw), height);
        if (span > first) ctx.fillRect(x0, y, Math.max(2, (span - first) * pw), height);
      };
      ctx.fillStyle = cssVar('--wave-back');
      stretch(pos - spray, spray * 2, 0, hh);
      ctx.fillStyle = store.values[ids[4]] > 0.5 ? cssVar('--accent') : cssVar('--muted');
      for (let c = 0; c < pw; c++) {
        const y = peaks[Math.floor((c / pw) * peaks.length)] * mid * 0.85;
        ctx.fillRect(x0 + c, mid - y, 1, Math.max(1, y * 2));
      }
      ctx.fillStyle = cssVar('--text');
      stretch(pos, grainW, 2, 4);
      ctx.fillRect(x0 + pos * pw - 1, 0, 2, hh);
      return;
    }
    const tableIndex = basic || isFm ? CLASSIC_INDEX : store.values[ids[0]];
    const custom = !basic && !isFm && !isAdd && tableIndex === CUSTOM_TABLE;
    const userData = isSample(store.userTables[osc - 1]) ? '' : store.userTables[osc - 1];
    const data = custom ? (userData ? compute.peekUser(userData) : undefined) : compute.peekTable(tableIndex);
    const on = store.values[ids[4]] > 0.5;
    if (isAdd) {
      // The real spectrum, summed as sines: drawn here so it follows the bars instantly.
      const amps = additiveAmps(additiveSpec(store.values, osc - 1), store.values[ids[1]], new Float64Array(HARMONICS));
      const mid = hh / 2;
      const ys: number[] = [];
      let peak = 1e-9;
      // Warp shapes the phase as in playback (FM / Ring read another oscillator, so they draw unwarped).
      const addWarp = store.values[ids[2]];
      const addMode = store.values[ids[3]];
      for (let i = 0; i <= POINTS; i++) {
        let y = 0;
        const ph = warpPhase(addMode, addWarp, (i / POINTS) % 1) * 2 * Math.PI;
        for (let n = 1; n <= HARMONICS; n++) y += amps[n - 1] * Math.sin(n * ph);
        ys.push(y);
        peak = Math.max(peak, Math.abs(y));
      }
      ctx.lineWidth = 2;
      ctx.strokeStyle = on ? cssVar('--accent') : cssVar('--muted');
      ctx.beginPath();
      ys.forEach((y, i) => {
        const x = 2 + (i / POINTS) * (w - 4);
        if (i === 0) ctx.moveTo(x, mid - (y / peak) * mid * 0.7);
        else ctx.lineTo(x, mid - (y / peak) * mid * 0.7);
      });
      ctx.stroke();
      return;
    }
    if (!data) return;
    const pos = store.values[ids[1]];
    const warp = store.values[ids[2]];
    const mode = store.values[ids[3]];
    const depthX = Math.min(48, w * 0.15);
    const depthY = hh * 0.32;
    const plotW = w - depthX - 4;
    const amp = (hh - depthY) * 0.42;
    const sample = (frameBase: number, ph: number) => data[frameBase + Math.floor(ph * TABLE_SIZE)];
    if (isFm) {
      // Two carrier cycles of the real FM waveform (as the knobs are set, before any high-note index limit).
      const ratio = FM_RATIOS[store.values[ids[8]]] ?? 1;
      const idx = store.values[ids[9]] ** 2 * FM_MAX_INDEX;
      const fb = store.values[ids[10]] * Math.PI;
      const mid = hh / 2;
      ctx.lineWidth = 2;
      ctx.strokeStyle = on ? cssVar('--accent') : cssVar('--muted');
      ctx.beginPath();
      let last = 0;
      for (let i = 0; i <= POINTS * 2; i++) {
        const c = (i / (POINTS * 2)) * 2;
        last = Math.sin(2 * Math.PI * ratio * c + fb * last);
        const y = mid - Math.sin(2 * Math.PI * c + idx * last) * mid * 0.7;
        const x = 2 + (i / (POINTS * 2)) * (w - 4);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      return;
    }
    if (basic) {
      // One flat cycle: a plain shape has nothing to morph through.
      const shape = store.values[ids[6]];
      const duty = 0.05 + 0.9 * store.values[ids[7]];
      const gain = 1 / (2 * Math.max(duty, 1 - duty));
      const frame = Math.min(shape, SHAPE.saw) * FRAME_STRIDE;
      const mid = hh / 2;
      const warp = store.values[ids[2]];
      const mode = store.values[ids[3]];
      ctx.lineWidth = 2;
      ctx.strokeStyle = on ? cssVar('--accent') : cssVar('--muted');
      ctx.beginPath();
      for (let i = 0; i <= POINTS; i++) {
        const p = warpPhase(mode, warp, (i / POINTS) % 1);
        const v = shape === SHAPE.square ? (sample(frame, p) - sample(frame, (p + duty) % 1)) * gain : sample(frame, p);
        const x = 2 + (i / POINTS) * (w - 4);
        const y = mid - v * mid * 0.7;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      return;
    }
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
  for (const name of ['addTilt', 'addOdd']) store.watch(pi(`${k}.${name}`), redraw);
  for (let n = 1; n <= HARMONICS; n++) for (const snap of ['A', 'B']) store.watch(pi(`${k}.add${snap}${n}`), redraw);
  compute.onTable(() => redraw());
  compute.onUser(() => redraw());
  store.onTables(() => {
    redraw();
    setCaption();
  });
  const caption = h('span', { class: 'wave-caption' });
  const setCaption = () => {
    if (store.values[ids[5]] === OSC_TYPE.additive) {
      const pos = store.values[ids[1]];
      caption.textContent = pos < 0.035 ? 'Spectrum A' : pos > 0.965 ? 'Spectrum B' : `A → B ${Math.round(pos * 100)}%`;
    } else if (store.values[ids[5]] === OSC_TYPE.fm) {
      caption.textContent = `FM ${FM_RATIOS[store.values[ids[8]]] ?? 1}× · index ${Math.round(store.values[ids[9]] * 100)}%`;
    } else if (store.values[ids[5]] === OSC_TYPE.basic) {
      const shape = store.values[ids[6]];
      caption.textContent =
        shape === SHAPE.square ? `Square ${Math.round((0.05 + 0.9 * store.values[ids[7]]) * 100)}%` : BASIC_SHAPES[shape];
    } else if (store.values[ids[5]] === OSC_TYPE.sample) {
      const s = store.userTables[osc - 1];
      caption.textContent = !isSample(s)
        ? 'No sound yet: tap Sound… to load or record one'
        : `Grains from ${Math.round(store.values[ids[1]] * 100)}% · ${Math.round(store.values[ids[11]] * 1000)} ms`;
    } else if (store.values[ids[0]] === CUSTOM_TABLE) {
      const pos = store.values[ids[1]];
      caption.textContent = !store.userTables[osc - 1] || isSample(store.userTables[osc - 1]) ? 'No sound yet: load or record one' : pos < 0.035 ? 'Start of the sound' : pos > 0.965 ? 'End of the sound' : `Through the sound ${Math.round(pos * 100)}%`;
    } else {
      caption.textContent = tableCaption(store.values[ids[0]], store.values[ids[1]]);
    }
  };
  for (const i of [0, 1, 5, 6, 7, 8, 9, 11]) store.watch(ids[i], setCaption);
  return h('div', { class: 'wave-wrap' }, canvas, caption);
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
export type ScopeMode = 'wave' | 'spectrum';
const scopes = new Set<Scope>();
let scopeMode: ScopeMode = 'wave';
const modeHooks = new Set<(m: ScopeMode) => void>();

/** What every scope shows: the waveform or the spectrum. */
export function setScopeMode(m: ScopeMode): void {
  scopeMode = m;
  modeHooks.forEach((h) => h(m));
}
export function getScopeMode(): ScopeMode {
  return scopeMode;
}
export function onScopeMode(h: (m: ScopeMode) => void): void {
  modeHooks.add(h);
  h(scopeMode);
}

/** Lowest and highest frequency and level the spectrum shows. */
const SPEC_LO = 30;
const SPEC_HI = 16000;
const DB_LO = -100;
const DB_HI = -10;

/** Buttons that switch every scope between waveform and spectrum. */
export function scopeModeButtons(onPick: (m: ScopeMode) => void = () => undefined): HTMLElement {
  const modes = [
    ['wave', 'Waveform'],
    ['spectrum', 'Spectrum'],
  ] as const;
  const btns = modes.map(([m, label]) => {
    const b = h('button', { type: 'button', class: 'btn chip', 'aria-pressed': 'false' }, label);
    b.addEventListener('click', () => {
      setScopeMode(m);
      onPick(m);
    });
    return b;
  });
  onScopeMode((cur) => btns.forEach((b, i) => b.setAttribute('aria-pressed', String(modes[i][0] === cur))));
  return h('div', { class: 'chips', role: 'group', 'aria-label': 'Output display' }, ...btns);
}

/** The output as a waveform or a spectrum (log frequency), drawn each frame while visible. */
export class Scope {
  readonly el = h('canvas', { class: 'scope', 'aria-hidden': 'true' });
  private analyser: AnalyserNode | null = null;
  private buf: Float32Array<ArrayBuffer> = new Float32Array(2048);
  private spec: Float32Array<ArrayBuffer> = new Float32Array(1024);
  private running = false;

  constructor() {
    scopes.add(this);
  }

  /** Attaches every scope made so far to the output (they share one analyser). */
  static attachAll(analyser: AnalyserNode): void {
    for (const s of scopes) s.attach(analyser);
  }
  static stopAll(): void {
    for (const s of scopes) s.stop();
  }
  static startAll(): void {
    for (const s of scopes) if (s.analyser) s.start();
  }

  attach(analyser: AnalyserNode): void {
    this.analyser = analyser;
    this.buf = new Float32Array(analyser.fftSize);
    this.spec = new Float32Array(analyser.frequencyBinCount);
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
    ctx.clearRect(0, 0, w, hh);
    if (scopeMode === 'spectrum') this.drawSpectrum(ctx, w, hh);
    else this.drawWave(ctx, w, hh);
  }

  private drawWave(ctx: CanvasRenderingContext2D, w: number, hh: number): void {
    this.analyser!.getFloatTimeDomainData(this.buf);
    const b = this.buf;
    let start = 0;
    for (let i = 1; i < b.length / 2; i++) {
      if (b[i - 1] <= 0 && b[i] > 0) {
        start = i;
        break;
      }
    }
    const span = Math.min(b.length - start, 1024);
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

  private drawSpectrum(ctx: CanvasRenderingContext2D, w: number, hh: number): void {
    const a = this.analyser!;
    a.getFloatFrequencyData(this.spec);
    const bins = this.spec.length;
    const binHz = a.context.sampleRate / 2 / bins;
    const span = Math.log(SPEC_HI / SPEC_LO);
    const yOf = (db: number) => hh - Math.max(0, Math.min(1, (db - DB_LO) / (DB_HI - DB_LO))) * (hh - 1);
    ctx.beginPath();
    ctx.moveTo(0, hh);
    // One point per pixel column: the loudest bin in the column's frequency range.
    for (let x = 0; x < w; x++) {
      const f0 = SPEC_LO * Math.exp((x / w) * span);
      const f1 = SPEC_LO * Math.exp(((x + 1) / w) * span);
      const i0 = Math.max(1, Math.floor(f0 / binHz));
      const i1 = Math.min(bins - 1, Math.max(i0, Math.floor(f1 / binHz)));
      let db = -Infinity;
      for (let i = i0; i <= i1; i++) if (this.spec[i] > db) db = this.spec[i];
      ctx.lineTo(x, yOf(Number.isFinite(db) ? db : DB_LO));
    }
    ctx.lineTo(w, hh);
    ctx.closePath();
    ctx.fillStyle = cssVar('--accent-dim');
    ctx.fill();
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
}

/** Both filters' magnitude response and their combination as routed (before modulation). */
/** Sample rate the response graph uses: 48 kHz until the audio engine reports its own. */
let responseRate = 48000;
const responseRedraws = new Set<() => void>();
export function setResponseSampleRate(sr: number): void {
  if (sr === responseRate) return;
  responseRate = sr;
  responseRedraws.forEach((r) => r());
}

export function responseView(store: Store): HTMLElement {
  const ids = ['f1.type', 'f1.cutoff', 'f1.res', 'f2.type', 'f2.cutoff', 'f2.res', 'filter.routing'].map(pi);
  const canvas = h('canvas', { class: 'response-view', 'aria-hidden': 'true' });
  const LO = 20;
  const HI = 20000;
  const TOP = 24;
  const BOTTOM = -36;
  const redraw = drawer(canvas, (ctx, w, hh) => {
    ctx.clearRect(0, 0, w, hh);
    const v = store.values;
    const toY = (db: number) => ((TOP - Math.max(BOTTOM, Math.min(TOP, db))) / (TOP - BOTTOM)) * hh;
    // Grid: decades and the 0 dB line.
    ctx.strokeStyle = cssVar('--line');
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const f of [100, 1000, 10000]) {
      const x = (Math.log(f / LO) / Math.log(HI / LO)) * w;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, hh);
    }
    ctx.moveTo(0, toY(0));
    ctx.lineTo(w, toY(0));
    ctx.stroke();
    ctx.fillStyle = cssVar('--muted');
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('100', (Math.log(100 / LO) / Math.log(HI / LO)) * w + 3, hh - 4);
    ctx.fillText('1k', (Math.log(1000 / LO) / Math.log(HI / LO)) * w + 3, hh - 4);
    ctx.fillText('10k', (Math.log(10000 / LO) / Math.log(HI / LO)) * w + 3, hh - 4);

    const cut1 = paramDef('f1.cutoff');
    const cut2 = paramDef('f2.cutoff');
    const curves: [string, number][] = [
      [cssVar('--accent-2'), 1],
      [cssVar('--muted'), 2],
      [cssVar('--accent'), 0],
    ];
    const points = Math.max(64, Math.min(400, Math.round(w)));
    for (const [color, which] of curves) {
      ctx.strokeStyle = color;
      ctx.lineWidth = which === 0 ? 2 : 1;
      ctx.beginPath();
      for (let i = 0; i <= points; i++) {
        const f = LO * Math.pow(HI / LO, i / points);
        const r1 = filterResponse(v[ids[0]], v[ids[1]], toNorm(cut1, v[ids[1]]), v[ids[2]], f, responseRate);
        const r2 = filterResponse(v[ids[3]], v[ids[4]], toNorm(cut2, v[ids[4]]), v[ids[5]], f, responseRate);
        const r = which === 1 ? r1 : which === 2 ? r2 : combine(r1, r2, v[ids[6]] === 1);
        const y = toY(20 * Math.log10(Math.max(1e-6, magnitude(r))));
        const x = (i / points) * w;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  });
  for (const i of ids) store.watch(i, redraw);
  responseRedraws.add(redraw);
  return canvas;
}
