// The plugin's Rust engine (plugin/wasm), compiled to WebAssembly, behind the same calls as the
// TypeScript Synth, so the audio worklet (and a WAV bounce) can play either. The app plays this
// one; the TypeScript engine is the reference the Rust one is tested against, and what plays if
// a browser can't run WebAssembly.

import { PARAM_COUNT } from '../dsp/params';

interface Exports {
  memory: WebAssembly.Memory;
  donkey_param_count(): number;
  donkey_alloc(len: number): number;
  donkey_free(p: number, len: number): void;
  donkey_alloc_f64(len: number): number;
  donkey_free_f64(p: number, len: number): void;
  donkey_new(sr: number, seed: number): number;
  donkey_drop(e: number): void;
  donkey_set_param(e: number, i: number, v: number): void;
  donkey_param(e: number, i: number): number;
  donkey_set_all(e: number, p: number, len: number): void;
  donkey_set_morph(e: number, p: number, len: number): void;
  /** Missing from a module built before it: then 0 (see WasmSynth.morph). */
  donkey_morph?(e: number): number;
  donkey_set_tempo(e: number, bpm: number): void;
  donkey_set_transport(e: number, beat: number): void;
  donkey_set_table(e: number, i: number, p: number, len: number): void;
  donkey_set_sample(e: number, o: number, p: number, len: number): void;
  donkey_set_tuning(e: number, p: number, len: number): void;
  donkey_note_on(e: number, note: number, vel: number, ch: number): void;
  donkey_note_off(e: number, note: number, ch: number): void;
  donkey_control(e: number, kind: number, i: number, v: number): void;
  donkey_expression(e: number, kind: number, ch: number, v: number, note: number): void;
  donkey_reset_expression(e: number): void;
  donkey_sustain(e: number, on: number): void;
  donkey_all_notes_off(e: number, hard: number): void;
  donkey_set_voice_cap(e: number, n: number): void;
  donkey_voice_cap(e: number): number;
  donkey_active_voices(e: number): number;
  donkey_process(e: number, l: number, r: number, dl: number, dr: number, n: number): void;
  donkey_stats(e: number): number;
}

/** What donkey_stats fills in: 4 envelopes and 4 LFOs of the newest voice, then the matrix slots. */
const STAT_MODS = 8;

const EXPRESSION = { bend: 0, pressure: 1, slide: 2 } as const;

/** Thrown for a module that isn't a build of this app's engine (out of date, or broken). */
export class EngineMismatch extends Error {}

/**
 * Starts the engine from its compiled module, synchronously (as an audio worklet must). Throws if
 * the module isn't this app's engine.
 */
export function instantiate(module: WebAssembly.Module): Exports {
  const x = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
  if (typeof x.donkey_param_count !== 'function' || x.donkey_param_count() !== PARAM_COUNT) {
    throw new EngineMismatch(`The engine has ${x.donkey_param_count?.()} settings; the app has ${PARAM_COUNT}`);
  }
  return x;
}

/** The Rust synth, with the TypeScript Synth's calls (those the worklet and a bounce use). */
export class WasmSynth {
  private readonly e: number;
  /** Output buffers in the module's memory, `room` frames each. */
  private room = 0;
  private bufs = [0, 0, 0, 0];
  private stat = 0;
  /** Views onto the module's memory, made again when the memory grows (which detaches them). */
  private heap: Float32Array;
  private wheel = 0;
  private bendV = 0;
  private pressureV = 0;
  private auxV = 0;
  /** Sets an XY pad's position, as `synth.xy[i] = v` does on the TypeScript Synth. */
  readonly xy: { [i: number]: number };

  constructor(
    private readonly x: Exports,
    readonly sr: number,
    seed = (Math.random() * 2 ** 32) >>> 0,
  ) {
    this.e = x.donkey_new(sr, seed >>> 0);
    this.heap = new Float32Array(x.memory.buffer);
    const vals = [0, 0, 0, 0];
    this.xy = new Proxy(vals, {
      set: (t, k, v: number) => {
        const i = Number(k);
        if (Number.isInteger(i) && i >= 0 && i < 4) {
          t[i] = v;
          x.donkey_control(this.e, 4, i, v);
        }
        return true;
      },
    });
    this.ensure(128);
    this.stat = x.donkey_stats(this.e);
  }

  private mem(): Float32Array {
    if (this.heap.buffer !== this.x.memory.buffer) this.heap = new Float32Array(this.x.memory.buffer);
    return this.heap;
  }

  private ensure(n: number): void {
    if (n <= this.room) return;
    for (const b of this.bufs) if (b) this.x.donkey_free(b, this.room);
    this.bufs = this.bufs.map(() => this.x.donkey_alloc(n));
    this.room = n;
  }

  /** Runs `f` with `data` copied into the module's memory (or a null pointer for none). */
  private withFloats(data: ArrayLike<number> | null | undefined, f: (p: number, len: number) => void): void {
    if (!data || data.length === 0) return f(0, 0);
    const p = this.x.donkey_alloc(data.length);
    this.mem().set(data, p >>> 2);
    try {
      f(p, data.length);
    } finally {
      this.x.donkey_free(p, data.length);
    }
  }

  /** Frees the engine's memory; it can't be played after. */
  free(): void {
    for (const b of this.bufs) this.x.donkey_free(b, this.room);
    this.bufs = [0, 0, 0, 0];
    this.room = 0;
    this.x.donkey_drop(this.e);
  }

