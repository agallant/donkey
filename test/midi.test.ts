import { describe, expect, it } from 'vitest';
import type { InputSink } from '../src/ui/input';
import { DEFAULT_MIDI_SETTINGS, ExpressionMirror, MidiParser, type MidiSettings, sanitizeMidiSettings, validAuxCc } from '../src/ui/midi';
import { ArpMode } from '../src/dsp/arp';
import { D } from '../src/dsp/layout';
import { SRC } from '../src/dsp/params';
import { allFinite, makeSynth, render, rms, zeroCrossFreq } from './helpers';

/** A sink that records every call, to check what a stream of MIDI bytes turns into. */
function recorder() {
  const calls: string[] = [];
  const sink: InputSink = {
    noteOn: (n, v, ch) => void calls.push(`on ${n} ${v.toFixed(2)} ch${ch}`),
    noteOff: (n, ch) => void calls.push(`off ${n} ch${ch}`),
    bend: (v) => void calls.push(`bend ${v.toFixed(3)}`),
    wheel: (v) => void calls.push(`wheel ${v.toFixed(2)}`),
    pressure: (v) => void calls.push(`pressure ${v.toFixed(2)}`),
    sustain: (on) => void calls.push(`sustain ${on}`),
    expression: (k, ch, v, note) => void calls.push(`${k} ch${ch} ${v.toFixed(2)}${note === undefined ? '' : ` note${note}`}`),
    resetExpression: () => void calls.push('reset'),
    aux: (v) => void calls.push(`aux ${v.toFixed(2)}`),
  };
  return { calls, sink };
}

function parser(settings: Partial<MidiSettings> = {}) {
  const r = recorder();
  const s: MidiSettings = { ...DEFAULT_MIDI_SETTINGS, ...settings };
  const lit: string[] = [];
  const p = new MidiParser(r.sink, (n, on) => void lit.push(`${n}${on ? '+' : '-'}`), () => s);
  return { ...r, p, s, lit };
}

/** The MPE configuration message for a zone: RPN 6 on its master channel (0 = channel 1, 15 = channel 16). */
const mpeConfig = (p: MidiParser, masterChannel: number, members: number) => {
  p.handle([0xb0 | masterChannel, 101, 0]);
  p.handle([0xb0 | masterChannel, 100, 6]);
  p.handle([0xb0 | masterChannel, 6, members]);
};

describe('MIDI input', () => {
  it('plays notes with their channel and treats velocity 0 as a note-off', () => {
    const { p, calls, lit } = parser();
    p.handle([0x92, 60, 127]);
    p.handle([0x92, 60, 0]);
    p.handle([0x82, 64, 0]); // a note-off for a note that was never on: ignored
    expect(calls).toEqual(['on 60 1.00 ch3', 'off 60 ch3']);
    expect(lit).toEqual(['60+', '60-']);
  });

  it('routes mod wheel, sustain, bend and channel aftertouch to the global controls without MPE', () => {
    const { p, calls } = parser();
    p.handle([0xb0, 1, 127]);
    p.handle([0xb0, 64, 127]);
    p.handle([0xe0, 0x7f, 0x7f]);
    p.handle([0xd0, 64]);
    expect(calls).toEqual(['wheel 1.00', 'sustain true', 'bend 1.000', 'pressure 0.50']);
  });

  it('gives polyphonic aftertouch to its own note, not to everything', () => {
    const { p, calls } = parser();
    p.handle([0xa1, 60, 127]);
    expect(calls).toEqual(['pressure ch2 1.00 note60']);
  });

  it('sends slide (CC 74) per channel', () => {
    const { p, calls } = parser();
    p.handle([0xb4, 74, 64]);
    expect(calls).toEqual([`slide ch5 ${(64 / 127).toFixed(2)}`]);
  });

  it('feeds the chosen controller to Aux, but never steals a controller with a job', () => {
    const { p, calls, s } = parser({ auxCc: 16 });
    p.handle([0xb0, 16, 127]);
    p.handle([0xb0, 17, 127]); // not the Aux controller
    s.auxCc = 1; // the mod wheel can't be Aux: it stays the wheel
    p.handle([0xb0, 1, 127]);
    expect(calls).toEqual(['aux 1.00', 'wheel 1.00']);
    expect(validAuxCc(1)).toBe(false);
    expect(validAuxCc(74)).toBe(false);
    expect(validAuxCc(16)).toBe(true);
    expect(validAuxCc(0)).toBe(false);
    expect(validAuxCc(300)).toBe(false);
  });

  it('All Notes Off releases held notes and the pedal and rests only the channels this input moved', () => {
    const { p, calls } = parser();
    p.handle([0x90, 60, 100]);
    p.handle([0xb0, 64, 127]);
    p.handle([0xb4, 74, 64]); // slide on channel 5
    calls.length = 0;
    p.handle([0xb0, 123, 0]);
    expect(calls).toEqual(['sustain false', 'off 60 ch1', 'bend ch5 0.00', 'pressure ch5 0.00', 'slide ch5 0.00']);
  });

  it('ignores system messages, malformed input and out-of-range data', () => {
    const { p, calls } = parser();
    p.handle(null);
    p.handle([]);
    p.handle([0xf8]);
    p.handle([0xf0, 1, 2, 0xf7]);
    p.handle([0x40, 1, 2]); // a data byte with no status
    p.handle([0x90]); // a note-on that lost its data
    p.handle([0xe0, 0xff, 0xff]); // data bytes above 127 are damaged: dropped, not masked
    p.handle([0xe0, 0x7f]); // a bend that lost a data byte
    p.handle([0xe0, 0x7f, 0.5]); // not a byte
    p.handle([0x90 + 0.5, 60, 100]); // a status byte that isn't an integer
    expect(calls).toEqual([]);
  });
});

