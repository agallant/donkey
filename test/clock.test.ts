import { describe, expect, it } from 'vitest';
import { Arp, ArpMode, type ArpSettings, GRID_GRACE, gridBoundary, gridPrevious } from '../src/dsp/arp';
import { ClockFollower, ClockSender, LOOKAHEAD_MS, PPQN } from '../src/ui/clock';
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

  it('runs free as before with no clock', () => {
    const on = onsets(settings(), null, 1);
    expect(on[0]).toBe(0);
    expect(on[1]).toBeCloseTo(0.25, 3);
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
});
