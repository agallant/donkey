// The "sound for an oscillator" sheet: load an audio file or record a few seconds from the
// microphone, and the oscillator gets either a custom table made from it (resynth.ts), which
// Position sweeps through from start to end, or the recording itself for the Sample type
// (grains.ts), which plays it as grains.

import type { Compute, SoundEngine } from '../audio/engine';
import { Recorder } from '../audio/recorder';
import { MAX_SAMPLE_SECONDS, encodeSample, prepareSample } from '../dsp/grains';
import { h } from './dom';
import type { Store } from './store';

/** How long a microphone recording runs, in seconds (tap again to stop sooner). */
const MIC_SECONDS = 4;

/**
 * How much of a file is read, in seconds. The analysis uses at most 8 s after any quiet start, so
 * this leaves room for a long fade-in while keeping the downmix below short on the main thread.
 */
const FILE_SECONDS = 30;

/** Mixes the start of a decoded file down to one channel. */
function mono(buf: AudioBuffer): Float32Array {
  const n = Math.min(buf.length, Math.round(FILE_SECONDS * buf.sampleRate));
  const out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return out;
}

/** What the sheet makes from a sound: a wavetable, or a recording for the Sample type. */
export type SoundKind = 'table' | 'sample';

const TEXT: Record<SoundKind, { title: string; intro: string; keep: string; prompt: string; done: string }> = {
  table: {
    title: 'wavetable from a sound',
    intro:
      'Load a sound or record one, and this oscillator plays it as a wavetable: one cycle at 16 points through the sound, start to end, which Position sweeps through. Pitched, steady sounds (a sung note, an instrument, a vowel) work best; noise and chords make grittier tables.',
    keep: 'The table is saved with the preset (and in exported files). Undo puts the previous table back.',
    prompt: 'Recording: play or sing a steady note.',
    done: 'Done: Position now sweeps through the sound.',
  },
  sample: {
    title: 'sound to play as grains',
    intro: `Load a sound or record one (up to ${MAX_SAMPLE_SECONDS} s are kept), and this oscillator plays it as a cloud of short grains. Position picks where in the sound they come from, Scan moves along it by itself, Spray scatters the grains, and the keys play them higher or lower: middle C plays the sound at its own pitch. Voices, textures and loops all work.`,
    keep: 'The sound is saved with the preset (and in exported files). Undo puts the previous sound back. A preset with a sound is usually too big to share as a link: export it as a file instead.',
    prompt: 'Recording: make any sound.',
    done: 'Done: play a key to hear the grains.',
  },
};

/** Which sheet session, oscillator and kind of sound a piece of work belongs to. */
interface Job {
  session: number;
  osc: number;
  kind: SoundKind;
}

export class SoundTableSheet {
  readonly dialog: HTMLDialogElement;
  private osc = 0;
  private kind: SoundKind = 'table';
  private intro = h('p', {});
  private keep = h('p', { class: 'hint' });
  private status = h('p', { class: 'hint', role: 'status' });
  private fileInput = h('input', { type: 'file', accept: 'audio/*,.wav,.mp3,.m4a,.aac,.ogg,.flac', hidden: true }) as HTMLInputElement;
  private micBtn = h('button', { type: 'button', class: 'btn' }, `Record ${MIC_SECONDS} s`) as HTMLButtonElement;
  private fileBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Choose a file') as HTMLButtonElement;
  private title = h('h2', { id: 'soundtable-title' }, 'Wavetable from a sound');
  private recording: { recorder: Recorder; stream: MediaStream; timer: number; job: Job } | null = null;
  /**
   * Counts the times the sheet opens and closes. Work started in one session (a microphone request,
   * an analysis) checks it on finishing, so closing the sheet cancels it.
   */
  private session = 0;
  /** A microphone request waiting for sound to start (it needs the audio context). */
  private waiting: Job | null = null;