describe('ExpressionMirror', () => {
  it('keeps the latest channel expression for a retry after a failed start, and forgets it on reset', () => {
    const m = new ExpressionMirror();
    m.set('bend', 2, 3);
    m.set('bend', 2, 5); // the latest wins
    m.set('slide', 3, 0.5);
    const seen: string[] = [];
    const replay = () => {
      seen.length = 0;
      m.replay((k, ch, v) => void seen.push(`${k} ch${ch} ${v}`));
      return [...seen].sort();
    };
    expect(replay()).toEqual(['bend ch2 5', 'slide ch3 0.5']);
    expect(replay()).toEqual(['bend ch2 5', 'slide ch3 0.5']); // replaying doesn't consume it
    m.clear();
    expect(replay()).toEqual([]);
  });
});

describe('MPE', () => {
  it('is off until the controller configures it (Auto), so a plain bend stays global', () => {
    const { p, calls } = parser();
    expect(p.mpe).toBe(false);
    p.handle([0xe1, 0x7f, 0x7f]);
    expect(calls).toEqual(['bend 1.000']);
  });

  it('follows the controller\'s configuration message and bends the member channel in its own range', () => {
    const { p, calls } = parser();
    mpeConfig(p, 0, 7); // lower zone: master 1, members 2-8
    expect(p.mpe).toBe(true);
    calls.length = 0;
    p.handle([0xe1, 0x7f, 0x7f]); // member channel 2, full bend up: +48 semitones
    p.handle([0xe0, 0x7f, 0x7f]); // master channel: global bend
    p.handle([0xe9, 0x7f, 0x7f]); // channel 10 is outside the zone: global bend
    p.handle([0xd2, 127]); // member channel pressure: per channel
    p.handle([0xd0, 127]); // master channel pressure: global
    expect(calls).toEqual(['bend ch2 48.00', 'bend 1.000', 'bend 1.000', 'pressure ch3 1.00', 'pressure 1.00']);
  });

  it('honours the pitch bend range (RPN 0) a member channel is given', () => {
    const { p, calls } = parser({ mpe: 'on' });
    p.handle([0xb1, 101, 0]);
    p.handle([0xb1, 100, 0]);
    p.handle([0xb1, 6, 24]);
    p.handle([0xb1, 38, 50]); // 24.5 semitones
    p.handle([0xe1, 0x7f, 0x7f]);
    expect(calls).toEqual(['bend ch2 24.50']);
  });

  it('can be forced On (channels 2-16) or Off whatever the controller says', () => {
    const on = parser({ mpe: 'on' });
    on.p.handle([0xef, 0x7f, 0x7f]); // channel 16 is a member of the default lower zone
    expect(on.calls).toEqual(['bend ch16 48.00']);
    const off = parser({ mpe: 'off' });
    mpeConfig(off.p, 0, 15);
    off.calls.length = 0;
    off.p.handle([0xe1, 0x7f, 0x7f]);
    expect(off.calls).toEqual(['bend 1.000']);
  });

  it('On means channels 2-16 even after the controller advertised a smaller zone', () => {
    const { p, calls } = parser({ mpe: 'on' });
    mpeConfig(p, 0, 7); // the controller says channels 2-8
    calls.length = 0;
    p.handle([0xef, 0x7f, 0x7f]); // channel 16
    expect(calls).toEqual(['bend ch16 48.00']);
  });

  it('disposing an input lets go of its notes and only the channels it moved', () => {
    const { p, calls } = parser();
    p.handle([0x93, 60, 100]);
    p.handle([0xe2, 0x7f, 0x7f]);
    calls.length = 0;
    p.dispose();
    expect(calls).toEqual(['off 60 ch4', 'bend ch3 0.00', 'pressure ch3 0.00', 'slide ch3 0.00']);
  });

  it('ignores the controller\'s MPE configuration while MPE is Off', () => {
    const { p, calls } = parser({ mpe: 'off' });
    p.handle([0xb1, 74, 127]); // slide on channel 2
    calls.length = 0;
    mpeConfig(p, 0, 7);
    expect(calls).toEqual([]);
    expect(p.mpe).toBe(false);
  });

  it('puts expression back at rest when MPE is switched off', () => {
    const { p, calls, s } = parser({ mpe: 'on' });
    p.handle([0xe1, 0x7f, 0x7f]);
    s.mpe = 'off';
    calls.length = 0;
    p.handle([0xe1, 0x7f, 0x7f]);
    expect(calls).toEqual(['bend ch2 0.00', 'pressure ch2 0.00', 'slide ch2 0.00', 'bend 1.000']);
  });

  it('supports an upper zone, and a configuration of 0 members switches a zone off', () => {
    const { p, calls } = parser();
    mpeConfig(p, 15, 3); // upper zone: master 16, members 13-15
    calls.length = 0;
    p.handle([0xe0 | 14, 0x7f, 0x7f]); // channel 15: member
    p.handle([0xe0 | 11, 0x7f, 0x7f]); // channel 12: not a member
    expect(calls).toEqual(['bend ch15 48.00', 'bend 1.000']);
    mpeConfig(p, 15, 0);
    expect(p.mpe).toBe(false);
  });

  it('ignores NRPN data entry and an RPN sent on a non-master channel for the MPE configuration', () => {
    const { p } = parser();
    p.handle([0xb2, 101, 0]);
    p.handle([0xb2, 100, 6]);
    p.handle([0xb2, 6, 5]); // channel 3 isn't a master channel
    p.handle([0xb0, 99, 0]); // NRPN select...
    p.handle([0xb0, 6, 5]); // ...so this data entry isn't the MPE configuration
    expect(p.mpe).toBe(false);
  });
});

