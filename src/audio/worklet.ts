// The AudioWorklet processor: hosts the Synth on the audio thread and feeds it messages.

import { LoadGuard } from '../dsp/guard';
import { SRC } from '../dsp/params';
import { Synth } from '../dsp/synth';
import type { ToWorklet, WorkletStats } from './messages';

// AudioWorkletGlobalScope isn't in TypeScript's DOM lib.
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessorBase): void;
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

class DonkeyProcessor extends Base {
  private synth = new Synth(sampleRate);
  private quanta = 0;
  private stats: WorkletStats = { t: 'stats', voices: 0, mods: [0, 0, 0, 0, 0, 0, 0, 0], load: 0, cap: 0 };
  private guard = new LoadGuard(!fineClock);
  /** Milliseconds spent rendering, and samples rendered, since the last stats message. */
  private busy = 0;
  private frames = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<ToWorklet>) => this.handle(e.data);
  }

  private handle(m: ToWorklet): void {
    const s = this.synth;
    switch (m.t) {
      case 'param':
        s.setParam(m.i, m.v);
        break;
      case 'patch':
        s.setAll(m.values);
        break;
      case 'table':
        s.setTable(m.i, m.data);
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

  private postStats(): void {
    const s = this.synth;
    let newest = null;
    for (const v of s.voices) if (v.active && (!newest || v.started > newest.started)) newest = v;
    this.stats.voices = s.activeVoices;
    this.stats.load = this.guard.load;
    this.stats.cap = s.voiceCap;
    for (let i = 0; i < 4; i++) {
      this.stats.mods[i] = newest ? newest.src[SRC.env1 + i] : 0;
      this.stats.mods[4 + i] = newest ? newest.src[SRC.lfo1 + i] : 0;
    }
    this.port.postMessage(this.stats);
  }
}

registerProcessor('donkey', DonkeyProcessor);