  constructor(
    private store: Store,
    private compute: Compute,
    private withEngine: (fn: (e: SoundEngine) => void) => void,
  ) {
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'soundtable-title' },
      h('div', { class: 'sheet-head' }, this.title, h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done')),
      h(
        'div',
        { class: 'sheet-body prose' },
        this.intro,
        h('div', { class: 'btn-row' }, this.fileBtn, this.micBtn),
        this.fileInput,
        this.status,
        this.keep,
      ),
    );
    this.fileBtn.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      this.fileInput.value = '';
      if (file) void this.fromFile(file);
    });
    this.micBtn.addEventListener('click', () => {
      if (this.recording) void this.stopMic();
      else this.startMic();
    });
    this.dialog.addEventListener('close', () => {
      this.session++;
      void this.stopMic(true);
    });
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
  }

  /** Opens the sheet for oscillator `osc` (0-based). */
  open(osc: number, kind: SoundKind = 'table'): void {
    this.session++;
    this.osc = osc;
    this.kind = kind;
    this.title.textContent = `Osc ${osc + 1}: ${TEXT[kind].title}`;
    this.intro.textContent = TEXT[kind].intro;
    this.keep.textContent = TEXT[kind].keep;
    this.status.textContent = '';
    this.setBusy(false);
    this.dialog.showModal();
  }

  /** Sound failed to start, so a microphone request waiting for it was dropped: let the user try again. */
  startFailed(): void {
    const job = this.waiting;
    this.waiting = null;
    if (!job || job.session !== this.session) return;
    this.setBusy(false);
    this.status.textContent = 'Sound couldn’t start, so the microphone couldn’t either. Try again.';
  }

  private setBusy(busy: boolean): void {
    this.fileBtn.disabled = busy;
    this.micBtn.disabled = busy && !this.recording;
  }

  private async fromFile(file: File): Promise<void> {
    const job = { session: this.session, osc: this.osc, kind: this.kind };
    this.setBusy(true);
    this.status.textContent = 'Reading the sound…';
    try {
      if (file.size > 100e6) throw new Error('That file is too big (over 100 MB).');
      // An offline context decodes without needing sound to be on; it resamples to its own rate.
      const ctx = new OfflineAudioContext(1, 1, 48000);
      let buf: AudioBuffer;
      try {
        buf = await ctx.decodeAudioData(await file.arrayBuffer());
      } catch {
        throw new Error('This browser can’t read that file. Try a WAV or MP3.');
      }
      if (job.session !== this.session) return;
      await this.make(mono(buf), buf.sampleRate, job);
    } catch (err) {
      if (job.session === this.session) this.fail(err);
    }
  }

  private startMic(): void {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.status.textContent = 'This browser can’t record from a microphone.';
      return;
    }
    const job = { session: this.session, osc: this.osc, kind: this.kind };
    this.setBusy(true);
    this.status.textContent = 'Asking for the microphone…';
    this.waiting = job;
    this.withEngine((e) => {
      if (this.waiting === job) this.waiting = null;
      if (job.session !== this.session) return;
      const ctx = e.micContext;
      if (!ctx) {
        this.status.textContent = 'The microphone isn’t available here: use a WAV file instead.';
        this.setBusy(false);
        return;
      }
      void (async () => {
        let stream: MediaStream;
        try {
          // The raw sound: voice processing would gate and filter it.
          stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        } catch {
          if (job.session !== this.session) return;
          this.status.textContent = 'Microphone access was refused.';
          this.setBusy(false);
          return;
        }
        // The sheet was closed (or closed and opened again) meanwhile, or a recording is already on.
        if (job.session !== this.session || this.recording) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        const recorder = new Recorder(ctx, ctx.createMediaStreamSource(stream));
        const started = Date.now();
        const timer = window.setInterval(() => {
          const left = MIC_SECONDS - (Date.now() - started) / 1000;
          if (left <= 0) void this.stopMic();
          else this.micBtn.textContent = `Stop (${Math.ceil(left)})`;
        }, 200);
        this.recording = { recorder, stream, timer, job };
        this.micBtn.disabled = false;
        this.micBtn.textContent = `Stop (${MIC_SECONDS})`;
        this.status.textContent = TEXT[job.kind].prompt;
      })();
    });
  }

  private async stopMic(discard = false): Promise<void> {
    const r = this.recording;
    if (!r) return;
    this.recording = null;
    clearInterval(r.timer);
    this.micBtn.textContent = `Record ${MIC_SECONDS} s`;
    const { left, sampleRate } = await r.recorder.stopSamples();
    for (const t of r.stream.getTracks()) t.stop();
    if (discard || r.job.session !== this.session) return;
    this.setBusy(true);
    try {
      await this.make(left, sampleRate, r.job);
    } catch (err) {
      if (r.job.session === this.session) this.fail(err);
    }
  }

  /** Analyses the sound and gives it to the oscillator the job was for, unless the sheet has closed since. */
  private async make(samples: Float32Array, sampleRate: number, job: Job): Promise<void> {
    if (job.kind === 'sample') {
      const x = prepareSample(samples, sampleRate);
      if (!x) throw new Error('That sound is silent or too short.');
      this.store.setUserTable(job.osc, encodeSample(x));
      this.setBusy(false);
      this.status.textContent = TEXT.sample.done;
      return;
    }
    this.status.textContent = 'Making the wavetable…';
    const data = await this.compute.analyse(samples, sampleRate);
    if (job.session !== this.session) return;
    this.store.setUserTable(job.osc, data);
    this.setBusy(false);
    this.status.textContent = TEXT.table.done;
  }

  private fail(err: unknown): void {
    this.setBusy(false);
    this.status.textContent = err instanceof Error ? err.message : 'That didn’t work.';
  }
}
