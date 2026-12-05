import { describe, expect, it } from 'vitest';
import { ArpMode } from '../src/dsp/arp';
import { FT, OSC_TYPE, PARAMS } from '../src/dsp/params';
import { PATTERN_NAMES } from '../src/dsp/patterns';
import { makeSynth, seededRandom } from './helpers';

// Throws seeded random sequences of keys, sustain, arp steps and part settings at the synth and
// checks the voice-allocation invariants (src/dsp/alloc.ts) after every event and every block.

const pi = (id: string) => PARAMS.findIndex((d) => d.id === id);

const BASE = {
  'osc1.type': OSC_TYPE.basic,
  'osc2.type': OSC_TYPE.basic,
  'osc3.type': OSC_TYPE.basic,
  'f1.type': FT.off,
  'osc2.on': 1,
  'osc3.on': 1,
  'osc2.part': 1,
  'osc3.part': 2,
  'global.tempo': 300,
  'arp.steps': 4,
};

function fuzz(seed: number, events: number, withSends: boolean) {
  const r = seededRandom(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const s = makeSynth(BASE);
  const out = new Float32Array(64);
  const out2 = new Float32Array(64);
  const log: string[] = [];
  const settings: [string, () => number][] = [
    ['voice.mode', () => pick([0, 0, 1, 2])],
    ['voice.count', () => pick([1, 2, 4, 8, 16])],
    ['arp.mode', () => pick([ArpMode.off, ArpMode.off, ArpMode.up, ArpMode.random])],
    ['arp.latch', () => pick([0, 0, 1])],
    ['arp.s1.tie', () => pick([0, 1])],
    ['arp.s2.tie', () => pick([0, 1])],
  ];
  for (let q = 1; q <= 3; q++) {
    settings.push(
      [`part${q}.voice`, () => pick([0, 0, 1, 2, 3])],
      [`part${q}.arp`, () => pick([0, 1, 1, 2])],
      [`part${q}.pat`, () => Math.floor(r() * PATTERN_NAMES.length)],
      [`part${q}.latch`, () => pick([0, 0, 1])],
      [`part${q}.lo`, () => pick([0, 0, 60])],
      [`part${q}.chan`, () => pick([0, 0, 1, 2])],
      [`part${q}.mute`, () => pick([0, 0, 0, 1])],
    );
    if (withSends) settings.push([`part${q}.fx`, () => pick([1, 1, 0.5, 0])]);
  }
  for (const [id] of settings) expect(pi(id), id).toBeGreaterThanOrEqual(0);
  const seen = { poly: 0, mono: 0, lanes: 0, arp: 0 };
  const notes = [57, 60, 62, 64];
  for (let e = 0; e < events; e++) {
    const roll = r();
    const note = pick(notes);
    const ch = pick([0, 0, 1, 2]);
    if (roll < 0.35) {
      s.noteOn(note, 0.3 + r() * 0.7, ch);
      log.push(`on ${note} ch${ch}`);
    } else if (roll < 0.65) {
      s.noteOff(note, ch);
      log.push(`off ${note} ch${ch}`);
    } else if (roll < 0.7) {
      const on = r() < 0.5;
      s.setSustain(on);
      log.push(`sustain ${on}`);
    } else if (roll < 0.72) {
      const cap = pick([0, 0, 2, 3, 6]);
      s.setVoiceCap(cap); // overload protection
      log.push(`cap ${cap}`);
    } else if (roll < 0.85) {
      const [id, value] = pick(settings);
      const v = value();
      s.setParam(pi(id), v);
      log.push(`${id} = ${v}`);
    } else {
      const blocks = 1 + Math.floor(r() * 12);
      for (let b = 0; b < blocks; b++) s.process(out, out2, 64);
      log.push(`render ${blocks * 64}`);
    }
    // With FX Sends moving mid-note, a sounding pool voice can hold parts whose sends have since
    // drifted apart (see alloc.ts), so the send check only runs when sends stay put.
    for (const v of s.voices) {
      if (!v.gate) continue;
      if (v.group === -1) seen.poly++;
      else if (v.group === 4) seen.mono++;
      else seen.lanes++;
      if (v.source !== 'direct') seen.arp++;
    }
    const errors = s.alloc.check(!withSends);
    if (errors.length) throw new Error(`seed ${seed}, after: ${log.slice(-12).join(' | ')}\n${errors.join('\n')}`);
  }
  return seen;
}

describe('voice allocation invariants', () => {
  it('hold through random playing and part changes', () => {
    const seen = { poly: 0, mono: 0, lanes: 0, arp: 0 };
    for (let seed = 1; seed <= 12; seed++) for (const [k, n] of Object.entries(fuzz(seed, 1500, false))) seen[k as keyof typeof seen] += n;
    // The runs reach every kind of voice: the pool, the patch's mono voice, part lanes, and arp notes.
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(100);
  }, 60_000);

  it('hold while FX Sends move too (except the send check itself)', () => {
    for (let seed = 101; seed <= 106; seed++) fuzz(seed, 1500, true);
  }, 60_000);

  it('check() reports a broken invariant', () => {
    const s = makeSynth(BASE);
    s.noteOn(60, 1);
    const v = s.voices.find((x) => x.gate)!;
    v.group = 2; // a pool voice claiming to be part C's mono lane
    expect(s.alloc.check().length).toBeGreaterThan(0);
  });
});
