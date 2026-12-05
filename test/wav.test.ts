import { describe, expect, it } from 'vitest';
import { encodeWav } from '../src/audio/wav';
import { formatSeconds, takeFileName } from '../src/ui/take';

const sample = (v: DataView, at: number) => {
  const x = v.getUint8(at) | (v.getUint8(at + 1) << 8) | (v.getUint8(at + 2) << 16);
  return x & 0x800000 ? x - 0x1000000 : x;
};
const ascii = (v: DataView, at: number, n: number) => String.fromCharCode(...Array.from({ length: n }, (_, i) => v.getUint8(at + i)));

describe('WAV takes', () => {
  it('writes a 24-bit stereo PCM file', () => {
    const buf = encodeWav([new Float32Array([0, 0.5]), new Float32Array([-1])], [new Float32Array([0.25, -0.5]), new Float32Array([1])], 48000);
    const v = new DataView(buf);
    expect(ascii(v, 0, 4)).toBe('RIFF');
    expect(ascii(v, 8, 8)).toBe('WAVEfmt ');
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint32(28, true)).toBe(48000 * 6);
    expect(v.getUint16(32, true)).toBe(6);
    expect(v.getUint16(34, true)).toBe(24);
    expect(ascii(v, 36, 4)).toBe('data');
    expect(v.getUint32(40, true)).toBe(3 * 6); // three frames across the chunks
    expect(v.getUint32(4, true)).toBe(buf.byteLength - 8);
    // Interleaved left, right; chunks follow on.
    const got = Array.from({ length: 6 }, (_, i) => sample(v, 44 + i * 3) / 8388607);
    const want = [0, 0.25, 0.5, -0.5, -1, 1];
    got.forEach((x, i) => expect(x).toBeCloseTo(want[i], 6));
  });

  it('clips out-of-range samples and silences broken ones', () => {
    const v = new DataView(encodeWav([new Float32Array([2, Number.NaN])], [new Float32Array([-3, Number.POSITIVE_INFINITY])], 44100));
    expect([0, 1, 2, 3].map((i) => sample(v, 44 + i * 3))).toEqual([8388607, -8388607, 0, 0]);
  });

  it('names a take after its preset and the time', () => {
    expect(takeFileName('Hee-Haw Symphony!', new Date(2026, 11, 5, 9, 3, 7))).toBe('donkey-hee-haw-symphony-20261205-090307.wav');
    expect(takeFileName('***', new Date(2026, 0, 1, 0, 0, 0))).toBe('donkey-take-20260101-000000.wav');
    expect(formatSeconds(75.9)).toBe('1:15');
  });
});
