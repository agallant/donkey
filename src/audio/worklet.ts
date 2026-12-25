// The AudioWorklet processor: hosts the Synth on the audio thread and feeds it messages.

import { LoadGuard } from '../dsp/guard';
import { MOD_SLOTS, SRC, pi } from '../dsp/params';

const TEMPO = pi('global.tempo');
import { slotValues } from '../dsp/voice';
import { Synth } from '../dsp/synth';
import type { ToWorklet, WorkletStats } from './messages';
import { WasmSynth, instantiate } from './wasm';

// AudioWorkletGlobalScope isn't in TypeScript's DOM lib.
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: new (options?: never) => AudioWorkletProcessorBase): void;
declare class AudioWorkletProcessorBase {
  readonly port: MessagePort;
}
const Base = (globalThis as unknown as { AudioWorkletProcessor: typeof AudioWorkletProcessorBase }).AudioWorkletProcessor;

const STATS_EVERY = 12; // render quanta (~32 ms at 48 kHz)

// Not every browser gives the audio thread `performance`; Date.now() is coarser (1 ms), but the
// guard only acts on a load averaged over seconds, where the rounding evens out.
/** Not every browser gives audio worklets performance.now; Date.now only counts whole milliseconds. */
const fineClock = typeof performance !== 'undefined' && typeof performance.now === 'function';
const clock: () => number = fineClock ? () => performance.now() : () => Date.now();

/** The Rust engine from the compiled bytes the page passes in, or the TypeScript one without. */
function makeSynth(bytes: unknown): Synth | WasmSynth {
  if (bytes instanceof ArrayBuffer) {
    try {
      return new WasmSynth(instantiate(new WebAssembly.Module(bytes)), sampleRate);
    } catch (err) {
      console.warn('Donkey: playing the TypeScript engine;', err);
    }
  }
  return new Synth(sampleRate);
}

class DonkeyProcessor extends Base {
  private synth: Synth | WasmSynth;
  private quanta = 0;
  private stats: WorkletStats = { t: 'stats', voices: 0, mods: [0, 0, 0, 0, 0, 0, 0, 0], slots: new Array<number>(MOD_SLOTS).fill(0), load: 0, cap: 0 };
  private guard = new LoadGuard(!fineClock);
  /** Milliseconds spent rendering, and samples rendered, since the last stats message. */
  private busy = 0;
  private frames = 0;
  /** An outside clock's tempo (null for none), and the tempo knob's own value to go back to. */
  private clockTempo: number | null = null;
  private knobTempo: number;

  constructor(options?: { processorOptions?: { engine?: unknown } }) {
    super();
    this.synth = makeSynth(options?.processorOptions?.engine);
    this.stats.engine = this.synth instanceof WasmSynth ? 'rust' : 'typescript';
    this.knobTempo = this.tempo();
    this.port.onmessage = (e: MessageEvent<ToWorklet>) => this.handle(e.data);
  }

