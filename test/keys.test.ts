import { describe, expect, it } from 'vitest';
import { CHORD_NAMES, MAX_CHORD, SCALES, SCALE_NAMES, inScale, keyNotes, snap } from '../src/dsp/keys';
import { pi } from '../src/dsp/params';
import { makeSynth, render } from './helpers';

const notes = (note: number, root: number, scale: number, chord: number) => {
  const out: number[] = [];
  const n = keyNotes(note, root, scale, chord, out);
  return out.slice(0, n);
};
const S = (name: string) => SCALE_NAMES.indexOf(name as never);
const C = (name: string) => CHORD_NAMES.indexOf(name as never);
const sounding = (s: ReturnType<typeof makeSynth>) =>
  s.voices
    .filter((v) => v.active && v.gate)
    .map((v) => v.note)
    .sort((a, b) => a - b);

describe('scale and chord keys', () => {
  it('has a scale for every name, each starting on the root', () => {
    expect(SCALES.length).toBe(SCALE_NAMES.length);
    for (const s of SCALES) expect(s[0]).toBe(0);
  });

  it('plays every key as it is with no scale and no chord', () => {
    for (let n = 0; n < 128; n++) expect(notes(n, 0, 0, 0)).toEqual([n]);
  });

  it('moves a key outside the scale down onto it', () => {
    // C major: C♯ → C, F♯ → F; D major (root 2): C → B (C♯ is in it, C isn't).
    expect(snap(61, 0, S('Major'))).toBe(60);
    expect(snap(66, 0, S('Major'))).toBe(65);
    expect(snap(64, 0, S('Major'))).toBe(64);
    expect(snap(60, 2, S('Major'))).toBe(59);
    expect(inScale(61, 2, S('Major'))).toBe(true);
    // Minor pentatonic on A (root 9): B → A.
    expect(snap(71, 9, S('Minor Pentatonic'))).toBe(69);
  });

  it('builds chords that fit the scale', () => {
    const maj = S('Major');
    expect(notes(60, 0, maj, C('Triad'))).toEqual([60, 64, 67]); // C
    expect(notes(62, 0, maj, C('Triad'))).toEqual([62, 65, 69]); // D minor
    expect(notes(71, 0, maj, C('Triad'))).toEqual([71, 74, 77]); // B diminished
    expect(notes(67, 0, maj, C('Seventh'))).toEqual([67, 71, 74, 77]); // G7
    expect(notes(60, 0, maj, C('Seventh'))).toEqual([60, 64, 67, 71]); // Cmaj7
    expect(notes(61, 0, maj, C('Triad'))).toEqual([60, 64, 67]); // C♯ plays C's chord
  });

  it('builds plain chords with no scale', () => {
    expect(notes(60, 0, 0, C('Triad'))).toEqual([60, 64, 67]);
    expect(notes(60, 0, 0, C('Seventh'))).toEqual([60, 64, 67, 70]);
    expect(notes(60, 0, 0, C('Ninth'))).toEqual([60, 64, 67, 70, 74]);
    expect(notes(60, 0, 0, C('Octave'))).toEqual([60, 72]);
    expect(notes(60, 0, 0, C('Fifth'))).toEqual([60, 67]);
  });

  it('never plays the same note twice, nor past the top key', () => {
    const bad: string[] = [];
    for (let scale = 0; scale < SCALES.length; scale++) {
      for (let chord = 0; chord < CHORD_NAMES.length; chord++) {
        for (let root = 0; root < 12; root++) {
          for (let n = 0; n < 128; n++) {
            const out = notes(n, root, scale, chord);
            // Collected rather than asserted one by one: a million expect() calls take seconds.
            const ok =
              out.length > 0 && out.length <= MAX_CHORD && new Set(out).size === out.length && Array.from(out).every((m) => m >= 0 && m <= 127);
            if (!ok) bad.push(`scale ${scale} chord ${chord} root ${root} key ${n}: ${out.join(' ')}`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('plays a chord from one key and lets all of it go together', () => {
    const s = makeSynth({ 'key.chord': C('Triad') });
    s.noteOn(60, 0.8);
    render(s, 0.01);
    expect(sounding(s)).toEqual([60, 64, 67]);
    s.noteOff(60);
    expect(sounding(s)).toEqual([]);
  });

  it('lets go of what a key played when it was pressed, even after the chord changes', () => {
    const s = makeSynth({ 'key.chord': C('Triad') });
    s.noteOn(60, 0.8);
    s.setParam(pi('key.chord'), C('Seventh'));
    s.setParam(pi('key.scale'), S('Minor'));
    s.noteOff(60);
    expect(sounding(s)).toEqual([]);
  });

  it('keeps a note two held keys play until both are let go', () => {
    const s = makeSynth({ 'key.scale': S('Major') });
    s.noteOn(60, 0.8);
    s.noteOn(61, 0.8); // also C
    s.noteOff(61);
    render(s, 0.01);
    expect(sounding(s)).toEqual([60]);
    s.noteOff(60);
    expect(sounding(s)).toEqual([]);
  });

  it('feeds a chord to the arpeggiator', () => {
    const s = makeSynth({ 'key.chord': C('Triad'), 'arp.mode': 1, 'global.tempo': 240, 'arp.rate': 12 });
    s.noteOn(48, 0.8);
    const heard = new Set<number>();
    for (let i = 0; i < 60; i++) {
      render(s, 0.02);
      for (const n of sounding(s)) heard.add(n);
    }
    expect([...heard].sort((a, b) => a - b)).toEqual([48, 52, 55]);
  });

  it('records a pattern as the keys play live: snapped and as chords', () => {
    const s = makeSynth({ 'key.scale': S('Major'), 'key.chord': C('Triad'), 'arp.mode': 1, 'global.tempo': 240, 'arp.rate': 12 });
    const steps = s.recordArpSteps([49], 1);
    let r = steps.next();
    while (!r.done) r = steps.next();
    // C♯ snaps down to C, which plays C–E–G.
    expect([...new Set(r.value.map((n) => n.note))].sort((a, b) => a - b)).toEqual([48, 52, 55]);
    // Only what the arpeggiator's part takes, as live: a part over C–D plays just the C.
    const narrow = makeSynth({ 'key.scale': S('Major'), 'key.chord': C('Triad'), 'arp.mode': 1, 'global.tempo': 240, 'arp.rate': 12, 'part1.lo': 48, 'part1.hi': 50 });
    const steps2 = narrow.recordArpSteps([48], 1);
    let r2 = steps2.next();
    while (!r2.done) r2 = steps2.next();
    expect([...new Set(r2.value.map((n) => n.note))]).toEqual([48]);
    // On the arp's grid: a step every 1/16 at 240 bpm (62.5 ms), each ending before the next.
    const starts = r2.value.map((n) => n.start);
    expect(starts[0]).toBe(0);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeCloseTo(0.0625, 3);
    for (const n of r2.value) expect(n.end).toBeGreaterThan(n.start);
  });

  it('leaves out of a recording an arp step transposed outside the part’s range', () => {
    // An octave pattern climbs 48 → 60; a part over C–D takes only the 48.
    const s = makeSynth({ 'arp.mode': 1, 'arp.octaves': 2, 'global.tempo': 240, 'arp.rate': 12, 'part1.lo': 48, 'part1.hi': 50 });
    const steps = s.recordArpSteps([48], 1);
    let r = steps.next();
    while (!r.done) r = steps.next();
    expect([...new Set(r.value.map((n) => n.note))]).toEqual([48]);
  });

  it('sends a key’s own expression to each note it plays', () => {
    const s = makeSynth({ 'key.chord': C('Fifth') });
    s.noteOn(60, 0.8, 2);
    render(s, 0.01);
    s.expression('pressure', 2, 0.7, 60);
    const v = s.voices.filter((x) => x.active).map((x) => x.exprPressure);
    expect(v).toEqual([0.7, 0.7]);
  });

  it('forgets held keys on a panic', () => {
    const s = makeSynth({ 'key.chord': C('Triad') });
    s.noteOn(60, 0.8);
    s.allNotesOff(true);
    s.setParam(pi('key.chord'), 0);
    s.noteOn(60, 0.8);
    s.noteOff(60);
    expect(sounding(s)).toEqual([]);
  });

  it('leaves a newer key’s note when a key from before a panic is let go', () => {
    const s = makeSynth({ 'key.scale': 1 }); // C major: C# plays C
    s.noteOn(60, 0.8);
    s.allNotesOff(true);
    s.noteOn(61, 0.8);
    s.noteOff(60);
    expect(sounding(s)).toEqual([60]);
    s.noteOff(61);
    expect(sounding(s)).toEqual([]);
  });
});
