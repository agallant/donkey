// Bounce: renders what the arpeggiator or step sequencer plays, effects included, into a WAV that
// loops seamlessly. The synth plays the pattern from the top of a clock (so steps fall exactly on
// the beat), the keys are let go at the end, and the release and effect tails that run past the
// end are laid back over the start, as they'd sound with the loop going round.

import { decodeSample, isSample } from '../dsp/grains';
import { CLASSIC_INDEX, CUSTOM_TABLE, OSC_COUNT, OSC_TYPE, additiveIndex, morphBlend, pi, syncBeats, userIndex } from '../dsp/params';
import { Synth } from '../dsp/synth';
import { engineBytes } from './engine-bytes';
import { offlineSynth } from './wasm';
import { additiveSpec } from '../dsp/wavetables';
import type { Compute } from './engine';
import { FxChain } from './fx';
import { encodeWav } from './wav';

/** Tails longer than this past the loop's end are cut (a long reverb decays well before). */
export const MAX_TAIL_SECONDS = 8;
const BLOCK = 128;
/** Silence before the sound reaches the effects (see applyEffects). */
const PREROLL_SECONDS = 0.5;

/** Gives a synth every table and sound the patch needs (what the live engine sends its worklet). */
export async function loadSynth(synth: Pick<Synth, 'setAll' | 'setTable' | 'setSample'>, values: ArrayLike<number>, userTables: readonly string[], compute: Compute): Promise<void> {
  synth.setAll(values);
  const jobs: Promise<void>[] = [compute.table(CLASSIC_INDEX).then((d) => synth.setTable(CLASSIC_INDEX, d))];
  for (let o = 0; o < OSC_COUNT; o++) {
    const k = `osc${o + 1}`;
    const type = values[pi(`${k}.type`)];
    const raw = userTables[o] ?? '';
    if (type === OSC_TYPE.additive) jobs.push(compute.additive(additiveSpec(values, o)).then((d) => synth.setTable(additiveIndex(o), d)));
    else if (type === OSC_TYPE.sample) synth.setSample(o, isSample(raw) ? decodeSample(raw) : null);
    else if (type === OSC_TYPE.table && values[pi(`${k}.table`)] === CUSTOM_TABLE) {
      if (raw && !isSample(raw)) jobs.push(compute.user(raw).then((d) => synth.setTable(userIndex(o), d)));
    } else if (type === OSC_TYPE.table) {
      const t = values[pi(`${k}.table`)];
      jobs.push(compute.table(t).then((d) => synth.setTable(t, d)));
    }
  }
  await Promise.all(jobs);
}

/** How long a bounce is: the loop itself and the tail rendered after it, in frames. */
export function bounceLength(values: ArrayLike<number>, bars: number, sampleRate: number): { loop: number; tail: number } {
  const tempo = values[pi('global.tempo')];
  const loop = Math.round(((bars * 4 * 60) / tempo) * sampleRate);
  // Long enough for the longest release, then the delay's feedback and the reverb, to fade.
  let release = 0;
  for (let e = 1; e <= 4; e++) release = Math.max(release, values[pi(`env${e}.release`)]);
  const reverb = values[pi('fx.reverb.on')] > 0.5 ? values[pi('fx.reverb.size')] + values[pi('fx.reverb.predelay')] / 1000 : 0;
  // The delay time as the effects rack sets it, and enough repeats for its feedback to fall 60 dB.
  let delay = 0;
  if (values[pi('fx.delay.on')] > 0.5) {
    const beats = syncBeats(values[pi('fx.delay.sync')]);
    const time = beats > 0 ? (60 / tempo) * beats : values[pi('fx.delay.time')] / 1000;
    const fb = values[pi('fx.delay.feedback')];
    const repeats = fb > 0.001 ? Math.max(1, Math.log(0.001) / Math.log(fb)) : 1;
    delay = time * (1 + repeats);
  }
  // In series: the delay echoes the release, and the reverb (after the delay in the rack) carries on from both.
  const tail = Math.min(MAX_TAIL_SECONDS, 0.25 + release + delay + reverb);
  return { loop, tail: Math.round(tail * sampleRate) };
}

export interface SynthRender {
  /** What goes into the effects, and the share of each part outside its FX Send. */
  left: Float32Array;
  right: Float32Array;
  dryLeft: Float32Array;
  dryRight: Float32Array;
}

/**
 * Plays `keys` on a loaded synth from the top of a clock for `loop` frames, lets them go, and
 * renders `tail` frames more. Yields how far through it is (0..1), so the page can draw between slices.
 */
export function* renderSynthSteps(synth: Pick<Synth, 'allNotesOff' | 'setTransport' | 'noteOn' | 'noteOff' | 'process'>, keys: readonly number[], loop: number, tail: number, velocity = 0.8): Generator<number, SynthRender, void> {
  const total = loop + tail;
  const out: SynthRender = { left: new Float32Array(total), right: new Float32Array(total), dryLeft: new Float32Array(total), dryRight: new Float32Array(total) };
  synth.allNotesOff(true);
  synth.setTransport(0);
  for (const k of keys) synth.noteOn(k, velocity);
  for (let at = 0; at < total; at += BLOCK) {
    if (at <= loop && at + BLOCK > loop) {
      // Render up to the loop's end exactly, then let go.
      const head = loop - at;
      if (head > 0) synth.process(out.left.subarray(at, loop), out.right.subarray(at, loop), head, out.dryLeft.subarray(at, loop), out.dryRight.subarray(at, loop));
      // Let go of every arp too, latched ones included, so no new notes start in the tail; voices
      // still sounding fade with their releases.
      synth.allNotesOff(false);
      const n = Math.min(BLOCK - head, total - loop);
      if (n > 0) synth.process(out.left.subarray(loop, loop + n), out.right.subarray(loop, loop + n), n, out.dryLeft.subarray(loop, loop + n), out.dryRight.subarray(loop, loop + n));
    } else {
      const n = Math.min(BLOCK, total - at);
      synth.process(out.left.subarray(at, at + n), out.right.subarray(at, at + n), n, out.dryLeft.subarray(at, at + n), out.dryRight.subarray(at, at + n));
    }
    if ((at / BLOCK) % 64 === 0) yield at / total;
  }
  synth.setTransport(null);
  return out;
}

