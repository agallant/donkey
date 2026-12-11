// Voice allocation: which voice plays each note. The synth decides which parts a note plays on;
// this module decides which voices sound them.
//
// Voices come in groups. The poly pool (POLY) is voices[start..voiceCount); each part that asks for
// mono or legato gets a lane of its own (group q); a patch in mono or legato plays on voices[0]
// (GLOBAL_MONO). Mono groups play the top entry of the note stack for their group; the pool plays
// every note on a voice of its own.
//
// Two invariants hold after every call (`check` tests them):
// 1. Every sounding voice belongs to exactly one group, and each of its parts plays in that group.
// 2. In the poly pool, a voice's parts started it with one FX Send (a voice has one send).
// Everything that changes voice assignments goes through here, so these are kept in one place.

import { P } from './layout';
import { MAX_VOICES, PART_COUNT } from './params';
import { type NoteSource, Voice, type VoiceHost, keyPitch } from './voice';

export const POLY = -1;
export const GLOBAL_MONO = PART_COUNT;

/** A key held in a mono group: a note from one source, on the given parts. */
export interface HeldNote {
  note: number;
  velocity: number;
  partMask: number;
  channel: number;
  source: NoteSource;
  group: number;
  /** The key it plays for (see `Voice.key`). */
  key: number;
  /** The step sequencer's lane values it started with (see `Voice.lane`), restored when the voice falls back to it. */
  lane: number[];
}

export interface AllocHost extends VoiceHost {
  /** Gives a voice that just started (or moved to another key) its channel's and key's expression. */
  prime(v: Voice, channel: number, key: number): void;
  /** Lane values (Step A, Step B) for a note starting now: the shared arp step's, else 0. */
  readonly nextLane: Float32Array;
  /** A voice limit from overload protection (0 for none), applied on top of the patch's voice count. */
  readonly voiceCap: number;
}

const bits = (mask: number) => {
  const out: number[] = [];
  for (let q = 0; q < PART_COUNT; q++) if (mask & (1 << q)) out.push(q);
  return out;
};

export class Allocator {
  readonly voices: Voice[];
  /** Mono / legato held notes, most recent last. */
  stack: HeldNote[] = [];
  /** The last note started, where the next one glides from. */
  lastNote = 60;
  /** Mono lanes of parts with their own voice mode, made when first needed (after the poly pool in `voices`). */
  private lanes: (Voice | undefined)[] = [];
  private order = 0;
  private alternate = 1;

  constructor(
    private host: AllocHost,
    private rnd: () => number,
  ) {
    this.voices = Array.from({ length: MAX_VOICES }, () => new Voice(rnd));
  }

  /**
   * The voice group each part plays in: the poly pool, a mono lane of its own (when it asks for
   * mono or legato and the patch isn't already doing that), or the patch's mono voice.
   */
  partGroup(q: number): number {
    const p = this.host.params;
    const global = p[P.voiceMode];
    const own = p[P.part[q].voice];
    const mode = own === 0 ? global : own - 1;
    if (mode === 0) return POLY;
    return mode === global ? GLOBAL_MONO : q;
  }

  private send(q: number): number {
    return this.host.params[P.part[q].fx];
  }

  /** The FX Send of a set of parts (by its first part; poly voices only hold parts with one send). */
  private sendOf(mask: number): number {
    for (let q = 0; q < PART_COUNT; q++) if (mask & (1 << q)) return this.send(q);
    return 1;
  }

  private sameSend(a: number, b: number): boolean {
    return this.sendOf(a) === this.sendOf(b);
  }

  /** The poly pool's range in `voices` (the patch's mono voice is not part of it). */
  private pool(): [number, number] {
    const p = this.host.params;
    const start = p[P.voiceMode] === 0 ? 0 : 1;
    const count = this.host.voiceCap > 0 ? Math.min(p[P.voiceCount], this.host.voiceCap) : p[P.voiceCount];
    return [start, Math.max(count, start + 1)];
  }

