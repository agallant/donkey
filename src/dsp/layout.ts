// Parameter and modulation-destination indices, resolved once so the audio loop reads values
// from a flat array instead of looking names up.

import { ARP_STEPS, CHAIN_SLOTS, DESTS, DRAWN_STEPS, ENV_COUNT, FILTER_COUNT, LFO_COUNT, MACRO_COUNT, MOD_SLOTS, OSC_COUNT, PART_COUNT, pi } from './params';

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

export const P = {
  voiceMode: pi('voice.mode'),
  voiceCount: pi('voice.count'),
  glide: pi('voice.glide'),
  bend: pi('voice.bend'),
  transpose: pi('voice.transpose'),
  tune: pi('voice.tune'),
  drift: pi('voice.drift'),
  keyRoot: pi('key.root'),
  keyScale: pi('key.scale'),
  keyChord: pi('key.chord'),
  tempo: pi('global.tempo'),
  osc: range(OSC_COUNT).map((o) => ({
    on: pi(`osc${o}.on`),
    type: pi(`osc${o}.type`),
    shape: pi(`osc${o}.shape`),
    pw: pi(`osc${o}.pw`),
    fmRatio: pi(`osc${o}.fmRatio`),
    fmIndex: pi(`osc${o}.fmIndex`),
    fmFeedback: pi(`osc${o}.fmFeedback`),
    table: pi(`osc${o}.table`),
    pos: pi(`osc${o}.pos`),
    grain: pi(`osc${o}.grain`),
    density: pi(`osc${o}.density`),
    spray: pi(`osc${o}.spray`),
    scan: pi(`osc${o}.scan`),
    warpMode: pi(`osc${o}.warpMode`),
    warp: pi(`osc${o}.warp`),
    octave: pi(`osc${o}.octave`),
    semi: pi(`osc${o}.semi`),
    fine: pi(`osc${o}.fine`),
    level: pi(`osc${o}.level`),
    pan: pi(`osc${o}.pan`),
    unison: pi(`osc${o}.unison`),
    detune: pi(`osc${o}.detune`),
    spread: pi(`osc${o}.spread`),
    retrig: pi(`osc${o}.retrig`),
    route: pi(`osc${o}.route`),
    part: pi(`osc${o}.part`),
  })),
  noiseLevel: pi('noise.level'),
  noiseColor: pi('noise.color'),
  noiseRoute: pi('noise.route'),
  noisePart: pi('noise.part'),
  part: range(PART_COUNT).map((q) => ({
    level: pi(`part${q}.level`),
    pan: pi(`part${q}.pan`),
    mute: pi(`part${q}.mute`),
    env: pi(`part${q}.env`),
    lo: pi(`part${q}.lo`),
    hi: pi(`part${q}.hi`),
    chan: pi(`part${q}.chan`),
    arp: pi(`part${q}.arp`),
    voice: pi(`part${q}.voice`),
    tone: pi(`part${q}.tone`),
    fx: pi(`part${q}.fx`),
    pat: pi(`part${q}.pat`),
    rate: pi(`part${q}.rate`),
    octaves: pi(`part${q}.octaves`),
    latch: pi(`part${q}.latch`),
  })),
  routing: pi('filter.routing'),
  filter: range(FILTER_COUNT).map((f) => ({
    type: pi(`f${f}.type`),
    cutoff: pi(`f${f}.cutoff`),
    res: pi(`f${f}.res`),
    drive: pi(`f${f}.drive`),
    key: pi(`f${f}.key`),
    env: pi(`f${f}.env`),
  })),
  ampLevel: pi('amp.level'),
  ampPan: pi('amp.pan'),
  ampVel: pi('amp.vel'),
  macro: range(MACRO_COUNT).map((m) => pi(`macro${m}`)),
  env: range(ENV_COUNT).map((e) => ({
    delay: pi(`env${e}.delay`),
    attack: pi(`env${e}.attack`),
    hold: pi(`env${e}.hold`),
    decay: pi(`env${e}.decay`),
    sustain: pi(`env${e}.sustain`),
    release: pi(`env${e}.release`),
    curve: pi(`env${e}.curve`),
    vel: pi(`env${e}.vel`),
  })),
  lfo: range(LFO_COUNT).map((l) => ({
    shape: pi(`lfo${l}.shape`),
    rate: pi(`lfo${l}.rate`),
    sync: pi(`lfo${l}.sync`),
    delay: pi(`lfo${l}.delay`),
    fade: pi(`lfo${l}.fade`),
    phase: pi(`lfo${l}.phase`),
    mode: pi(`lfo${l}.mode`),
    polarity: pi(`lfo${l}.polarity`),
    steps: pi(`lfo${l}.steps`),
    smooth: pi(`lfo${l}.smooth`),
    points: range(DRAWN_STEPS).map((s) => pi(`lfo${l}.pt${s}`)),
  })),
  mod: range(MOD_SLOTS).map((m) => ({
    src: pi(`mod${m}.src`),
    dst: pi(`mod${m}.dst`),
    amt: pi(`mod${m}.amt`),
    via: pi(`mod${m}.via`),
  })),
  arp: {
    mode: pi('arp.mode'),
    rate: pi('arp.rate'),
    octaves: pi('arp.octaves'),
    gate: pi('arp.gate'),
    swing: pi('arp.swing'),
    latch: pi('arp.latch'),
    steps: pi('arp.steps'),
    chainOn: pi('arp.chain.on'),
    chainLen: pi('arp.chain.len'),
    chain: range(CHAIN_SLOTS).map((s) => ({ pat: pi(`arp.chain.s${s}.pat`), rep: pi(`arp.chain.s${s}.rep`) })),
    step: range(ARP_STEPS).map((s) => ({
      on: pi(`arp.s${s}.on`),
      tr: pi(`arp.s${s}.tr`),
      vel: pi(`arp.s${s}.vel`),
      gate: pi(`arp.s${s}.gate`),
      prob: pi(`arp.s${s}.prob`),
      rat: pi(`arp.s${s}.rat`),
      tie: pi(`arp.s${s}.tie`),
      lane: [pi(`arp.s${s}.la`), pi(`arp.s${s}.lb`)],
    })),
  },
};

function destOf(param: string): number {
  const i = DESTS.findIndex((d) => d.param === param);
  if (i < 0) throw new Error(`No mod destination for ${param}`);
  return i;
}
function destKind(kind: string, index: number): number {
  const i = DESTS.findIndex((d) => d.kind === kind && d.index === index);
  if (i < 0) throw new Error(`No mod destination ${kind} ${index}`);
  return i;
}

export const D = {
  pitch: destKind('pitch', 0),
  osc: range(OSC_COUNT).map((o) => ({
    pitch: destKind('oscPitch', o - 1),
    pos: destOf(`osc${o}.pos`),
    warp: destOf(`osc${o}.warp`),
    level: destOf(`osc${o}.level`),
    pan: destOf(`osc${o}.pan`),
    detune: destOf(`osc${o}.detune`),
    pw: destOf(`osc${o}.pw`),
    fmIndex: destOf(`osc${o}.fmIndex`),
  })),
  noise: destOf('noise.level'),
  filter: range(FILTER_COUNT).map((f) => ({
    cutoff: destOf(`f${f}.cutoff`),
    res: destOf(`f${f}.res`),
    drive: destOf(`f${f}.drive`),
  })),
  ampLevel: destOf('amp.level'),
  ampPan: destOf('amp.pan'),
  lfoRate: range(LFO_COUNT).map((l) => destKind('lfoRate', l - 1)),
  envSpeed: range(ENV_COUNT).map((e) => destKind('envSpeed', e - 1)),
};
