import { describe, expect, it } from 'vitest';
import { FT, pi } from '../src/dsp/params';
import { allFinite, makeSynth, peak, render, rms, zeroCrossFreq } from './helpers';

describe('Synth', () => {
  it('is silent with no notes', () => {
    const s = makeSynth();
    const { L } = render(s, 0.1);
    expect(peak(L)).toBe(0);
  });

  it('plays a note at the right pitch and releases to silence', () => {
    const s = makeSynth({ 'f1.type': FT.off, 'osc1.pos': 0 }); // pure sine
    s.noteOn(69, 1);
    const on = render(s, 0.5);
    expect(allFinite(on.L)).toBe(true);
    expect(rms(on.L, 12000)).toBeGreaterThan(0.01);
    expect(zeroCrossFreq(on.L, s.sr, 12000)).toBeCloseTo(440, 0);
    s.noteOff(69);
    render(s, 1);
    expect(s.activeVoices).toBe(0);
  });

  it('limits polyphony to the voice count and steals the oldest', () => {
    const s = makeSynth({ 'voice.count': 3 });
    for (const n of [60, 62, 64, 65]) s.noteOn(n, 0.8);
    render(s, 0.01);
    expect(s.activeVoices).toBe(3);
    const notes = s.voices.filter((v) => v.active).map((v) => v.note).sort();
    expect(notes).toEqual([62, 64, 65]);
  });

  it('mono legato returns to the previous held note', () => {
    const s = makeSynth({ 'voice.mode': 2 });
    s.noteOn(60, 1);
    s.noteOn(67, 1);
    render(s, 0.01);
    expect(s.voices[0].note).toBe(67);
    s.noteOff(67);
    expect(s.voices[0].note).toBe(60);
    expect(s.voices[0].gate).toBe(true);
    s.noteOff(60);
    expect(s.voices[0].gate).toBe(false);
  });

  it('holds notes with the sustain pedal', () => {
    const s = makeSynth();
    s.setSustain(true);
    s.noteOn(60, 1);
    s.noteOff(60);
    render(s, 0.05);
    expect(s.voices.some((v) => v.gate)).toBe(true);
    s.setSustain(false);
    expect(s.voices.some((v) => v.gate)).toBe(false);
  });

  it('stays finite and bounded across every filter type at full resonance', () => {
    for (let type = 0; type <= FT.formant; type++) {
      const s = makeSynth({ 'f1.type': type, 'f1.res': 1, 'f1.drive': 1, 'osc1.unison': 4 });
      for (const n of [36, 48, 60, 72, 84]) s.noteOn(n, 1);
      const { L, R } = render(s, 0.3, (b) => s.setParam(pi('f1.cutoff'), 20 * Math.pow(1000, (b % 50) / 50)));
      expect(allFinite(L) && allFinite(R), `filter ${type}`).toBe(true);
      expect(peak(L), `filter ${type}`).toBeLessThan(4);
    }
  });

  it('applies modulation from the matrix', () => {
    const s = makeSynth({ 'f1.type': FT.off, 'osc1.pos': 0, 'mod1.src': 21, 'mod1.dst': 1, 'mod1.amt': 12 / 48 });
    s.noteOn(57, 1); // A3 + 12 semitones = 440 Hz
    const { L } = render(s, 0.5);
    expect(zeroCrossFreq(L, s.sr, 12000)).toBeCloseTo(440, 0);
  });

  it('arpeggiates held notes in tempo', () => {
    const s = makeSynth({ 'arp.mode': 1, 'global.tempo': 120, 'arp.rate': 12 }); // 1/16 at 120 bpm = 125 ms
    const onsets: { note: number; t: number }[] = [];
    let prev = -1;
    s.noteOn(60, 1);
    s.noteOn(64, 1);
    s.noteOn(67, 1);
    render(s, 0.8, (block) => {
      const v = s.voices.filter((x) => x.gate).map((x) => x.note);
      const now = v.length ? v[0] : -1;
      if (now !== -1 && now !== prev) onsets.push({ note: now, t: (block * 128) / s.sr });
      prev = now;
    });
    expect(onsets.map((o) => o.note).slice(0, 6)).toEqual([60, 64, 67, 60, 64, 67]);
    // Steps start every 125 ms, to within one render quantum.
    for (let i = 1; i < onsets.length; i++) expect(Math.abs(onsets[i].t - onsets[i - 1].t - 0.125)).toBeLessThan(128 / s.sr + 1e-9);
    expect(onsets.length).toBe(Math.ceil(0.8 / 0.125));
  });

  it('gives the notes each step plays that step’s lane values, ratchets included', () => {
    const s = makeSynth({
      'arp.mode': 7, 'global.tempo': 120, 'arp.rate': 12, 'arp.steps': 4,
      'arp.s1.la': 0.5, 'arp.s1.lb': -1, 'arp.s2.la': -0.25, 'arp.s3.rat': 2, 'arp.s3.la': 1, 'arp.s4.on': 0, 'arp.s4.la': 0.9,
    });
    const seen: string[] = [];
    let prev = '';
    s.noteOn(60, 1);
    render(s, 0.6, () => {
      const v = s.voices.find((x) => x.gate);
      const now = v ? `${v.lane[0]},${v.lane[1]}` : '';
      if (now && now !== prev) seen.push(now);
      prev = now;
    });
    // Step 3 ratchets: both repeats carry its value; step 4 is a rest, so its value never sounds.
    expect(seen.slice(0, 5)).toEqual(['0.5,-1', '-0.25,0', '1,0', '1,0', '0.5,-1']);
    // A note played straight (no arp) carries none.
    const d = makeSynth({ 'arp.s1.la': 0.5 });
    d.noteOn(60, 1);
    render(d, 0.05);
    expect(Array.from(d.voices.find((x) => x.gate)!.lane)).toEqual([0, 0]);
  });

  it('keeps a note’s lane values when it is adopted for another key or a mono voice falls back to it', () => {
    const s = makeSynth({ 'voice.mode': 1 });
    const lanes = () => Array.from(s.voices.find((x) => x.gate)!.lane).map((x) => Math.round(x * 100) / 100);
    // An arp note with a step's lanes, then a note played straight over it on the mono voice.
    s.nextLane.set([0.8, -0.5]);
    s.alloc.play(72, 1, 'arp', 0, 1, 72);
    s.nextLane.fill(0);
    expect(lanes()).toEqual([0.8, -0.5]);
    s.alloc.play(60, 1, 'direct', 0, 1, 60);
    expect(lanes()).toEqual([0, 0]);
    // Letting go of it falls back to the arp note, with its lanes.
    s.alloc.stop(60, 0, 'direct');
    expect(lanes()).toEqual([0.8, -0.5]);
    // A tie that carries the note on for another key keeps them too (poly and mono).
    s.alloc.adopt(72, 0, 'arp', 60);
    expect(lanes()).toEqual([0.8, -0.5]);
    const p = makeSynth({});
    p.nextLane.set([0.3, 0]);
    p.alloc.play(72, 1, 'arp', 0, 1, 72);
    p.nextLane.fill(0);
    p.alloc.adopt(72, 0, 'arp', 60);
    expect(Array.from(p.voices.find((x) => x.gate)!.lane).map((x) => Math.round(x * 100) / 100)).toEqual([0.3, 0]);
  });

  it('gives a part joining an arp note on a voice of its own that note’s lane values', () => {
    const round = (v: { lane: Float32Array }) => Array.from(v.lane).map((x) => Math.round(x * 100) / 100);
    // Part B on another FX Send (a pool voice of its own), then on a mono lane of its own.
    for (const extra of [{ 'part2.fx': 0 }, { 'part2.voice': 2 }] as Record<string, number>[]) {
      const s = makeSynth(extra);
      s.nextLane.set([0.8, -0.5]);
      s.alloc.play(60, 1, 'arp', 0, 1, 60);
      s.nextLane.fill(0);
      s.alloc.joinShared(60, 0, 1);
      const joined = s.voices.filter((v) => v.gate);
      expect(joined.length).toBe(2);
      for (const v of joined) expect(round(v)).toEqual([0.8, -0.5]);
    }
  });

  it('gives even very short arp gates a chance to sound', () => {
    const s = makeSynth({ 'arp.mode': 1, 'global.tempo': 240, 'arp.rate': 15, 'arp.gate': 0.05, 'arp.swing': 0.75 });
    s.noteOn(60, 1);
    s.noteOn(64, 1);
    const { L } = render(s, 0.5);
    expect(rms(L)).toBeGreaterThan(0.001);
  });

  it('releases directly played notes when the arpeggiator is switched on', () => {
    const s = makeSynth();
    s.noteOn(60, 1);
    render(s, 0.01);
    s.setParam(pi('arp.mode'), 1);
    expect(s.voices.some((v) => v.gate)).toBe(false);
  });

  it('releases held voices beyond a reduced voice count', () => {
    const s = makeSynth({ 'voice.count': 3 });
    for (const n of [60, 64, 67]) s.noteOn(n, 1);
    render(s, 0.01);
    s.setParam(pi('voice.count'), 1);
    expect(s.voices.filter((v) => v.gate).length).toBe(1);
  });

  it('restores the held note velocity on a legato return', () => {
    const s = makeSynth({ 'voice.mode': 2 });
    s.noteOn(60, 0.2);
    s.noteOn(67, 1);
    s.noteOff(67);
    expect(s.voices[0].velocity).toBeCloseTo(0.2);
  });

  it('keeps very short amp envelopes audible', () => {
    const s = makeSynth({
      'f1.type': FT.off,
      'env1.attack': 0.0001,
      'env1.decay': 0.0003,
      'env1.sustain': 0,
      'env1.release': 0,
    });
    s.noteOn(69, 1);
    const { L } = render(s, 0.01);
    // The whole pulse lasts under one 32-sample block; sampling the envelope only at block ends
    // would render silence.
    expect(peak(L)).toBeGreaterThan(0.002);
  });
});
