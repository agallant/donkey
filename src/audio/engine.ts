// Main-thread side of the audio engine: owns the AudioContext, the synth worklet, the effects
// rack and the background worker that builds wavetables. The AudioContext is only created from
// a user gesture (browsers, iOS Safari above all, keep audio locked until then).

import { CLASSIC_INDEX, HARMONICS, OSC_COUNT, OSC_TYPE, PARAMS, PARAM_COUNT, additiveIndex, pi } from '../dsp/params';
import { type AdditiveSpec, additiveSpec } from '../dsp/wavetables';
import { FxChain } from './fx';
import type { FromCompute, FromWorklet, ToCompute, ToWorklet, WorkletStats } from './messages';
import { Recorder } from './recorder';
import workletUrl from './worklet.ts?worker&url';

const TABLE_PARAMS = Array.from({ length: OSC_COUNT }, (_, i) => pi(`osc${i + 1}.table`));
const TYPE_PARAMS = Array.from({ length: OSC_COUNT }, (_, i) => pi(`osc${i + 1}.type`));
const SYNC_PARAMS = new Set([...TABLE_PARAMS, ...TYPE_PARAMS]);
/** Parameter index → which oscillator's additive table it shapes. */
const ADDITIVE_PARAMS = new Map<number, number>();
for (let o = 0; o < OSC_COUNT; o++) {
  const ids = [`osc${o + 1}.addTilt`, `osc${o + 1}.addOdd`, `osc${o + 1}.type`];
  for (let h = 1; h <= HARMONICS; h++) ids.push(`osc${o + 1}.addA${h}`, `osc${o + 1}.addB${h}`);
  for (const id of ids) ADDITIVE_PARAMS.set(pi(id), o);
}
const ENGINE_PARAMS = new Set(PARAMS.map((d, i) => (d.id.startsWith('fx.') || d.id === 'master.volume' ? -1 : i)).filter((i) => i >= 0));

/** Builds wavetables and impulse responses in a worker and caches the tables. */
export class Compute {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: FromCompute) => void; reject: (e: Error) => void }>();
  private tables = new Map<number, Promise<Float32Array>>();
  private ready = new Map<number, Float32Array>();
  private listeners = new Set<(index: number, data: Float32Array) => void>();

  /** Starts the worker on first use, and again after it has failed (e.g. it couldn't load offline). */
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./compute.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<FromCompute>) => {
      const job = this.pending.get(e.data.id);
      if (!job) return;
      this.pending.delete(e.data.id);
      if (e.data.t === 'error') job.reject(new Error(e.data.message));
      else job.resolve(e.data);
    };
    w.onerror = (e) => {
      e.preventDefault();
      // The worker is gone: fail everything in flight; the next request starts a fresh one.
      w.terminate();
      if (this.worker === w) this.worker = null;
      const jobs = [...this.pending.values()];
      this.pending.clear();
      for (const j of jobs) j.reject(new Error(e.message || 'Compute worker failed'));
    };
    this.worker = w;
    return w;
  }

  private ask(job: ToCompute, transfer: Transferable[] = []): Promise<FromCompute> {
    return new Promise((resolve, reject) => {
      this.pending.set(job.id, { resolve, reject });
      this.ensureWorker().postMessage(job, transfer);
    });
  }

  table(index: number): Promise<Float32Array> {
    let p = this.tables.get(index);
    if (!p) {
      p = this.ask({ t: 'table', id: this.nextId++, index }).then(
        (m) => {
          const data = (m as Extract<FromCompute, { t: 'table' }>).data;
          this.ready.set(index, data);
          for (const l of this.listeners) l(index, data);
          return data;
        },
        (err: unknown) => {
          // Forget the failure so a later request tries again.
          this.tables.delete(index);
          throw err;
        },
      );
      this.tables.set(index, p);
    }
    return p;
  }

  /** Builds an additive oscillator's table from its spectra (not cached: it changes as the user edits). */
  async additive(spec: AdditiveSpec): Promise<Float32Array> {
    const m = await this.ask({ t: 'additive', id: this.nextId++, a: Array.from(spec.a), b: Array.from(spec.b), tilt: spec.tilt, oddEven: spec.oddEven });
    return (m as Extract<FromCompute, { t: 'additive' }>).data;
  }

  /** The table if it's already built (for drawing), else undefined (and starts building it). */
  peekTable(index: number): Float32Array | undefined {
    const t = this.ready.get(index);
    if (!t) this.table(index).catch(() => undefined);
    return t;
  }

  onTable(cb: (index: number, data: Float32Array) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  async ir(seconds: number, damp: number, sampleRate: number): Promise<{ left: Float32Array; right: Float32Array }> {
    const m = await this.ask({ t: 'ir', id: this.nextId++, seconds, damp, sampleRate });
    return m as Extract<FromCompute, { t: 'ir' }>;
  }

  /** Encodes a recorded take as a WAV file in the background. The chunks are handed over (and emptied here). */
  async wav(left: Float32Array[], right: Float32Array[], sampleRate: number): Promise<ArrayBuffer> {
    const m = await this.ask({ t: 'wav', id: this.nextId++, left, right, sampleRate }, [...left, ...right].map((c) => c.buffer));
    return (m as Extract<FromCompute, { t: 'wav' }>).data;
  }
}

