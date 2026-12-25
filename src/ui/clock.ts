// MIDI clock: follow another device's tempo and transport (Start, Stop, Continue, song position),
// or send clock to MIDI outputs so a drum machine or another app follows Donkey. Either way the
// arpeggiator and sequencer land on the clock's beats (Synth.setTransport). Web MIDI only: inside
// the plugin the DAW is the clock.

import { h } from './dom';

export type ClockMode = 'off' | 'follow' | 'send';

const STORAGE_KEY = 'donkey.midi.clock';
/** MIDI clock: 24 ticks to a quarter note. */
export const PPQN = 24;
/** A tick this long after the last means the clock had stopped: tempo starts over. */
const GAP_MS = 500;
/** No tick for this long: the clock has gone (the knob's tempo comes back). */
const LOST_MS = 1500;
/** How often a running clock's position is passed on (in ticks: every sixteenth note). */
const REPORT_TICKS = 6;
/** Send: ticks are scheduled this far ahead, so a busy main thread doesn't make them late. */
export const LOOKAHEAD_MS = 120;

export function loadClockMode(): ClockMode {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'follow' || v === 'send' ? v : 'off';
  } catch {
    return 'off';
  }
}

export function saveClockMode(m: ClockMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, m);
  } catch {
    /* not remembered */
  }
}

/** Where a clock is now: its tempo (null for none) and its position in beats while it runs. */
export type ClockReport = (bpm: number | null, beat: number | null) => void;

/** Follows incoming MIDI clock. Messages carry their arrival time (MIDIMessageEvent.timeStamp). */
export class ClockFollower {
  /** Ticks from the start of the song to the next tick. */
  private pos = 0;
  private running = false;
  private last = -1;
  private gaps: number[] = [];
  private sinceReport = 0;
  bpm: number | null = null;

  constructor(
    private report: ClockReport,
    private now: () => number = () => performance.now(),
  ) {}

  get playing(): boolean {
    return this.running;
  }

  handle(d: ArrayLike<number>, at: number): void {
    switch (d[0]) {
      case 0xfa: // Start: from the top; the next tick is the first beat
        this.pos = 0;
        this.running = true;
        this.sinceReport = REPORT_TICKS; // say where it is on the first tick
        break;
      case 0xfb: // Continue: from where it stopped (or the song position since)
        this.running = true;
        this.sinceReport = REPORT_TICKS;
        break;
      case 0xfc: // Stop
        this.running = false;
        this.report(this.bpm, null);
        break;
      case 0xf2: {
        // Song position, in sixteenth notes (6 ticks each).
        const sixteenths = ((d[1] ?? 0) & 0x7f) | (((d[2] ?? 0) & 0x7f) << 7);
        this.pos = sixteenths * 6;
        break;
      }
      case 0xf8:
        this.tick(at);
        break;
    }
  }

  private tick(at: number): void {
    const gap = this.last >= 0 ? at - this.last : Infinity;
    this.last = at;
    if (gap > GAP_MS) this.gaps = [];
    else if (gap > 0) {
      this.gaps.push(gap);
      if (this.gaps.length > PPQN) this.gaps.shift();
    }
    // The average over the last beat smooths out the jitter of USB and Bluetooth MIDI.
    if (this.gaps.length >= 6) {
      const avg = this.gaps.reduce((a, b) => a + b, 0) / this.gaps.length;
      const bpm = Math.round((60000 / (avg * PPQN)) * 10) / 10;
      this.bpm = Math.max(20, Math.min(300, bpm));
    }
    const beat = this.pos / PPQN;
    if (this.running) this.pos++;
    if (++this.sinceReport >= REPORT_TICKS && this.bpm !== null) {
      this.sinceReport = 0;
      // The tick happened at `at`; by now the clock has moved on a little.
      const later = this.running ? ((this.now() - at) / 60000) * this.bpm : 0;
      this.report(this.bpm, this.running ? beat + Math.max(0, later) : null);
    }
  }

  /** Call now and then: notices a clock that has gone quiet. */
  check(): void {
    if (this.bpm !== null && this.last >= 0 && this.now() - this.last > LOST_MS) {
      this.bpm = null;
      this.running = false;
      this.gaps = [];
      this.report(null, null);
    }
  }
}

/** Sends MIDI clock at the tempo knob's tempo, from a Start, until stopped. */
export class ClockSender {
  /** Ticks sent (scheduled) so far, and when the next one is due. */
  private ticks = 0;
  private next = 0;
  private started = -1;
  private gap = 0;

  constructor(
    private send: (data: number[], at: number) => void,
    private tempo: () => number,
    private report: (beat: number | null) => void,
    private now: () => number = () => performance.now(),
  ) {}

  get running(): boolean {
    return this.started >= 0;
  }

