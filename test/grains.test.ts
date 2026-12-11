import { describe, expect, it } from 'vitest';
import { Grains, MAX_GRAINS, MAX_SAMPLE_LENGTH, SAMPLE_RATE, decodeSample, encodeSample, isSample, prepareSample } from '../src/dsp/grains';
import { OSC_TYPE, pi } from '../src/dsp/params';
import { INIT } from '../src/presets/factory';
import { parseBank, toBankFile } from '../src/presets/patch';
import { randomize } from '../src/presets/random';
import { Store } from '../src/ui/store';
import { makeSynth, seededRandom } from './helpers';

const tone = (n: number, hz = 220, sr = SAMPLE_RATE) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * i) / sr) * 0.5);

function render(s: ReturnType<typeof makeSynth>, notes: number[], seconds: number): Float32Array {
  const n = Math.round(48000 * seconds);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (const k of notes) s.noteOn(k, 0.8);
  for (let i = 0; i < n; i += 128) s.process(L.subarray(i, i + 128), R.subarray(i, i + 128), Math.min(128, n - i));
  return L;
}
const peak = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

describe('sample oscillator', () => {
  it('packs a sound for a patch and unpacks it to the same 16-bit values', () => {
    const x = tone(3000);
    const s = encodeSample(x);
    expect(isSample(s)).toBe(true);
    const back = decodeSample(s)!;
    expect(back.length).toBe(3000);
    for (let i = 0; i < x.length; i++) expect(Math.abs(back[i] - x[i])).toBeLessThan(1 / 32000);
    expect(encodeSample(new Float32Array(MAX_SAMPLE_LENGTH + 500)).length).toBe(encodeSample(new Float32Array(MAX_SAMPLE_LENGTH)).length);
    // Anything else isn't a sound.
    for (const bad of ['', 's1:', 's1:!!!!', 'u1:AAAA', `s1:${btoa('xyz')}`, 5, null]) expect(decodeSample(bad)).toBeNull();
  });

  it('prepares a recording: trims silence, resamples, keeps at most the maximum, peaks at 1', () => {
    const sr = 48000;
    const x = new Float32Array(sr * 6);
    x.set(tone(sr * 5, 330, sr), sr); // a second of silence first
    const y = prepareSample(x, sr)!;
    expect(y.length).toBe(MAX_SAMPLE_LENGTH);
    expect(peak(y)).toBeCloseTo(1, 2);
    // It starts with the sound, not the silence (after the short fade-in).
    expect(peak(y.subarray(64, 200))).toBeGreaterThan(0.5);
    expect(prepareSample(new Float32Array(sr), sr)).toBeNull();
    expect(prepareSample(tone(20, 330, sr), sr)).toBeNull();
  });

  it('plays grains of its sound at the key’s pitch, and nothing without one', () => {
    const params = { 'osc1.type': OSC_TYPE.sample, 'osc1.pos': 0.2 };
    const silent = makeSynth(params);
    expect(peak(render(silent, [60], 0.3))).toBe(0);
    const s = makeSynth(params);
    s.setSample(0, decodeSample(encodeSample(tone(SAMPLE_RATE, 220)))!);
    const out = render(s, [60], 0.5);
    expect(peak(out)).toBeGreaterThan(0.03);
    // The same notes play the same grains every time.
    const again = makeSynth(params);
    again.setSample(0, s.samples[0]);
    expect(render(again, [60], 0.5)).toEqual(out);
    // An octave up, zero crossings come twice as often.
    const crossings = (x: Float32Array) => x.subarray(9600).reduce((c, v, i, a) => c + (i > 0 && (a[i - 1] < 0) !== (v < 0) ? 1 : 0), 0);
    const up = makeSynth(params);
    up.setSample(0, s.samples[0]);
    const ratio = crossings(render(up, [72], 0.5)) / crossings(out);
    expect(ratio).toBeGreaterThan(1.8);
    expect(ratio).toBeLessThan(2.2);
  });

  it('stays bounded at the extremes (dense tiny grains, full spray, scanning backwards)', () => {
    const s = makeSynth({ 'osc1.type': OSC_TYPE.sample, 'osc1.grain': 0.01, 'osc1.density': 8, 'osc1.spray': 1, 'osc1.scan': -1, 'osc1.pos': 1, 'osc1.semi': 12, 'osc1.octave': 3 });
    s.setSample(0, decodeSample(encodeSample(tone(300)))!);
    const out = render(s, [96, 100, 103], 0.4);
    expect(out.every(Number.isFinite)).toBe(true);
    expect(peak(out)).toBeLessThan(MAX_GRAINS);
  });

  it('keeps its sound in the preset while the oscillator plays it, with undo', () => {
    const snd = encodeSample(tone(2000));
    const s = new Store();
    s.load(INIT);
    s.setUserTable(2, snd);
    expect(s.get('osc3.type')).toBe(OSC_TYPE.sample);
    expect(s.get('osc3.pos')).toBe(0);
    const patch = s.snapshot('Grainy', 'User');
    expect(patch.tables).toEqual({ osc3: snd });
    const [back] = parseBank(JSON.stringify(toBankFile([patch])));
    expect(back.tables).toEqual({ osc3: snd });
    // Moved to another type, the sound is left out of the preset.
    s.set(pi('osc3.type'), OSC_TYPE.table);
    expect(s.snapshot('Grainy', 'User').tables).toBeUndefined();
    s.undo();
    s.undo();
    expect(s.userTables[2]).toBe('');
  });

  it('is never picked by the randomizer (it has no sound to play)', () => {
    const rnd = seededRandom(5);
    let v: Float32Array = makeSynth().params.slice();
    for (let k = 0; k < 200; k++) {
      v = randomize(v, undefined, rnd);
      for (let o = 1; o <= 4; o++) expect(v[pi(`osc${o}.type`)]).not.toBe(OSC_TYPE.sample);
    }
  });

  it('silences grains reading a sound that was swapped for a shorter one mid-note', () => {
    const s = makeSynth({ 'osc1.type': OSC_TYPE.sample, 'osc1.pos': 0.9, 'osc1.grain': 0.3 });
    s.setSample(0, decodeSample(encodeSample(tone(SAMPLE_RATE * 4)))!);
    expect(peak(render(s, [60], 0.2))).toBeGreaterThan(0.01);
    s.setSample(0, decodeSample(encodeSample(tone(Math.round(SAMPLE_RATE * 0.1))))!);
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    for (let k = 0; k < 40; k++) {
      s.process(L, R, 128);
      expect(L.every(Number.isFinite)).toBe(true);
    }
  });

  it('keeps following the keys an octave apart however high it plays', () => {
    const params = { 'osc1.type': OSC_TYPE.sample, 'osc1.octave': 3, 'osc1.semi': 12, 'osc1.grain': 0.2, 'osc1.density': 2 };
    const snd = decodeSample(encodeSample(tone(SAMPLE_RATE, 110)))!;
    const crossings = (x: Float32Array) => x.subarray(9600).reduce((c, v, i, a) => c + (i > 0 && (a[i - 1] < 0) !== (v < 0) ? 1 : 0), 0);
    const play = (note: number) => {
      const s = makeSynth(params);
      s.setSample(0, snd);
      return crossings(render(s, [note], 0.5));
    };
    const ratio = play(72) / play(60);
    expect(ratio).toBeGreaterThan(1.8);
    expect(ratio).toBeLessThan(2.2);
  });

  it('ignores a hidden Ring warp, which would silence it with osc 4 off', () => {
    const s = makeSynth({ 'osc1.type': OSC_TYPE.sample, 'osc1.warpMode': 6, 'osc1.warp': 1, 'osc4.on': 0 });
    s.setSample(0, decodeSample(encodeSample(tone(SAMPLE_RATE, 220)))!);
    expect(peak(render(s, [60], 0.4))).toBeGreaterThan(0.03);
  });

  it('leaves the hidden Warp of a Sample oscillator alone when mutating', () => {
    const rnd = seededRandom(9);
    const v: Float32Array = makeSynth({ 'osc1.type': OSC_TYPE.sample }).params.slice();
    for (let k = 0; k < 100; k++) {
      const m = randomize(v, { mode: 'mutate', amount: 1, sections: ['osc'] }, rnd);
      if (m[pi('osc1.type')] !== OSC_TYPE.sample) continue;
      expect(m[pi('osc1.warp')]).toBe(v[pi('osc1.warp')]);
      expect(m[pi('osc1.warpMode')]).toBe(v[pi('osc1.warpMode')]);
    }
  });

  it('stays inside a tiny sound however far the pitch is pushed', () => {
    const data = decodeSample(encodeSample(tone(65)))!;
    // Steps of about 1e16 samples: where subtracting whole lengths after the step loses so much
    // precision that the position came out negative (and read before the sound).
    const rootHz = 440 * Math.pow(2, (60 - 69) / 12);
    for (let e = 15.95; e < 16; e += 0.0005) {
      const freq = 10 ** e * rootHz * (44100 / SAMPLE_RATE);
      const g = new Grains();
      g.reset(7);
      const out = new Float32Array(256);
      g.render(out, out.length, data, 44100, { position: 0, size: 0.02, density: 8, spray: 0, scan: 0, freq });
      expect(out.every(Number.isFinite)).toBe(true);
    }
  });
});
