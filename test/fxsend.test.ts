import { describe, expect, it } from 'vitest';
import { ArpMode } from '../src/dsp/arp';
import { FT, OSC_TYPE, PARAMS } from '../src/dsp/params';
import type { Synth } from '../src/dsp/synth';
import { makeSynth, render, rms } from './helpers';

const BASIC = { 'osc1.type': OSC_TYPE.basic, 'osc2.type': OSC_TYPE.basic, 'f1.type': FT.off, 'amp.vel': 0 };
const two = { ...BASIC, 'osc2.on': 1, 'osc2.part': 1 }; // osc 1 in part A, osc 2 in part B
const pi = (id: string) => PARAMS.findIndex((d) => d.id === id);

/** Renders with the second (around-the-effects) bus, as the worklet does. */
function renderSplit(s: Synth, seconds: number) {
  const total = Math.round(seconds * s.sr);
  const fx = new Float32Array(total);
  const dry = new Float32Array(total);
  const [l, r, dl, dr] = [0, 0, 0, 0].map(() => new Float32Array(128));
  for (let off = 0; off < total; off += 128) {
    const n = Math.min(128, total - off);
    s.process(l, r, n, dl, dr);
    fx.set(l.subarray(0, n), off);
    dry.set(dl.subarray(0, n), off);
  }
  return { fx, dry };
}

describe('part FX send', () => {
  it('defaults to everything through the effects, so existing patches sound the same', () => {
    const a = makeSynth(two);
    a.noteOn(60, 1);
    const plain = render(a, 0.3).L;
    const b = makeSynth(two);
    b.noteOn(60, 1);
    const { fx, dry } = renderSplit(b, 0.3);
    expect(rms(dry)).toBe(0);
    expect(Array.from(fx)).toEqual(Array.from(plain));
  });

  it('sends each part its own share, and the two buses add up to the plain mix', () => {
    const settings = { ...two, 'part1.fx': 0, 'part2.fx': 0.5 };
    const a = makeSynth(settings);
    a.noteOn(60, 1);
    const plain = render(a, 0.3).L;
    const b = makeSynth(settings);
    b.noteOn(60, 1);
    const { fx, dry } = renderSplit(b, 0.3);
    expect(rms(fx)).toBeGreaterThan(0.005);
    expect(rms(dry)).toBeGreaterThan(rms(fx));
    for (let i = 0; i < plain.length; i += 97) expect(fx[i] + dry[i]).toBeCloseTo(plain[i], 5);
  });

  it('a part with no send stays entirely out of the effects', () => {
    const s = makeSynth({ ...BASIC, 'part1.fx': 0 });
    s.noteOn(60, 1);
    const { fx, dry } = renderSplit(s, 0.2);
    expect(rms(fx)).toBe(0);
    expect(rms(dry)).toBeGreaterThan(0.01);
  });

  it('parts with different sends play a shared key on voices of their own; equal sends still share one', () => {
    const split = makeSynth({ ...two, 'part2.fx': 0 });
    split.noteOn(60, 1);
    expect(split.voices.filter((v) => v.gate).map((v) => v.partMask).sort()).toEqual([0b01, 0b10]);
    split.noteOff(60);
    expect(split.voices.some((v) => v.gate)).toBe(false);
    const shared = makeSynth(two);
    shared.noteOn(60, 1);
    expect(shared.voices.filter((v) => v.gate).map((v) => v.partMask)).toEqual([0b11]);
  });

  it('a repeated key retriggers each part\'s own voice rather than taking over the other', () => {
    const s = makeSynth({ ...two, 'part2.fx': 0 });
    s.noteOn(60, 1);
    s.noteOn(60, 1);
    expect(s.voices.filter((v) => v.gate).map((v) => v.partMask).sort()).toEqual([0b01, 0b10]);
  });

  it('moving the send glides instead of jumping', () => {
    const s = makeSynth({ ...BASIC, 'osc1.shape': 0 }); // a sine
    s.noteOn(60, 1);
    renderSplit(s, 0.2);
    s.setParam(pi('part1.fx'), 0);
    const { fx } = renderSplit(s, 128 / s.sr);
    // Inside the first block after the change the effects share falls gradually to 0.
    const head = Math.max(...Array.from(fx.subarray(0, 16)).map(Math.abs));
    const tail = Math.max(...Array.from(fx.subarray(112, 128)).map(Math.abs));
    expect(head).toBeGreaterThan(tail * 4);
    expect(rms(renderSplit(s, 0.05).fx)).toBe(0);
  });
});

describe('joining a tied shared-arp note', () => {
  it('a mono part joins in its own lane, not a poly part\'s voice', () => {
    // Part B holds a tied shared-arp note on the poly pool; part A (mono) joins the shared arp.
    const s = makeSynth({ ...two, 'part1.arp': 0, 'part1.voice': 2, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
    s.noteOn(60, 1);
    render(s, 0.3);
    const poly = s.voices.find((v) => v.gate && v.source === 'arp' && v.partMask === 0b10)!;
    expect(poly).toBeDefined();
    s.setParam(pi('part1.arp'), 1); // Part A: direct -> shared arp
    render(s, 0.05);
    expect(poly.partMask).toBe(0b10); // B's poly voice was left alone
    const lane = s.voices.find((v) => v.gate && v.note === 60 && v.partMask === 0b01);
    expect(lane).toBeDefined();
    expect(lane).not.toBe(poly);
    // Mono voices take their notes from the note stack: A's entry there comes from the arp.
    const stack = (s as unknown as { stack: { note: number; partMask: number; source: string; group: number }[] }).stack;
    expect(stack.some((h) => h.note === 60 && h.partMask === 0b01 && h.source === 'arp' && h.group === 0)).toBe(true);
    expect(lane!.group).toBe(0); // part A's own mono lane
  });

  it('a poly part with a different send starts its own voice for the step', () => {
    const s = makeSynth({ ...two, 'part1.arp': 0, 'part1.fx': 0.2, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
    s.noteOn(60, 1);
    render(s, 0.3);
    s.setParam(pi('part1.arp'), 1);
    render(s, 0.05);
    const masks = s.voices.filter((v) => v.gate && v.note === 60).map((v) => v.partMask).sort();
    expect(masks).toEqual([0b01, 0b10]);
  });
});