  setParam(i: number, v: number): void {
    this.x.donkey_set_param(this.e, i, v);
  }
  setAll(values: ArrayLike<number>): void {
    this.withFloats(values, (p, n) => this.x.donkey_set_all(this.e, p, n));
  }
  /** A setting's value as it plays now. */
  param(i: number): number {
    return this.x.donkey_param(this.e, i);
  }
  setMorph(values: ArrayLike<number> | null): void {
    this.withFloats(values, (p, n) => this.x.donkey_set_morph(this.e, p, n));
  }
  /** How far into the morph target it plays now (0 without one), as Synth.morph. */
  get morph(): number {
    return this.x.donkey_morph?.(this.e) ?? 0;
  }
  setTempo(bpm: number): void {
    this.x.donkey_set_tempo(this.e, bpm);
  }
  setTransport(beat: number | null): void {
    this.x.donkey_set_transport(this.e, beat ?? -1);
  }
  setTable(i: number, data: Float32Array): void {
    this.withFloats(data, (p, n) => this.x.donkey_set_table(this.e, i, p, n));
  }
  setSample(o: number, data: Float32Array | null): void {
    this.withFloats(data, (p, n) => this.x.donkey_set_sample(this.e, o, p, n));
  }
  setTuning(pitches: ArrayLike<number> | null): void {
    if (!pitches || pitches.length !== 128) return this.x.donkey_set_tuning(this.e, 0, 0);
    const p = this.x.donkey_alloc_f64(128);
    new Float64Array(this.x.memory.buffer, p, 128).set(pitches);
    this.x.donkey_set_tuning(this.e, p, 128);
    this.x.donkey_free_f64(p, 128);
  }
  noteOn(note: number, vel: number, ch = 0): void {
    this.x.donkey_note_on(this.e, note, vel, ch);
  }
  noteOff(note: number, ch = 0): void {
    this.x.donkey_note_off(this.e, note, ch);
  }
  get bend(): number {
    return this.bendV;
  }
  set bend(v: number) {
    this.bendV = v;
    this.x.donkey_control(this.e, 0, 0, v);
  }
  get modWheel(): number {
    return this.wheel;
  }
  set modWheel(v: number) {
    this.wheel = v;
    this.x.donkey_control(this.e, 1, 0, v);
  }
  get pressure(): number {
    return this.pressureV;
  }
  set pressure(v: number) {
    this.pressureV = v;
    this.x.donkey_control(this.e, 2, 0, v);
  }
  get aux(): number {
    return this.auxV;
  }
  set aux(v: number) {
    this.auxV = v;
    this.x.donkey_control(this.e, 3, 0, v);
  }
  expression(kind: keyof typeof EXPRESSION, ch: number, v: number, note = -1): void {
    this.x.donkey_expression(this.e, EXPRESSION[kind], ch, v, note);
  }
  resetExpression(): void {
    this.x.donkey_reset_expression(this.e);
  }
  setSustain(on: boolean): void {
    this.x.donkey_sustain(this.e, on ? 1 : 0);
  }
  allNotesOff(hard = false): void {
    this.x.donkey_all_notes_off(this.e, hard ? 1 : 0);
  }
  setVoiceCap(n: number): void {
    this.x.donkey_set_voice_cap(this.e, n);
  }
  get voiceCap(): number {
    return this.x.donkey_voice_cap(this.e);
  }
  get activeVoices(): number {
    return this.x.donkey_active_voices(this.e);
  }

  process(L: Float32Array, R: Float32Array, n: number, dL?: Float32Array, dR?: Float32Array): void {
    this.ensure(n);
    const [l, r, dl, dr] = this.bufs;
    const dry = !!(dL && dR);
    this.x.donkey_process(this.e, l, r, dry ? dl : 0, dry ? dr : 0, n);
    const m = this.mem();
    L.set(m.subarray(l >>> 2, (l >>> 2) + n));
    R.set(m.subarray(r >>> 2, (r >>> 2) + n));
    if (dry) {
      dL!.set(m.subarray(dl >>> 2, (dl >>> 2) + n));
      dR!.set(m.subarray(dr >>> 2, (dr >>> 2) + n));
    }
  }

  /** The newest voice's envelopes and LFOs into `mods` (8), and each matrix slot's amount into `slots`. */
  stats(mods: number[], slots: number[]): void {
    this.x.donkey_stats(this.e);
    const m = this.mem();
    const at = this.stat >>> 2;
    for (let i = 0; i < STAT_MODS; i++) mods[i] = m[at + i];
    for (let i = 0; i < slots.length; i++) slots[i] = m[at + STAT_MODS + i];
  }
}

type Playable = Pick<
  WasmSynth,
  'setAll' | 'setTable' | 'setSample' | 'setTuning' | 'setMorph' | 'morph' | 'setTransport' | 'noteOn' | 'noteOff' | 'allNotesOff' | 'process'
>;

/** A synth for rendering on this thread (a WAV bounce): the Rust engine when it loads, else the TypeScript one. */
export async function offlineSynth(bytes: Promise<ArrayBuffer | null>, sr: number, fallback: () => Playable): Promise<Playable> {
  try {
    const b = typeof WebAssembly === 'object' ? await bytes : null;
    if (b) return new WasmSynth(instantiate(await WebAssembly.compile(b)), sr);
  } catch {
    // Fall back below.
  }
  return fallback();
}
