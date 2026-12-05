// WAV encoding for recorded takes: 24-bit PCM, stereo, at the context's sample rate.

/** Packs stereo audio, given as chunks per channel, into a 24-bit PCM WAV file. */
export function encodeWav(left: Float32Array[], right: Float32Array[], sampleRate: number): ArrayBuffer {
  const frames = left.reduce((n, c) => n + c.length, 0);
  const channels = 2;
  const bytes = 3;
  const dataSize = frames * channels * bytes;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * bytes, true); // byte rate
  v.setUint16(32, channels * bytes, true); // block align
  v.setUint16(34, bytes * 8, true);
  ascii(36, 'data');
  v.setUint32(40, dataSize, true);
  const out = new Uint8Array(buf);
  let at = 44;
  const put = (x: number) => {
    const s = Math.round(Math.max(-1, Math.min(1, Number.isFinite(x) ? x : 0)) * 8388607);
    out[at++] = s & 0xff;
    out[at++] = (s >> 8) & 0xff;
    out[at++] = (s >> 16) & 0xff;
  };
  for (let c = 0; c < left.length; c++) {
    const l = left[c];
    const r = right[c] ?? l;
    for (let i = 0; i < l.length; i++) {
      put(l[i]);
      put(r[i]);
    }
  }
  return buf;
}