  /** Starts a note on these parts: each voice group plays it its own way. */
  play(note: number, velocity: number, source: NoteSource, channel: number, mask: number, key = note): void {
    if (mask === 0) return;
    // Split the parts into voice groups. In the poly pool, parts with different FX Sends also get
    // voices of their own, as a voice has one send. At most PART_COUNT groups: a small array, no map.
    const groups: { group: number; send: number; mask: number }[] = [];
    for (const q of bits(mask)) {
      const group = this.partGroup(q);
      const send = group === POLY ? this.send(q) : 0;
      const g = groups.find((x) => x.group === group && x.send === send);
      if (g) g.mask |= 1 << q;
      else groups.push({ group, send, mask: 1 << q });
    }
    this.alternate = -this.alternate;
    for (const g of groups) {
      if (g.group === POLY) this.playPoly(note, velocity, source, channel, g.mask, key);
      else this.playMono(g.group, note, velocity, source, channel, g.mask, key);
    }
    this.lastNote = note;
  }

  private playPoly(note: number, velocity: number, source: NoteSource, channel: number, mask: number, key: number): void {
    const [start, end] = this.pool();
    let voice: Voice | undefined;
    for (let i = start; i < end; i++) {
      const v = this.voices[i];
      // Another MIDI channel's note on the same key is a different note, and parts with another
      // FX Send play it on a voice of their own.
      if (v.active && v.group === POLY && v.note === note && v.channel === channel && v.source === source && this.sameSend(v.partMask, mask)) {
        voice = v;
        break;
      }
    }
    if (!voice) for (let i = start; i < end && !voice; i++) if (!this.voices[i].active) voice = this.voices[i];
    if (!voice) voice = this.steal(start, end);
    voice.start(this.host, note, velocity, keyPitch(this.host, this.lastNote), true, ++this.order, this.alternate, mask);
    voice.channel = channel;
    voice.source = source;
    voice.key = key;
    voice.group = POLY;
    this.host.prime(voice, channel, key);
    voice.lane.set(this.host.nextLane);
  }

  private playMono(group: number, note: number, velocity: number, source: NoteSource, channel: number, mask: number, key: number): void {
    const p = this.host.params;
    const own = group === GLOBAL_MONO ? p[P.voiceMode] : p[P.part[group].voice] - 1;
    this.stack = this.stack.filter((h) => !(h.group === group && h.note === note && h.channel === channel && h.source === source));
    this.stack.push({ note, velocity, partMask: mask, channel, source, group, key, lane: Array.from(this.host.nextLane) });
    const v = this.groupVoice(group);
    const legato = own === 2 && v.active && v.gate && v.group === group;
    // One voice plays the key for every source: while the arp plays a key that is also held
    // directly, the voice keeps the direct parts sounding too.
    let voiceMask = mask;
    for (const h of this.stack) if (h.group === group && h.note === note && h.channel === channel) voiceMask |= h.partMask;
    v.start(this.host, note, velocity, v.active ? v.pitch : keyPitch(this.host, this.lastNote), !legato, ++this.order, this.alternate, voiceMask);
    v.channel = channel;
    // A mono voice can sound a key for several sources at once: the note stack keeps track of
    // them, and `source` is just the one that started it last.
    v.source = source;
    v.key = key;
    v.group = group;
    this.host.prime(v, channel, key);
    v.lane.set(this.host.nextLane);
  }

  private steal(start: number, end: number): Voice {
    let best: Voice | undefined;
    // Prefer the oldest released voice, then the oldest held one.
    for (let i = start; i < end; i++) {
      const v = this.voices[i];
      if (!v.gate && (!best || v.started < best.started)) best = v;
    }
    if (best) return best;
    best = this.voices[start];
    for (let i = start + 1; i < end; i++) if (this.voices[i].started < best.started) best = this.voices[i];
    return best;
  }

  /** Ends a note; `channel` -1 ends it whichever MIDI channel it came from, and no `source` ends every source's. */
  stop(note: number, channel = -1, source?: NoteSource): void {
    const same = (h: { note: number; channel: number }) => h.note === note && (channel < 0 || h.channel === channel);
    for (const v of this.voices) if (v.gate && v.group === POLY && same(v) && (!source || v.source === source)) v.release();
    this.stack = this.stack.filter((h) => !(same(h) && (!source || h.source === source)));
    this.syncAll();
  }