interface AudioSessionNavigator {
  audioSession?: { type: string };
}

export class Engine {
  readonly ctx: AudioContext;
  readonly fx: FxChain;
  private node: AudioWorkletNode;
  private sentTables = new Set<number>();
  onStats: ((s: WorkletStats) => void) | null = null;

  private constructor(
    ctx: AudioContext,
    node: AudioWorkletNode,
    private compute: Compute,
    private values: Float32Array,
  ) {
    this.ctx = ctx;
    this.node = node;
    this.fx = new FxChain(ctx, (s, d) => compute.ir(s, d, ctx.sampleRate));
    node.connect(this.fx.input, 0);
    node.connect(this.fx.direct, 1);
    node.port.onmessage = (e: MessageEvent<FromWorklet>) => this.onStats?.(e.data);
    this.post({ t: 'patch', values: values.slice() });
    this.fx.update(this.read);
    this.syncTables();
    // A patch restored at startup may already use Additive oscillators: build their tables now.
    for (let o = 0; o < OSC_COUNT; o++) this.syncAdditive(o, true);
  }

  /** Must be called from a user gesture handler (it resumes the context synchronously first). */
  static async start(compute: Compute, values: Float32Array): Promise<Engine> {
    // Lets iOS play sound with the ringer switch on silent.
    const nav = navigator as Navigator & AudioSessionNavigator;
    if (nav.audioSession) {
      try {
        nav.audioSession.type = 'playback';
      } catch {
        // Older Safari: not supported, ignore.
      }
    }
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    try {
      const resumed = ctx.resume();
      await ctx.audioWorklet.addModule(workletUrl);
      await resumed;
      const node = new AudioWorkletNode(ctx, 'donkey', { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 2] });
      return new Engine(ctx, node, compute, values);
    } catch (err) {
      // Release the audio device before the next attempt makes another context.
      await ctx.close().catch(() => undefined);
      throw err;
    }
  }

  private read = (id: string): number => this.values[pi(id)];

  private post(m: ToWorklet): void {
    this.node.port.postMessage(m);
  }

  private syncTables(): void {
    for (let o = 0; o < OSC_COUNT; o++) {
      // Basic oscillators share one small table; only Table oscillators need their wavetable.
      const type = this.values[TYPE_PARAMS[o]];
      if (type === OSC_TYPE.additive) continue; // built from its own spectra by syncAdditive
      const index = type !== OSC_TYPE.table ? CLASSIC_INDEX : this.values[TABLE_PARAMS[o]];
      if (this.sentTables.has(index)) continue;
      this.sentTables.add(index);
      this.compute.table(index).then(
        (data) => this.post({ t: 'table', i: index, data }),
        (err: unknown) => {
          // Retry the next time the table is selected (or a patch is loaded).
          this.sentTables.delete(index);
          console.warn(`Wavetable ${index} could not be built`, err);
        },
      );
    }
  }

  private additiveTimers: (ReturnType<typeof setTimeout> | undefined)[] = [];
  private additiveSeq: number[] = Array.from({ length: OSC_COUNT }, () => 0);

  /** Rebuilds oscillator `o`'s additive table shortly after the last edit (bars are dragged continuously). */
  private syncAdditive(o: number, immediate = false): void {
    // Any edit makes builds already under way out of date, even before this one's debounce timer runs.
    const seq = ++this.additiveSeq[o];
    if (this.values[TYPE_PARAMS[o]] !== OSC_TYPE.additive) return;
    clearTimeout(this.additiveTimers[o]);
    const run = () => {
      const spec: AdditiveSpec = additiveSpec(this.values, o);
      this.compute.additive(spec).then(
        (data) => {
          // A newer edit has happened since this build was requested: this result is out of date.
          if (seq === this.additiveSeq[o]) this.post({ t: 'table', i: additiveIndex(o), data });
        },
        (err: unknown) => console.warn(`Additive table ${o + 1} could not be built`, err),
      );
    };
    if (immediate) run();
    else this.additiveTimers[o] = setTimeout(run, 60);
  }

  /** Call after values[index] has changed. */
  paramChanged(index: number): void {
    if (ENGINE_PARAMS.has(index)) {
      this.post({ t: 'param', i: index, v: this.values[index] });
      if (SYNC_PARAMS.has(index)) this.syncTables();
      const addOsc = ADDITIVE_PARAMS.get(index);
      if (addOsc !== undefined) this.syncAdditive(addOsc);
      if (PARAMS[index].id === 'global.tempo') this.fx.update(this.read);
    } else {
      this.fx.update(this.read);
    }
  }

  /** Call after every value has changed (patch load). */
  patchChanged(): void {
    this.post({ t: 'patch', values: this.values.slice(0, PARAM_COUNT) });
    this.syncTables();
    for (let o = 0; o < OSC_COUNT; o++) this.syncAdditive(o, true);
    this.fx.update(this.read);
  }

  noteOn(note: number, vel: number, ch = 0): void {
    this.post({ t: 'on', note, vel, ch });
  }
  noteOff(note: number, ch = 0): void {
    this.post({ t: 'off', note, ch });
  }
  bend(v: number): void {
    this.post({ t: 'bend', v });
  }
  wheel(v: number): void {
    this.post({ t: 'wheel', v });
  }
  pressure(v: number): void {
    this.post({ t: 'pressure', v });
  }
  /** Per-channel or (with a note) per-note expression: see Synth.expression. */
  expression(kind: 'bend' | 'pressure' | 'slide', ch: number, v: number, note = -1): void {
    this.post({ t: 'expr', k: kind === 'bend' ? 0 : kind === 'pressure' ? 1 : 2, ch, v, note });
  }
  resetExpression(): void {
    this.post({ t: 'exprReset' });
  }
  aux(v: number): void {
    this.post({ t: 'aux', v });
  }
  xy(i: number, v: number): void {
    this.post({ t: 'xy', i, v });
  }
  sustain(on: boolean): void {
    this.post({ t: 'sustain', on });
  }
  panic(): void {
    this.post({ t: 'panic' });
  }
  /** Starts recording what plays. */
  record(): Recorder {
    return new Recorder(this.ctx, this.fx.master);
  }

  /** Overload protection on or off. */
  guard(on: boolean): void {
    this.post({ t: 'guard', on });
  }
}
