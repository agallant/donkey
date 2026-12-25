// MIDI clock: follow another device's tempo and transport (Start, Stop, Continue, song position),
// or send clock to MIDI outputs so a drum machine or another app follows Donkey. Either way the
// arpeggiator and sequencer land on the clock's beats (Synth.setTransport). Web MIDI only: inside
// the plugin the DAW is the clock.

import { CLOCK_TEMPO_MAX, CLOCK_TEMPO_MIN } from '../dsp/synth';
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
  /** A Start or Continue since the last tick: the next tick begins a run, however long since. */
  private fresh = false;
  /** When the last Start or Continue came: a quiet clock is timed from it too. */
  private woke = -1;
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
        this.fresh = true;
        this.woke = at;
        this.sinceReport = REPORT_TICKS; // say where it is on the first tick
        break;
      case 0xfb: // Continue: from where it stopped (or the song position since)
        this.running = true;
        this.fresh = true;
        this.woke = at;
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
    // Ticks after a silence long enough to call the clock gone, with no Start or Continue: it went
    // away (unplugged, say) and came back stopped. In Follow, check() would have said so already.
    if (gap > LOST_MS && gap !== Infinity && !this.fresh) this.running = false;
    this.fresh = false;
    if (gap > GAP_MS) this.gaps = [];
    else if (gap > 0) {
      this.gaps.push(gap);
      if (this.gaps.length > PPQN) this.gaps.shift();
    }
    // The average over the last beat smooths out the jitter of USB and Bluetooth MIDI.
    if (this.gaps.length >= 6) {
      const avg = this.gaps.reduce((a, b) => a + b, 0) / this.gaps.length;
      const bpm = Math.round((60000 / (avg * PPQN)) * 10) / 10;
      this.bpm = Math.max(CLOCK_TEMPO_MIN, Math.min(CLOCK_TEMPO_MAX, bpm));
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
    // Timed from the last tick or Start/Continue, whichever came later: a Start with no ticks after
    // it runs out too, even before the follower has found a tempo.
    const since = Math.max(this.last, this.woke);
    if ((this.bpm !== null || this.running) && since >= 0 && this.now() - since > LOST_MS) {
      this.bpm = null;
      this.running = false;
      this.gaps = [];
      this.report(null, null);
    }
  }
}

/**
 * Sends MIDI clock at the tempo knob's tempo, from a Start, until stopped. `send` gets each
 * message with the time it's due and, for a tick, its number from the Start (-1 otherwise).
 */
export class ClockSender {
  /** Ticks sent (scheduled) so far, and when the next one is due. */
  private ticks = 0;
  private next = 0;
  private started = -1;
  /** When the ticks scheduled but not yet due go out, and when the last one that has went. */
  private queued: number[] = [];
  private lastDue = -1;
  /** When the last message scheduled goes out. */
  private lastAt = -1;

  constructor(
    private send: (data: number[], at: number, tick: number) => void,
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
    this.queued = [];
    this.lastDue = -1;
    this.lastAt = t0;
    this.send([0xfa], t0, -1);
    this.pump();
  }

  /**
   * Sends Stop. It's timed just after everything already scheduled, so it can't overtake the Start
   * or a tick (the receiver would play on); where outputs can drop what's waiting, they do.
   */
  stop(): void {
    if (!this.running) return;
    this.started = -1;
    this.send([0xfc], Math.max(this.now(), this.lastAt + 1), -1);
    this.queued = [];
    this.report(null);
  }

  /** Call often (every 25 ms or so): schedules the ticks due soon and passes on the position. */
  pump(): void {
    if (!this.running) return;
    const now = this.now();
    // A late pump (a busy or hidden page) doesn't send the ticks it missed in a burst: the clock
    // picks up from now where it left off, a little behind, and stays evenly spaced.
    if (this.next < now) this.next = now;
    while (this.next < now + LOOKAHEAD_MS) {
      this.send([0xf8], this.next, this.ticks);
      this.queued.push(this.next);
      this.lastAt = this.next;
      this.ticks++;
      this.next += 60000 / (Math.max(CLOCK_TEMPO_MIN, Math.min(CLOCK_TEMPO_MAX, this.tempo())) * PPQN);
    }
    while (this.queued.length > 0 && this.queued[0] <= now) this.lastDue = this.queued.shift() as number;
    // Where the clock is now: the last tick that has gone out, and the way to the next one, by
    // their own times (the tempo may have changed since the later ones were scheduled).
    const gone = this.ticks - this.queued.length;
    if (gone > 0) {
      const due = this.queued.length > 0 ? this.queued[0] : this.next;
      const frac = due > this.lastDue ? Math.min(1, (now - this.lastDue) / (due - this.lastDue)) : 0;
      this.report((gone - 1 + frac) / PPQN);
    }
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
  /** Outputs that have had the Start (or joined since): the rest join at a sixteenth. */
  private synced = new Set<string>();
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
      (d, at, tick) => {
        this.access?.outputs.forEach((o) => o.state !== 'disconnected' && this.sendTo(o, d, at, tick));
        if (d[0] === 0xfc) this.synced.clear();
      },
      tempo,
      (beat) => this.mode === 'send' && this.drive(null, beat),
    );
    this.show();
  }

  /** MIDI access has been granted (Connect MIDI). */
  setAccess(access: MIDIAccess): void {
    this.access = access;
    access.addEventListener('statechange', (e) => {
      // One that comes back joins again, at a sixteenth.
      const port = (e as MIDIConnectionEvent).port;
      if (port && port.type === 'output' && port.state === 'disconnected') this.synced.delete(port.id);
      this.show();
    });
    this.setMode(this.mode);
  }

  /** One message to one output, starting any output that wasn't there for the Start. */
  private sendTo(o: MIDIOutput, d: number[], at: number, tick: number): void {
    if (d[0] === 0xfa) {
      this.synced.add(o.id);
      o.send(d, at);
      return;
    }
    if (d[0] === 0xfc) {
      if (!this.synced.has(o.id)) return;
      // Drop the Start and ticks still waiting, where the browser can (MIDIOutput.clear), and stop now.
      const clear = (o as MIDIOutput & { clear?: () => void }).clear;
      if (typeof clear === 'function') {
        try {
          clear.call(o);
          o.send(d);
          return;
        } catch {
          /* not supported after all: after what's waiting, then */
        }
      }
      o.send(d, at);
      return;
    }
    if (!this.synced.has(o.id)) {
      // Connected while sending: it joins on the next sixteenth (6 ticks), with the song position
      // and Continue, so it starts in step with everything else.
      if (d[0] !== 0xf8 || tick < 0 || tick % 6 !== 0) return;
      const sixteenth = (tick / 6) % 0x4000;
      o.send([0xf2, sixteenth & 0x7f, sixteenth >> 7], at);
      o.send([0xfb], at);
      this.synced.add(o.id);
    }
    o.send(d, at);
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
    // Followed in every mode (only Follow passes it on), so switching to Follow doesn't find it
    // still playing after a Stop it missed.
    this.follower.handle(d, at);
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
