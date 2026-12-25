import { describe, expect, it, vi } from 'vitest';
import { Arp, ArpMode, type ArpSettings, GRID_GRACE, MIN_GATE, gridBoundary, gridPrevious } from '../src/dsp/arp';
import { ClockFollower, ClockLink, ClockSender, LOOKAHEAD_MS, PPQN } from '../src/ui/clock';
import { P } from '../src/dsp/layout';
import { makeSynth, render } from './helpers';

const SR = 48000;
const settings = (over: Partial<ArpSettings> = {}): ArpSettings => ({
  mode: ArpMode.up,
  beats: 0.25,
  octaves: 1,
  gate: 0.5,
  swing: 0,
  latch: false,
  tempo: 120,
  steps: 16,
  stepOn: new Array(16).fill(1),
  stepTranspose: new Array(16).fill(0),
  stepVelocity: new Array(16).fill(1),
  ...over,
});

/** Runs an arp from `start` beats on a running clock (or none) and returns the beat of each note-on. */
function onsets(s: ArpSettings, start: number | null, seconds: number, block = 32): number[] {
  const a = new Arp(() => 0.5);
  a.keyDown(60, 1, false);
  a.keyDown(64, 1, false);
  const bps = s.tempo / 60 / SR;
  const out: number[] = [];
  let t = 0;
  const host = { on: () => out.push(start === null ? t * bps : start + t * bps), off: () => undefined };
  const total = Math.round(seconds * SR);
  for (; t < total; t += block) {
    s.grid = start === null ? -1 : start + t * bps;
    // Note-ons land at the start of the span they fall in; keep spans short for precision.
    for (let i = 0; i < block; i++) {
      s.grid = start === null ? -1 : start + (t + i) * bps;
      const tt = t;
      t = tt + i;
      a.process(1, SR, s, host);
      t = tt;
    }
  }
  return out;
}

