// The app plays the Rust engine compiled to WebAssembly (src/audio/donkey.wasm, built with
// `npm run engine:wasm`). The plugin's golden tests keep the Rust engine in step with the
// TypeScript one; this keeps the committed build in step with both: every factory preset, played
// through each, sample for sample. A failure here after a sound change usually means the
// WebAssembly build wasn't redone.

import { describe, expect, it } from 'vitest';
import { CLASSIC_INDEX, OSC_COUNT, OSC_TYPE, PARAM_COUNT, additiveIndex, pi, userIndex } from '../src/dsp/params';
import { USER_HARMONICS, decodeUserTable } from '../src/dsp/resynth';
import { decodeSample } from '../src/dsp/grains';
import { Synth } from '../src/dsp/synth';
import { additiveSpec, buildAdditive, buildTable, buildUser } from '../src/dsp/wavetables';
import { EngineMismatch, WasmSynth, instantiate } from '../src/audio/wasm';
import { FACTORY } from '../src/presets/factory';
import { patchTables, patchToValues } from '../src/presets/patch';

const SR = 48000;
const Q = 128;
// Node's file reading, without Node's types (which would change the app's timers' types).
const fs: { readFileSync(path: URL): Uint8Array<ArrayBuffer> } = await import('node:fs' as string);
const module = new WebAssembly.Module(fs.readFileSync(new URL('../src/audio/donkey.wasm', import.meta.url)));
const builtins = Array.from({ length: CLASSIC_INDEX + 1 }, (_, i) => buildTable(i));

/** mulberry32, as the Rust engine's random numbers. */
function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Either = Pick<
  Synth,
  'setTable' | 'setSample' | 'setAll' | 'noteOn' | 'noteOff' | 'setMorph' | 'process' | 'bend' | 'modWheel' | 'pressure' | 'aux'
>;

function load(s: Either, v: ArrayLike<number>, tables: string[]): void {
  builtins.forEach((t, i) => s.setTable(i, t));
  for (let o = 0; o < OSC_COUNT; o++) {
    if (v[pi(`osc${o + 1}.type`)] === OSC_TYPE.additive) s.setTable(additiveIndex(o), buildAdditive(additiveSpec(v, o)));
    const spectra = decodeUserTable(tables[o]);
    if (spectra) s.setTable(userIndex(o), buildUser(spectra, USER_HARMONICS));
    s.setSample(o, decodeSample(tables[o]));
  }
}

/**
 * A chord held for 0.2 s, with bend, mod wheel, pressure and Aux moved halfway, and let go;
 * 0.3 s in all: [left, right, dry left, dry right].
 */
function play(s: Either, values: Float32Array, tables: string[], morph: Float32Array | null): Float32Array[] {
  s.setAll(values);
  load(s, values, tables);
  if (morph) s.setMorph(morph);
  const frames = Math.round((0.3 * SR) / Q) * Q;
  const out = [0, 1, 2, 3].map(() => new Float32Array(frames));
  const bufs = [0, 1, 2, 3].map(() => new Float32Array(Q));
  for (let f = 0; f < frames; f += Q) {
    if (f === 0) [48, 55, 64].forEach((n) => s.noteOn(n, 0.8, 0));
    if (f === Math.round((0.1 * SR) / Q) * Q) {
      // The controllers move while the chord holds: whatever they modulate is compared too.
      s.bend = 0.3;
      s.modWheel = 0.6;
      s.pressure = 0.4;
      s.aux = 0.5;
    }
    if (f === Math.round((0.2 * SR) / Q) * Q) [48, 55, 64].forEach((n) => s.noteOff(n, 0));
    s.process(bufs[0], bufs[1], Q, bufs[2], bufs[3]);
    out.forEach((o, c) => o.set(bufs[c], f));
  }
  return out;
}

describe('The WebAssembly engine', () => {
  it('is a build of this version of the engine', () => {
    expect(() => instantiate(module)).not.toThrow();
    // A build made for different settings isn't played.
    const wrong = new WebAssembly.Module(
      // (module (func (export "donkey_param_count") (result i32) i32.const 1))
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 22, 1, 18, 100, 111, 110, 107, 101, 121, 95, 112, 97, 114, 97, 109, 95, 99, 111, 117, 110, 116, 0, 0, 10, 6, 1, 4, 0, 65, 1, 11]),
    );
    expect(() => instantiate(wrong)).toThrow(EngineMismatch);
    expect(PARAM_COUNT).toBeGreaterThan(1);
  });

  it('plays every factory preset as the TypeScript engine does', () => {
    const x = instantiate(module);
    const bad: string[] = [];
    FACTORY.forEach((patch, k) => {
      const values = patchToValues(patch);
      const tables = patchTables(patch);
      // Every fourth preset also morphs halfway to the next one.
      const morph = k % 4 === 3 ? patchToValues(FACTORY[(k + 1) % FACTORY.length]) : null;
      if (morph) values[pi('morph.amount')] = 0.5;
      const want = play(new Synth(SR, seeded(k + 1)), values, tables, morph);
      const engine = new WasmSynth(x, SR, k + 1);
      const got = play(engine, values, tables, morph);
      engine.free();
      let err = 0;
      for (let c = 0; c < 4; c++) for (let i = 0; i < want[c].length; i++) err = Math.max(err, Math.abs(want[c][i] - got[c][i]));
      if (!(err <= 1e-5)) bad.push(`${patch.name}: ${err.toExponential(2)}`);
    });
    expect(bad).toEqual([]);
  }, 120_000);

  it('takes controls, expression and stats through its interface', () => {
    const x = instantiate(module);
    const s = new WasmSynth(x, SR, 3);
    s.setAll(patchToValues(FACTORY[0]));
    builtins.forEach((t, i) => s.setTable(i, t));
    s.noteOn(60, 1);
    s.modWheel = 0.5;
    s.bend = 0.2;
    s.xy[0] = 0.3;
    s.expression('pressure', 0, 0.4);
    const L = new Float32Array(Q);
    const R = new Float32Array(Q);
    for (let i = 0; i < 20; i++) s.process(L, R, Q);
    expect(s.activeVoices).toBeGreaterThan(0);
    expect(s.modWheel).toBe(0.5);
    const mods = new Array<number>(8).fill(0);
    const slots = new Array<number>(16).fill(0);
    s.stats(mods, slots);
    expect(mods[0]).toBeGreaterThan(0); // the amp envelope
    s.setTempo(127.5);
    expect(s.param(pi('global.tempo'))).toBe(127.5);
    s.allNotesOff(true);
    s.process(L, R, Q);
    expect(s.activeVoices).toBe(0);
  });
});