  private handle(m: ToWorklet): void {
    const s = this.synth;
    switch (m.t) {
      case 'param':
        // Under an outside clock the knob's tempo waits until the clock lets go.
        if (m.i === TEMPO) this.knobTempo = m.v;
        if (m.i !== TEMPO || this.clockTempo === null) s.setParam(m.i, m.v);
        break;
      case 'patch':
        this.knobTempo = m.values[TEMPO];
        s.setAll(m.values);
        if (this.clockTempo !== null) s.setTempo(this.clockTempo);
        break;
      case 'clock':
        this.clockTempo = m.bpm !== null && Number.isFinite(m.bpm) ? m.bpm : null;
        if (this.clockTempo !== null) s.setTempo(this.clockTempo);
        else s.setParam(TEMPO, this.knobTempo);
        s.setTransport(m.beat);
        break;
      case 'table':
        s.setTable(m.i, m.data);
        break;
      case 'sample':
        s.setSample(m.o, m.data);
        break;
      case 'on':
        s.noteOn(m.note, m.vel, m.ch ?? 0);
        break;
      case 'off':
        s.noteOff(m.note, m.ch ?? 0);
        break;
      case 'bend':
        s.bend = m.v;
        break;
      case 'wheel':
        s.modWheel = m.v;
        break;
      case 'pressure':
        s.pressure = m.v;
        break;
      case 'expr':
        s.expression(m.k === 0 ? 'bend' : m.k === 1 ? 'pressure' : 'slide', m.ch, m.v, m.note);
        break;
      case 'exprReset':
        s.resetExpression();
        break;
      case 'aux':
        s.aux = m.v;
        break;
      case 'xy':
        s.xy[m.i] = m.v;
        break;
      case 'sustain':
        s.setSustain(m.on);
        break;
      case 'guard':
        this.guard.setEnabled(m.on);
        if (!m.on) s.setVoiceCap(0);
        break;
      case 'morph':
        s.setMorph(m.values);
        break;
      case 'tuning':
        s.setTuning(Array.isArray(m.pitches) ? m.pitches : null);
        break;
      case 'panic':
        s.allNotesOff(true);
        s.resetExpression();
        break;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // Output 0 feeds the effects rack; output 1 is the share of each part outside its FX Send,
    // which joins the chain after the reverb.
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const L = out[0];
    const R = out[1] ?? out[0];
    const dry = outputs[1];
    const t0 = clock();
    if (dry && dry.length > 0) this.synth.process(L, R, L.length, dry[0], dry[1] ?? dry[0]);
    else this.synth.process(L, R, L.length);
    this.busy += clock() - t0;
    this.frames += L.length;
    if (++this.quanta >= STATS_EVERY) {
      this.quanta = 0;
      const cap = this.guard.update(this.busy / 1000, this.frames / sampleRate, this.synth.activeVoices);
      if (cap !== this.synth.voiceCap) this.synth.setVoiceCap(cap);
      this.busy = 0;
      this.frames = 0;
      this.postStats();
    }
    return true;
  }

  private tempo(): number {
    const s = this.synth;
    return s instanceof WasmSynth ? s.param(TEMPO) : s.params[TEMPO];
  }

  private postStats(): void {
    const s = this.synth;
    if (s instanceof WasmSynth) {
      this.stats.voices = s.activeVoices;
      this.stats.load = this.guard.load;
      this.stats.cap = s.voiceCap;
      s.stats(this.stats.mods, this.stats.slots!);
      this.port.postMessage(this.stats);
      return;
    }
    let newest = null;
    for (const v of s.voices) if (v.active && (!newest || v.started > newest.started)) newest = v;
    this.stats.voices = s.activeVoices;
    this.stats.load = this.guard.load;
    this.stats.cap = s.voiceCap;
    for (let i = 0; i < 4; i++) {
      this.stats.mods[i] = newest ? newest.src[SRC.env1 + i] : 0;
      this.stats.mods[4 + i] = newest ? newest.src[SRC.lfo1 + i] : 0;
    }
    slotValues(s.params, newest?.src ?? null, this.stats.slots!);
    this.port.postMessage(this.stats);
  }
}

registerProcessor('donkey', DonkeyProcessor);

const CHUNK = 8192; // frames per message to the main thread (~170 ms at 48 kHz)

/** Taps the master output while a take is recording (see recorder.ts) and passes it on in chunks. */
class RecorderProcessor extends Base {
  private l = new Float32Array(CHUNK);
  private r = new Float32Array(CHUNK);
  private n = 0;
  private on = true;

  constructor() {
    super();
    this.port.onmessage = () => {
      // 'stop': send what's left, then say the take is complete.
      this.flush();
      this.on = false;
      this.port.postMessage({ done: true });
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.on) return false;
    const input = inputs[0];
    const L = input?.[0];
    const R = input?.[1] ?? L;
    // An input with no channels is silent (nothing reaching it yet): keep time with zeros.
    const len = L ? L.length : 128;
    for (let i = 0; i < len; i++) {
      this.l[this.n] = L ? L[i] : 0;
      this.r[this.n] = R ? R[i] : 0;
      if (++this.n === CHUNK) this.flush();
    }
    return true;
  }

  private flush(): void {
    if (this.n === 0) return;
    const l = this.n === CHUNK ? this.l : this.l.slice(0, this.n);
    const r = this.n === CHUNK ? this.r : this.r.slice(0, this.n);
    this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
    this.l = new Float32Array(CHUNK);
    this.r = new Float32Array(CHUNK);
    this.n = 0;
  }
}

registerProcessor('donkey-recorder', RecorderProcessor);