describe('arpeggiator on a clock', () => {
  it('finds the grid’s boundaries, with swing', () => {
    expect(gridBoundary(0, 0.25, 0, 0.01)).toBeCloseTo(0.25);
    expect(gridBoundary(0.3, 0.25, 0, 0.01)).toBeCloseTo(0.5);
    expect(gridBoundary(0, 0.25, 0.5, 0.01)).toBeCloseTo(0.375); // the on-beat step is longer
    expect(gridBoundary(0.375, 0.25, 0.5, 0.01)).toBeCloseTo(0.5);
    expect(gridBoundary(0.49, 0.25, 0, 0.05)).toBeCloseTo(0.75); // too close: the one after
    expect(gridPrevious(0.6, 0.25, 0)).toBeCloseTo(0.5);
    expect(gridPrevious(0.4, 0.25, 0.5)).toBeCloseTo(0.375);
  });

  it('waits for the next step on the grid when a key comes late', () => {
    const on = onsets(settings(), 0.1, 0.2);
    expect(on[0]).toBeCloseTo(0.25, 3);
  });

  it('starts at once when the step has only just gone', () => {
    const on = onsets(settings(), 0.25 * GRID_GRACE * 0.5, 0.2);
    expect(on[0]).toBeCloseTo(0.25 * GRID_GRACE * 0.5, 3);
  });

  it('stays on the grid, swing included, for many steps', () => {
    const on = onsets(settings({ swing: 0.4 }), 0.1, 8); // late: the first waits for beat 0.35
    expect(on.length).toBeGreaterThan(50);
    on.forEach((b, i) => {
      // Step k starts at k/2 pairs, the odd ones (1 + swing) into the pair.
      const k = i + 1;
      const want = Math.floor(k / 2) * 0.5 + (k % 2 ? 0.25 * 1.4 : 0);
      expect(Math.abs(b - want)).toBeLessThan(1e-4); // within a couple of samples
    });
  });

  /** Plays an arp sample by sample on a clock whose tempo and position `clock(t)` gives. */
  function onsetsOn(s: ArpSettings, seconds: number, clock: (t: number) => { tempo: number; beat: number }): number[] {
    const a = new Arp(() => 0.5);
    a.keyDown(60, 1, false);
    const out: number[] = [];
    let beat = 0;
    const host = { on: () => out.push(beat), off: () => undefined };
    for (let t = 0; t < Math.round(seconds * SR); t++) {
      const c = clock(t);
      beat = c.beat;
      s.tempo = c.tempo;
      s.grid = c.beat;
      a.process(1, SR, s, host);
    }
    return out;
  }

  it('keeps a clocked repeat\'s gate a share of its length when the tempo falls', () => {
    // 0.25-beat step, ratchet 4, gate 0.5: 120 BPM, then 60 from 200 samples in.
    const ratchet = new Array(16).fill(1);
    ratchet[0] = 4;
    const s = settings({ stepRatchet: ratchet });
    const a = new Arp(() => 0.5);
    a.keyDown(60, 1, false);
    const ons: number[] = [];
    const offs: number[] = [];
    let t = 0;
    a.process(0, SR, s, { on: () => undefined, off: () => undefined });
    const host = { on: () => ons.push(t), off: () => offs.push(t) };
    const b0 = (200 / SR) * 2;
    for (; t < SR / 2; t++) {
      const c = t < 200 ? { tempo: 120, beat: (t / SR) * 2 } : { tempo: 60, beat: b0 + ((t - 200) / SR) };
      s.tempo = c.tempo;
      s.grid = c.beat;
      a.process(1, SR, s, host);
    }
    // The second repeat (after the slowdown) is 3000 samples long; its note sounds about half of that.
    const len = ons[2] - ons[1];
    const held = offs.find((o) => o > ons[1])! - ons[1];
    expect(len).toBeGreaterThan(2900);
    expect(held / len).toBeGreaterThan(0.45);
    expect(held / len).toBeLessThan(0.55);
  });

  it('keeps a clocked gate a share of its step when the tempo changes while it sounds', () => {
    // 0.25-beat steps, gate 0.5: 120 BPM, then 60 from 1000 samples in (during the first note).
    const s = settings();
    const a = new Arp(() => 0.5);
    a.keyDown(60, 1, false);
    const ons: number[] = [];
    const offs: number[] = [];
    let beat = 0;
    const host = { on: () => ons.push(beat), off: () => offs.push(beat) };
    const b0 = (1000 / SR) * 2;
    for (let t = 0; t < SR / 2; t++) {
      const c = t < 1000 ? { tempo: 120, beat: (t / SR) * 2 } : { tempo: 60, beat: b0 + (t - 1000) / SR };
      beat = c.beat;
      s.tempo = c.tempo;
      s.grid = c.beat;
      a.process(1, SR, s, host);
    }
    // Released halfway through its step, in beats: 0.125, not about 0.1 (3000 samples at 120 then 60).
    expect(ons[0]).toBeCloseTo(0, 3);
    expect(offs[0]).toBeCloseTo(0.125, 3);
    expect(ons[1]).toBeCloseTo(0.25, 3);
  });

  it('keeps a clocked gate\'s minimum length when the tempo rises just after note-on', () => {
    // A gate so short it gets the minimum (64 samples), then 120 to 300 BPM one sample later.
    const s = settings({ gate: 0.001 });
    const a = new Arp(() => 0.5);
    a.keyDown(60, 1, false);
    const ons: number[] = [];
    const offs: number[] = [];
    let t = 0;
    const host = { on: () => ons.push(t), off: () => offs.push(t) };
    const b1 = (1 / SR) * 2;
    for (; t < 2000; t++) {
      const c = t < 1 ? { tempo: 120, beat: 0 } : { tempo: 300, beat: b1 + ((t - 1) / SR) * 5 };
      s.tempo = c.tempo;
      s.grid = c.beat;
      a.process(1, SR, s, host);
    }
    expect(ons[0]).toBe(0);
    expect(offs[0] - ons[0]).toBeGreaterThanOrEqual(MIN_GATE - 1);
    expect(offs[0] - ons[0]).toBeLessThanOrEqual(MIN_GATE + 1);
  });

  it('keeps a step on its beat when the tempo changes before it', () => {
    // 120 BPM until beat 0.125 (halfway through the first step), then 60.
    const half = 0.125 * (60 / 120) * SR;
    const clock = (t: number) =>
      t < half ? { tempo: 120, beat: (t / SR) * 2 } : { tempo: 60, beat: 0.125 + ((t - half) / SR) * 1 };
    const on = onsetsOn(settings(), 1.2, clock);
    expect(on[0]).toBeCloseTo(0, 4);
    expect(on[1]).toBeCloseTo(0.25, 4); // not 0.1875 (the old countdown), nor 0.5
    expect(on[2]).toBeCloseTo(0.5, 4);
  });

  it('finds the next step when the clock jumps back', () => {
    // Playing from beat 4; at beat 4.1 the clock jumps back to beat 0.1.
    const jump = 0.1 * (60 / 120) * SR;
    const clock = (t: number) => ({ tempo: 120, beat: t < jump ? 4 + (t / SR) * 2 : 0.1 + ((t - jump) / SR) * 2 });
    const on = onsetsOn(settings(), 0.3, clock);
    expect(on[0]).toBeCloseTo(4, 4);
    expect(on[1]).toBeCloseTo(0.25, 4); // the next step after the jump, not 4 beats later
  });

  it('waits on the grid of the first pattern a chain loads', () => {
    // The chain's first slot steps in eighths (0.5 beats) where the current settings had sixteenths.
    const s = settings({
      onCycle: (first) => {
        if (first) s.beats = 0.5;
      },
    });
    const on = onsetsOn(s, 0.6, (t) => ({ tempo: 120, beat: 0.3 + (t / SR) * 2 }));
    expect(on[0]).toBeCloseTo(0.5, 4); // the eighth-note grid's next step, not 0.5 by luck of 0.25s
    expect(on[1]).toBeCloseTo(1, 4);
  });

  it('keeps ratchet repeats on their beats when the tempo changes during the step', () => {
    // The first step plays twice (ratchet 2); just after it starts the tempo goes from 120 to 300.
    const ratchet = new Array(16).fill(1);
    ratchet[0] = 2;
    const change = 0.01 * (60 / 120) * SR;
    const clock = (t: number) =>
      t < change ? { tempo: 120, beat: (t / SR) * 2 } : { tempo: 300, beat: 0.01 + ((t - change) / SR) * 5 };
    const on = onsetsOn(settings({ stepRatchet: ratchet }), 0.3, clock);
    expect(on[0]).toBeCloseTo(0, 4);
    // Within a sample or two at 300 BPM (0.0001 beats each).
    expect(on[1]).toBeCloseTo(0.125, 3); // the repeat, halfway to the next step
    expect(on[2]).toBeCloseTo(0.25, 3); // the next step, not lost
    expect(on[3]).toBeCloseTo(0.5, 3);
    expect(on.some((b) => b > 0.27 && b < 0.4)).toBe(false); // no stray repeat after it
  });

  it('keeps a four-repeat step to its beat when the tempo rises after its start', () => {
    // 0.25-beat steps, the first ratcheted 4 times; 120 BPM for 1000 samples, then 300.
    const ratchet = new Array(16).fill(1);
    ratchet[0] = 4;
    const b0 = (1000 / SR) * 2;
    const clock = (t: number) => (t < 1000 ? { tempo: 120, beat: (t / SR) * 2 } : { tempo: 300, beat: b0 + ((t - 1000) / SR) * 5 });
    const on = onsetsOn(settings({ stepRatchet: ratchet }), 0.2, clock);
    // Repeats at 1/16-beat spacing, then the next step at 0.25 (not 0.406).
    expect(on.slice(0, 5).map((b) => Math.round(b * 1000) / 1000)).toEqual([0, 0.063, 0.125, 0.188, 0.25]);
  });

  it('joins a clock that starts while notes are already playing', () => {
    // Running free for 0.1 s, then a clock starts at beat 0.1.
    const start = 0.1 * SR;
    const on = onsetsOn(settings(), 0.5, (t) => ({ tempo: 120, beat: t < start ? -1 : 0.1 + ((t - start) / SR) * 2 }));
    const clocked = on.filter((b) => b >= 0);
    expect(clocked[0]).toBeCloseTo(0.25, 4); // the next step on its grid, not 0.225
    expect(clocked[1]).toBeCloseTo(0.5, 4);
  });

  it('finds the next step after a short jump back, and after a jump forward', () => {
    const at = 0.4 * (60 / 120) * SR;
    const back = onsetsOn(settings(), 0.5, (t) => ({ tempo: 120, beat: t < at ? (t / SR) * 2 : 0.1 + ((t - at) / SR) * 2 }));
    expect(back.slice(0, 3).map((b) => +b.toFixed(4))).toEqual([0, 0.25, 0.25]); // then 0.25 again, not 0.5
    expect(back[3]).toBeCloseTo(0.5, 4);
    const fwd = onsetsOn(settings(), 0.5, (t) => ({ tempo: 120, beat: t < at ? (t / SR) * 2 : 0.9 + ((t - at) / SR) * 2 }));
    expect(fwd[2]).toBeCloseTo(1, 4); // not at once at 0.9, nor 1.25
    expect(fwd[3]).toBeCloseTo(1.25, 4);
  });

  it('runs free as before with no clock', () => {
    const on = onsets(settings(), null, 1);
    expect(on[0]).toBe(0);
    expect(on[1]).toBeCloseTo(0.25, 3);
  });

  it('plays at an outside clock’s tempo beyond the knob’s range', () => {
    const s = makeSynth({ 'global.tempo': 120 });
    s.setTempo(30);
    expect(s.params[P.tempo]).toBe(30); // the knob stops at 40
    s.setTempo(290.5);
    expect(s.params[P.tempo]).toBe(290.5); // and at 240
    s.setTempo(1000);
    expect(s.params[P.tempo]).toBe(300);
  });

  it('follows the transport through the synth, and lets it move on by itself', () => {
    const s = makeSynth({ 'arp.mode': 1, 'global.tempo': 120 });
    s.setTransport(3.1);
    s.noteOn(60, 0.8);
    render(s, 0.05); // 0.1 beats
    expect(s.voices.some((v) => v.active)).toBe(false); // waiting for beat 3.25
    render(s, 0.05);
    expect(s.voices.some((v) => v.active && v.gate)).toBe(true);
    expect(s.transport).toBeCloseTo(3.3, 2);
    s.setTransport(null);
    expect(s.transport).toBe(null);
  });
});

