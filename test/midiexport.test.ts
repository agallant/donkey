import { describe, expect, it } from 'vitest';
import { PPQ, midiFile } from '../src/dsp/midifile';
import { CHAIN_PATTERNS, DIVISIONS, defaultValues, pi } from '../src/dsp/params';
import { patternData } from '../src/dsp/patterns';
import { ArpMode } from '../src/dsp/arp';
import { defaultBars, exportPattern, exportPatternSteps, passBeats } from '../src/ui/midiexport';
import { seededRandom } from './helpers';

/** Reads a format 0 file back: tempo, and notes as [note, velocity 1..127, start tick, end tick]. */
function readMidi(b: Uint8Array): { tempo: number; ppq: number; title: string; endTick: number; notes: [number, number, number, number][] } {
  const str = (at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
  const u32 = (at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
  expect(str(0, 4)).toBe('MThd');
  expect(u32(4)).toBe(6);
  expect((b[8] << 8) | b[9]).toBe(0); // format 0
  expect((b[10] << 8) | b[11]).toBe(1); // one track
  const ppq = (b[12] << 8) | b[13];
  expect(str(14, 4)).toBe('MTrk');
  const end = 22 + u32(18);
  expect(end).toBe(b.length);
  let at = 22;
  let tick = 0;
  let tempo = 0;
  let title = '';
  let endTick = -1;
  const open = new Map<number, [number, number]>();
  const notes: [number, number, number, number][] = [];
  const vlq = () => {
    let n = 0;
    for (;;) {
      const x = b[at++];
      n = (n << 7) | (x & 0x7f);
      if (!(x & 0x80)) return n;
    }
  };
  while (at < end) {
    tick += vlq();
    const st = b[at++];
    if (st === 0xff) {
      const type = b[at++];
      const len = vlq();
      if (type === 0x51) tempo = 60_000_000 / ((b[at] << 16) | (b[at + 1] << 8) | b[at + 2]);
      at += len;
      if (type === 0x03) title = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(at - len, at));
      if (type === 0x2f) {
        expect(at).toBe(end);
        endTick = tick;
      }
    } else if ((st & 0xf0) === 0x90) {
      open.set(b[at], [b[at + 1], tick]);
      at += 2;
    } else if ((st & 0xf0) === 0x80) {
      const o = open.get(b[at]);
      expect(o).toBeDefined();
      notes.push([b[at], o![0], o![1], tick]);
      open.delete(b[at]);
      at += 2;
    } else throw new Error(`unexpected status ${st}`);
  }
  expect(open.size).toBe(0);
  expect(endTick).toBeGreaterThanOrEqual(0);
  return { tempo, ppq, title, endTick, notes: notes.sort((x, y) => x[2] - y[2] || x[0] - y[0]) };
}

const patch = (over: Record<string, number>) => {
  const v = defaultValues();
  for (const [k, x] of Object.entries(over)) v[pi(k)] = x;
  return v;
};

describe('MIDI export', () => {
  it('writes a file a DAW can read: tempo, notes and lengths in ticks', () => {
    const f = midiFile(
      [
        { note: 60, velocity: 1, start: 0, end: 0.25 },
        { note: 60, velocity: 0.5, start: 0.25, end: 0.5 }, // the same note straight after: off before on
        { note: 72, velocity: 0.8, start: 1, end: 1.0001 }, // shorter than a tick: keeps one
      ],
      120,
    );
    const { tempo, ppq, notes } = readMidi(f);
    expect(ppq).toBe(PPQ);
    expect(tempo).toBeCloseTo(120);
    expect(notes).toEqual([
      [60, 127, 0, 240],
      [60, 64, 240, 480],
      [72, 102, 960, 961],
    ]);
  });

  it('holds what the step sequencer plays: rests, transposes, accents, repeats and ties', () => {
    const v = patch({
      'arp.mode': 7, 'arp.rate': DIVISIONS.findIndex((d) => d[0] === '1/16'), 'global.tempo': 120, 'arp.gate': 0.5,
      'arp.steps': 4, 'arp.s2.on': 0, 'arp.s3.tr': 7, 'arp.s3.vel': 0.5, 'arp.s4.rat': 2,
    });
    const { notes } = readMidi(exportPattern(v, [60], 1, 'test', seededRandom(3)));
    // 1/16 at 120 bpm is 120 ticks; a half gate is 60 ticks (within a tick of rounding).
    const near = (a: number, b: number) => Math.abs(a - b) <= 1;
    const first = notes.slice(0, 4);
    expect(first.map((n) => n[0])).toEqual([60, 67, 60, 60]);
    expect(first.map((n) => n[1])).toEqual([102, 51, 102, 102]);
    for (const [n, want] of first.map((n, i) => [n, [0, 240, 360, 420][i]] as const)) expect(near(n[2], want)).toBe(true);
    // Four passes of four sixteenths in one bar.
    expect(notes.length).toBe(16);

    const tied = patch({ 'arp.mode': 7, 'arp.steps': 2, 'arp.s1.tie': 1, 'global.tempo': 120, 'arp.rate': DIVISIONS.findIndex((d) => d[0] === '1/16') });
    const t = readMidi(exportPattern(tied, [60], 1, 'tied')).notes;
    // A tie carries the note into the next step: one note per pass, two steps long-ish.
    expect(t.length).toBe(8);
    expect(t[0][3] - t[0][2]).toBeGreaterThan(120);
  });

  it('plays an arpeggio over the chord it holds, and nothing with the arpeggiator off', () => {
    const up = patch({ 'arp.mode': 1, 'arp.steps': 16 });
    const { notes } = readMidi(exportPattern(up, [60, 64, 67], 1, 'up'));
    expect(notes.slice(0, 4).map((n) => n[0])).toEqual([60, 64, 67, 60]);
    expect(readMidi(exportPattern(patch({ 'arp.mode': 0 }), [60], 1, 'off')).notes).toEqual([]);
  });

  it('sizes the export to one pass through the pattern, or the whole chain', () => {
    const sixteenth = DIVISIONS.findIndex((d) => d[0] === '1/16');
    expect(passBeats(patch({ 'arp.steps': 16, 'arp.rate': sixteenth }))).toBe(4);
    expect(defaultBars(patch({ 'arp.steps': 16, 'arp.rate': sixteenth }))).toBe(1);
    expect(defaultBars(patch({ 'arp.steps': 24, 'arp.rate': sixteenth }))).toBe(2);
    const name = CHAIN_PATTERNS[1];
    const pat = patternData(name)!;
    const chained = patch({ 'arp.steps': 16, 'arp.rate': sixteenth, 'arp.chain.on': 1, 'arp.chain.len': 2, 'arp.chain.s1.pat': 0, 'arp.chain.s1.rep': 2, 'arp.chain.s2.pat': 1, 'arp.chain.s2.rep': 1 });
    expect(passBeats(chained)).toBeCloseTo(2 * 4 + pat.steps * pat.beats);
  });

  it('cuts a long name at a character boundary, so the title stays valid UTF-8', () => {
    const { title } = readMidi(midiFile([], 120, '界'.repeat(43))); // 129 bytes
    expect(title).toBe('界'.repeat(42));
    expect(readMidi(midiFile([], 120, 'Arp Machine')).title).toBe('Arp Machine');
  });

  it('ends the track at the length asked for, even when the pattern ends in rests', () => {
    const seq = patch({ 'arp.mode': ArpMode.seq, 'global.tempo': 120, 'arp.steps': 16, 'arp.rate': DIVISIONS.findIndex((d) => d[0] === '1/16') });
    for (let i = 2; i <= 16; i++) seq[pi(`arp.s${i}.on`)] = 0;
    const one = readMidi(exportPattern(seq, [60], 1, 'sparse', seededRandom(1)));
    expect(one.notes.length).toBeGreaterThan(0);
    expect(one.endTick).toBe(4 * PPQ);
    for (let i = 1; i <= 16; i++) seq[pi(`arp.s${i}.on`)] = 0;
    const silent = readMidi(exportPattern(seq, [60], 2, 'silent', seededRandom(1)));
    expect(silent.notes).toEqual([]);
    expect(silent.endTick).toBe(8 * PPQ);
    // A note that rings past the end still closes before the track does.
    expect(readMidi(midiFile([{ note: 60, velocity: 1, start: 0, end: 3 }], 120, 'long', 0, 1)).endTick).toBe(6 * PPQ);
  });

  it('counts swing in the length of a pass with an odd number of steps', () => {
    const whole = DIVISIONS.findIndex((d) => d[0] === '1/1');
    const beats = DIVISIONS[whole][1];
    // One step: the first is the long one of the swung pair.
    expect(passBeats(patch({ 'arp.steps': 1, 'arp.rate': whole, 'arp.swing': 0.75 }))).toBeCloseTo(beats * 1.75);
    expect(defaultBars(patch({ 'arp.steps': 1, 'arp.rate': whole, 'arp.swing': 0.75 }))).toBe(2);
    expect(defaultBars(patch({ 'arp.steps': 1, 'arp.rate': whole, 'arp.swing': 0 }))).toBe(1);
    // Three steps: long, short, long.
    expect(passBeats(patch({ 'arp.steps': 3, 'arp.rate': whole, 'arp.swing': 0.5 }))).toBeCloseTo(beats * 3.5);
  });

  it('makes the same file in slices as in one go', () => {
    const up = patch({ 'arp.mode': 1, 'arp.steps': 16 });
    const run = exportPatternSteps(up, [60, 63, 67], 4, 'sliced', seededRandom(7));
    let r = run.next();
    let slices = 0;
    let last = 0;
    while (!r.done) {
      expect(r.value).toBeGreaterThanOrEqual(last);
      expect(r.value).toBeLessThan(1);
      last = r.value;
      slices++;
      r = run.next();
    }
    expect(slices).toBeGreaterThan(1);
    expect(Array.from(r.value)).toEqual(Array.from(exportPattern(up, [60, 63, 67], 4, 'sliced', seededRandom(7))));
  });
});