  /** Whether anything is sounding or held for this key (whatever pitch an arp step moved it to). */
  sounding(key: number, channel: number): boolean {
    return this.stack.some((h) => h.key === key && h.channel === channel) || this.voices.some((v) => v.gate && v.key === key && v.channel === channel);
  }

  /** A tied arp note carries on for another key: the voice and its stack entries play for that key now, with its expression (the note itself isn't started again). */
  adopt(note: number, channel: number, source: NoteSource, key: number): void {
    const same = (h: { note: number; channel: number; source: NoteSource }) => h.note === note && h.channel === channel && h.source === source;
    for (const h of this.stack) if (same(h)) h.key = key;
    for (const v of this.voices) {
      if (v.gate && v.group === POLY && same(v) && v.key !== key) {
        v.key = key;
        this.host.prime(v, channel, key);
      }
    }
    // A mono voice follows its lane's top entry.
    this.syncAll();
  }

  /** The keys sounding directly on any part: in the note stack (mono groups) and the pool's direct voices. */
  heldDirect(): { note: number; velocity: number; channel: number; partMask: number }[] {
    const held: { note: number; velocity: number; channel: number; partMask: number }[] = [];
    for (const h of this.stack) if (h.source === 'direct') held.push(h);
    for (const v of this.voices) if (v.gate && v.group === POLY && v.source === 'direct') held.push({ note: v.note, velocity: v.velocity, channel: v.channel, partMask: v.partMask });
    return held;
  }

  /** Takes these parts off the keys they play directly or from the shared arp; a voice other parts still use keeps sounding. */
  dropParts(mask: number): void {
    this.stack = this.stack.map((h) => (h.source === 'direct' || h.source === 'arp' ? { ...h, partMask: h.partMask & ~mask } : h)).filter((h) => h.partMask !== 0);
    this.syncAll();
    for (const v of this.voices) {
      if (!v.gate || v.group !== POLY || (v.source !== 'direct' && v.source !== 'arp')) continue;
      v.partMask &= ~mask;
      if (v.partMask === 0) v.release();
    }
  }

  /**
   * Part q joins the note of this key the shared arp is already sounding: a tied or held step
   * wouldn't start it again, so the part would otherwise stay silent until the next one. It joins
   * a voice only in its own group (and, in the pool, with its own FX Send); with none there, it
   * starts its own voice for the step.
   */
  joinShared(note: number, channel: number, q: number): void {
    const bit = 1 << q;
    const group = this.partGroup(q);
    const same = (h: { source: NoteSource; note: number; channel: number }) => h.source === 'arp' && h.note === note && h.channel === channel;
    let velocity = -1;
    let key = note;
    let lane: ArrayLike<number> | undefined;
    for (const h of this.stack) if (same(h)) [velocity, key, lane] = [h.velocity, h.key, h.lane];
    for (const v of this.voices) if (v.gate && v.group === POLY && same(v)) [velocity, key, lane] = [v.velocity, v.key, v.lane];
    if (velocity < 0) return; // the arp isn't sounding this key
    if (group === POLY) {
      const v = this.voices.find((x) => x.gate && x.group === POLY && same(x) && this.sameSend(x.partMask, bit));
      if (v) {
        v.partMask |= bit;
        return;
      }
    } else {
      const entry = this.stack.find((h) => h.group === group && same(h));
      if (entry) {
        entry.partMask |= bit;
        this.sync(group); // adds the part to the sounding voice
        return;
      }
    }
    // A voice of its own for the part, with the lane values the arp's note started with.
    const next = this.host.nextLane;
    const was = Array.from(next);
    if (lane) next.set(lane);
    if (group === POLY) this.playPoly(note, velocity, 'arp', channel, bit, key);
    else this.playMono(group, note, velocity, 'arp', channel, bit, key);
    next.set(was);
  }

  /**
   * Fewer voices (Voices turned down, or an overload limit): the ones beyond the poly pool fade
   * out. The pool's end, not the count itself, as a global mono voice keeps voice 0 to itself.
   */
  shrink(): void {
    for (let i = this.pool()[1]; i < MAX_VOICES; i++) if (this.voices[i].gate) this.voices[i].release();
  }

  clear(hard: boolean): void {
    this.stack = [];
    for (const v of this.voices) {
      if (hard) v.kill();
      else if (v.active) v.release();
    }
  }

