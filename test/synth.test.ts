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
    const seen: number[] = [];
    s.noteOn(60, 1);
    s.noteOn(64, 1);
    s.noteOn(67, 1);
    render(s, 0.8, () => {
      const v = s.voices.filter((x) => x.gate).map((x) => x.note);
      if (v.length && v[0] !== seen[seen.length - 1]) seen.push(v[0]);
    });
    expect(seen.slice(0, 6)).toEqual([60, 64, 67, 60, 64, 67]);
  });
});
