// Synthetic reverb impulse responses: decorrelated stereo noise with an exponential decay that
// gets darker over time (high frequencies die first, as in a real room).

/** Longest impulse response (the Decay control's maximum); longer tails cost memory and CPU. */
export const MAX_SECONDS = 8;

export function impulseResponse(seconds: number, damp: number, sampleRate: number, rnd: () => number = Math.random) {
  const len = Math.max(1, Math.round(Math.min(seconds, MAX_SECONDS) * sampleRate));
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  // -60 dB at `seconds`.
  const decay = Math.log(1000) / (Math.min(seconds, MAX_SECONDS) * sampleRate);
  for (const ch of [left, right]) {
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      // Lowpass coefficient closes as the tail goes on; more damping closes it faster.
      const a = Math.max(0.02, 1 - damp * (0.35 + 0.6 * t));
      lp += (rnd() * 2 - 1 - lp) * a;
      const fadeIn = i < 64 ? i / 64 : 1;
      ch[i] = lp * Math.exp(-decay * i) * fadeIn;
    }
  }
  // Normalise energy so changing the size doesn't jump the level much.
  let e = 0;
  for (let i = 0; i < len; i++) e += left[i] * left[i] + right[i] * right[i];
  const g = 1 / Math.sqrt(Math.max(e, 1e-9) / 2) * 0.6;
  for (let i = 0; i < len; i++) {
    left[i] *= g;
    right[i] *= g;
  }
  return { left, right };
}