  syncAll(): void {
    for (let g = 0; g <= GLOBAL_MONO; g++) this.sync(g);
  }

  /** The voice that plays a mono group: a part's own lane, or the first voice for the patch's mono mode. */
  private groupVoice(group: number): Voice {
    if (group === GLOBAL_MONO) return this.voices[0];
    let v = this.lanes[group];
    if (!v) {
      v = new Voice(this.rnd);
      this.lanes[group] = v;
      this.voices.push(v);
    }
    return v;
  }

  /**
   * Makes a mono/legato voice match its group's note stack: it plays the top key, with the parts
   * of every entry held on that key; an empty stack releases it.
   */
  private sync(group: number): void {
    // A lane that was never made has nothing sounding; making it here would draw from the RNG.
    const v = group === GLOBAL_MONO ? this.voices[0] : this.lanes[group];
    if (!v || !v.gate || v.group !== group) return;
    let top: HeldNote | undefined;
    for (const h of this.stack) if (h.group === group) top = h;
    if (!top) {
      v.release();
      return;
    }
    let mask = 0;
    for (const h of this.stack) if (h.group === group && h.note === top.note && h.channel === top.channel) mask |= h.partMask;
    const moved = v.note !== top.note || v.channel !== top.channel;
    if (moved) {
      v.retarget(this.host, top.note, top.velocity, mask, top.channel);
      this.lastNote = top.note;
    } else {
      v.partMask = mask;
      v.velocity = top.velocity; // the surviving entry's velocity, if another source's entry ended
    }
    // The voice plays for the top entry now: its source, and its key with that key's channel and
    // per-note expression (even on the same pitch, when another key's entry ended).
    v.source = top.source;
    // ...and the lane values that entry started with.
    v.lane.set(top.lane);
    if (moved || v.key !== top.key) {
      v.key = top.key;
      this.host.prime(v, top.channel, top.key);
    }
  }

  /**
   * The allocation invariants, as a list of what is broken (empty when they all hold). For tests;
   * `sends` also checks that each pool voice's parts share one FX Send, which holds unless a send
   * moved while the note was sounding.
   */
  check(sends = true): string[] {
    const errors: string[] = [];
    const [start, end] = this.pool();
    const monoVoices = new Map<number, Voice>();
    this.voices.forEach((v, i) => {
      if (!v.gate) return;
      const where = `voice ${i} (note ${v.note}, group ${v.group}, parts ${v.partMask.toString(2)})`;
      if (v.partMask === 0) errors.push(`${where} sounds on no part`);
      for (const q of bits(v.partMask)) if (this.partGroup(q) !== v.group) errors.push(`${where} holds part ${q}, which plays in group ${this.partGroup(q)}`);
      if (v.group === POLY) {
        if (i < start || i >= MAX_VOICES) errors.push(`${where} is a pool voice outside the pool`);
        if (sends && new Set(bits(v.partMask).map((q) => this.send(q))).size > 1) errors.push(`${where} mixes FX Sends`);
      } else {
        const home = v.group === GLOBAL_MONO ? this.voices[0] : this.lanes[v.group];
        if (home !== v) errors.push(`${where} is not its group's voice`);
        monoVoices.set(v.group, v);
      }
      // A voice beyond the pool's end only fades out.
      if (v.group === POLY && i >= end) errors.push(`${where} is held beyond the voice count`);
    });
    for (const h of this.stack) {
      if (h.partMask === 0) errors.push(`stack entry ${h.note} has no parts`);
      for (const q of bits(h.partMask)) if (this.partGroup(q) !== h.group) errors.push(`stack entry ${h.note} holds part ${q} outside group ${h.group}`);
    }
    for (let g = 0; g <= GLOBAL_MONO; g++) {
      let top: HeldNote | undefined;
      for (const h of this.stack) if (h.group === g) top = h;
      const v = monoVoices.get(g);
      if (v && !top) errors.push(`mono group ${g} sounds with nothing held`);
      if (v && top && (v.note !== top.note || v.channel !== top.channel)) errors.push(`mono group ${g} plays ${v.note}, not its top key ${top.note}`);
    }
    return errors;
  }
}
