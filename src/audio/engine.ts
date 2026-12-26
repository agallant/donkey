// Main-thread side of the audio engine: owns the AudioContext, the synth worklet, the effects
// rack and the background worker that builds wavetables. The AudioContext is only created from
// a user gesture (browsers, iOS Safari above all, keep audio locked until then).

import { decodeSample, isSample } from '../dsp/grains';
import { CLASSIC_INDEX, CUSTOM_TABLE, HARMONICS, OSC_COUNT, OSC_TYPE, PARAMS, PARAM_COUNT, additiveIndex, morphBlend, morphKeeps, morphPosition, morphValue, pi, userIndex } from '../dsp/params';
import { type AdditiveSpec, additiveSpec, sineTable } from '../dsp/wavetables';
import type { TuningSetting } from '../ui/tuning';
import { FxChain } from './fx';
import type { FromCompute, FromWorklet, ToCompute, ToWorklet, WorkletStats } from './messages';
import { Recorder } from './recorder';
import workletUrl from './worklet.ts?worker&url';
import { engineBytes } from './engine-bytes';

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

/**
 * What the app needs from whatever makes the sound: the Web Audio engine below, or the native
 * plugin hosting the app (plugin.ts).
 */
export interface SoundEngine {
  readonly sampleRate: number;
  /** Taps the output for the scope; null where there is none. */
  readonly analyser: AnalyserNode | null;
  /** Whether sound is running (the browser can suspend it). */
  readonly running: boolean;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  onStateChange(fn: () => void): void;
  /** The context to capture a microphone with, or null where there is none. */
  readonly micContext: AudioContext | null;
  /** Starts recording what plays, or null where something else records (a DAW). */
  record(): Recorder | null;
  onStats: ((s: WorkletStats) => void) | null;
  paramChanged(index: number): void;
  patchChanged(): void;
  userTableChanged(o: number): void;
  noteOn(note: number, vel: number, ch?: number): void;
  noteOff(note: number, ch?: number): void;
  bend(v: number): void;
  wheel(v: number): void;
  pressure(v: number): void;
  expression(kind: 'bend' | 'pressure' | 'slide', ch: number, v: number, note?: number): void;
  resetExpression(): void;
  aux(v: number): void;
  xy(i: number, v: number): void;
  sustain(on: boolean): void;
  panic(): void;
  guard(on: boolean): void;
  /** `setting` is the scale and root the pitches come from (kept with a plugin project). */
  tuning(pitches: ArrayLike<number> | null, setting?: TuningSetting): void;
  /**
   * An outside clock (MIDI clock): its tempo overrides the tempo knob while it's set (null gives
   * the knob back), and `beat` is where it is now while it runs (null when stopped), so the
   * arpeggiators land on its beats. Ignored inside the plugin, which follows the DAW.
   */
  clock(bpm: number | null, beat: number | null): void;
  /** The sound to morph into (every setting), or null for none: see Synth.setMorph. */
  morph(values: ArrayLike<number> | null): void;
  /** How far into the morph target the sound is now, with what Morph By follows. */
  morphAt(): number;
}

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

  /** Custom tables built from their patch strings, newest last (a few are kept for undo and preset browsing). */
  private users = new Map<string, Promise<Float32Array>>();
  private usersReady = new Map<string, Float32Array>();

  /** Builds a custom table from its patch string (resynth.ts). */
  user(data: string): Promise<Float32Array> {
    let p = this.users.get(data);
    if (p) {
      // Most recently used last, so the oldest is the one let go.
      this.users.delete(data);
      this.users.set(data, p);
      return p;
    }
    p = this.ask({ t: 'user', id: this.nextId++, data }).then(
      (m) => {
        const table = (m as Extract<FromCompute, { t: 'user' }>).data;
        // Let go of while it was being built: hand it to its caller, but don't keep it.
        if (this.users.get(data) === p) this.usersReady.set(data, table);
        for (const l of this.userListeners) l();
        return table;
      },
      (err: unknown) => {
        this.users.delete(data);
        throw err;
      },
    );
    this.users.set(data, p);
    while (this.users.size > 8) {
      const oldest = this.users.keys().next().value as string;
      this.users.delete(oldest);
      this.usersReady.delete(oldest);
    }
    return p;
  }

  /** A custom table if it's already built (for drawing), else undefined (and starts building it). */
  peekUser(data: string): Float32Array | undefined {
    const t = this.usersReady.get(data);
    if (!t) this.user(data).catch(() => undefined);
    return t;
  }

  private userListeners = new Set<() => void>();
  onUser(cb: () => void): () => void {
    this.userListeners.add(cb);
    return () => this.userListeners.delete(cb);
  }

  /** Turns a sound into a custom table's patch string. Rejects with a readable message. */
  async analyse(samples: Float32Array, sampleRate: number): Promise<string> {
    const m = await this.ask({ t: 'analyse', id: this.nextId++, samples, sampleRate });
    return (m as Extract<FromCompute, { t: 'analysed' }>).data;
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

export class Engine implements SoundEngine {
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
    private userTables: () => readonly string[],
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
    for (let o = 0; o < OSC_COUNT; o++) this.syncAdditive(o, 'now');
  }

  /**
   * Makes the AudioContext and asks it to start. Call it from a user gesture handler, and call
   * `resume()` again from later gestures until it runs: on touch screens a press doesn't count as
   * a gesture for audio, only the release, and iOS can hold a context "interrupted" for a while.
   */
  static context(): AudioContext {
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
    void ctx.resume().catch(() => undefined);
    return ctx;
  }

  /**
   * Loads the synth into a context from `Engine.context()`. It doesn't wait for the context to
   * run: a resume that the browser hasn't allowed yet stays pending until a later gesture.
   */
  static async start(ctx: AudioContext, compute: Compute, values: Float32Array, userTables: () => readonly string[]): Promise<Engine> {
    try {
      // The Rust engine, compiled to WebAssembly; without it (an old browser, a failed download)
      // the worklet plays the TypeScript one, which sounds the same.
      const engine = engineBytes();
      await ctx.audioWorklet.addModule(workletUrl);
      const bytes = typeof WebAssembly === 'object' ? await engine : null;
      const node = new AudioWorkletNode(ctx, 'donkey', {
        numberOfInputs: 0,
        numberOfOutputs: 2,
        outputChannelCount: [2, 2],
        processorOptions: { engine: bytes },
      });
      return new Engine(ctx, node, compute, values, userTables);
    } catch (err) {
      // Release the audio device before the next attempt makes another context.
      await ctx.close().catch(() => undefined);
      throw err;
    }
  }

  /** An outside clock's tempo, which the delay's sync follows too (null for none). */
  private clockBpm: number | null = null;
  private read = (id: string): number => {
    if (id === 'global.tempo' && this.clockBpm !== null) return this.clockBpm;
    const i = pi(id);
    const a = this.values[i];
    // The effects run here, not in the worklet: they blend into the morph target as the synth does.
    return this.morphTo && !morphKeeps(id) ? morphValue(PARAMS[i], a, this.morphTo[i], this.morphAt()) : a;
  };

  /** The sound to morph into, and the controls Morph By can follow (as last sent to the worklet). */
  private morphTo: Float32Array | null = null;
  private controls = { wheel: 0, aux: 0, xy: [0.5, 0.5] };

  /** How far into the morph target the synth is: see Synth.updateMorph. */
  morphAt(): number {
    return morphPosition(this.values, this.controls);
  }

  /** A control Morph By may follow moved: the effects and additive tables follow it too. */
  private morphControl(src: number): void {
    if (this.morphTo && this.values[pi('morph.src')] === src) {
      this.fx.update(this.read);
      this.morphMoved();
    }
  }

  /** What the synth plays: the sound's own settings, blended into its morph target as far as it is. */
  private played(): ArrayLike<number> {
    return this.morphTo ? morphBlend(this.values, this.morphTo, this.morphAt()) : this.values;
  }

  /**
   * The morph moved: an oscillator that's additive on either side rebuilds its table from the
   * blended spectrum (at most every so often while it keeps moving).
   */
  private morphMoved(): void {
    const to = this.morphTo;
    if (!to) return;
    for (let o = 0; o < OSC_COUNT; o++) {
      if (this.values[TYPE_PARAMS[o]] === OSC_TYPE.additive || to[TYPE_PARAMS[o]] === OSC_TYPE.additive) this.syncAdditive(o, 'throttle');
    }
  }

  /** Sends built-in wavetable `index` (or the classic table Basic and FM share), if not sent yet. */
  private sendTable(index: number): void {
    if (this.sentTables.has(index)) return;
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

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }
  get analyser(): AnalyserNode {
    return this.fx.analyser;
  }
  get running(): boolean {
    return this.ctx.state === 'running';
  }
  resume(): Promise<void> {
    return this.ctx.resume();
  }
  suspend(): Promise<void> {
    return this.ctx.suspend();
  }
  onStateChange(fn: () => void): void {
    this.ctx.addEventListener('statechange', fn);
  }
  get micContext(): AudioContext {
    return this.ctx;
  }

  private post(m: ToWorklet): void {
    this.node.port.postMessage(m);
  }

  private syncTables(): void {
    for (let o = 0; o < OSC_COUNT; o++) {
      // Basic oscillators share one small table; only Table oscillators need their wavetable.
      const type = this.values[TYPE_PARAMS[o]];
      if (type === OSC_TYPE.additive) continue; // built from its own spectra by syncAdditive
      if (type === OSC_TYPE.sample) {
        this.syncSample(o);
        continue;
      }
      if (type === OSC_TYPE.table && this.values[TABLE_PARAMS[o]] === CUSTOM_TABLE) {
        this.syncUser(o);
        continue;
      }
      this.sendTable(type !== OSC_TYPE.table ? CLASSIC_INDEX : this.values[TABLE_PARAMS[o]]);
    }
  }

  /** The fallback table, made when first needed. */
  private sine: Float32Array | undefined;

  /** The custom table each oscillator's slot holds in the worklet (its patch string). */
  private sentUser: string[] = Array.from({ length: OSC_COUNT }, () => '');

  /** Sends oscillator `o` its custom table, if it uses one that the worklet doesn't have yet. */
  private syncUser(o: number): void {
    // The slot can hold a recorded sound for the Sample type instead: that isn't a table.
    const raw = this.userTables()[o] ?? '';
    const data = isSample(raw) ? '' : raw;
    if (data === this.sentUser[o]) return;
    this.sentUser[o] = data;
    if (!data) {
      // No sound in this slot any more (a preset without one was loaded): any build still under
      // way is out of date.
      this.resetUser(o);
      return;
    }
    this.compute.user(data).then(
      (table) => {
        // Changed again while this one was being built: the newer one is on its way.
        if (this.sentUser[o] === data) this.post({ t: 'table', i: userIndex(o), data: table });
      },
      (err: unknown) => {
        // Back to the sine (what an empty slot holds), so the previous table can't keep playing;
        // the next sync tries this one again.
        if (this.sentUser[o] === data) this.resetUser(o);
        console.warn(`Custom table ${o + 1} could not be built`, err);
      },
    );
  }

  /** Puts oscillator `o`'s slot back to the plain sine a fresh engine starts with. */
  private resetUser(o: number): void {
    this.sentUser[o] = '';
    this.post({ t: 'table', i: userIndex(o), data: (this.sine ??= sineTable()) });
  }

  /** The recorded sound each oscillator's Sample type has in the worklet (its patch string). */
  private sentSample: string[] = Array.from({ length: OSC_COUNT }, () => '');

  /** Sends oscillator `o` its recorded sound (or none), if the worklet doesn't have it yet. */
  private syncSample(o: number): void {
    const raw = this.userTables()[o] ?? '';
    const data = isSample(raw) ? raw : '';
    if (data === this.sentSample[o]) return;
    this.sentSample[o] = data;
    this.post({ t: 'sample', o, data: data ? decodeSample(data) : null });
  }

  /** Call after oscillator `o`'s custom table (or recorded sound) has changed. */
  userTableChanged(o: number): void {
    this.syncSlot(o, this.values);
    // The morph target plays this sound's slot too (an undo can change it with the same target).
    if (this.morphTo) this.syncSlot(o, this.morphTo);
  }

  /** Sends oscillator `o` its recording or custom table, if `v` has it play one. */
  private syncSlot(o: number, v: ArrayLike<number>): void {
    const type = v[TYPE_PARAMS[o]];
    if (type === OSC_TYPE.sample) this.syncSample(o);
    else if (type === OSC_TYPE.table && v[TABLE_PARAMS[o]] === CUSTOM_TABLE) this.syncUser(o);
  }

  private additiveTimers: (ReturnType<typeof setTimeout> | undefined)[] = [];
  /** Bumped by an edit, patch or target: builds asked for before it are out of date. */
  private additiveSeq: number[] = Array.from({ length: OSC_COUNT }, () => 0);
  /** Counts builds asked for, and the newest one published, so an older one never replaces it. */
  private additiveAsked: number[] = Array.from({ length: OSC_COUNT }, () => 0);
  private additivePosted: number[] = Array.from({ length: OSC_COUNT }, () => 0);

  /**
   * Rebuilds oscillator `o`'s additive table from the spectrum it plays (blended into the morph
   * target, with one): shortly after the last edit (bars are dragged continuously), `now`, or
   * with `throttle` at most every so often while the morph keeps moving.
   */
  private syncAdditive(o: number, when: 'now' | 'debounce' | 'throttle' = 'debounce'): void {
    // An edit makes builds already under way out of date, even before this one's timer runs. A
    // morph moving doesn't: each build during a sweep is a step of it, and is published unless a
    // later step already has been (so the table keeps following a sweep that never stops).
    if (when !== 'throttle') ++this.additiveSeq[o];
    if (this.played()[TYPE_PARAMS[o]] !== OSC_TYPE.additive) return;
    if (when === 'throttle' && this.additiveTimers[o] !== undefined) return;
    clearTimeout(this.additiveTimers[o]);
    this.additiveTimers[o] = undefined;
    const run = () => {
      this.additiveTimers[o] = undefined;
      const seq = this.additiveSeq[o];
      const asked = ++this.additiveAsked[o];
      const played = this.played();
      if (played[TYPE_PARAMS[o]] !== OSC_TYPE.additive) return;
      const spec: AdditiveSpec = additiveSpec(played, o);
      this.compute.additive(spec).then(
        (data) => {
          if (seq !== this.additiveSeq[o] || asked < this.additivePosted[o]) return;
          this.additivePosted[o] = asked;
          this.post({ t: 'table', i: additiveIndex(o), data });
        },
        (err: unknown) => console.warn(`Additive table ${o + 1} could not be built`, err),
      );
    };
    if (when === 'now') run();
    else this.additiveTimers[o] = setTimeout(run, 60);
  }

  /** Call after values[index] has changed. */
  paramChanged(index: number): void {
    if (ENGINE_PARAMS.has(index)) {
      this.post({ t: 'param', i: index, v: this.values[index] });
      if (SYNC_PARAMS.has(index)) this.syncTables();
      const addOsc = ADDITIVE_PARAMS.get(index);
      if (addOsc !== undefined) this.syncAdditive(addOsc);
      const id = PARAMS[index].id;
      // The tempo, and with a morph target what moves the morph, change what the effects hear.
      if (id === 'global.tempo' || (this.morphTo && (id.startsWith('morph.') || /^macro\d$/.test(id)))) this.fx.update(this.read);
      if (this.morphTo && (id.startsWith('morph.') || /^macro\d$/.test(id))) this.morphMoved();
    } else {
      this.fx.update(this.read);
    }
  }

  /** Call after every value has changed (patch load). */
  patchChanged(): void {
    this.post({ t: 'patch', values: this.values.slice(0, PARAM_COUNT) });
    this.syncTables();
    for (let o = 0; o < OSC_COUNT; o++) this.syncAdditive(o, 'now');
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
    this.controls.wheel = v;
    this.morphControl(1);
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
    this.controls.aux = v;
    this.morphControl(8);
  }
  xy(i: number, v: number): void {
    this.post({ t: 'xy', i, v });
    if (i < 2) {
      this.controls.xy[i] = v;
      this.morphControl(6 + i);
    }
  }
  sustain(on: boolean): void {
    this.post({ t: 'sustain', on });
  }
  panic(): void {
    this.post({ t: 'panic' });
  }

  /** The sound to morph into: see SoundEngine.morph. */
  morph(values: ArrayLike<number> | null): void {
    this.morphTo = values ? Float32Array.from(values) : null;
    this.post({ t: 'morph', values: this.morphTo ? this.morphTo.slice() : null });
    // What its oscillators play from halfway: built-in wavetables, the classic table Basic and FM
    // share, and this sound's own recordings and custom tables (sent even if this side doesn't use them).
    if (this.morphTo) {
      for (let o = 0; o < OSC_COUNT; o++) {
        const type = this.morphTo[TYPE_PARAMS[o]];
        if (type === OSC_TYPE.additive) continue;
        if (type === OSC_TYPE.sample || (type === OSC_TYPE.table && this.morphTo[TABLE_PARAMS[o]] === CUSTOM_TABLE)) this.syncSlot(o, this.morphTo);
        else this.sendTable(type === OSC_TYPE.table ? this.morphTo[TABLE_PARAMS[o]] : CLASSIC_INDEX);
      }
    }
    // Additive tables are built from the blend (or, with no target any more, the sound's own).
    for (let o = 0; o < OSC_COUNT; o++) this.syncAdditive(o, 'now');
    this.fx.update(this.read);
  }
  /** Starts recording what plays. */
  record(): Recorder {
    return new Recorder(this.ctx, this.fx.master);
  }

  /** Overload protection on or off. */
  guard(on: boolean): void {
    this.post({ t: 'guard', on });
  }

  /** An outside clock: see SoundEngine.clock. */
  clock(bpm: number | null, beat: number | null): void {
    const changed = bpm !== this.clockBpm;
    this.clockBpm = bpm;
    this.post({ t: 'clock', bpm, beat });
    if (changed) this.fx.update(this.read);
  }

  /** Microtuning: each key's pitch in semitones (src/dsp/tuning.ts), or null for equal temperament. */
  tuning(pitches: ArrayLike<number> | null): void {
    this.post({ t: 'tuning', pitches: pitches ? Array.from(pitches) : null });
  }
}
