// One synth voice: four wavetable oscillators with unison and warp, noise, two filters, four
// envelopes, four LFOs and the per-voice half of the modulation matrix.

import { Envelope, type EnvParams } from './envelope';
import { Filter } from './filter';
import { D, P } from './layout';
import { Lfo } from './lfo';
import {
  DESTS,
  ENV_COUNT,
  additiveIndex,
  tableSlot,
  FM_MAX_INDEX,
  FM_RATIOS,
  CLASSIC_INDEX,
  FILTER_COUNT,
  LFO_COUNT,
  MACRO_COUNT,
  MAX_UNISON,
  OSC_COUNT,
  OSC_TYPE,
  PARAMS,
  PART_COUNT,
  PITCH_MOD_RANGE,
  SOURCES,
  SHAPE,
  SRC,
  WARP,
  fromNorm,
  syncBeats,
  MOD_SLOTS,
  STEP_LANES,
} from './params';
import { FRAMES, FRAME_STRIDE, TABLE_SIZE, levelFor } from './wavetables';
import { Grains, grainGain, type GrainBlock } from './grains';

const INV_TWO_PI = 1 / (2 * Math.PI);
export const BLOCK = 32;
/** Amp envelope points per block. */
const AMP_STEPS = 4;
const NSRC = SOURCES.length;
const NDEST = DESTS.length;
const LFO_RATE_OCTAVES = Math.log2(50 / 0.01);
const CUTOFF_OCTAVES = Math.log2(20000 / 20);
const HALF_PI = Math.PI / 2;

/** What a voice needs from the synth that owns it. */
export interface VoiceHost {
  readonly sr: number;
  readonly params: Float32Array;
  /** Knob positions (0..1) of every parameter, kept in step with params. */
  readonly norm: Float32Array;
  readonly tables: Float32Array[];
  /** Each oscillator's recorded sound for the Sample type (null when it has none). */
  readonly samples: (Float32Array | null)[];
  readonly modWheel: number;
  readonly bend: number;
  readonly pressure: number;
  /** A mappable MIDI controller (0..1), the Aux source. */
  readonly aux: number;
  readonly xy: Float32Array;
  /** Output of each LFO's shared instance, used in Free mode (bipolar, before fade). */
  readonly freeLfo: Float32Array;
  /** Indices of mod slots with a source and a destination. */
  readonly slots: Int32Array;
  readonly slotCount: number;
  readonly scratch: VoiceScratch;
  /** The pitch each key plays, in semitones (src/dsp/tuning.ts): the key itself unless microtuned. */
  readonly tuning: Float32Array;
}

/** The pitch a key plays under the host's tuning. */
export function keyPitch(host: VoiceHost, note: number): number {
  return host.tuning[note < 0 ? 0 : note > 127 ? 127 : note | 0];
}

/** Where a note came from: played directly, the shared arp, or one part's own arp (`part0`..). */
export type NoteSource = 'direct' | 'arp' | `part${number}`;

/**
 * What each mod-matrix slot adds to its destination for a voice whose sources are `src` (the
 * voice's latest control block), into `out` (one per slot; all 0 for no voice). The same sum the
 * voice makes, so the interface can show where modulation has moved a knob.
 */
export function slotValues(p: ArrayLike<number>, src: ArrayLike<number> | null, out: number[]): void {
  for (let s = 0; s < MOD_SLOTS; s++) {
    const slot = P.mod[s];
    if (!src || !p[slot.src] || !p[slot.amt]) {
      out[s] = 0;
      continue;
    }
    const via = p[slot.via];
    out[s] = src[p[slot.src]] * p[slot.amt] * (via > 0 ? src[via] : 1);
  }
}

export class VoiceScratch {
  f1L = new Float32Array(BLOCK);
  f1R = new Float32Array(BLOCK);
  f2L = new Float32Array(BLOCK);
  f2R = new Float32Array(BLOCK);
  dL = new Float32Array(BLOCK);
  dR = new Float32Array(BLOCK);
  osc = Array.from({ length: OSC_COUNT }, () => new Float32Array(BLOCK));
  oscL = new Float32Array(BLOCK);
  oscR = new Float32Array(BLOCK);
  unL = new Float32Array(MAX_UNISON);
  unR = new Float32Array(MAX_UNISON);
  unInc = new Float64Array(MAX_UNISON);
  grain = new Float32Array(BLOCK);
}