describe('MIDI clock', () => {
  const tickMs = (bpm: number) => 60000 / (bpm * PPQN);

  it('follows the tempo and position of incoming clock', () => {
    let now = 0;
    const reports: [number | null, number | null][] = [];
    const f = new ClockFollower((bpm, beat) => reports.push([bpm, beat]), () => now);
    f.handle([0xfa], 0);
    for (let i = 0; i < 48; i++) {
      now = i * tickMs(125);
      f.handle([0xf8], now);
    }
    expect(f.bpm).toBeCloseTo(125, 1);
    expect(f.playing).toBe(true);
    const last = reports[reports.length - 1];
    expect(last[0]).toBeCloseTo(125, 1);
    // The 48th tick (index 47) is 47/24 beats in, reported on every sixth tick: tick 42.
    expect(last[1]).toBeCloseTo(42 / PPQN, 3);
    f.handle([0xfc], now);
    expect(reports[reports.length - 1]).toEqual([125, null]);
  });

  it('takes a song position, and passes on tempo without a position while stopped', () => {
    let now = 0;
    const reports: [number | null, number | null][] = [];
    const f = new ClockFollower((bpm, beat) => reports.push([bpm, beat]), () => now);
    for (let i = 0; i < 24; i++) f.handle([0xf8], (now = i * tickMs(90)));
    expect(reports.every(([, beat]) => beat === null)).toBe(true);
    expect(f.bpm).toBeCloseTo(90, 0);
    f.handle([0xf2, 0x10, 0x00], now); // sixteenth 16: beat 4
    f.handle([0xfb], now);
    for (let i = 24; i < 31; i++) f.handle([0xf8], (now = i * tickMs(90)));
    const beats = reports.map(([, b]) => b).filter((b): b is number => b !== null);
    expect(beats[0]).toBeCloseTo(4, 3);
  });

  it('takes a clock that went quiet and came back without a Start as stopped', () => {
    let now = 0;
    const reports: [number | null, number | null][] = [];
    const f = new ClockFollower((bpm, beat) => reports.push([bpm, beat]), () => now);
    f.handle([0xfa], 0);
    for (let i = 0; i < 24; i++) f.handle([0xf8], (now = i * tickMs(120)));
    expect(f.playing).toBe(true);
    now += 3000; // unplugged, and nobody was checking (not following)
    for (let i = 0; i < 12; i++) f.handle([0xf8], (now += tickMs(120)));
    expect(f.playing).toBe(false);
    expect(reports[reports.length - 1][1]).toBe(null);
    f.handle([0xfa], now); // a Start after a long silence still starts
    f.handle([0xf8], (now += 2000));
    expect(f.playing).toBe(true);
  });

  it('times a quiet clock from a Start, so ticks soon after it play, and none at all stop', () => {
    let now = 0;
    const f = new ClockFollower(() => undefined, () => now);
    for (let i = 0; i < 24; i++) f.handle([0xf8], (now = i * tickMs(120)));
    now += 3000; // quiet a while (not following, so nobody checked)
    f.handle([0xfa], now);
    now += 100;
    f.check(); // Follow chosen: checked before the first new tick
    expect(f.playing).toBe(true);
    for (let i = 0; i < 6; i++) f.handle([0xf8], (now += tickMs(120)));
    expect(f.playing).toBe(true);
    f.handle([0xfc], now);
    f.handle([0xfa], (now += 10));
    now += 2000; // a Start, then no ticks at all
    f.check();
    expect(f.playing).toBe(false);
  });

  it('lets a Start with no ticks run out before a tempo is known, and after an earlier timeout', () => {
    let now = 0;
    const reports: [number | null, number | null][] = [];
    const f = new ClockFollower((bpm, beat) => reports.push([bpm, beat]), () => now);
    f.handle([0xfa], now); // a fresh follower: no tempo yet
    now += 2000;
    f.check();
    expect(f.playing).toBe(false);
    // Stopped ticks that come later don't start it.
    for (let i = 0; i < 30; i++) f.handle([0xf8], (now += tickMs(120)));
    expect(f.playing).toBe(false);
    expect(reports.every(([, b]) => b === null)).toBe(true);
    // Quiet again (the tempo is cleared), then a Start with nothing after it.
    now += 2000;
    f.check();
    expect(f.bpm).toBe(null);
    f.handle([0xfa], now);
    now += 2000;
    f.check();
    expect(f.playing).toBe(false);
    // A Start followed by ticks plays.
    f.handle([0xfa], now);
    for (let i = 0; i < 30; i++) f.handle([0xf8], (now += tickMs(120)));
    f.check();
    expect(f.playing).toBe(true);
  });

  it('notices when the clock goes away', () => {
    let now = 0;
    const reports: [number | null, number | null][] = [];
    const f = new ClockFollower((bpm, beat) => reports.push([bpm, beat]), () => now);
    for (let i = 0; i < 12; i++) f.handle([0xf8], (now = i * tickMs(120)));
    now += 2000;
    f.check();
    expect(f.bpm).toBe(null);
    expect(reports[reports.length - 1]).toEqual([null, null]);
  });

  it('sends Start, evenly spaced ticks ahead of time, and Stop', () => {
    let now = 1000;
    const sent: [number, number][] = [];
    const beats: (number | null)[] = [];
    const s = new ClockSender((d, at) => sent.push([d[0], at]), () => 100, (b) => beats.push(b), () => now);
    s.start();
    expect(sent[0]).toEqual([0xfa, 1000 + LOOKAHEAD_MS]);
    for (now = 1000; now < 3000; now += 25) s.pump();
    const ticks = sent.filter(([d]) => d === 0xf8).map(([, at]) => at);
    for (let i = 1; i < ticks.length; i++) expect(ticks[i] - ticks[i - 1]).toBeCloseTo(tickMs(100), 6);
    expect(ticks[ticks.length - 1]).toBeLessThan(now + LOOKAHEAD_MS);
    // After 2 s less the head start, at 100 BPM: about (2000 - 120) / 600 beats.
    expect(beats[beats.length - 1]).toBeCloseTo((now - 25 - 1000 - LOOKAHEAD_MS) / 600, 1);
    s.stop();
    expect(sent[sent.length - 1][0]).toBe(0xfc);
    expect(beats[beats.length - 1]).toBe(null);
  });
  it('times Stop after a Start still waiting to go out', () => {
    let now = 1000;
    const sent: [number, number][] = [];
    const s = new ClockSender((d, at) => sent.push([d[0], at]), () => 120, () => undefined, () => now);
    s.start();
    now += 10; // switched off inside the head start
    s.stop();
    const start = sent.find(([d]) => d === 0xfa) as [number, number];
    const stop = sent[sent.length - 1];
    expect(stop[0]).toBe(0xfc);
    for (const [, at] of sent.slice(0, -1)) expect(stop[1]).toBeGreaterThanOrEqual(at);
    expect(stop[1]).toBeGreaterThan(start[1]);
  });

  it('skips the ticks a late pump missed instead of sending a burst, keeping its place', () => {
    let now = 1000;
    const sent: [number, number][] = [];
    const beats: number[] = [];
    const s = new ClockSender((d, at) => d[0] === 0xf8 && sent.push([d[0], at]), () => 120, (b) => b !== null && beats.push(b), () => now);
    s.start();
    for (now = 1000; now < 2000; now += 25) s.pump();
    const before = beats[beats.length - 1];
    const sentBefore = sent.length;
    now += 600; // the page was busy
    s.pump();
    const after = sent.slice(sentBefore).map(([, at]) => at);
    expect(after[0]).toBeGreaterThanOrEqual(now); // none in the past
    for (let i = 1; i < after.length; i++) expect(after[i] - after[i - 1]).toBeCloseTo(tickMs(120), 6);
    expect(after.length).toBeLessThanOrEqual(Math.ceil(LOOKAHEAD_MS / tickMs(120)) + 1);
    // Picks up where it was: on by the ticks already scheduled before the stall (and the one sent
    // now), not by the 600 ms (1.2 beats) it missed.
    expect(beats[beats.length - 1] - before).toBeLessThan((Math.ceil(LOOKAHEAD_MS / tickMs(120)) + 2) / PPQN);
  });

  it('says where the clock is by the ticks already scheduled, through a tempo change', () => {
    let now = 1000;
    let bpm = 120;
    const beats: number[] = [];
    const s = new ClockSender(() => undefined, () => bpm, (b) => b !== null && beats.push(b), () => now);
    s.start();
    for (now = 1000; now <= 2000; now += 25) s.pump();
    bpm = 60; // the ticks already queued are still 120's
    now += 5;
    s.pump();
    // At 120 BPM a beat is 500 ms, from the first tick at 1000 + LOOKAHEAD_MS.
    expect(beats[beats.length - 1]).toBeCloseTo((now - 1000 - LOOKAHEAD_MS) / 500, 3);
  });
});