  start(): void {
    const t0 = this.now() + LOOKAHEAD_MS;
    this.started = t0;
    this.ticks = 0;
    this.next = t0;
    this.send([0xfa], t0);
    this.pump();
  }

  stop(): void {
    if (!this.running) return;
    this.started = -1;
    this.send([0xfc], this.now());
    this.report(null);
  }

  /** Call often (every 25 ms or so): schedules the ticks due soon and passes on the position. */
  pump(): void {
    if (!this.running) return;
    const now = this.now();
    while (this.next < now + LOOKAHEAD_MS) {
      this.gap = 60000 / (Math.max(20, Math.min(300, this.tempo())) * PPQN);
      this.send([0xf8], this.next);
      this.ticks++;
      this.next += this.gap;
    }
    // Where the clock is now: the ticks before the ones still waiting to go out.
    if (now >= this.started) this.report(Math.max(0, (this.ticks - (this.next - now) / this.gap) / PPQN));
  }
}

/** The clock setting under About → MIDI, with a line saying what the clock is doing. */
export function clockPanel(mode: ClockMode, onChange: (m: ClockMode) => void): { el: HTMLElement; status: (text: string) => void } {
  const sel = h(
    'select',
    { id: 'midi-clock', class: 'select' },
    h('option', { value: 'off' }, 'Off'),
    h('option', { value: 'follow' }, 'Follow incoming clock'),
    h('option', { value: 'send' }, 'Send clock to MIDI outputs'),
  ) as HTMLSelectElement;
  sel.value = mode;
  sel.addEventListener('change', () => {
    const m = sel.value === 'follow' || sel.value === 'send' ? sel.value : 'off';
    saveClockMode(m);
    onChange(m);
  });
  const line = h('p', { class: 'hint', role: 'status' });
  const el = h(
    'div',
    { class: 'midi-settings web-only' },
    h('label', { for: 'midi-clock' }, 'MIDI clock'),
    sel,
    line,
    h(
      'p',
      { class: 'hint' },
      'Follow: the arpeggiator and sequencer take their tempo from a drum machine, DAW or app sending MIDI clock, and land on its beats while it plays. Send: Donkey sends clock at its own tempo, so other gear follows it. Keep Donkey in front while sending: browsers slow down pages in the background.',
    ),
  );
  return { el, status: (t) => (line.textContent = t) };
}

/** What the app holds: the chosen mode, the MIDI access it works through, and the engine it drives. */
export class ClockLink {
  private access: MIDIAccess | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private follower: ClockFollower;
  private sender: ClockSender;
  private shown = '';

  constructor(
    private mode: ClockMode,
    /** The clock's tempo (null for none) and position (null when stopped) go here. */
    private drive: ClockReport,
    tempo: () => number,
    private status: (text: string) => void,
  ) {
    this.follower = new ClockFollower((bpm, beat) => {
      if (this.mode !== 'follow') return;
      this.drive(bpm, beat);
      this.show();
    });
    this.sender = new ClockSender(
      (d, at) => this.access?.outputs.forEach((o) => o.state !== 'disconnected' && o.send(d, at)),
      tempo,
      (beat) => this.mode === 'send' && this.drive(null, beat),
    );
    this.show();
  }

  /** MIDI access has been granted (Connect MIDI). */
  setAccess(access: MIDIAccess): void {
    this.access = access;
    access.addEventListener('statechange', () => this.show());
    this.setMode(this.mode);
  }

  setMode(m: ClockMode): void {
    const was = this.mode;
    this.mode = m;
    if (was === 'send' && m !== 'send') this.sender.stop();
    if (was !== m) this.drive(null, null); // the knob's tempo and free-running arps come back
    clearInterval(this.timer);
    this.timer = undefined;
    if (m !== 'off' && this.access) {
      if (m === 'send' && !this.sender.running) this.sender.start();
      this.timer = setInterval(() => {
        if (this.mode === 'send') this.sender.pump();
        else this.follower.check();
        this.show();
      }, 25);
    }
    this.show();
  }

  /** A clock or transport message from a MIDI input. */
  system(d: ArrayLike<number>, at: number): void {
    if (this.mode === 'follow') this.follower.handle(d, at);
  }

  private show(): void {
    let t = '';
    if (this.mode === 'off') t = '';
    else if (!this.access) t = 'Press Connect MIDI first.';
    else if (this.mode === 'follow') {
      const bpm = this.follower.bpm;
      t = bpm === null ? 'Waiting for MIDI clock…' : `Following ${bpm.toFixed(1)} BPM, ${this.follower.playing ? 'playing' : 'stopped'}.`;
    } else {
      const names: string[] = [];
      this.access.outputs.forEach((o) => o.state !== 'disconnected' && names.push(o.name || 'MIDI output'));
      t = names.length ? `Sending clock to: ${names.join(', ')}` : 'No MIDI outputs connected.';
    }
    if (t !== this.shown) this.status((this.shown = t));
  }
}
