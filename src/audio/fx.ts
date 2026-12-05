// The effects rack, built from native Web Audio nodes (cheap on phones):
// distortion → chorus → phaser → delay → reverb → EQ → compressor → volume → limiter.
// A second input, `direct`, joins at the EQ: parts with less than full FX Send arrive there,
// skipping the creative effects but keeping the tone shaping, dynamics and safety limiter.

import { DIST_TYPES, syncBeats } from '../dsp/params';

type Values = (id: string) => number;

const MAX_DELAY = 24;

function eqPower(mix: number): [number, number] {
  return [Math.cos((mix * Math.PI) / 2), Math.sin((mix * Math.PI) / 2)];
}

/** A block with a dry path and a wet path, switched in or out of the chain. */
abstract class FxBlock {
  readonly input: GainNode;
  readonly output: GainNode;
  protected dry: GainNode;
  protected wet: GainNode;
  protected on = false;
  private connected = false;
  private disconnectTimer = 0;
  constructor(protected ctx: AudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.input.connect(this.dry).connect(this.output);
    this.wet.connect(this.output);
    this.wet.gain.value = 0;
  }
  /** First node of the wet path. */
  protected abstract get wetIn(): AudioNode;

  protected setEnabled(on: boolean, dry: number, wet: number): void {
    this.on = on;
    if (on) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = 0;
      if (!this.connected) {
        this.input.connect(this.wetIn);
        this.connected = true;
      }
    } else if (this.connected && !this.disconnectTimer) {
      // Disconnect the wet path once the crossfade below has finished, so its nodes cost
      // nothing while bypassed without cutting the sound mid-fade.
      this.disconnectTimer = window.setTimeout(() => {
        this.disconnectTimer = 0;
        if (!this.on && this.connected) {
          this.input.disconnect(this.wetIn);
          this.connected = false;
        }
      }, 200);
    }
    const t = this.ctx.currentTime;
    this.dry.gain.setTargetAtTime(on ? dry : 1, t, 0.02);
    this.wet.gain.setTargetAtTime(on ? wet : 0, t, 0.02);
  }
}

function shaperCurve(type: number, drive: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const c = new Float32Array(n);
  const g = 1 + drive * 30;
  const name = DIST_TYPES[type];
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const y = x * g;
    switch (name) {
      case 'Hard':
        c[i] = Math.max(-1, Math.min(1, y));
        break;
      case 'Fold':
        c[i] = Math.sin(y * 0.5 * Math.PI * 0.5);
        break;
      case 'Tube':
        c[i] = y >= 0 ? Math.tanh(y) : Math.tanh(y * 0.6) / 0.85;
        break;
      case 'Crush': {
        const steps = Math.max(2, Math.round(64 * Math.pow(1 - drive, 2)) + 2);
        c[i] = Math.round(Math.tanh(x * 1.5) * steps) / steps;
        break;
      }
      default:
        c[i] = Math.tanh(y);
    }
  }
  return c;
}

class Distortion extends FxBlock {
  private pre = this.ctx.createGain();
  private shaper = this.ctx.createWaveShaper();
  private tone = this.ctx.createBiquadFilter();
  private post = this.ctx.createGain();
  private key = '';
  constructor(ctx: AudioContext) {
    super(ctx);
    this.shaper.oversample = '4x';
    this.tone.type = 'lowpass';
    this.pre.connect(this.shaper).connect(this.tone).connect(this.post).connect(this.wet);
  }
  protected get wetIn() {
    return this.pre;
  }
  update(v: Values): void {
    const type = v('fx.dist.type');
    const drive = v('fx.dist.drive');
    const key = `${type}:${drive.toFixed(3)}`;
    if (key !== this.key) {
      this.key = key;
      this.shaper.curve = shaperCurve(type, drive);
    }
    this.post.gain.value = 1 / (1 + drive * 1.5);
    this.tone.frequency.setTargetAtTime(v('fx.dist.tone'), this.ctx.currentTime, 0.02);
    const [d, w] = eqPower(v('fx.dist.mix'));
    this.setEnabled(v('fx.dist.on') > 0.5, d, w);
  }
}