/** A stand-in for Web MIDI: outputs that record what they're sent, and a statechange to fire. */
function fakeMidi() {
  type Sent = { d: number[]; at: number | undefined };
  const outputs = new Map<string, { id: string; name: string; type: 'output'; state: string; log: Sent[]; send: (d: number[], at?: number) => void }>();
  const listeners: ((e: Event) => void)[] = [];
  const add = (id: string) => {
    const o = { id, name: id, type: 'output' as const, state: 'connected', log: [] as Sent[], send: (d: number[], at?: number) => o.log.push({ d: [...d], at }) };
    outputs.set(id, o);
    return o;
  };
  const access = {
    outputs,
    addEventListener: (_: string, f: (e: Event) => void) => listeners.push(f),
  } as unknown as MIDIAccess;
  const change = (port: unknown) => listeners.forEach((f) => f({ port } as unknown as Event));
  return { access, add, change };
}

describe('MIDI clock link', () => {
  it('starts an output connected while sending on a sixteenth, with its song position', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      const midi = fakeMidi();
      const first = midi.add('first');
      const link = new ClockLink('send', () => undefined, () => 120, () => undefined);
      link.setAccess(midi.access);
      vi.advanceTimersByTime(1000);
      const late = midi.add('late');
      midi.change(late);
      vi.advanceTimersByTime(1000);
      expect(first.log[0].d).toEqual([0xfa]);
      // The late one: song position, Continue, then ticks, from a whole sixteenth.
      expect(late.log[0].d[0]).toBe(0xf2);
      const sixteenth = late.log[0].d[1] | (late.log[0].d[2] << 7);
      expect(late.log[1].d).toEqual([0xfb]);
      expect(late.log[2].d).toEqual([0xf8]);
      expect(late.log[1].at).toBe(late.log[2].at);
      // It joins on the same tick as the first output's (6 × sixteenth)th, from its Start.
      const firstTicks = first.log.filter((m) => m.d[0] === 0xf8);
      expect(firstTicks[sixteenth * 6].at).toBe(late.log[2].at);
      expect(late.log.some((m) => m.d[0] === 0xfa)).toBe(false);
      link.setMode('off');
      expect(late.log[late.log.length - 1].d).toEqual([0xfc]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps track of a Stop that came while not following', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      const midi = fakeMidi();
      const drive: [number | null, number | null][] = [];
      const link = new ClockLink('follow', (bpm, beat) => drive.push([bpm, beat]), () => 120, () => undefined);
      link.setAccess(midi.access);
      const tick = 60000 / (120 * PPQN);
      let t = 0;
      link.system([0xfa], t);
      for (let i = 0; i < 24; i++) link.system([0xf8], (t += tick));
      expect(drive.some(([, b]) => b !== null)).toBe(true);
      link.setMode('off');
      link.system([0xfc], t); // the other gear stops while Donkey isn't following
      link.setMode('follow');
      drive.length = 0;
      for (let i = 0; i < 24; i++) link.system([0xf8], (t += tick)); // its clock keeps ticking
      expect(drive.length).toBeGreaterThan(0);
      expect(drive.every(([, b]) => b === null)).toBe(true); // stopped: no grid
      link.setMode('off');
    } finally {
      vi.useRealTimers();
    }
  });
});