/** Clears the first n samples (a plain loop beats TypedArray.fill at these sizes). */
function zero(buf: Float32Array, n: number): void {
  for (let i = 0; i < n; i++) buf[i] = 0;
}

const envParams: EnvParams = { delay: 0, attack: 0, hold: 0, decay: 0, sustain: 0, release: 0, curve: 0 };

export class Voice {
  note = -1;
  /** Current (gliding) pitch in semitones and where it is heading. */
  pitch = 60;
  target = 60;
  velocity = 0;
  gate = false;
  active = false;
  /** Monotonic start order, for voice stealing. */
  started = 0;
  private random = 0;
  private alternate = 1;
  private drift = 0;
  private ampPrev = 0;
  /** FX send at the end of the last block (-1: none yet, start at the current one). */
  private sendPrev = -1;
  private noiseLp = 0;
  /** Part Tone filter state for the noise source. */
  private noiseTone = 0;
  private lastOsc4 = new Float32Array(BLOCK);
  private ampEnv = new Float32Array(AMP_STEPS);
  readonly envs = Array.from({ length: ENV_COUNT }, () => new Envelope());
  readonly lfos: Lfo[];
  readonly filters = Array.from({ length: FILTER_COUNT }, () => new Filter());
  readonly phases = Array.from({ length: OSC_COUNT }, () => new Float64Array(MAX_UNISON));
  /** FM modulator phase and last output (for feedback), per oscillator and unison voice. */
  private readonly modPhases = Array.from({ length: OSC_COUNT }, () => new Float64Array(MAX_UNISON));
  private readonly modLast = Array.from({ length: OSC_COUNT }, () => new Float64Array(MAX_UNISON));
  /** Sample oscillators' grains, one set per oscillator. */
  private readonly grains = Array.from({ length: OSC_COUNT }, () => new Grains());
  private readonly grainBlock: GrainBlock = { position: 0, size: 0, density: 1, spray: 0, scan: 0, freq: 0 };
  readonly src = new Float32Array(NSRC);
  readonly mod = new Float32Array(NDEST);
  private rnd: () => number;

  constructor(rnd: () => number = Math.random) {
    this.rnd = rnd;
    this.lfos = Array.from({ length: LFO_COUNT }, () => new Lfo(rnd));
  }

  /** Parts this note sounds on (bit q = part q). Set when the note starts. */
  partMask = 1;
  /** The MIDI channel this note came from (0 when it didn't come from MIDI). */
  channel = 0;
  /** Per-note expression (MPE and polyphonic aftertouch): pitch offset in semitones, pressure and slide, 0..1. */
  exprBend = 0;
  exprPressure = 0;
  exprSlide = 0;
  /** The step sequencer's lane values this note carries (Step A, Step B): set when it starts. */
  readonly lane = new Float32Array(STEP_LANES);
  /** Which voice group it belongs to: -1 the poly pool, 0..3 a part's own mono lane, 4 the patch's mono voice. */
  group = -1;
  /** Per-oscillator state of the part Tone filter (a one-pole low-pass), left and right. */
  private toneL = new Float32Array(OSC_COUNT);
  private toneR = new Float32Array(OSC_COUNT);
  /** Where it came from: played directly, by the shared arp or by a part's own arp (for a mono voice, the source that started it last). */
  source: NoteSource = 'direct';
  /** The key it plays for: the note itself, or the key an arp note comes from (a step can transpose it). Per-note expression follows the key. */
  key = 0;