class Chorus extends FxBlock {
  private split = this.ctx.createChannelSplitter(2);
  private merge = this.ctx.createChannelMerger(2);
  private dl = this.ctx.createDelay(0.1);
  private dr = this.ctx.createDelay(0.1);
  private lfo = this.ctx.createOscillator();
  private depthL = this.ctx.createGain();
  private depthR = this.ctx.createGain();
  constructor(ctx: AudioContext) {
    super(ctx);
    this.split.connect(this.dl, 0).connect(this.merge, 0, 0);
    this.split.connect(this.dr, 1).connect(this.merge, 0, 1);
    this.merge.connect(this.wet);
    this.dl.delayTime.value = 0.014;
    this.dr.delayTime.value = 0.017;
    this.lfo.connect(this.depthL).connect(this.dl.delayTime);
    this.lfo.connect(this.depthR).connect(this.dr.delayTime);
    this.lfo.start();
  }
  protected get wetIn() {
    return this.split;
  }
  update(v: Values): void {
    const t = this.ctx.currentTime;
    this.lfo.frequency.setTargetAtTime(v('fx.chorus.rate'), t, 0.05);
    const depth = v('fx.chorus.depth') * 0.006;
    this.depthL.gain.setTargetAtTime(depth, t, 0.05);
    this.depthR.gain.setTargetAtTime(-depth, t, 0.05);
    const [d, w] = eqPower(v('fx.chorus.mix'));
    this.setEnabled(v('fx.chorus.on') > 0.5, d, w * 1.2);
  }
}

class Phaser extends FxBlock {
  private stages: BiquadFilterNode[] = [];
  private head = this.ctx.createGain();
  private fb = this.ctx.createGain();
  private fbDelay = this.ctx.createDelay(0.01);
  private lfo = this.ctx.createOscillator();
  private depth = this.ctx.createGain();
  constructor(ctx: AudioContext) {
    super(ctx);
    let node: AudioNode = this.head;
    for (let i = 0; i < 6; i++) {
      const ap = ctx.createBiquadFilter();
      ap.type = 'allpass';
      ap.frequency.value = 800;
      ap.Q.value = 0.6;
      node.connect(ap);
      node = ap;
      this.stages.push(ap);
    }
    this.lfo.connect(this.depth);
    for (const ap of this.stages) this.depth.connect(ap.frequency);
    node.connect(this.wet);
    // Feedback needs a delay in the loop (Web Audio forbids zero-delay cycles).
    node.connect(this.fb).connect(this.fbDelay).connect(this.head);
    this.fbDelay.delayTime.value = 0.0005;
    this.lfo.start();
  }
  protected get wetIn() {
    return this.head;
  }
  update(v: Values): void {
    const t = this.ctx.currentTime;
    this.lfo.frequency.setTargetAtTime(v('fx.phaser.rate'), t, 0.05);
    const depth = v('fx.phaser.depth');
    for (const ap of this.stages) ap.frequency.setTargetAtTime(300 + depth * 900, t, 0.05);
    this.depth.gain.setTargetAtTime(depth * 700, t, 0.05);
    this.fb.gain.setTargetAtTime(v('fx.phaser.feedback'), t, 0.05);
    const [d, w] = eqPower(v('fx.phaser.mix'));
    this.setEnabled(v('fx.phaser.on') > 0.5, d, w);
  }
}

