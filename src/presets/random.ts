// "Surprise me": a random patch that stays musical (sensible envelopes, filter ranges and a few
// modulation routings), keeping the current effects and global settings.

import { DEST_NAMES, PARAMS, SOURCES, TABLE_NAMES, pi } from '../dsp/params';

export function randomize(current: Float32Array, rnd: () => number = Math.random): Float32Array {
  const v = current.slice();
  const set = (id: string, x: number) => {
    v[pi(id)] = x;
  };
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const range = (a: number, b: number) => a + (b - a) * rnd();

  // Reset everything except effects and global/voice settings.
  PARAMS.forEach((d, i) => {
    if (!d.id.startsWith('fx.') && !d.id.startsWith('voice.') && !d.id.startsWith('global.') && d.id !== 'master.volume') v[i] = d.def;
  });

  const oscs = 1 + Math.floor(rnd() * 3);
  for (let o = 1; o <= oscs; o++) {
    const k = `osc${o}`;
    set(`${k}.on`, 1);
    set(`${k}.table`, Math.floor(rnd() * TABLE_NAMES.length));
    set(`${k}.pos`, rnd());
    set(`${k}.level`, o === 1 ? 0.75 : range(0.3, 0.6));
    set(`${k}.octave`, o === 1 ? 0 : pick([-1, 0, 0, 1]));
    set(`${k}.semi`, o === 1 ? 0 : pick([0, 0, 0, 7, -5, 12]));
    set(`${k}.fine`, o === 1 ? 0 : range(-12, 12));
    if (rnd() < 0.4) {
      set(`${k}.warpMode`, 1 + Math.floor(rnd() * 4));
      set(`${k}.warp`, range(0, 0.5));
    }
    if (rnd() < 0.4) {
      set(`${k}.unison`, pick([2, 3, 4]));
      set(`${k}.detune`, range(0.05, 0.35));
    }
  }
  set('f1.type', pick([1, 1, 2, 2, 2, 3, 4, 10]));
  set('f1.cutoff', 200 * Math.pow(40, rnd()));
  set('f1.res', range(0, 0.6));
  set('f1.env', range(-0.1, 0.5));
  const pluck = rnd() < 0.4;
  const pad = !pluck && rnd() < 0.5;
  set('env1.attack', pad ? range(0.2, 1.5) : range(0.001, 0.03));
  set('env1.decay', range(0.1, 1.5));
  set('env1.sustain', pluck ? 0 : range(0.4, 1));
  set('env1.release', pad ? range(0.8, 3) : range(0.05, 0.6));
  set('env2.decay', range(0.1, 1));
  set('env2.sustain', range(0, 0.6));
  set('env3.decay', range(0.1, 1.2));
  set('env3.sustain', range(0, 0.4));
  for (let l = 1; l <= 2; l++) {
    set(`lfo${l}.rate`, 0.05 * Math.pow(160, rnd()));
    set(`lfo${l}.shape`, Math.floor(rnd() * 7));
  }
  const sources = ['Env 3', 'LFO 1', 'LFO 2', 'Velocity', 'X 1', 'Y 1', 'Mod Wheel', 'Random'];
  const targets = DEST_NAMES.filter((n) => /Position|Warp|Cutoff|Resonance|Pan/.test(n) && !/Osc 4|F2/.test(n));
  const slots = 2 + Math.floor(rnd() * 4);
  for (let s = 1; s <= slots; s++) {
    set(`mod${s}.src`, SOURCES.indexOf(pick(sources) as (typeof SOURCES)[number]));
    set(`mod${s}.dst`, DEST_NAMES.indexOf(pick(targets)));
    set(`mod${s}.amt`, range(-0.5, 0.5));
  }
  return v;
}