describe('settings', () => {
  it('sanitises whatever was stored', () => {
    expect(sanitizeMidiSettings({})).toEqual(DEFAULT_MIDI_SETTINGS);
    expect(sanitizeMidiSettings({ mpe: 'sideways' as never, auxCc: 74 })).toEqual(DEFAULT_MIDI_SETTINGS);
    expect(sanitizeMidiSettings({ mpe: 'on', auxCc: 17 })).toEqual({ mpe: 'on', auxCc: 17 });
    expect(sanitizeMidiSettings({ auxCc: Number.NaN })).toEqual(DEFAULT_MIDI_SETTINGS);
  });
});

describe('expression in the synth', () => {
  const BASIC = { 'osc1.type': 0, 'f1.type': 0, 'amp.vel': 0, 'env1.sustain': 1 };

  it('bends one note and leaves the others alone', () => {
    const s = makeSynth(BASIC);
    s.noteOn(60, 1, 2);
    s.noteOn(67, 1, 3);
    render(s, 0.05);
    s.expression('bend', 2, 12);
    const [a, b] = s.voices.filter((v) => v.active);
    expect(a.exprBend).toBe(12);
    expect(b.exprBend).toBe(0);
  });

  it('gives a note that starts on a channel the channel\'s current expression', () => {
    const s = makeSynth(BASIC);
    s.expression('bend', 4, 3);
    s.expression('slide', 4, 0.5);
    s.noteOn(60, 1, 4);
    const v = s.voices.find((x) => x.active)!;
    expect(v.exprBend).toBe(3);
    expect(v.exprSlide).toBe(0.5);
    s.resetExpression();
    expect(v.exprBend).toBe(0);
    s.noteOn(62, 1, 4);
    expect(s.voices.filter((x) => x.active).every((x) => x.exprBend === 0)).toBe(true);
  });

  it('polyphonic aftertouch reaches only its note', () => {
    const s = makeSynth(BASIC);
    s.noteOn(60, 1, 1);
    s.noteOn(64, 1, 1);
    render(s, 0.05);
    s.expression('pressure', 1, 0.8, 64);
    const byNote = new Map(s.voices.filter((v) => v.active).map((v) => [v.note, v.exprPressure]));
    expect(byNote.get(64)).toBeCloseTo(0.8);
    expect(byNote.get(60)).toBe(0);
  });

  it('a mono note coming back to the top gets its own channel expression and its own pressure', () => {
    const s = makeSynth({ ...BASIC, 'voice.mode': 1 });
    s.expression('bend', 2, 12);
    s.expression('bend', 3, -12);
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.8, 60);
    s.noteOn(67, 1, 3);
    const v = s.voices[0];
    expect(v.exprBend).toBe(-12);
    s.noteOff(67, 3);
    expect(v.note).toBe(60);
    expect(v.exprBend).toBe(12);
    expect(v.exprPressure).toBeCloseTo(0.8);
    // After a reset, the held key doesn't bring back a pressure that was cleared.
    s.expression('pressure', 2, 0.6, 60);
    s.noteOn(67, 1, 3);
    s.resetExpression();
    s.noteOff(67, 3);
    expect(v.exprPressure).toBe(0);
  });

  it('a key held with its own pressure keeps it when another source starts the same key', () => {
    const s = makeSynth({ ...BASIC, 'voice.mode': 1 });
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.7, 60);
    (s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number): void }).play(60, 1, 'arp', 2); // the arp plays the held key
    expect(s.voices[0].exprPressure).toBeCloseTo(0.7);
  });

  it('mono: a key\'s pressure outlives an arp-only entry and follows channel pressure', () => {
    const s = makeSynth({ ...BASIC, 'voice.mode': 1 });
    const synth = s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number): void; stop(n: number, ch: number, src?: 'direct' | 'arp'): void };
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.7, 60);
    synth.play(60, 1, 'arp', 2);
    synth.stop(60, 2, 'arp'); // the arp's gate ends...
    synth.play(60, 1, 'arp', 2); // ...and the next step starts on the still-held key
    expect(s.voices[0].exprPressure).toBeCloseTo(0.7);
    // Channel pressure moves every key on its channel, held ones included.
    s.expression('pressure', 2, 0.2);
    synth.stop(60, 2, 'arp');
    synth.play(60, 1, 'arp', 2);
    expect(s.voices[0].exprPressure).toBeCloseTo(0.2);
    // Releasing the key forgets it: pressing it again starts without the old pressure.
    s.noteOff(60, 2);
    s.noteOn(60, 1, 2);
    expect(s.voices[0].exprPressure).toBeCloseTo(0.2); // the channel's pressure, not the old 0.7
  });

  it('poly: an arp restarting a held key keeps that key\'s own pressure', () => {
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up });
    const synth = s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number): void; stop(n: number, ch: number, src?: 'direct' | 'arp'): void };
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.7, 60);
    synth.play(60, 1, 'arp', 2);
    const arpVoice = s.voices.find((v) => v.active && v.source === 'arp')!;
    expect(arpVoice.exprPressure).toBeCloseTo(0.7);
  });

  it('an arp voice takes its key\'s own pitch and slide, sent before the arp played it', () => {
    // A plugin host sends a note's expression with its note-on, before the arp's first step.
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up });
    s.noteOn(60, 1, 2);
    s.expression('bend', 2, 0.5, 60);
    s.expression('slide', 2, 0.25, 60);
    expect(s.voices.some((v) => v.active)).toBe(false);
    render(s, 0.05);
    const v = s.voices.find((x) => x.active && x.note === 60)!;
    expect(v.exprBend).toBe(0.5);
    expect(v.exprSlide).toBe(0.25);
    // A channel-wide bend replaces the key's own for the notes that follow, too.
    s.expression('bend', 2, -1);
    render(s, 1);
    expect(s.voices.filter((x) => x.active).every((x) => x.exprBend === -1)).toBe(true);
  });

  it('a key\'s expression follows its arp notes a step transposed', () => {
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up, 'arp.steps': 1, 'arp.s1.tr': 12 });
    s.noteOn(60, 1, 2);
    s.expression('bend', 2, 0.5, 60);
    render(s, 0.05);
    const v = s.voices.find((x) => x.active && x.note === 72)!;
    expect(v.exprBend).toBe(0.5); // started with key 60's bend, not key 72's (none)
    s.expression('slide', 2, 0.3, 60);
    expect(v.exprSlide).toBe(0.3); // and moves with it
    s.expression('slide', 2, 0.9, 72);
    expect(v.exprSlide).toBe(0.3); // key 72 is another key
  });

  it('a tied arp note carries on for the key of the step it ties into', () => {
    // Step 1 plays key 60 up an octave and ties into step 2, which plays key 72: the same pitch.
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up, 'arp.steps': 2, 'arp.s1.tr': 12, 'arp.s1.tie': 1 });
    s.noteOn(60, 1, 2);
    s.noteOn(72, 1, 2);
    render(s, 0.05);
    const v = s.voices.find((x) => x.active && x.note === 72)!;
    expect(v.key).toBe(60);
    render(s, 0.1); // into step 2 (a step is 0.125 s), before its gate ends
    expect(v.active && v.gate && v.note === 72).toBe(true);
    expect(v.key).toBe(72);
    s.expression('bend', 2, -0.5, 72);
    expect(v.exprBend).toBe(-0.5);
  });

  it('a tied arp note takes the expression of the key it carries on for', () => {
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up, 'arp.steps': 2, 'arp.s1.tr': 12, 'arp.s1.tie': 1 });
    s.noteOn(60, 1, 2);
    s.noteOn(72, 1, 2);
    s.expression('bend', 2, 2, 60);
    s.expression('pressure', 2, 0.6, 72);
    s.expression('bend', 2, -3, 72);
    render(s, 0.05);
    const v = s.voices.find((x) => x.active && x.note === 72)!;
    expect(v.exprBend).toBe(2); // key 60's
    render(s, 0.1); // tied into key 72's step
    expect(v.key).toBe(72);
    expect(v.exprBend).toBe(-3);
    expect(v.exprPressure).toBe(0.6);
  });

  it('a latched arp key let go between steps keeps its own pitch and slide', () => {
    const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up, 'arp.latch': 1 });
    s.noteOn(60, 1, 2);
    s.expression('bend', 2, 0.5, 60);
    s.expression('slide', 2, 0.25, 60);
    render(s, 0.09); // past the first step's gate, before the next step
    s.noteOff(60, 2);
    render(s, 0.5); // later steps, played by the latch alone
    const v = s.voices.filter((x) => x.active && x.note === 60);
    expect(v.length).toBeGreaterThan(0);
    for (const x of v) {
      expect(x.exprBend).toBe(0.5);
      expect(x.exprSlide).toBe(0.25);
    }
  });

  it('mono: releasing a key keeps its pressure for an arp note still sounding on it', () => {
    // Part A plays the keys directly, part B is arpeggiated: a key has a direct and an arp entry.
    const s = makeSynth({ ...BASIC, 'osc2.on': 1, 'osc2.part': 1, 'part1.arp': 0, 'part2.arp': 1, 'voice.mode': 1, 'arp.mode': ArpMode.up });
    const synth = s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number): void; release(n: number, ch: number): void };
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.7, 60);
    synth.play(60, 1, 'arp', 2); // the arp holds the key too (latched)
    synth.release(60, 2); // the finger lets go: the direct entry ends, the arp entry stays
    s.noteOn(67, 1, 3); // another key takes priority...
    expect(s.voices[0].note).toBe(67);
    s.noteOff(67, 3); // ...and gives the voice back to the arp note
    expect(s.voices[0].note).toBe(60);
    expect(s.voices[0].exprPressure).toBeCloseTo(0.7);
  });

  it('mono: the voice takes the surviving entry\'s key, source and expression at the same pitch', () => {
    // Part A plays key 72 directly; part B's arp plays key 60 transposed to 72 on the same voice.
    const s = makeSynth({ ...BASIC, 'osc2.on': 1, 'osc2.part': 1, 'part1.arp': 0, 'part2.arp': 1, 'voice.mode': 1, 'arp.mode': ArpMode.up });
    const synth = s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number, key: number): void; stop(n: number, ch: number, src: 'direct' | 'arp'): void };
    s.noteOn(72, 1, 2);
    s.expression('pressure', 2, 0.2, 72);
    s.expression('pressure', 2, 0.9, 60);
    synth.play(72, 1, 'arp', 2, 60);
    const v = s.voices[0];
    expect(v.key).toBe(60);
    expect(v.exprPressure).toBe(0.9);
    synth.stop(72, 2, 'arp'); // the arp gate ends: the direct key is left
    expect(v.gate && v.note === 72).toBe(true);
    expect(v.key).toBe(72);
    expect(v.source).toBe('direct');
    expect(v.exprPressure).toBe(0.2);
  });

  it('mono: falling back to an arp entry makes the voice the arp\'s again', () => {
    const s = makeSynth({ ...BASIC, 'osc2.on': 1, 'osc2.part': 1, 'part1.arp': 0, 'part2.arp': 1, 'voice.mode': 1, 'arp.mode': ArpMode.up });
    const synth = s as unknown as { play(n: number, v: number, src: 'direct' | 'arp', ch: number, key: number): void };
    synth.play(72, 1, 'arp', 2, 60);
    s.noteOn(65, 1, 3);
    s.noteOff(65, 3); // back to the arp note
    const v = s.voices[0];
    expect(v.note).toBe(72);
    expect(v.source).toBe('arp');
    s.expression('slide', 2, 0.4, 72);
    s.alloc.adopt(72, 2, 'arp', 72); // tied into key 72's step
    expect(v.key).toBe(72);
    expect(v.exprSlide).toBe(0.4);
  });

  it('mono: a channel-wide reset clears the pressure saved on held keys of that channel', () => {
    const s = makeSynth({ ...BASIC, 'voice.mode': 1 });
    s.noteOn(60, 1, 2);
    s.expression('pressure', 2, 0.7, 60);
    s.noteOn(67, 1, 3);
    s.expression('pressure', 2, 0); // what a scoped reset sends
    s.noteOff(67, 3);
    expect(s.voices[0].note).toBe(60);
    expect(s.voices[0].exprPressure).toBe(0);
  });

  it('ignores nonsense: bad channels, NaN, wild values', () => {
    const s = makeSynth(BASIC);
    s.noteOn(60, 1, 1);
    s.expression('bend', 0, 5);
    s.expression('bend', 17, 5);
    s.expression('bend', 1, Number.NaN);
    s.expression('pressure', 1, 9);
    s.expression('bend', 1, 1e9);
    const v = s.voices.find((x) => x.active)!;
    expect(v.exprPressure).toBe(1);
    expect(v.exprBend).toBe(96);
    expect(allFinite(render(s, 0.1).L)).toBe(true);
  });

  it('a per-note pitch offset really moves the pitch (an octave doubles the frequency)', () => {
    const play = (bend: number) => {
      const s = makeSynth({ ...BASIC, 'osc1.shape': 0 });
      s.noteOn(60, 1, 2);
      s.expression('bend', 2, bend);
      return zeroCrossFreq(render(s, 0.5).L, 48000, 4800);
    };
    expect(play(12) / play(0)).toBeCloseTo(2, 1);
  });

  it('Slide, Pressure and Aux drive the mod matrix, and a patch that uses them still plays without them', () => {
    // Slide opens the filter; with no slide at all the note is just darker, not silent.
    const settings = { ...BASIC, 'f1.type': 1, 'f1.cutoff': 400, 'mod1.src': SRC.slide, 'mod1.dst': D.filter[0].cutoff, 'mod1.amt': 0.8 };
    const dark = makeSynth(settings);
    dark.noteOn(60, 1, 1);
    const darkRms = rms(render(dark, 0.3).L);
    const open = makeSynth(settings);
    open.expression('slide', 1, 1);
    open.noteOn(60, 1, 1);
    const openRms = rms(render(open, 0.3).L);
    expect(darkRms).toBeGreaterThan(0.0005);
    expect(openRms).toBeGreaterThan(darkRms);
    // The Aux controller reaches every voice.
    const aux = makeSynth({ ...settings, 'mod1.src': SRC.aux });
    aux.aux = 1;
    aux.noteOn(60, 1, 1);
    expect(rms(render(aux, 0.3).L)).toBeGreaterThan(darkRms);
  });
});