class Delay extends FxBlock {
  private split = this.ctx.createChannelSplitter(2);
  private merge = this.ctx.createChannelMerger(2);
  private sum = this.ctx.createGain();
  // Long enough for the slowest synced setting: 4/1 at 40 bpm is 24 s.
  private dl = this.ctx.createDelay(MAX_DELAY);
  private dr = this.ctx.createDelay(MAX_DELAY);
  private fbl = this.ctx.createGain();
  private fbr = this.ctx.createGain();
  private tl = this.ctx.createBiquadFilter();
  private tr = this.ctx.createBiquadFilter();
  private pingpong: boolean | null = null;
  constructor(ctx: AudioContext) {
    super(ctx);
    for (const f of [this.tl, this.tr]) f.type = 'lowpass';
    this.dl.connect(this.tl).connect(this.fbl);
    this.dr.connect(this.tr).connect(this.fbr);
    this.dl.connect(this.merge, 0, 0);
    this.dr.connect(this.merge, 0, 1);
    this.merge.connect(this.wet);
    this.sum.channelCount = 1;
    this.sum.channelCountMode = 'explicit';
    this.sum.channelInterpretation = 'speakers';
  }
  protected get wetIn() {
    return this.split;
  }
  private wire(pingpong: boolean): void {
    if (this.pingpong === pingpong) return;
    if (this.pingpong !== null) {
      this.split.disconnect();
      this.sum.disconnect();
      this.fbl.disconnect();
      this.fbr.disconnect();
    }
    this.pingpong = pingpong;
    if (pingpong) {
      // Mono sum into the left line; the echoes then bounce L → R → L.
      this.split.connect(this.sum, 0);
      this.split.connect(this.sum, 1);
      this.sum.connect(this.dl);
      this.fbl.connect(this.dr);
      this.fbr.connect(this.dl);
    } else {
      this.split.connect(this.dl, 0);
      this.split.connect(this.dr, 1);
      this.fbl.connect(this.dl);
      this.fbr.connect(this.dr);
    }
  }
  update(v: Values, tempo: number): void {
    const t = this.ctx.currentTime;
    const beats = syncBeats(v('fx.delay.sync'));
    const time = Math.min(MAX_DELAY, beats > 0 ? (60 / tempo) * beats : v('fx.delay.time') / 1000);
    const pingpong = v('fx.delay.pingpong') > 0.5;
    this.wire(pingpong);
    // In ping-pong mode the right echo lands half a cycle later, so both lines use the same time.
    this.dl.delayTime.setTargetAtTime(time, t, 0.05);
    this.dr.delayTime.setTargetAtTime(time, t, 0.05);
    const fb = v('fx.delay.feedback');
    this.fbl.gain.setTargetAtTime(fb, t, 0.02);
    this.fbr.gain.setTargetAtTime(fb, t, 0.02);
    this.tl.frequency.setTargetAtTime(v('fx.delay.tone'), t, 0.02);
    this.tr.frequency.setTargetAtTime(v('fx.delay.tone'), t, 0.02);
    this.setEnabled(v('fx.delay.on') > 0.5, 1, v('fx.delay.mix'));
  }
}

class Reverb extends FxBlock {
  private pre = this.ctx.createDelay(0.5);
  private conv = this.ctx.createConvolver();
  private key = '';
  constructor(
    ctx: AudioContext,
    private requestIr: (seconds: number, damp: number) => Promise<{ left: Float32Array; right: Float32Array }>,
  ) {
    super(ctx);
    this.conv.normalize = false;
    this.pre.connect(this.conv).connect(this.wet);
  }
  protected get wetIn() {
    return this.pre;
  }
  update(v: Values): void {
    const on = v('fx.reverb.on') > 0.5;
    const size = v('fx.reverb.size');
    const damp = v('fx.reverb.damp');
    const key = `${size.toFixed(2)}:${damp.toFixed(2)}`;
    if (on && key !== this.key) {
      this.key = key;
      this.requestIr(size, damp).then(
        ({ left, right }) => {
          if (key !== this.key) return; // a newer request is on its way
          const buf = this.ctx.createBuffer(2, left.length, this.ctx.sampleRate);
          buf.copyToChannel(left as Float32Array<ArrayBuffer>, 0);
          buf.copyToChannel(right as Float32Array<ArrayBuffer>, 1);
          this.conv.buffer = buf;
        },
        (err: unknown) => {
          // Let the next update ask again.
          if (key === this.key) this.key = '';
          console.warn('Reverb impulse response failed', err);
        },
      );
    }
    this.pre.delayTime.setTargetAtTime(v('fx.reverb.predelay') / 1000, this.ctx.currentTime, 0.02);
    this.setEnabled(on, 1, v('fx.reverb.mix') * 1.5);
  }
}