  /**
   * Starts a note. With retrigger false (legato) the envelopes carry on and only the pitch moves.
   * @param from pitch to glide from (in semitones, already tuned).
   */
  start(host: VoiceHost, note: number, velocity: number, from: number, retrigger: boolean, order: number, alternate: number, partMask = 1): void {
    const p = host.params;
    this.partMask = partMask;
    const wasActive = this.active;
    if (!wasActive) {
      // A fresh note starts the Tone filters from silence, as the other filters do.
      this.toneL.fill(0);
      this.toneR.fill(0);
      this.noiseTone = 0;
    }
    this.note = note;
    this.target = keyPitch(host, note);
    this.pitch = p[P.glide] > 0 ? from : this.target;
    this.velocity = velocity;
    this.gate = true;
    this.active = true;
    this.started = order;
    if (!retrigger && wasActive) return;
    this.random = this.rnd() * 2 - 1;
    this.alternate = alternate;
    this.drift = (this.rnd() * 2 - 1) * p[P.drift] * 0.12;
    for (const e of this.envs) e.trigger();
    for (let l = 0; l < LFO_COUNT; l++) this.lfos[l].reset(p[P.lfo[l].phase]);
    if (!wasActive) {
      this.ampPrev = 0;
      this.sendPrev = -1;
      for (const f of this.filters) f.reset();
    }
    for (let o = 0; o < OSC_COUNT; o++) {
      const mode = p[P.osc[o].retrig];
      const ph = this.phases[o];
      for (let u = 0; u < MAX_UNISON; u++) {
        if (mode === 1) ph[u] = u === 0 ? 0 : (u * 0.618034) % 1;
        else if (mode === 2) ph[u] = this.rnd();
        // With Phase on Free the modulator, like the carrier, carries on from where it was.
        if (mode !== 0) {
          this.modPhases[o][u] = 0;
          this.modLast[o][u] = 0;
        }
      }
      // A different spray for every note, the same on every run (the plugin matches it).
      this.grains[o].reset(Math.imul(order | 0, 0x9e3779b1) ^ Math.imul(note + 1, 0x85ebca6b) ^ (o + 1));
    }
  }

  /** Glides to a new note without retriggering (mono legato). */
  retarget(host: VoiceHost, note: number, velocity: number, partMask = this.partMask, channel = this.channel): void {
    this.partMask = partMask;
    this.channel = channel;
    this.note = note;
    this.target = keyPitch(host, note);
    this.velocity = velocity;
  }

  release(): void {
    this.gate = false;
    for (const e of this.envs) e.release();
  }

  kill(): void {
    this.gate = false;
    this.active = false;
    this.note = -1;
    for (const e of this.envs) e.reset();
    this.ampPrev = 0;
    // A new patch must not inherit the old one's modulation on its first block.
    this.mod.fill(0);
  }

  /**
   * The share of this voice that goes through the effects: its parts' FX Send. Parts with different
   * sends get voices of their own (see Synth), so this is one part's value except in a mono voice
   * shared by parts, where the sends are averaged by part level.
   */
  fxSend(p: Float32Array): number {
    let sum = 0;
    let weight = 0;
    for (let q = 0; q < PART_COUNT; q++) {
      if (!(this.partMask & (1 << q))) continue;
      const w = p[P.part[q].level] + 1e-3;
      sum += p[P.part[q].fx] * w;
      weight += w;
    }
    return weight > 0 ? sum / weight : 1;
  }

