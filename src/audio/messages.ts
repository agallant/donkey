// Messages between the main thread and the synth's AudioWorklet.

export type ToWorklet =
  | { t: 'param'; i: number; v: number }
  | { t: 'patch'; values: Float32Array }
  | { t: 'table'; i: number; data: Float32Array }
  /** Oscillator `o`'s recorded sound for the Sample type (null for none). */
  | { t: 'sample'; o: number; data: Float32Array | null }
  | { t: 'on'; note: number; vel: number; ch?: number }
  | { t: 'off'; note: number; ch?: number }
  | { t: 'bend'; v: number }
  | { t: 'wheel'; v: number }
  | { t: 'pressure'; v: number }
  | { t: 'xy'; i: number; v: number }
  /** Expressive MIDI: k 0 = pitch offset (semitones), 1 = pressure, 2 = slide; `note` -1 for a whole channel. */
  | { t: 'expr'; k: 0 | 1 | 2; ch: number; v: number; note: number }
  | { t: 'exprReset' }
  | { t: 'aux'; v: number }
  | { t: 'sustain'; on: boolean }
  /** Overload protection on or off (it is on until told otherwise). */
  | { t: 'guard'; on: boolean }
  | { t: 'tuning'; pitches: number[] | null }
  | { t: 'panic' }
  /**
   * An outside clock (MIDI clock): its tempo, which overrides the tempo knob while it's set, and
   * where it is in beats right now while it runs (null for stopped).
   */
  | { t: 'clock'; bpm: number | null; beat: number | null }
  | { t: 'morph'; values: Float32Array | null };

export interface WorkletStats {
  t: 'stats';
  /** Which engine is playing: the Rust one compiled to WebAssembly, or the TypeScript one. */
  engine?: 'rust' | 'typescript';
  voices: number;
  /** Env 1-4 then LFO 1-4 of the most recently started voice. */
  mods: number[];
  /**
   * What each mod-matrix slot adds to its destination right now, for the most recently started
   * voice (0 with no voice): the live position knobs show. Absent from older plugins.
   */
  slots?: number[];
  /** The synth's load: the share of real time it spends rendering (smoothed; 1 = no time to spare). */
  load: number;
  /** The voice limit overload protection imposes, or 0 for none. */
  cap: number;
  /**
   * From the plugin: how far into the morph target it plays, with the host's mod wheel and Aux
   * that Morph By can follow. Absent from older plugins and the app's own engine.
   */
  morph?: number;
}

export type FromWorklet = WorkletStats;

/** Jobs for the compute worker that keeps heavy table and impulse-response maths off the UI thread. */
export type ToCompute =
  | { t: 'table'; id: number; index: number }
  | { t: 'additive'; id: number; a: number[]; b: number[]; tilt: number; oddEven: number }
  | { t: 'ir'; id: number; seconds: number; damp: number; sampleRate: number }
  | { t: 'wav'; id: number; left: Float32Array[]; right: Float32Array[]; sampleRate: number }
  /** A custom table from its patch string (resynth.ts). */
  | { t: 'user'; id: number; data: string }
  /** Analyses a sound into a custom table's patch string. */
  | { t: 'analyse'; id: number; samples: Float32Array; sampleRate: number };

export type FromCompute =
  | { t: 'table'; id: number; index: number; data: Float32Array }
  | { t: 'additive'; id: number; data: Float32Array }
  | { t: 'ir'; id: number; left: Float32Array; right: Float32Array }
  | { t: 'wav'; id: number; data: ArrayBuffer }
  | { t: 'user'; id: number; data: Float32Array }
  | { t: 'analysed'; id: number; data: string }
  | { t: 'error'; id: number; message: string };
