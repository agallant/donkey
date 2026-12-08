/// <reference lib="dom" />
// Browser half of tools/fx-golden.ts: renders the web app's effects rack (src/audio/fx.ts) in an
// OfflineAudioContext, so the plugin's native rack can be compared with the browser's own nodes.

import { FxChain } from '../src/audio/fx';
import { PARAMS, defaultValues } from '../src/dsp/params';
import { impulseResponse } from '../src/dsp/reverb';

export interface Scenario {
  name: string;
  frames: number;
  /** Parameter overrides by id. */
  set: Record<string, number>;
  /** Further overrides from a quantum on. */
  changes: { at: number; set: Record<string, number> }[];
  /** Feed a test tone into the `direct` input too. */
  direct: boolean;
  irSeed: number;
}

const SR = 48000;
const QUANTUM = 128;

export function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Test input: a band-limited saw chord, gated, then a noise burst; `direct` gets a sine. */
export function testInput(frames: number, direct: boolean): Float32Array[] {
  const rnd = seeded(42);
  const ch = [0, 1, 2, 3].map(() => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    const t = i / SR;
    const gate = t < 0.35 ? Math.min(1, t / 0.005) : Math.max(0, 1 - (t - 0.35) / 0.01);
    let l = 0;
    let r = 0;
    for (let h = 1; h <= 12; h++) {
      l += Math.sin(2 * Math.PI * 220 * h * t) / h;
      r += Math.sin(2 * Math.PI * 277.18 * h * t) / h;
    }
    const burst = t >= 0.5 && t < 0.53 ? rnd() * 2 - 1 : 0;
    ch[0][i] = 0.35 * gate * l + 0.5 * burst;
    ch[1][i] = 0.35 * gate * r - 0.4 * burst;
    if (direct) {
      ch[2][i] = 0.25 * Math.sin(2 * Math.PI * 440 * t);
      ch[3][i] = 0.25 * Math.sin(2 * Math.PI * 660 * t);
    }
  }
  return ch;
}

export function values(set: Record<string, number>, base?: number[]): number[] {
  const v = base ? base.slice() : Array.from(defaultValues());
  for (const [id, x] of Object.entries(set)) {
    const i = PARAMS.findIndex((p) => p.id === id);
    if (i < 0) throw new Error(`no parameter ${id}`);
    v[i] = x;
  }
  return v;
}

async function render(sc: Scenario): Promise<number[][]> {
  const ctx = new OfflineAudioContext(2, sc.frames, SR);
  const fx = new FxChain(ctx as unknown as AudioContext, (s, d) => Promise.resolve(impulseResponse(s, d, SR, seeded(sc.irSeed))));
  const input = testInput(sc.frames, sc.direct);
  const source = (a: Float32Array, b: Float32Array) => {
    const buf = ctx.createBuffer(2, sc.frames, SR);
    buf.copyToChannel(a as Float32Array<ArrayBuffer>, 0);
    buf.copyToChannel(b as Float32Array<ArrayBuffer>, 1);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.start(0);
    return node;
  };
  source(input[0], input[1]).connect(fx.input);
  source(input[2], input[3]).connect(fx.direct);
  let v = values(sc.set);
  const ids = PARAMS.map((p) => p.id);
  const apply = () => {
    const now = v;
    fx.update((id) => now[ids.indexOf(id)]);
  };
  apply();
  // Let the impulse response promise settle before rendering starts.
  await new Promise((r) => setTimeout(r, 0));
  for (const c of sc.changes) {
    void ctx.suspend((c.at * QUANTUM) / SR).then(() => {
      v = values(c.set, v);
      apply();
      void ctx.resume();
    });
  }
  const out = await ctx.startRendering();
  return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
}

if (typeof window !== 'undefined') (window as unknown as { renderFx: typeof render }).renderFx = render;