  /**
   * Renders n (≤ BLOCK) samples and adds them to outL/outR at offset. With dry buffers, the share
   * of the voice outside its FX Send goes to dryL/dryR (the path that skips the effects) instead.
   */
  render(host: VoiceHost, outL: Float32Array, outR: Float32Array, offset: number, n: number, dryL?: Float32Array, dryR?: Float32Array): void {
    const p = host.params;
    const norm = host.norm;
    const sr = host.sr;
    const dt = n / sr;
    const mod = this.mod;
    const src = this.src;
    const tempo = p[P.tempo];

    // Envelopes and LFOs use last block's modulation for their own speed and rate.
    for (let e = 0; e < ENV_COUNT; e++) {
      const ep = P.env[e];
      envParams.delay = p[ep.delay];
      envParams.attack = p[ep.attack];
      envParams.hold = p[ep.hold];
      envParams.decay = p[ep.decay];
      envParams.sustain = p[ep.sustain];
      envParams.release = p[ep.release];
      envParams.curve = p[ep.curve];
      const speed = mod[D.envSpeed[e]] === 0 ? 1 : Math.pow(2, mod[D.envSpeed[e]] * 4);
      const vs = p[ep.vel];
      const scale = 1 - vs + vs * this.velocity;
      let v: number;
      if (e === 0) {
        // The amp envelope is sampled several times per block so very short attacks and decays
        // still shape the sound instead of falling between two block boundaries.
        for (let k = 0; k < AMP_STEPS; k++) this.ampEnv[k] = this.envs[0].advance(dt / AMP_STEPS, envParams, speed) * scale;
        v = this.envs[0].value;
      } else {
        v = this.envs[e].advance(dt, envParams, speed);
      }
      src[SRC.env1 + e] = v * scale;
    }
    for (let l = 0; l < LFO_COUNT; l++) {
      const lp = P.lfo[l];
      const lfo = this.lfos[l];
      let v: number;
      if (p[lp.mode] === 1) {
        v = host.freeLfo[l];
        lfo.advance(dt, 0);
      } else {
        const beats = syncBeats(p[lp.sync]);
        let rate = beats > 0 ? tempo / 60 / beats : p[lp.rate];
        const m = mod[D.lfoRate[l]];
        if (m !== 0) rate *= Math.pow(2, m * LFO_RATE_OCTAVES);
        const once = p[lp.mode] === 2;
        v = lfo.value(p[lp.shape], p, lp, once);
        lfo.advance(dt, rate, once);
      }
      // Polarity first, then fade, so both polarities sit at 0 during the delay.
      if (p[lp.polarity] === 1) v = (v + 1) * 0.5;
      src[SRC.lfo1 + l] = v * lfo.fadeGain(p[lp.delay], p[lp.fade]);
    }
    src[SRC.velocity] = this.velocity;
    src[SRC.key] = Math.max(-1, Math.min(1, (this.pitch - 60) / 60));
    src[SRC.modWheel] = host.modWheel;
    src[SRC.bend] = host.bend;
    src[SRC.pressure] = Math.max(host.pressure, this.exprPressure);
    src[SRC.slide] = this.exprSlide;
    src[SRC.aux] = host.aux;
    src[SRC.stepA] = this.lane[0];
    src[SRC.stepB] = this.lane[1];
    src[SRC.x1] = host.xy[0];
    src[SRC.y1] = host.xy[1];
    src[SRC.x2] = host.xy[2];
    src[SRC.y2] = host.xy[3];
    src[SRC.random] = this.random;
    src[SRC.alternate] = this.alternate;
    src[SRC.gate] = this.gate ? 1 : 0;
    src[SRC.constant] = 1;
    for (let m = 0; m < MACRO_COUNT; m++) src[SRC.macro1 + m] = p[P.macro[m]];

    mod.fill(0);
    for (let s = 0; s < host.slotCount; s++) {
      const slot = P.mod[host.slots[s]];
      const via = p[slot.via];
      mod[p[slot.dst]] += src[p[slot.src]] * p[slot.amt] * (via > 0 ? src[via] : 1);
    }

    // Glide
    const glide = p[P.glide];
    if (glide > 0 && this.pitch !== this.target) {
      const k = 1 - Math.exp(-dt / (glide * 0.35));
      this.pitch += (this.target - this.pitch) * k;
      if (Math.abs(this.target - this.pitch) < 0.001) this.pitch = this.target;
    } else {
      this.pitch = this.target;
    }

    const sc = host.scratch;
    zero(sc.f1L, n);
    zero(sc.f1R, n);
    zero(sc.f2L, n);
    zero(sc.f2R, n);
    zero(sc.dL, n);
    zero(sc.dR, n);

    const basePitch =
      this.pitch + p[P.transpose] + p[P.tune] / 100 + this.drift + host.bend * p[P.bend] + this.exprBend + mod[D.pitch] * PITCH_MOD_RANGE;

    for (let o = 0; o < OSC_COUNT; o++) {
      const op = P.osc[o];
      const part = p[op.part];
      if (p[op.on] < 0.5 || !(this.partMask & (1 << part)) || p[P.part[part].mute] > 0.5) {
        zero(sc.osc[o], BLOCK);
        continue;
      }
      // A part's level and pan follow its oscillators; a part envelope (other than the amp's own) shapes them.
      const pp = P.part[part];
      const partEnv = p[pp.env];
      const partGain = p[pp.level] * (partEnv > 0 ? src[SRC.env1 + partEnv] : 1);
      const dm = D.osc[o];
      const semis = basePitch + p[op.octave] * 12 + p[op.semi] + p[op.fine] / 100 + mod[dm.pitch] * PITCH_MOD_RANGE;
      const freq = 440 * Math.pow(2, (semis - 69) / 12);
      const inc = freq / sr;
      const type = p[op.type];
      const basic = type === OSC_TYPE.basic;
      const fm = type === OSC_TYPE.fm;
      const additive = type === OSC_TYPE.additive;
      const sample = type === OSC_TYPE.sample;
      const shape = p[op.shape];
      // Basic: sine / triangle / saw are frames of one shared table; a square is two saws apart.
      const pulse = basic && shape === SHAPE.square;
      const table = host.tables[basic || fm ? CLASSIC_INDEX : additive ? additiveIndex(o) : tableSlot(p[op.table], o)];
      let pos = norm[op.pos] + mod[dm.pos];
      pos = pos < 0 ? 0 : pos > 1 ? 1 : pos;
      const fpos = basic || fm ? 0 : pos * (FRAMES - 1);
      const fi = fm ? 0 : basic ? Math.min(shape, SHAPE.saw) : Math.min(FRAMES - 2, Math.floor(fpos));
      // Measured from the frame actually used: at Position 1 the frame is clamped to the second-last one,
      // so the fraction must be 1 (the last frame), not 0.
      const ffrac = basic || fm ? 0 : fpos - fi;
      let pwn = norm[op.pw] + mod[dm.pw];
      pwn = pwn < 0 ? 0 : pwn > 1 ? 1 : pwn;
      const duty = 0.05 + 0.9 * pwn;
      const pulseGain = 1 / (2 * Math.max(duty, 1 - duty));
      let warp = p[op.warp] + mod[dm.warp];
      warp = warp < 0 ? 0 : warp > 1 ? 1 : warp;
      const warpMode = p[op.warpMode];
      let gain = norm[op.level] + mod[dm.level];
      gain = (gain < 0 ? 0 : gain > 1 ? 1 : gain) * partGain;
      let pan = p[op.pan] + mod[dm.pan] * 2 + p[pp.pan];
      pan = pan < -1 ? -1 : pan > 1 ? 1 : pan;
      // A Sample oscillator has no unison: its grains already make a cloud.
      const uni = sample ? 1 : p[op.unison];
      let detune = norm[op.detune] + mod[dm.detune];
      detune = detune < 0 ? 0 : detune > 1 ? 1 : detune;
      const spread = p[op.spread];
      const ug = gain / Math.sqrt(uni);
      let maxInc = 0;
      for (let u = 0; u < uni; u++) {
        const x = uni > 1 ? (u / (uni - 1)) * 2 - 1 : 0;
        const ui = Math.min(inc * Math.pow(2, (x * detune * 50) / 1200), 0.49);
        sc.unInc[u] = ui;
        if (ui > maxInc) maxInc = ui;
        let up = pan + x * spread;
        up = up < -1 ? -1 : up > 1 ? 1 : up;
        sc.unL[u] = Math.cos((up + 1) * HALF_PI * 0.5) * ug;
        sc.unR[u] = Math.sin((up + 1) * HALF_PI * 0.5) * ug;
      }

      // One mip level for the whole unison stack, chosen for its highest-pitched member.
      const level = levelFor(maxInc);
      const b0 = (level * FRAMES + fi) * FRAME_STRIDE;
      const b1 = basic || fm ? b0 : b0 + FRAME_STRIDE;
      const ph = this.phases[o];
      const mono = sc.osc[o];
      // Osc 1 takes FM / ring from osc 4's previous block (a fixed phase offset for periodic signals).
      const prev = o > 0 ? sc.osc[o - 1] : this.lastOsc4;
      const route = p[op.route];
      const outAL = route === 1 ? sc.f2L : route === 3 ? sc.dL : sc.f1L;
      const outAR = route === 1 ? sc.f2R : route === 3 ? sc.dR : sc.f1R;
      const both = route === 2;
      const syncRatio = 1 + warp * 7;
      const bendK = 1 + warp * 15;
      const squeeze = 1 / (1 - warp * 0.95);
      const qSteps = Math.pow(2, Math.round(10 - warp * 9));
      const fmDepth = warp * 2;
      // FM replaces the warped phase, so ring modulation (which reads osc 4) doesn't apply to it.
      const ring = warpMode === WARP.ring && !fm ? warp : 0;
      const plain = warpMode === WARP.off || warpMode === WARP.ring;
      const oL = sc.oscL;
      const oR = sc.oscR;
      zero(oL, n);
      zero(oR, n);
      zero(mono, n);
      const inv = 1 / uni;
      const fmRatio = FM_RATIOS[p[op.fmRatio]] ?? 1;
      let fmn = norm[op.fmIndex] + mod[dm.fmIndex];
      fmn = fmn < 0 ? 0 : fmn > 1 ? 1 : fmn;
      const fmWanted = fmn * fmn * FM_MAX_INDEX;
      const fmFeedbackWanted = p[op.fmFeedback] * Math.PI;
      const mph = this.modPhases[o];
      const mlast = this.modLast[o];
      const sdata = sample ? host.samples[o] : null;
      if (sdata) {
        const gb = this.grainBlock;
        gb.position = pos;
        gb.size = p[op.grain];
        gb.density = p[op.density];
        gb.spray = p[op.spray];
        gb.scan = p[op.scan];
        gb.freq = freq;
        const buf = sc.grain;
        zero(buf, n);
        this.grains[o].render(buf, n, sdata, sr, gb);
        const gg = grainGain(gb.density);
        const gl = sc.unL[0];
        const gr = sc.unR[0];
        for (let i = 0; i < n; i++) {
          // Warp (Ring included) is hidden for a Sample oscillator, so it never applies here.
          const v = buf[i] * gg;
          mono[i] += v;
          oL[i] += v * gl;
          oR[i] += v * gr;
        }
      }
      for (let u = 0; u < (sample ? 0 : uni); u++) {
        let phase = ph[u];
        const uinc = sc.unInc[u];
        const gl = sc.unL[u];
        const gr = sc.unR[u];
        // Sidebands stop short of Nyquist: the carrier plus (index + 1) modulator steps must stay under
        // 0.45 of the sample rate, so the index fades out as the note climbs and high notes turn into a
        // clean sine instead of aliasing.
        const fmIdx = fm ? Math.min(fmWanted, Math.max(0, (0.45 / uinc - 1) / fmRatio - 1)) * INV_TWO_PI : 0;
        const fmInc = uinc * fmRatio;
        // Feedback makes a bright, saw-like modulator: ease it off as harmonics near Nyquist.
        const fmFeedback = fmFeedbackWanted * Math.max(0, Math.min(1, (0.45 / uinc - 2) / 16));
        let mphase = mph[u];
        let mprev = mlast[u];
        for (let i = 0; i < n; i++) {
          let q = phase;
          if (!plain) {
            switch (warpMode) {
              case WARP.bend:
                q = phase / (phase + bendK * (1 - phase));
                break;
              case WARP.squeeze:
                q = phase * squeeze;
                if (q > 0.99999) q = 0.99999;
                break;
              case WARP.sync:
                q = phase * syncRatio;
                q -= Math.floor(q);
                if (q >= 1) q = 0;
                break;
              case WARP.quantize:
                q = Math.floor(phase * qSteps) / qSteps;
                break;
              case WARP.fm:
                q = phase + fmDepth * prev[i];
                q -= Math.floor(q);
                // Rounding can turn a tiny negative phase into exactly 1: same point as 0.
                if (q >= 1) q = 0;
                break;
            }
          }
          if (fm) {
            // Modulator (with optional feedback) bends the carrier's phase; both are plain sines.
            let mp = mphase + fmFeedback * mprev * INV_TWO_PI;
            mp -= Math.floor(mp);
            const mx = mp * TABLE_SIZE;
            const mj = mx | 0;
            const m0 = table[b0 + mj];
            mprev = m0 + (table[b0 + mj + 1] - m0) * (mx - mj);
            q = phase + fmIdx * mprev;
            q -= Math.floor(q);
            if (q >= 1) q = 0;
            mphase += fmInc;
            if (mphase >= 1) mphase -= Math.floor(mphase);
          }
          const xi = q * TABLE_SIZE;
          const j = xi | 0;
          const t = xi - j;
          const a0 = table[b0 + j];
          const a1 = table[b1 + j];
          const s0 = a0 + (table[b0 + j + 1] - a0) * t;
          let v = s0 + (a1 + (table[b1 + j + 1] - a1) * t - s0) * ffrac;
          if (pulse) {
            let q2 = q + duty;
            if (q2 >= 1) q2 -= 1;
            const x2 = q2 * TABLE_SIZE;
            const j2 = x2 | 0;
            const c0 = table[b0 + j2];
            v = (s0 - (c0 + (table[b0 + j2 + 1] - c0) * (x2 - j2))) * pulseGain;
          }
          if (ring !== 0) v += (v * prev[i] - v) * ring;
          mono[i] += v * inv;
          oL[i] += v * gl;
          oR[i] += v * gr;
          phase += uinc;
          if (phase >= 1) phase -= 1;
        }
        ph[u] = phase;
        mph[u] = mphase;
        mlast[u] = mprev;
      }
      // Part Tone: below centre darkens the part (low-pass), above thins it (high-pass).
      const tone = p[pp.tone];
      if (tone !== 0) {
        const hp = tone > 0;
        const fc = hp ? 20 * Math.pow(10, tone * 2.3) : 20000 * Math.pow(10, tone * 2.2);
        const k = 1 - Math.exp((-2 * Math.PI * fc) / sr);
        let zl = this.toneL[o];
        let zr = this.toneR[o];
        for (let i = 0; i < n; i++) {
          zl += (oL[i] - zl) * k;
          zr += (oR[i] - zr) * k;
          oL[i] = hp ? oL[i] - zl : zl;
          oR[i] = hp ? oR[i] - zr : zr;
        }
        this.toneL[o] = zl;
        this.toneR[o] = zr;
      } else {
        this.toneL[o] = 0;
        this.toneR[o] = 0;
      }
      for (let i = 0; i < n; i++) {
        outAL[i] += oL[i];
        outAR[i] += oR[i];
      }
      if (both) {
        for (let i = 0; i < n; i++) {
          sc.f2L[i] += oL[i];
          sc.f2R[i] += oR[i];
        }
      }
    }

    const o4 = sc.osc[OSC_COUNT - 1];
    for (let i = 0; i < BLOCK; i++) this.lastOsc4[i] = i < n ? o4[i] : 0;

    // Noise (mono, placed by its part's pan)
    let noise = norm[P.noiseLevel] + mod[D.noise];
    noise = noise < 0 ? 0 : noise > 1 ? 1 : noise;
    const noisePart = p[P.noisePart];
    if ((this.partMask & (1 << noisePart)) && p[P.part[noisePart].mute] < 0.5) {
      const np = P.part[noisePart];
      noise *= p[np.level] * (p[np.env] > 0 ? src[SRC.env1 + p[np.env]] : 1);
    } else {
      noise = 0;
    }
    if (noise > 0) {
      const route = p[P.noiseRoute];
      const nl = route === 1 ? sc.f2L : route === 3 ? sc.dL : sc.f1L;
      const nr = route === 1 ? sc.f2R : route === 3 ? sc.dR : sc.f1R;
      const nPan = Math.max(-1, Math.min(1, p[P.part[noisePart].pan]));
      const gl = Math.min(1, 1 - nPan);
      const gr = Math.min(1, 1 + nPan);
      const color = p[P.noiseColor];
      const a = 1 - color * 0.97;
      const g = noise * 0.5 * (1 + color * 2);
      let lp = this.noiseLp;
      // The noise follows its part's Tone like the oscillators do.
      const nTone = p[P.part[noisePart].tone];
      const nHp = nTone > 0;
      const nFc = nHp ? 20 * Math.pow(10, nTone * 2.3) : 20000 * Math.pow(10, nTone * 2.2);
      const nk = nTone !== 0 ? 1 - Math.exp((-2 * Math.PI * nFc) / sr) : 0;
      let tz = nTone !== 0 ? this.noiseTone : 0;
      for (let i = 0; i < n; i++) {
        lp += (this.rnd() * 2 - 1 - lp) * a;
        let v = lp * g;
        if (nTone !== 0) {
          tz += (v - tz) * nk;
          v = nHp ? v - tz : tz;
        }
        nl[i] += v * gl;
        nr[i] += v * gr;
        if (route === 2) {
          sc.f2L[i] += v * gl;
          sc.f2R[i] += v * gr;
        }
      }
      this.noiseLp = lp;
      this.noiseTone = tz;
    }

    // Filters
    const env2 = src[SRC.env1 + 1];
    const keyOct = (this.pitch - 60) / 12;
    for (let f = 0; f < FILTER_COUNT; f++) {
      const fp = P.filter[f];
      const type = p[fp.type];
      const flt = this.filters[f];
      if (type === 0) {
        flt.type = 0;
        continue;
      }
      const dm = D.filter[f];
      const cn = norm[fp.cutoff] + mod[dm.cutoff] + env2 * p[fp.env] + (keyOct * p[fp.key]) / CUTOFF_OCTAVES;
      const cutoff = fromNorm(PARAMS[fp.cutoff], cn);
      let res = p[fp.res] + mod[dm.res];
      res = res < 0 ? 0 : res > 1 ? 1 : res;
      let drive = p[fp.drive] + mod[dm.drive];
      drive = drive < 0 ? 0 : drive > 1 ? 1 : drive;
      flt.set(type, cutoff, cn, res, drive, sr);
    }
    this.filters[0].process(sc.f1L, sc.f1R, n);
    const parallel = p[P.routing] === 1;
    if (!parallel) {
      for (let i = 0; i < n; i++) {
        sc.f2L[i] += sc.f1L[i];
        sc.f2R[i] += sc.f1R[i];
      }
    }
    this.filters[1].process(sc.f2L, sc.f2R, n);

    // Amp
    const ve = p[P.ampVel];
    let level = norm[P.ampLevel] + mod[D.ampLevel];
    level = level < 0 ? 0 : level > 1 ? 1 : level;
    const ampGain = level * level * (1 - ve + ve * this.velocity);
    const ampEnd = this.ampEnv[AMP_STEPS - 1] * ampGain;
    let pan = p[P.ampPan] + mod[D.ampPan] * 2;
    pan = pan < -1 ? -1 : pan > 1 ? 1 : pan;
    const pl = Math.min(1, 1 - pan);
    const pr = Math.min(1, 1 + pan);
    const s1 = this.fxSend(p);
    const s0 = this.sendPrev < 0 ? s1 : this.sendPrev;
    this.sendPrev = s1;
    // Everything goes through the effects unless a part sends less (or there is nowhere else to go).
    const split = dryL !== undefined && dryR !== undefined && (s0 < 1 || s1 < 1);
    // Piecewise-linear between the amp envelope's sub-block points.
    const seg = n / AMP_STEPS;
    let a0 = this.ampPrev;
    let k = 0;
    let a1 = this.ampEnv[0] * ampGain;
    let segEnd = seg;
    for (let i = 0; i < n; i++) {
      // Every segment the sample is past (one at most in a 32-frame block; all of them in a one-frame tail).
      while (i + 1 > segEnd && k < AMP_STEPS - 1) {
        a0 = a1;
        k++;
        a1 = this.ampEnv[k] * ampGain;
        segEnd += seg;
      }
      const a = a1 + (a0 - a1) * ((segEnd - (i + 1)) / seg);
      const l = parallel ? sc.f1L[i] + sc.f2L[i] : sc.f2L[i];
      const r = parallel ? sc.f1R[i] + sc.f2R[i] : sc.f2R[i];
      const yl = (l + sc.dL[i]) * a * pl;
      const yr = (r + sc.dR[i]) * a * pr;
      if (split) {
        // The send glides across the block so moving it doesn't click.
        const s = s0 + (s1 - s0) * ((i + 1) / n);
        outL[offset + i] += yl * s;
        outR[offset + i] += yr * s;
        dryL![offset + i] += yl * (1 - s);
        dryR![offset + i] += yr * (1 - s);
      } else {
        outL[offset + i] += yl;
        outR[offset + i] += yr;
      }
    }
    this.ampPrev = ampEnd;

    if (!this.envs[0].active) {
      this.active = false;
      this.note = -1;
      this.gate = false;
    } else if (!Number.isFinite(this.ampPrev) || !this.filters[0].healthy() || !this.filters[1].healthy()) {
      // A filter blew up (extreme settings): clear it rather than output NaNs forever.
      for (const flt of this.filters) flt.reset();
      this.ampPrev = 0;
    }
  }
}