/** Lays what runs past the loop's end back over its start, and returns just the loop. */
export function wrapLoop(ch: Float32Array, loop: number): Float32Array {
  const out = ch.slice(0, loop);
  for (let i = loop, j = 0; i < ch.length; i++, j++) out[j % loop] += ch[i];
  return out;
}

/** Runs a synth render through the effects rack, as the app plays it, offline. */
export async function applyEffects(r: SynthRender, values: ArrayLike<number>, sampleRate: number, compute: Compute): Promise<[Float32Array, Float32Array]> {
  const frames = r.left.length;
  // The effects glide to their settings from wherever they start: a moment of silence first lets
  // them get there before the sound does.
  const pre = Math.round(PREROLL_SECONDS * sampleRate);
  const ctx = new OfflineAudioContext(2, pre + frames, sampleRate);
  // The reverb's impulse response is made first, so it's in place before rendering starts.
  const ir = values[pi('fx.reverb.on')] > 0.5 ? await compute.ir(values[pi('fx.reverb.size')], values[pi('fx.reverb.damp')], sampleRate) : null;
  const fx = new FxChain(ctx as unknown as AudioContext, () => (ir ? Promise.resolve(ir) : new Promise(() => undefined)));
  const source = (a: Float32Array, b: Float32Array) => {
    const buf = ctx.createBuffer(2, frames, sampleRate);
    buf.copyToChannel(a as Float32Array<ArrayBuffer>, 0);
    buf.copyToChannel(b as Float32Array<ArrayBuffer>, 1);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.start(pre / sampleRate);
    return node;
  };
  source(r.left, r.right).connect(fx.input);
  source(r.dryLeft, r.dryRight).connect(fx.direct);
  fx.update((id) => values[pi(id)]);
  // Let the impulse response's promise settle into the convolver.
  await new Promise((done) => setTimeout(done, 0));
  const out = await ctx.startRendering();
  return [out.getChannelData(0).slice(pre), out.getChannelData(1).slice(pre)];
}

/**
 * The whole bounce, as a WAV file: `bars` of 4/4 at the patch's tempo with `keys` held. `progress`
 * hears how far it is (0..1); `cancelled` is asked between slices.
 */
export async function bounce(
  values: Float32Array,
  userTables: readonly string[],
  tuning: ArrayLike<number> | null,
  keys: readonly number[],
  bars: number,
  compute: Compute,
  progress: (f: number) => void = () => undefined,
  cancelled: () => boolean = () => false,
  sampleRate = 48000,
  morph: ArrayLike<number> | null = null,
): Promise<ArrayBuffer | null> {
  // The engine the app plays: the Rust one, or the TypeScript one where that can't load.
  const synth = await offlineSynth(engineBytes(), sampleRate, () => new Synth(sampleRate));
  await loadSynth(synth, values, userTables, compute);
  if (tuning) synth.setTuning(tuning);
  // What plays: with a morph target, the blend as far in as the synth has it (the Morph knob and
  // whatever Morph By follows), so the effects, the tail and the additive tables are the blend's.
  let played: ArrayLike<number> = values;
  if (morph) {
    synth.setMorph(morph);
    played = morphBlend(values, morph, synth.morph);
    // What its oscillators play from halfway: built-in wavetables, and this sound's own
    // recordings and custom tables (a target plays those, as it does live).
    const jobs: Promise<void>[] = [];
    for (let o = 0; o < OSC_COUNT; o++) {
      const k = `osc${o + 1}`;
      const type = morph[pi(`${k}.type`)];
      const t = morph[pi(`${k}.table`)];
      const raw = userTables[o] ?? '';
      if (type === OSC_TYPE.sample && isSample(raw)) synth.setSample(o, decodeSample(raw));
      else if (type === OSC_TYPE.table && t === CUSTOM_TABLE) {
        if (raw && !isSample(raw)) jobs.push(compute.user(raw).then((d) => synth.setTable(userIndex(o), d)));
      } else if (type === OSC_TYPE.table) jobs.push(compute.table(t).then((d) => synth.setTable(t, d)));
      // An oscillator additive in the blend plays the blended spectrum.
      if (played[pi(`${k}.type`)] === OSC_TYPE.additive) jobs.push(compute.additive(additiveSpec(played, o)).then((d) => synth.setTable(additiveIndex(o), d)));
    }
    await Promise.all(jobs);
  }
  const { loop, tail } = bounceLength(played, bars, sampleRate);
  const run = renderSynthSteps(synth, keys, loop, tail);
  let slice = performance.now();
  let r = run.next();
  while (!r.done) {
    if (performance.now() - slice > 12) {
      progress(r.value * 0.9);
      await new Promise((done) => setTimeout(done, 0));
      if (cancelled()) return null;
      slice = performance.now();
    }
    r = run.next();
  }
  const [l, rt] = await applyEffects(r.value, played, sampleRate, compute);
  if (cancelled()) return null;
  progress(1);
  return encodeWav([wrapLoop(l, loop)], [wrapLoop(rt, loop)], sampleRate);
}
