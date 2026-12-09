import { describe, expect, it } from 'vitest';
import { Arp, ArpMode } from '../src/dsp/arp';
import { FT, MAX_VOICES, OSC_TYPE, PARAMS } from '../src/dsp/params';
import { PATTERN_NAMES } from '../src/dsp/patterns';
import { allFinite, makeSynth, peak, render, rms } from './helpers';

const BASIC = { 'osc1.type': OSC_TYPE.basic, 'osc2.type': OSC_TYPE.basic, 'f1.type': FT.off, 'amp.vel': 0 };
const two = { ...BASIC, 'osc2.on': 1, 'osc2.part': 1 }; // osc 1 in part A, osc 2 in part B
const loud = (s: ReturnType<typeof makeSynth>, note: number, ch = 0) => {
  s.noteOn(note, 1, ch);
  const { L } = render(s, 0.3);
  s.allNotesOff(true);
  return { peak: peak(L), rms: rms(L), ok: allFinite(L) };
};

describe('parts', () => {
  it('a patch with everything in Part A plays as before', () => {
    const s = makeSynth(BASIC);
    expect(s.partMask(60, 'direct', 0)).toBe(1);
    expect(loud(s, 60).peak).toBeGreaterThan(0.02);
  });

  it('parts can be layered: two parts sound together', () => {
    const one = loud(makeSynth(BASIC), 60).rms;
    const both = loud(makeSynth(two), 60).rms;
    expect(both).toBeGreaterThan(one * 1.2);
  });

  it('splits the keyboard by key range', () => {
    const s = makeSynth({ ...two, 'part1.hi': 59, 'part2.lo': 60 });
    expect(s.partMask(48, 'direct', 0)).toBe(0b01);
    expect(s.partMask(72, 'direct', 0)).toBe(0b10);
    expect(loud(s, 48).peak).toBeGreaterThan(0.02);
    expect(loud(s, 72).peak).toBeGreaterThan(0.02);
    // Outside every part's range nothing plays.
    const gap = makeSynth({ ...two, 'part1.hi': 40, 'part2.lo': 80 });
    expect(gap.partMask(60, 'direct', 0)).toBe(0);
    expect(loud(gap, 60).peak).toBe(0);
  });

  it('routes MIDI channels to parts, and lets non-MIDI input play everything', () => {
    const s = makeSynth({ ...two, 'part2.chan': 3 });
    expect(s.partMask(60, 'direct', 1)).toBe(0b01);
    expect(s.partMask(60, 'direct', 3)).toBe(0b11);
    expect(s.partMask(60, 'direct', 0)).toBe(0b11);
  });

  it('keeps parts that are not arpeggiated on the keys while the arp plays the others', () => {
    const s = makeSynth({ ...two, 'arp.mode': ArpMode.up, 'part2.arp': 0 });
    expect(s.partMask(60, 'direct', 0)).toBe(0b10);
    expect(s.partMask(60, 'arp', 0)).toBe(0b01);
    // With the arp off, every part just plays the keys.
    const off = makeSynth({ ...two, 'part2.arp': 0 });
    expect(off.partMask(60, 'direct', 0)).toBe(0b11);
  });

  it('mute, level and pan apply per part', () => {
    expect(loud(makeSynth({ ...two, 'part1.mute': 1, 'part2.mute': 1 }), 60).peak).toBe(0);
    const quiet = loud(makeSynth({ ...two, 'part2.level': 0 }), 60).rms;
    const full = loud(makeSynth(two), 60).rms;
    expect(quiet).toBeLessThan(full * 0.9);
    const s = makeSynth({ ...BASIC, 'part1.pan': -1 });
    s.noteOn(60, 1);
    const { L, R } = render(s, 0.2);
    expect(rms(L)).toBeGreaterThan(rms(R) * 5);
  });

  it('a part envelope shapes only that part', () => {
    const settings = { ...two, 'env1.sustain': 1, 'env3.attack': 0.001, 'env3.decay': 0.05, 'env3.sustain': 0, 'part1.env': 2 };
    const s = makeSynth(settings);
    s.noteOn(60, 1);
    render(s, 0.1);
    const late = render(s, 0.4).L;
    // Part A has decayed away; part B (amp envelope only) keeps ringing.
    const alone = makeSynth({ ...settings, 'part2.mute': 1 });
    alone.noteOn(60, 1);
    render(alone, 0.1);
    expect(rms(render(alone, 0.4).L)).toBeLessThan(rms(late) * 0.3);
    expect(rms(late)).toBeGreaterThan(0.02);
  });

  it('noise follows its part', () => {
    const s = makeSynth({ ...BASIC, 'osc1.on': 0, 'noise.level': 1, 'noise.part': 1, 'part2.mute': 1 });
    expect(s.partMask(60, 'direct', 0)).toBe(0);
    const t = makeSynth({ ...BASIC, 'osc1.on': 0, 'noise.level': 1, 'noise.part': 1 });
    expect(t.partMask(60, 'direct', 0)).toBe(0b10);
    expect(loud(t, 60).rms).toBeGreaterThan(0.005);
  });

  describe('review follow-ups', () => {
    const routed = { ...two, 'part1.chan': 1, 'part2.chan': 2 };

    it('keeps the MIDI channel through the arpeggiator', () => {
      const s = makeSynth({ ...routed, 'arp.mode': ArpMode.up, 'part1.arp': 1, 'part2.arp': 1 });
      const channels: number[] = [];
      (s as unknown as { play: (n: number, v: number, src: string, ch: number) => void }).play = (_n, _v, src, ch) => {
        if (src === 'arp') channels.push(ch);
      };
      s.noteOn(60, 1, 1);
      render(s, 0.5);
      expect(channels.length).toBeGreaterThan(0);
      expect(new Set(channels)).toEqual(new Set([1]));
    });

    it('an arpeggiated chord keeps the same pitch on two channels as two notes', () => {
      const arp = new Arp();
      arp.keyDown(60, 1, false, 1);
      arp.keyDown(60, 1, false, 2);
      const events: string[] = [];
      const out = { on: (n: number, _v: number, ch = 0) => void events.push(`on${n}/${ch}`), off: (n: number, ch = 0) => void events.push(`off${n}/${ch}`) };
      const settings = {
        mode: ArpMode.chord, beats: 0.25, octaves: 1, gate: 0.5, swing: 0, latch: false, tempo: 120, steps: 1,
        stepOn: [1], stepTranspose: [0], stepVelocity: [1],
      };
      arp.process(100, 48000, settings, out);
      expect(events).toEqual(['on60/1', 'on60/2']);
      arp.process(48000, 48000, settings, out);
      expect(events).toContain('off60/1');
      expect(events).toContain('off60/2');
    });

    it('an arp note-off leaves a directly played note on the same pitch alone', () => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part1.arp': 0, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'global.tempo': 240 });
      s.noteOn(60, 1, 1);
      render(s, 1);
      const direct = s.voices.filter((v) => v.gate && v.source === 'direct');
      expect(direct.length).toBe(1);
    });

    it('a direct part and an arp part on the same key and channel keep separate voices', () => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part2.chan': 1, 'part1.arp': 0, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'global.tempo': 240 });
      s.noteOn(60, 1, 1);
      render(s, 1);
      const direct = s.voices.filter((v) => v.gate && v.source === 'direct');
      expect(direct.length).toBe(1);
      expect(direct[0].partMask).toBe(0b01);
      // ...and it keeps sounding.
      expect(rms(render(s, 0.2).L)).toBeGreaterThan(0.02);
    });

    it('releasing a key does not cut a latched, tied arp note', () => {
      const s = makeSynth({ ...BASIC, 'arp.mode': ArpMode.up, 'arp.latch': 1, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
      s.noteOn(60, 1);
      render(s, 0.3);
      s.noteOff(60);
      render(s, 0.3);
      expect(s.voices.filter((v) => v.gate && v.source === 'arp').length).toBe(1);
    });

    it('switching the arp on hands held keys to the arpeggiated parts only', () => {
      const s = makeSynth({ ...two, 'part1.arp': 0, 'part2.arp': 1 });
      s.noteOn(60, 1);
      render(s, 0.1);
      expect(s.voices.filter((v) => v.gate).length).toBe(1);
      s.setParam(PARAMS.findIndex((d) => d.id === 'arp.mode'), ArpMode.up);
      render(s, 0.05);
      // The voice stays (Part A isn't arpeggiated) but no longer plays Part B.
      const held = s.voices.filter((v) => v.gate && v.source === 'direct');
      expect(held.length).toBe(1);
      expect(held[0].partMask).toBe(0b01);
    });

    it('in mono, a key release does not take a tied arp note off the stack', () => {
      const s = makeSynth({ ...BASIC, 'voice.mode': 1, 'arp.mode': ArpMode.up, 'arp.latch': 1, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
      s.noteOn(60, 1);
      render(s, 0.3);
      s.noteOff(60);
      render(s, 0.3);
      expect(s.voices[0].gate).toBe(true);
    });

    it.each([1, 2])('in mono and legato (mode %i), a direct part keeps sounding while the arp plays the same key', (mode) => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part2.chan': 1, 'part1.arp': 0, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'voice.mode': mode, 'global.tempo': 240 });
      s.noteOn(60, 1, 1);
      let direct = 0;
      let checks = 0;
      render(s, 1.5, () => {
        checks++;
        if (s.voices[0].gate && s.voices[0].partMask & 1) direct++;
      });
      expect(checks).toBeGreaterThan(0);
      expect(direct).toBe(checks);
    });

    it('in mono, when an entry on a key ends the voice takes the surviving entry\'s velocity at once', () => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part2.chan': 1, 'part1.arp': 0, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'voice.mode': 1 });
      const synth = s as unknown as { play: (n: number, v: number, src: 'direct' | 'arp', ch: number) => void; stop: (n: number, ch: number, src?: 'direct' | 'arp') => void };
      synth.play(60, 1, 'direct', 1);
      synth.play(60, 0.5, 'arp', 1); // the voice now plays the arp entry at 0.5
      expect(s.voices[0].velocity).toBeCloseTo(0.5);
      synth.stop(60, 1, 'arp'); // the arp entry ends: the direct entry (velocity 1) survives
      expect(s.voices[0].velocity).toBeCloseTo(1);
      // ...and the other way round: the direct entry ends under a surviving arp entry.
      synth.play(60, 0.5, 'arp', 1);
      synth.play(60, 1, 'direct', 1);
      synth.stop(60, 1, 'direct');
      expect(s.voices[0].velocity).toBeCloseTo(0.5);
    });

    it('a key no arpeggiated part accepts does not take a step of the arp', () => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part1.arp': 0, 'part2.chan': 2, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'global.tempo': 240 });
      const notes: number[] = [];
      (s as unknown as { play: (n: number, v: number, src: string) => void }).play = (n, _v, src) => {
        if (src === 'arp') notes.push(n);
      };
      s.noteOn(60, 1, 1);
      s.noteOn(64, 1, 2);
      render(s, 1);
      expect(notes.length).toBeGreaterThan(2);
      expect(new Set(notes)).toEqual(new Set([64]));
    });

    it('switching the shared arp on starts it on the keys already held on its parts', () => {
      const s = makeSynth({ ...two, 'part1.hi': 59, 'part2.lo': 60, 'part1.arp': 0, 'part2.arp': 1, 'global.tempo': 240 });
      const notes: number[] = [];
      const play = (s as unknown as { play: (n: number, v: number, src: string, ch: number) => void }).play.bind(s);
      (s as unknown as { play: typeof play }).play = (n, v, src, ch) => {
        if (src === 'arp') notes.push(n);
        play(n, v, src, ch);
      };
      s.noteOn(48, 1);
      s.noteOn(72, 1);
      render(s, 0.05);
      s.setParam(PARAMS.findIndex((d) => d.id === 'arp.mode'), ArpMode.up);
      render(s, 0.5);
      expect(notes.length).toBeGreaterThan(1);
      expect(new Set(notes)).toEqual(new Set([72]));
      // The direct part keeps its own key.
      expect(s.voices.some((v) => v.gate && v.note === 48 && v.partMask === 0b01)).toBe(true);
    });

    it('a held key outside the range a part now has stays out of the arp it switches to', () => {
      const s = makeSynth({ ...BASIC, 'part1.pat': PATTERN_NAMES.indexOf('Straight Up'), 'global.tempo': 240 });
      s.noteOn(48, 1);
      s.noteOn(64, 1);
      render(s, 0.05);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.lo'), 60);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.arp'), 2);
      const notes = new Set<number>();
      let steps = 0;
      render(s, 1, () => {
        for (const v of s.voices) if (v.gate && v.source === 'part0') notes.add(v.note);
        steps++;
      });
      expect(steps).toBeGreaterThan(0);
      expect(notes).toEqual(new Set([64]));
      // The arp holds only 64, so no step goes to a key the part no longer plays.
      const arp = (s as unknown as { partArps: Arp[] }).partArps[0];
      expect(arp.sequence(ArpMode.up, 1).map((h) => h.note)).toEqual([64]);
    });

    it('in mono, switching the arp on hands it the held key, and the direct key comes back after', () => {
      const s = makeSynth({ ...two, 'part1.hi': 59, 'part2.lo': 60, 'part1.arp': 0, 'part2.arp': 1, 'voice.mode': 1 });
      s.noteOn(48, 1);
      s.noteOn(72, 1);
      render(s, 0.05);
      s.setParam(PARAMS.findIndex((d) => d.id === 'arp.mode'), ArpMode.up);
      render(s, 0.05);
      // The arp picked up the key still held on its part and plays it on the one mono voice.
      expect(s.voices[0].gate).toBe(true);
      expect(s.voices[0].note).toBe(72);
      expect(s.voices[0].partMask).toBe(0b10);
      expect(s.alloc.check()).toEqual([]);
      s.noteOff(72);
      render(s, 1);
      expect(s.voices[0].gate).toBe(true);
      expect(s.voices[0].note).toBe(48);
      expect(s.voices[0].partMask).toBe(0b01);
    });

    it.each([1, 2])('in mono and legato (mode %i), releasing the physical key drops the direct part from a shared voice', (mode) => {
      const s = makeSynth({ ...two, 'part1.chan': 1, 'part2.chan': 1, 'part1.arp': 0, 'part2.arp': 1, 'voice.mode': mode, 'arp.mode': ArpMode.up, 'arp.latch': 1, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
      s.noteOn(60, 1, 1);
      render(s, 0.3);
      expect(s.voices[0].partMask & 0b01).toBe(0b01);
      s.noteOff(60, 1);
      render(s, 0.3);
      expect(s.voices[0].gate).toBe(true);
      expect(s.voices[0].partMask).toBe(0b10);
    });

    it('the same note on two channels is two notes, released one by one', () => {
      const s = makeSynth(routed);
      s.noteOn(60, 1, 1);
      s.noteOn(60, 1, 2);
      render(s, 0.1);
      expect(s.voices.filter((v) => v.gate).length).toBe(2);
      s.noteOff(60, 1);
      render(s, 0.05);
      const held = s.voices.filter((v) => v.gate);
      expect(held.length).toBe(1);
      expect(held[0].channel).toBe(2);
      s.noteOff(60, 2);
      render(s, 0.05);
      expect(s.voices.filter((v) => v.gate).length).toBe(0);
    });

    it('restoring a held note in mono follows that note\'s own parts', () => {
      const s = makeSynth({ ...two, 'part1.hi': 59, 'part2.lo': 60, 'voice.mode': 1 });
      s.noteOn(48, 1);
      s.noteOn(72, 1);
      render(s, 0.05);
      expect(s.voices[0].partMask).toBe(0b10);
      s.noteOff(72);
      render(s, 0.05);
      expect(s.voices[0].note).toBe(48);
      expect(s.voices[0].partMask).toBe(0b01);
    });

    it('muting a part silences a note that is already held', () => {
      const s = makeSynth({ ...BASIC, 'env1.sustain': 1 });
      s.noteOn(60, 1);
      expect(rms(render(s, 0.2).L)).toBeGreaterThan(0.02);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.mute'), 1);
      render(s, 0.05);
      expect(peak(render(s, 0.2).L)).toBe(0);
    });

    it('a part\'s pan places the noise', () => {
      const s = makeSynth({ ...BASIC, 'osc1.on': 0, 'noise.level': 1, 'noise.part': 1, 'part2.pan': -1 });
      s.noteOn(60, 1);
      const { L, R } = render(s, 0.3);
      expect(rms(L)).toBeGreaterThan(0.005);
      expect(rms(L)).toBeGreaterThan(rms(R) * 5);
    });
  });

  describe('own arps', () => {
    const own = { ...two, 'part1.arp': 0, 'part2.arp': 2, 'global.tempo': 240 };
    const gateLog = (s: ReturnType<typeof makeSynth>, seconds: number) => {
      const seen = new Set<number>();
      render(s, seconds, () => {
        for (const v of s.voices) if (v.gate && v.source === 'part1') seen.add(v.note);
      });
      return seen;
    };

    it('a part on its own arp plays the pattern while the others play the keys', () => {
      const s = makeSynth({ ...own, 'part2.pat': PATTERN_NAMES.indexOf('Straight Up') });
      s.noteOn(60, 1);
      let direct = 0;
      let arped = 0;
      render(s, 1, () => {
        for (const v of s.voices) {
          if (!v.gate) continue;
          if (v.source === 'direct' && v.partMask === 1) direct++;
          if (v.source === 'part1' && v.partMask === 2) arped++;
        }
      });
      expect(direct).toBeGreaterThan(0);
      expect(arped).toBeGreaterThan(0);
    });

    it.each([
      ['its own arp', 2],
      ['direct play', 0],
    ])('a part leaving the shared arp for %s stops sounding its notes while the other part keeps them', (_name, mode) => {
      const s = makeSynth({ ...two, 'arp.mode': ArpMode.up, 'global.tempo': 240 });
      s.noteOn(60, 1);
      const shared = () => s.voices.filter((v) => v.gate && v.source === 'arp');
      // Step block by block until a shared-arp note is sounding on both parts.
      let found = false;
      for (let i = 0; i < 400 && !found; i++) {
        render(s, 128 / s.sr);
        found = shared().some((v) => v.partMask === 0b11);
      }
      expect(found).toBe(true);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.arp'), mode);
      expect(shared().some((v) => v.partMask === 0b10)).toBe(true); // part B keeps the note
      expect(shared().every((v) => (v.partMask & 0b01) === 0)).toBe(true);
    });

    it('a held key moves to the new arp when a part leaves direct play', () => {
      const s = makeSynth({ ...two, 'part1.arp': 0, 'part2.arp': 0, 'part1.pat': PATTERN_NAMES.indexOf('Straight Up'), 'global.tempo': 240 });
      s.noteOn(60, 1);
      render(s, 0.1);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.arp'), 2); // Part A: direct -> own arp
      const seen = new Set<string>();
      render(s, 0.5, () => {
        for (const v of s.voices) if (v.gate && v.partMask & 0b01) seen.add(v.source);
      });
      expect(seen.has('part0')).toBe(true); // Part A plays the held key through its own arp, without a new press
      expect(seen.has('direct')).toBe(false);
    });

    it('a held key moves to the shared arp when a part joins it', () => {
      const s = makeSynth({ ...two, 'part1.arp': 0, 'part2.arp': 0, 'arp.mode': ArpMode.up, 'global.tempo': 240 });
      s.noteOn(60, 1);
      render(s, 0.1);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.arp'), 1); // Part A: direct -> shared arp
      const seen = new Set<string>();
      render(s, 0.5, () => {
        for (const v of s.voices) if (v.gate && v.note === 60 && v.partMask & 0b01) seen.add(v.source);
      });
      expect(seen.has('arp')).toBe(true);
      expect(seen.has('direct')).toBe(false);
    });

    it('a part joining the shared arp picks up the note it is already holding', () => {
      const s = makeSynth({ ...two, 'part1.arp': 0, 'part2.arp': 1, 'arp.mode': ArpMode.up, 'arp.s1.tie': 1, 'arp.steps': 1, 'global.tempo': 240 });
      s.noteOn(60, 1);
      render(s, 0.3);
      expect(s.voices.some((v) => v.gate && v.source === 'arp' && v.partMask === 0b10)).toBe(true);
      s.setParam(PARAMS.findIndex((d) => d.id === 'part1.arp'), 1); // Part A: direct -> shared arp
      render(s, 0.1);
      const sounding = s.voices.filter((v) => v.gate && v.note === 60);
      expect(sounding.reduce((m, v) => m | v.partMask, 0)).toBe(0b11);
      expect(sounding.every((v) => v.source === 'arp')).toBe(true);
    });

    it('does not need the shared arp, and the shared arp can run another part at the same time', () => {
      const s = makeSynth({ ...own, 'part3.arp': 1, 'osc3.on': 1, 'osc3.type': OSC_TYPE.basic, 'osc3.part': 2, 'arp.mode': ArpMode.up });
      s.noteOn(60, 1);
      s.noteOn(64, 1);
      const sources = new Set<string>();
      render(s, 1, () => {
        for (const v of s.voices) if (v.gate) sources.add(`${v.source}:${v.partMask}`);
      });
      expect(sources.has('direct:1')).toBe(true);
      expect(sources.has('part1:2')).toBe(true);
      expect(sources.has('arp:4')).toBe(true);
    });

    it('a key release does not end an own-arp note, and switching the part away silences it', () => {
      const s = makeSynth({ ...own, 'part2.latch': 1, 'part2.pat': PATTERN_NAMES.indexOf('Straight Up') });
      s.noteOn(60, 1);
      render(s, 0.3);
      s.noteOff(60);
      render(s, 0.6);
      expect(gateLog(s, 0.6).size).toBeGreaterThan(0); // latched: keeps playing
      s.setParam(PARAMS.findIndex((d) => d.id === 'part2.arp'), 0);
      render(s, 0.2);
      expect(gateLog(s, 0.3).size).toBe(0);
    });

    it('two parts can run different arps from the same keys', () => {
      const s = makeSynth({ ...two, 'part1.arp': 2, 'part2.arp': 2, 'part1.pat': PATTERN_NAMES.indexOf('Straight Up'), 'part2.pat': PATTERN_NAMES.indexOf('Hoofbeats'), 'global.tempo': 240 });
      s.noteOn(60, 1);
      const masks = new Set<string>();
      render(s, 1.5, () => {
        for (const v of s.voices) if (v.gate) masks.add(`${v.source}:${v.partMask}`);
      });
      expect(masks.has('part0:1')).toBe(true);
      expect(masks.has('part1:2')).toBe(true);
      expect(masks.has('direct:1')).toBe(false);
    });

    it('existing patches keep their arp setting: 0 is direct and 1 is the shared arp', () => {
      const s = makeSynth({ ...two, 'part2.arp': 1 });
      expect(s.partMask(60, 'direct', 0)).toBe(0b11); // shared arp is off, so it plays directly
    });
  });

  describe('part voicing', () => {
    const live = (s: ReturnType<typeof makeSynth>) => s.voices.filter((v) => v.gate);

    it('a part can be mono while the patch is poly: chords stack on one part and stay poly on the other', () => {
      const s = makeSynth({ ...two, 'part2.voice': 2 }); // part B: Mono
      s.noteOn(60, 1);
      s.noteOn(64, 1);
      s.noteOn(67, 1);
      render(s, 0.05);
      const b = live(s).filter((v) => v.partMask === 0b10);
      const a = live(s).filter((v) => v.partMask === 0b01);
      expect(b.length).toBe(1);
      expect(b[0].note).toBe(67); // the last key
      expect(a.length).toBe(3);
    });

    it('a mono part hands back to the key still held, and releases when none is left', () => {
      const s = makeSynth({ ...two, 'part2.voice': 2 });
      s.noteOn(60, 1);
      s.noteOn(64, 1);
      s.noteOff(64);
      render(s, 0.05);
      expect(live(s).find((v) => v.partMask === 0b10)?.note).toBe(60);
      s.noteOff(60);
      expect(live(s).filter((v) => v.partMask === 0b10).length).toBe(0);
    });

    it('a part can stay poly while the patch is mono', () => {
      const s = makeSynth({ ...two, 'voice.mode': 1, 'part2.voice': 1 });
      s.noteOn(60, 1);
      s.noteOn(64, 1);
      render(s, 0.05);
      expect(live(s).filter((v) => v.partMask === 0b01).length).toBe(1);
      expect(live(s).filter((v) => v.partMask === 0b10).length).toBe(2);
    });

    it('a legato part keeps its voice across overlapping keys', () => {
      const s = makeSynth({ ...two, 'part2.voice': 3 });
      s.noteOn(60, 1);
      render(s, 0.05);
      const first = live(s).find((v) => v.partMask === 0b10)!;
      s.noteOn(64, 1);
      render(s, 0.05);
      expect(live(s).find((v) => v.partMask === 0b10)).toBe(first);
      expect(first.note).toBe(64);
    });

    it('parts following the patch share its one mono voice, as before', () => {
      const s = makeSynth({ ...two, 'voice.mode': 1 });
      s.noteOn(60, 1);
      s.noteOn(64, 1);
      render(s, 0.05);
      expect(live(s).length).toBe(1);
      expect(live(s)[0].partMask).toBe(0b11);
    });

    it('part Tone darkens (below centre) or thins (above) only that part', () => {
      const level = (extra: Record<string, number>, note = 84) => loud(makeSynth({ ...BASIC, 'osc1.shape': 2, ...extra }), note).rms;
      const flat = level({});
      expect(level({ 'part1.tone': -0.8 })).toBeLessThan(flat * 0.5);
      expect(level({ 'part1.tone': 0.8 }, 36)).toBeLessThan(level({}, 36) * 0.5);
      // Part B's tone leaves part A's oscillator alone.
      expect(level({ 'part2.tone': -1 })).toBeCloseTo(flat, 5);
    });

    it('part Tone shapes the noise of the part that owns it', () => {
      const noise = (extra: Record<string, number>) => loud(makeSynth({ ...BASIC, 'osc1.on': 0, 'noise.level': 1, 'noise.part': 1, ...extra }), 60).rms;
      const flat = noise({});
      expect(noise({ 'part2.tone': -0.8 })).toBeLessThan(flat * 0.5);
      expect(noise({ 'part1.tone': -0.8 })).toBeCloseTo(flat, 5); // another part's Tone leaves it alone
    });

    it('a fresh note starts the Tone filters clean', () => {
      const s = makeSynth({ ...BASIC, 'osc1.shape': 2, 'part1.tone': -0.5 });
      s.noteOn(60, 1);
      render(s, 0.2);
      s.allNotesOff(true);
      render(s, 0.05);
      s.noteOn(64, 1);
      const v = s.voices.find((x) => x.gate)!;
      expect(Array.from((v as unknown as { toneL: Float32Array }).toneL).every((z) => z === 0)).toBe(true);
    });

    it('releasing keys on a patch without part voicing makes no lanes (and draws no random numbers)', () => {
      const s = makeSynth({ ...two });
      s.noteOn(60, 1);
      render(s, 0.05);
      s.noteOff(60);
      render(s, 0.05);
      expect(s.voices.length).toBe(MAX_VOICES); // the poly pool only: no part lane was made
    });
  });
});
