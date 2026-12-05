// Records the master output (after the limiter, exactly what you hear) into a WAV take. The tap
// only exists while recording, so it costs nothing the rest of the time.

/** Longest take, in seconds (10 minutes of 24-bit stereo at 48 kHz is about 170 MB). */
export const MAX_TAKE_SECONDS = 600;

export interface Take {
  wav: Blob;
  seconds: number;
}

type FromRecorder = { l: Float32Array; r: Float32Array } | { done: true };

export class Recorder {
  private node: AudioWorkletNode;
  private left: Float32Array[] = [];
  private right: Float32Array[] = [];
  private frames = 0;
  private finished: Promise<void>;
  /** Called once when the take reaches its maximum length; the caller should stop it. */
  onLimit: (() => void) | null = null;

  constructor(
    private ctx: BaseAudioContext,
    private source: AudioNode,
  ) {
    this.node = new AudioWorkletNode(ctx, 'donkey-recorder', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
    });
    let done = () => {};
    this.finished = new Promise((resolve) => (done = resolve));
    this.node.port.onmessage = (e: MessageEvent<FromRecorder>) => {
      const m = e.data;
      if ('done' in m) {
        done();
        return;
      }
      this.left.push(m.l);
      this.right.push(m.r);
      const limit = MAX_TAKE_SECONDS * this.ctx.sampleRate;
      const before = this.frames;
      this.frames += m.l.length;
      if (before < limit && this.frames >= limit) this.onLimit?.();
    };
    source.connect(this.node);
    // A node has to lead somewhere to be run; its output is silent.
    this.node.connect(ctx.destination);
  }

  /** Seconds recorded so far. */
  get seconds(): number {
    return this.frames / this.ctx.sampleRate;
  }

  /**
   * Ends the take and encodes it with `encode`: a long take is tens of millions of samples, so
   * the app hands them to its background worker rather than packing them on the page.
   */
  async stop(encode: (left: Float32Array[], right: Float32Array[], sampleRate: number) => Promise<ArrayBuffer>): Promise<Take> {
    this.node.port.postMessage('stop');
    await this.finished;
    this.source.disconnect(this.node);
    this.node.disconnect();
    const seconds = this.seconds;
    const { left, right } = this;
    this.left = [];
    this.right = [];
    const wav = new Blob([await encode(left, right, this.ctx.sampleRate)], { type: 'audio/wav' });
    return { wav, seconds };
  }
}