class Eq extends FxBlock {
  private low = this.ctx.createBiquadFilter();
  private mid = this.ctx.createBiquadFilter();
  private high = this.ctx.createBiquadFilter();
  constructor(ctx: AudioContext) {
    super(ctx);
    this.low.type = 'lowshelf';
    this.low.frequency.value = 180;
    this.mid.type = 'peaking';
    this.mid.Q.value = 0.9;
    this.high.type = 'highshelf';
    this.high.frequency.value = 5000;
    this.low.connect(this.mid).connect(this.high).connect(this.wet);
  }
  protected get wetIn() {
    return this.low;
  }
  update(v: Values): void {
    const t = this.ctx.currentTime;
    this.low.gain.setTargetAtTime(v('fx.eq.low'), t, 0.02);
    this.mid.gain.setTargetAtTime(v('fx.eq.mid'), t, 0.02);
    this.mid.frequency.setTargetAtTime(v('fx.eq.midFreq'), t, 0.02);
    this.high.gain.setTargetAtTime(v('fx.eq.high'), t, 0.02);
    this.setEnabled(v('fx.eq.on') > 0.5, 0, 1);
  }
}

class Compressor extends FxBlock {
  private comp = this.ctx.createDynamicsCompressor();
  private makeup = this.ctx.createGain();
  constructor(ctx: AudioContext) {
    super(ctx);
    this.comp.knee.value = 8;
    this.comp.attack.value = 0.004;
    this.comp.release.value = 0.18;
    this.comp.connect(this.makeup).connect(this.wet);
  }
  protected get wetIn() {
    return this.comp;
  }
  update(v: Values): void {
    const a = v('fx.comp.amount');
    this.comp.threshold.value = -4 - a * 32;
    this.comp.ratio.value = 1.5 + a * 10;
    this.makeup.gain.value = 1 + a * 1.8;
    this.setEnabled(v('fx.comp.on') > 0.5, 0, 1);
  }
}

export class FxChain {
  readonly input: GainNode;
  /** Sound that skips distortion to reverb (the part of each part outside its FX Send). */
  readonly direct: GainNode;
  /** The final output (after the limiter): what plays, and what a recording takes. */
  readonly master: AudioNode;
  readonly analyser: AnalyserNode;
  private dist: Distortion;
  private chorus: Chorus;
  private phaser: Phaser;
  private delay: Delay;
  private reverb: Reverb;
  private eq: Eq;
  private comp: Compressor;
  private volume: GainNode;

  constructor(
    private ctx: AudioContext,
    requestIr: (seconds: number, damp: number) => Promise<{ left: Float32Array; right: Float32Array }>,
  ) {
    this.input = ctx.createGain();
    this.direct = ctx.createGain();
    this.dist = new Distortion(ctx);
    this.chorus = new Chorus(ctx);
    this.phaser = new Phaser(ctx);
    this.delay = new Delay(ctx);
    this.reverb = new Reverb(ctx, requestIr);
    this.eq = new Eq(ctx);
    this.comp = new Compressor(ctx);
    this.volume = ctx.createGain();
    // Safety limiter: keeps resonant or stacked patches from clipping the output.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.input.connect(this.dist.input);
    const blocks: FxBlock[] = [this.dist, this.chorus, this.phaser, this.delay, this.reverb, this.eq, this.comp];
    for (let i = 0; i < blocks.length - 1; i++) blocks[i].output.connect(blocks[i + 1].input);
    this.direct.connect(this.eq.input);
    this.comp.output.connect(this.volume).connect(limiter).connect(this.analyser);
    limiter.connect(ctx.destination);
    this.master = limiter;
  }

  /** Applies every effect parameter (cheap; only changed things do real work). */
  update(v: Values): void {
    const tempo = v('global.tempo');
    this.dist.update(v);
    this.chorus.update(v);
    this.phaser.update(v);
    this.delay.update(v, tempo);
    this.reverb.update(v);
    this.eq.update(v);
    this.comp.update(v);
    const vol = v('master.volume');
    this.volume.gain.setTargetAtTime(vol * vol * 1.4, this.ctx.currentTime, 0.02);
  }
}
