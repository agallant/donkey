// The synth engine: voice allocation (poly / mono / legato), sustain pedal, arpeggiator,
// free-running LFOs and parameter state. Runs inside the AudioWorklet but has no Web Audio
// dependencies, so tests can drive it directly.

import { Arp, ArpMode, type ArpOutput, type ArpSettings } from './arp';
import { D, P } from './layout';
import { Lfo } from './lfo';
import {
  ARP_MODES,
  ARP_STEPS,
  CHAIN_PATTERNS,
  DIVISIONS,
  LFO_COUNT,
  MAX_VOICES,
  MOD_SLOTS,
  OSC_COUNT,
  PART_ARP,
  PART_COUNT,
  PARAMS,
  PARAM_COUNT,
  additiveIndex,
  defaultValues,
  sanitize,
  syncBeats,
  toNorm,
} from './params';
import { PATTERN_NAMES, type PatternData, patternData } from './patterns';
import { BLOCK, type NoteSource, Voice, VoiceScratch, type VoiceHost } from './voice';
import { sineTable } from './wavetables';

const OUTPUT_GAIN = 0.35;

/** Voice groups: the poly pool, a mono lane per part (0..3), or the patch's own mono voice. */
const POLY = -1;
const GLOBAL_MONO = PART_COUNT;

export class Synth implements VoiceHost {
  readonly params: Float32Array = defaultValues();
  readonly norm = new Float32Array(PARAM_COUNT);
  readonly tables: Float32Array[];
  modWheel = 0;
  bend = 0;
  pressure = 0;
  /** The Aux source: a mappable MIDI controller, 0..1. */
  aux = 0;
  /** The latest per-channel expression (MPE member channels), picked up by notes that start there. */
  private chanExpr = Array.from({ length: 17 }, () => ({ bend: 0, pressure: 0, slide: 0 }));
  readonly xy = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  readonly freeLfo = new Float32Array(LFO_COUNT);
  readonly slots = new Int32Array(MOD_SLOTS);
  slotCount = 0;
  readonly scratch = new VoiceScratch();
  readonly voices: Voice[];

  private freeLfos: Lfo[];
  private order = 0;
  private lastNote = 60;
  private alternate = 1;
  private sustain = false;
  /** Keys let go while the sustain pedal is down (channel * 128 + note). */
  private sustained = new Set<number>();
  /** Mono / legato held notes, most recent last, with their velocities. */
  /** Polyphonic pressure on held keys (channel * 128 + note), kept apart from the stack so it outlives any one source's entry. */
  private keyPressure = new Map<number, number>();
  private stack: { note: number; velocity: number; partMask: number; channel: number; source: NoteSource; group: number }[] = [];
  private arp: Arp;
  private arpSettings: ArpSettings = {
    mode: 0,
    beats: 0.25,
    octaves: 1,
    gate: 0.5,
    swing: 0,
    latch: false,
    tempo: 120,
    steps: ARP_STEPS,
    stepOn: new Float32Array(ARP_STEPS),
    stepTranspose: new Float32Array(ARP_STEPS),
    stepVelocity: new Float32Array(ARP_STEPS),
    stepGate: new Float32Array(ARP_STEPS),
    stepProb: new Float32Array(ARP_STEPS),
    stepRatchet: new Float32Array(ARP_STEPS),
    stepTie: new Float32Array(ARP_STEPS),
    onCycle: (first) => this.onArpCycle(first),
  };
  // The arp ends only the notes it started, on the channel they came from.
  private arpOut: ArpOutput = { on: (n, v, ch = 0) => this.play(n, v, 'arp', ch), off: (n, ch = 0) => this.stop(n, ch, 'arp') };
  /** One arp per part, for parts on their own arp. */
  private partArps: Arp[] = [];
  private partArpSettings: ArpSettings[] = [];
  private partArpOut: ArpOutput[] = [];
  private partPat: number[] = [];
  private loadedTables = new Set<number>();
  private rnd: () => number;
  /** Mono lanes of parts with their own voice mode, made when first needed (after the poly pool in `voices`). */
  private lanes: (Voice | undefined)[] = [];

  constructor(
    readonly sr: number,
    rnd: () => number = Math.random,
  ) {
    const sine = sineTable();
    this.tables = Array.from({ length: additiveIndex(OSC_COUNT - 1) + 1 }, () => sine);
    this.voices = Array.from({ length: MAX_VOICES }, () => new Voice(rnd));
    this.freeLfos = Array.from({ length: LFO_COUNT }, () => new Lfo(rnd));
    this.arp = new Arp(rnd);
    this.rnd = rnd;
    for (let q = 0; q < PART_COUNT; q++) {
      const src: NoteSource = `part${q}`;
      this.partArps.push(new Arp(rnd));
      this.partArpOut.push({ on: (n, v, ch = 0) => this.play(n, v, src, ch), off: (n, ch = 0) => this.stop(n, ch, src) });
      this.partArpSettings.push({
        mode: ArpMode.up,
        beats: 0.25,
        octaves: 1,
        gate: 0.5,
        swing: 0,
        latch: false,
        tempo: 120,
        steps: ARP_STEPS,
        stepOn: new Float32Array(ARP_STEPS),
        stepTranspose: new Float32Array(ARP_STEPS),
        stepVelocity: new Float32Array(ARP_STEPS),
        stepGate: new Float32Array(ARP_STEPS),
        stepProb: new Float32Array(ARP_STEPS),
        stepRatchet: new Float32Array(ARP_STEPS),
        stepTie: new Float32Array(ARP_STEPS),
      });
      this.partPat.push(-1);
    }
    for (let i = 0; i < PARAM_COUNT; i++) this.norm[i] = toNorm(PARAMS[i], this.params[i]);
    this.updateSlots();
  }

  setTable(index: number, data: Float32Array): void {
    if (index >= 0 && index < this.tables.length) {
      this.tables[index] = data;
      this.loadedTables.add(index);
    }
  }

  hasTable(index: number): boolean {
    return this.loadedTables.has(index);
  }

  setParam(index: number, value: number): void {
    const def = PARAMS[index];
    if (!def) return;
    const v = sanitize(def, value);
    const prev = this.params[index];
    this.params[index] = v;
    this.norm[index] = toNorm(def, v);
    if (def.id.startsWith('mod')) this.updateSlots();
    if (index === P.arp.mode && prev !== v) {
      if (v === ArpMode.off) this.arp.clear(this.arpOut);
      // Turning the arp on: the arpeggiated parts hand their held keys over to the arp, so they
      // stop playing them directly. Parts that aren't arpeggiated keep sounding the held keys.
      else if (prev === ArpMode.off) this.releaseDirect(this.arpedParts());
    }
    if (index === P.voiceCount && v < prev) {
      // Fewer voices: let the ones beyond the new count fade out.
      for (let i = v; i < MAX_VOICES; i++) if (this.voices[i].gate) this.voices[i].release();
    }
    if (index === P.arp.latch && v < 0.5) this.arp.unlatch();
    for (let q = 0; q < PART_COUNT; q++) {
      const pp = P.part[q];
      if (index === pp.latch && v < 0.5) this.partArps[q].unlatch();
      if (index === pp.arp && prev !== v) {
        // Leaving its own arp silences it; taking a part off direct play lets go of the keys it held.
        if (prev === PART_ARP.own) this.partArps[q].clear(this.partArpOut[q]);
        // Leaving the shared arp (for its own arp or for direct play) also drops the part from the notes that arp is sounding.
        const wasShared = prev === PART_ARP.shared && this.params[P.arp.mode] !== ArpMode.off;
        if (this.partSource(q) !== 'direct') this.handOverDirect(1 << q);
        else if (wasShared) this.releaseDirect(1 << q);
      }
    }
    if ((index === P.voiceMode || P.part.some((pp) => pp.voice === index)) && prev !== v) this.allNotesOff(true);
  }

  setAll(values: ArrayLike<number>): void {
    this.allNotesOff(true);
    for (let i = 0; i < PARAM_COUNT && i < values.length; i++) {
      const def = PARAMS[i];
      this.params[i] = sanitize(def, values[i]);
      this.norm[i] = toNorm(def, this.params[i]);
    }
    this.updateSlots();
  }

  /** Some active routing moves the noise level, so noise can sound even with its knob at zero. */
  private noiseModulated = false;

  private updateSlots(): void {
    let n = 0;
    this.noiseModulated = false;
    for (let s = 0; s < MOD_SLOTS; s++) {
      const m = P.mod[s];
      if (this.params[m.src] > 0 && this.params[m.dst] > 0 && this.params[m.amt] !== 0) {
        this.slots[n++] = s;
        if (this.params[m.dst] === D.noise) this.noiseModulated = true;
      }
    }
    this.slotCount = n;
  }

  // ---- Note input -------------------------------------------------------------------------

  /** `channel` is the MIDI channel (1–16); 0 means it didn't come from MIDI and matches every part. */
  noteOn(note: number, velocity: number, channel = 0): void {
    if (velocity <= 0) {
      this.noteOff(note, channel);
      return;
    }
    this.sustained.delete(channel * 128 + note);
    this.keyPressure.delete(channel * 128 + note); // a fresh press starts without the last one's pressure
    // Keys go to each arp whose parts accept them (a key no arpeggiated part takes would only
    // use up a step of the sequence and play nothing); the other parts play it as it's pressed.
    if (this.partMask(note, 'arp', channel) !== 0) this.arp.keyDown(note, velocity, this.params[P.arp.latch] > 0.5, channel);
    for (let q = 0; q < PART_COUNT; q++) {
      if (this.partSource(q) === `part${q}` && this.partMask(note, `part${q}`, channel) !== 0) this.partArps[q].keyDown(note, velocity, this.params[P.part[q].latch] > 0.5, channel);
    }
    this.play(note, velocity, 'direct', channel);
  }

  /** Where part q gets its notes: played directly, from the shared arp (when it is on) or its own arp. */
  private partSource(q: number): NoteSource {
    const mode = this.params[P.part[q].arp];
    if (mode === PART_ARP.own) return `part${q}`;
    return mode === PART_ARP.shared && this.params[P.arp.mode] !== ArpMode.off ? 'arp' : 'direct';
  }

  /** Parts currently played by the shared arp. */
  private arpedParts(): number {
    let mask = 0;
    for (let q = 0; q < PART_COUNT; q++) if (this.partSource(q) === 'arp') mask |= 1 << q;
    return mask;
  }

  /**
   * Which parts a note plays on: parts with something to play, whose key range and MIDI channel
   * match, and that take their notes from where this one comes from (played directly, the shared arp or
   * their own arp). Bit q is part q.
   */
  partMask(note: number, source: NoteSource, channel: number): number {
    const p = this.params;
    let used = 0;
    for (let o = 0; o < OSC_COUNT; o++) if (p[P.osc[o].on] > 0.5) used |= 1 << p[P.osc[o].part];
    if (p[P.noiseLevel] > 0 || this.noiseModulated) used |= 1 << p[P.noisePart];
    let mask = 0;
    for (let q = 0; q < PART_COUNT; q++) {
      const pp = P.part[q];
      if (!(used & (1 << q)) || p[pp.mute] > 0.5) continue;
      if (note < p[pp.lo] || note > p[pp.hi]) continue;
      if (p[pp.chan] > 0 && channel > 0 && p[pp.chan] !== channel) continue;
      if (this.partSource(q) !== source) continue;
      mask |= 1 << q;
    }
    return mask;
  }

  /** `channel` is the one the note-on came in on (0 for keys that didn't come from MIDI). */
  noteOff(note: number, channel = 0): void {
    if (this.sustain) {
      this.sustained.add(channel * 128 + note);
      return;
    }
    this.release(note, channel);
  }

  private release(note: number, channel: number): void {
    this.arp.keyUp(note, this.params[P.arp.latch] > 0.5, channel);
    for (let q = 0; q < PART_COUNT; q++) this.partArps[q].keyUp(note, this.params[P.part[q].latch] > 0.5, channel);
    // A key only ends the notes it played itself: an arp's notes end on its gate, tie and clear
    // events (a latched, tied note must outlive the key).
    this.stop(note, channel, 'direct');
    // The key's pressure stays while something an arp started on it is still sounding or queued.
    const stillSounding =
      this.stack.some((h) => h.note === note && h.channel === channel) || this.voices.some((v) => v.gate && v.note === note && v.channel === channel);
    if (!stillSounding) this.keyPressure.delete(channel * 128 + note);
  }

  setSustain(on: boolean): void {
    this.sustain = on;
    if (!on) {
      for (const k of this.sustained) this.release(k % 128, Math.floor(k / 128));
      this.sustained.clear();
    }
  }

  /**
   * A part that now takes its notes from an arp hands over the keys held on it: its new arp picks
   * them up (one it already holds is left alone), then the direct notes are let go. Held keys are
   * in the note stack in mono and legato, and are the sounding direct voices in poly.
   */
  private handOverDirect(mask: number): void {
    const held: { note: number; velocity: number; channel: number; partMask: number }[] = [];
    // Held keys are in the note stack for mono and legato groups, and are the sounding direct voices in the poly pool.
    for (const h of this.stack) if (h.source === 'direct') held.push(h);
    for (const v of this.voices) if (v.gate && v.group === POLY && v.source === 'direct') held.push({ note: v.note, velocity: v.velocity, channel: v.channel, partMask: v.partMask });
    this.releaseDirect(mask);
    for (const h of held) {
      for (let q = 0; q < PART_COUNT; q++) {
        if ((mask & h.partMask & (1 << q)) === 0) continue;
        const src = this.partSource(q);
        if (src === 'arp') {
          this.arp.keyDown(h.note, h.velocity, this.params[P.arp.latch] > 0.5, h.channel);
          this.joinSharedNote(h.note, h.channel, 1 << q);
        } else if (src !== 'direct') this.partArps[q].keyDown(h.note, h.velocity, this.params[P.part[q].latch] > 0.5, h.channel);
      }
    }
    this.syncAllMono();
  }

  /**
   * A part joining the shared arp picks up the note of that key the arp is already sounding: a tied
   * or held step wouldn't start it again, so the part would otherwise stay silent until the next one.
   * It joins a voice only in its own voice group (and, in the poly pool, with its own FX Send); with
   * none there, it starts its own voice for the step.
   */
  private joinSharedNote(note: number, channel: number, bit: number): void {
    const q = 31 - Math.clz32(bit);
    const group = this.partGroup(q);
    const same = (h: { source: NoteSource; note: number; channel: number }) => h.source === 'arp' && h.note === note && h.channel === channel;
    let velocity = -1;
    for (const h of this.stack) if (same(h)) velocity = h.velocity;
    for (const v of this.voices) if (v.gate && same(v)) velocity = v.velocity;
    if (velocity < 0) return; // the arp isn't sounding this key
    if (group === POLY) {
      for (const v of this.voices) {
        if (v.gate && v.group === POLY && same(v) && this.sameSend(v.partMask, bit)) {
          v.partMask |= bit;
          return;
        }
      }
      this.playPoly(note, velocity, 'arp', channel, bit);
      return;
    }
    const entry = this.stack.find((h) => h.group === group && same(h));
    if (entry) entry.partMask |= bit; // syncMono adds it to the sounding voice
    else this.playMono(group, note, velocity, 'arp', channel, bit);
  }

  /** Lets go of the keys held directly (or from the shared arp) on these parts, which now take their notes from elsewhere. */
  private releaseDirect(arpMask: number): void {
    this.stack = this.stack.map((h) => (h.source === 'direct' || h.source === 'arp' ? { ...h, partMask: h.partMask & ~arpMask } : h)).filter((h) => h.partMask !== 0);
    this.syncAllMono();
    for (const v of this.voices) {
      // Direct voices, and shared-arp voices a part is leaving, give up these parts; a voice another part still uses keeps sounding.
      if (!v.gate || v.group !== POLY || (v.source !== 'direct' && v.source !== 'arp')) continue;
      v.partMask &= ~arpMask;
      if (v.partMask === 0) v.release();
    }
  }

  private syncAllMono(): void {
    for (let g = 0; g <= GLOBAL_MONO; g++) this.syncMono(g);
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
  private syncMono(group: number): void {
    // A lane that was never made has nothing sounding; making it here would draw from the RNG.
    const v = group === GLOBAL_MONO ? this.voices[0] : this.lanes[group];
    if (!v || !v.gate || v.group !== group) return;
    const entries = this.stack.filter((h) => h.group === group);
    const top = entries[entries.length - 1];
    if (!top) {
      v.release();
      return;
    }
    let mask = 0;
    for (const h of entries) if (h.note === top.note && h.channel === top.channel) mask |= h.partMask;
    if (v.note !== top.note || v.channel !== top.channel) {
      v.retarget(top.note, top.velocity, mask, top.channel);
      // The key now sounding brings its own channel's expression, and its own per-note pressure.
      this.takeExpression(v, top.channel);
      const kp = this.keyPressure.get(top.channel * 128 + top.note);
      if (kp !== undefined) v.exprPressure = kp;
      this.lastNote = top.note;
    } else {
      v.partMask = mask;
      v.velocity = top.velocity; // the surviving entry's velocity, if another source's entry ended
    }
  }

  allNotesOff(hard = false): void {
    this.arp.clear(this.arpOut);
    for (let q = 0; q < PART_COUNT; q++) this.partArps[q].clear(this.partArpOut[q]);
    this.stack = [];
    this.sustained.clear();
    for (const v of this.voices) {
      if (hard) v.kill();
      else if (v.active) v.release();
    }
  }

  get activeVoices(): number {
    let n = 0;
    for (const v of this.voices) if (v.active) n++;
    return n;
  }

  /** A note starting on a channel begins with that channel's current expression. */
  private takeExpression(v: Voice, channel: number): void {
    const e = this.chanExpr[channel >= 1 && channel <= 16 ? channel : 0];
    v.exprBend = e.bend;
    v.exprPressure = e.pressure;
    v.exprSlide = e.slide;
  }

  /**
   * The voice group each part plays in: the poly pool, a mono lane of its own (when it asks for
   * mono or legato and the patch isn't already doing that), or the patch's mono voice.
   */
  private partGroup(q: number): number {
    const global = this.params[P.voiceMode];
    const own = this.params[P.part[q].voice];
    const mode = own === 0 ? global : own - 1;
    if (mode === 0) return POLY;
    return mode === global ? GLOBAL_MONO : q;
  }

  /** Starts a note on the voice layer (after the arpeggiator). */
  private play(note: number, velocity: number, source: NoteSource = 'arp', channel = 0): void {
    const mask = this.partMask(note, source, channel);
    if (mask === 0) return;
    // Split the parts into voice groups; each group plays the note its own way. In the poly pool,
    // parts with different FX Sends also get voices of their own, as a voice has one send.
    const masks = new Map<string, { group: number; mask: number }>();
    for (let q = 0; q < PART_COUNT; q++) {
      if (!(mask & (1 << q))) continue;
      const group = this.partGroup(q);
      const key = group === POLY ? `p${this.params[P.part[q].fx]}` : `m${group}`;
      const entry = masks.get(key) ?? masks.set(key, { group, mask: 0 }).get(key)!;
      entry.mask |= 1 << q;
    }
    this.alternate = -this.alternate;
    for (const { group, mask: groupMask } of masks.values()) {
      if (group === POLY) this.playPoly(note, velocity, source, channel, groupMask);
      else this.playMono(group, note, velocity, source, channel, groupMask);
    }
    this.lastNote = note;
  }

  /** The FX Send of a set of parts (by its first part; poly voices only hold parts with one send). */
  private sendOf(mask: number): number {
    for (let q = 0; q < PART_COUNT; q++) if (mask & (1 << q)) return this.params[P.part[q].fx];
    return 1;
  }

  private sameSend(a: number, b: number): boolean {
    return this.sendOf(a) === this.sendOf(b);
  }

  private playPoly(note: number, velocity: number, source: NoteSource, channel: number, mask: number): void {
    // The patch's mono voice is not part of the pool.
    const start = this.params[P.voiceMode] === 0 ? 0 : 1;
    const end = Math.max(this.params[P.voiceCount], start + 1);
    let voice: Voice | undefined;
    for (let i = start; i < end; i++) {
      const v = this.voices[i];
      // Another MIDI channel's note on the same key is a different note, and parts with another
      // FX Send play it on a voice of their own.
      if (v.active && v.note === note && v.channel === channel && v.source === source && this.sameSend(v.partMask, mask)) {
        voice = v;
        break;
      }
    }
    if (!voice) voice = this.voices.slice(start, end).find((v) => !v.active);
    if (!voice) voice = this.steal(start, end);
    voice.start(this, note, velocity, this.lastNote, true, ++this.order, this.alternate, mask);
    voice.channel = channel;
    voice.source = source;
    voice.group = POLY;
    this.takeExpression(voice, channel);
    // An arp restarting a held key brings back that key's own pressure (poly aftertouch).
    const kp = this.keyPressure.get(channel * 128 + note);
    if (kp !== undefined) voice.exprPressure = kp;
  }

  private playMono(group: number, note: number, velocity: number, source: NoteSource, channel: number, mask: number): void {
    const own = group === GLOBAL_MONO ? this.params[P.voiceMode] : this.params[P.part[group].voice] - 1;
    this.stack = this.stack.filter((h) => !(h.group === group && h.note === note && h.channel === channel && h.source === source));
    this.stack.push({ note, velocity, partMask: mask, channel, source, group });
    const v = this.groupVoice(group);
    const legato = own === 2 && v.active && v.gate && v.group === group;
    // One voice plays the key for every source: while the arp plays a key that is also held
    // directly, the voice keeps the direct parts sounding too.
    let voiceMask = mask;
    for (const h of this.stack) if (h.group === group && h.note === note && h.channel === channel) voiceMask |= h.partMask;
    v.start(this, note, velocity, v.active ? v.pitch : this.lastNote, !legato, ++this.order, this.alternate, voiceMask);
    v.channel = channel;
    v.group = group;
    this.takeExpression(v, channel);
    // The same key may already be held from another source with its own pressure (poly aftertouch).
    const kp = this.keyPressure.get(channel * 128 + note);
    if (kp !== undefined) v.exprPressure = kp;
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

  /**
   * Expressive MIDI. `kind` is the pitch offset in semitones, pressure (0..1) or slide (0..1).
   * With a `note`, only that note on that channel moves (polyphonic aftertouch); without one, the
   * whole channel does, including notes that start on it later (MPE member channels).
   * Channel 0 and out-of-range values are ignored, and everything is clamped.
   */
  expression(kind: 'bend' | 'pressure' | 'slide', channel: number, value: number, note = -1): void {
    if (!(channel >= 1 && channel <= 16) || !Number.isFinite(value)) return;
    const v = kind === 'bend' ? Math.max(-96, Math.min(96, value)) : Math.max(0, Math.min(1, value));
    if (note < 0) {
      this.chanExpr[channel][kind] = v;
      // Channel pressure replaces any per-note pressure on its channel (they drive the same value).
      if (kind === 'pressure') for (const k of [...this.keyPressure.keys()]) if (Math.floor(k / 128) === channel) this.keyPressure.delete(k);
    }
    // Mono and legato keep one voice for the whole stack: remember a held key's own pressure so it
    // comes back when that key is the top one again.
    else if (kind === 'pressure') this.keyPressure.set(channel * 128 + note, v);
    for (const voice of this.voices) {
      if (!voice.active || voice.channel !== channel || (note >= 0 && voice.note !== note)) continue;
      if (kind === 'bend') voice.exprBend = v;
      else if (kind === 'pressure') voice.exprPressure = v;
      else voice.exprSlide = v;
    }
  }

  /** Forgets all per-channel and per-note expression (MPE switched off, panic). */
  resetExpression(): void {
    for (const c of this.chanExpr) c.bend = c.pressure = c.slide = 0;
    for (const voice of this.voices) voice.exprBend = voice.exprPressure = voice.exprSlide = 0;
    // A held mono key must not bring back a pressure that was just cleared.
    this.keyPressure.clear();
  }

  /** Ends a note; `channel` -1 ends it whichever MIDI channel it came from. */
  private stop(note: number, channel = -1, source?: NoteSource): void {
    const same = (h: { note: number; channel: number }) => h.note === note && (channel < 0 || h.channel === channel);
    for (const v of this.voices) if (v.gate && v.group === POLY && same(v) && (!source || v.source === source)) v.release();
    this.stack = this.stack.filter((h) => !(same(h) && (!source || h.source === source)));
    this.syncAllMono();
  }

  // ---- Pattern chain ----------------------------------------------------------------------

  private chainSlot = 0;
  private chainPlays = 0;
  /** Whether the chain is on, and whether it is waiting for the next pass boundary to start. */
  private chainActive = false;
  private chainWaiting = false;

  /** The pattern the chain is playing right now, or undefined to use the arp's own settings. */
  private chainPattern(): PatternData | undefined {
    const p = this.params;
    if (p[P.arp.chainOn] < 0.5 || this.chainWaiting) return undefined;
    const slot = this.chainSlot % Math.max(1, p[P.arp.chainLen]);
    return patternData(CHAIN_PATTERNS[p[P.arp.chain[slot].pat]]);
  }

  /** Loads the arpeggiator's settings from the parameters, or from the chain's current pattern. */
  private fillArp(): void {
    const p = this.params;
    const a = this.arpSettings;
    a.mode = p[P.arp.mode];
    a.octaves = p[P.arp.octaves];
    a.latch = p[P.arp.latch] > 0.5;
    a.tempo = p[P.tempo];
    // Turning the chain on halfway through a pass: keep playing the current settings until
    // the pass ends, then start at slot A. Turning it off forgets where it was.
    if (p[P.arp.chainOn] >= 0.5) {
      if (!this.chainActive) this.chainWaiting = true;
      this.chainActive = true;
    } else {
      this.chainActive = false;
      this.chainWaiting = false;
    }
    const pat = this.chainPattern();
    if (pat) {
      // A slot plays in its pattern's own mode (the arpeggiator staying off keeps it off).
      if (a.mode !== ArpMode.off) a.mode = ARP_MODES.indexOf(pat.mode);
      a.beats = pat.beats;
      a.gate = pat.gate;
      a.swing = pat.swing;
      a.steps = pat.steps;
    } else {
      a.beats = DIVISIONS[p[P.arp.rate]][1];
      a.gate = p[P.arp.gate];
      a.swing = p[P.arp.swing];
      a.steps = p[P.arp.steps];
    }
    const arrays = [a.stepOn, a.stepTranspose, a.stepVelocity, a.stepGate, a.stepProb, a.stepRatchet, a.stepTie] as Float32Array[];
    for (let i = 0; i < ARP_STEPS; i++) {
      if (pat) {
        const inside = i < pat.steps;
        arrays[0][i] = inside ? pat.on[i] : 0;
        arrays[1][i] = inside ? pat.tr[i] : 0;
        arrays[2][i] = inside ? pat.vel[i] : 1;
        arrays[3][i] = inside ? pat.stepGate[i] : 1;
        arrays[4][i] = inside ? pat.prob[i] : 1;
        arrays[5][i] = inside ? pat.rat[i] : 1;
        arrays[6][i] = inside ? pat.tie[i] : 0;
      } else {
        const st = P.arp.step[i];
        arrays[0][i] = p[st.on];
        arrays[1][i] = p[st.tr];
        arrays[2][i] = p[st.vel];
        arrays[3][i] = p[st.gate];
        arrays[4][i] = p[st.prob];
        arrays[5][i] = p[st.rat];
        arrays[6][i] = p[st.tie];
      }
    }
  }

  /** Loads part q's own arp from its pattern and settings. */
  private fillPartArp(q: number): void {
    const p = this.params;
    const pp = P.part[q];
    const a = this.partArpSettings[q];
    const pat = patternData(PATTERN_NAMES[p[pp.pat]]);
    if (!pat) return;
    a.mode = ARP_MODES.indexOf(pat.mode);
    a.tempo = p[P.tempo];
    a.octaves = p[pp.octaves];
    a.latch = p[pp.latch] > 0.5;
    a.beats = p[pp.rate] > 0 ? DIVISIONS[p[pp.rate] - 1][1] : pat.beats;
    a.gate = pat.gate;
    a.swing = pat.swing;
    a.steps = pat.steps;
    if (this.partPat[q] === p[pp.pat]) return;
    this.partPat[q] = p[pp.pat];
    const arrays = [a.stepOn, a.stepTranspose, a.stepVelocity, a.stepGate, a.stepProb, a.stepRatchet, a.stepTie] as Float32Array[];
    const src = [pat.on, pat.tr, pat.vel, pat.stepGate, pat.prob, pat.rat, pat.tie];
    const rest = [0, 0, 1, 1, 1, 1, 0];
    for (let k = 0; k < arrays.length; k++) for (let i = 0; i < ARP_STEPS; i++) arrays[k][i] = i < pat.steps ? src[k][i] : rest[k];
  }

  /** At the start of each pass through the pattern: move along the chain if it's on. */
  private onArpCycle = (first: boolean): void => {
    const p = this.params;
    if (p[P.arp.chainOn] < 0.5) return;
    const len = Math.max(1, p[P.arp.chainLen]);
    if (first || this.chainWaiting) {
      this.chainWaiting = false;
      this.chainSlot = 0;
      this.chainPlays = 0;
    } else if (++this.chainPlays >= p[P.arp.chain[this.chainSlot % len].rep]) {
      this.chainSlot = (this.chainSlot + 1) % len;
      this.chainPlays = 0;
    }
    this.fillArp();
  };

  // ---- Audio ------------------------------------------------------------------------------

  /**
   * Renders n samples into outL/outR (overwriting them). With dryL/dryR, the share of each part
   * outside its FX Send is written there instead (the path around the effects); without them,
   * everything goes to outL/outR.
   */
  process(outL: Float32Array, outR: Float32Array, n: number, dryL?: Float32Array, dryR?: Float32Array): void {
    outL.fill(0, 0, n);
    outR.fill(0, 0, n);
    dryL?.fill(0, 0, n);
    dryR?.fill(0, 0, n);
    const p = this.params;
    const a = this.arpSettings;
    this.fillArp();
    for (let q = 0; q < PART_COUNT; q++) if (this.partSource(q) === `part${q}`) this.fillPartArp(q);
    for (let off = 0; off < n; off += BLOCK) {
      const len = Math.min(BLOCK, n - off);
      const dt = len / this.sr;
      this.arp.process(len, this.sr, a, this.arpOut);
      for (let q = 0; q < PART_COUNT; q++) if (this.partSource(q) === `part${q}`) this.partArps[q].process(len, this.sr, this.partArpSettings[q], this.partArpOut[q]);
      for (let l = 0; l < LFO_COUNT; l++) {
        const lp = P.lfo[l];
        const lfo = this.freeLfos[l];
        this.freeLfo[l] = lfo.value(p[lp.shape]);
        const beats = syncBeats(p[lp.sync]);
        lfo.advance(dt, beats > 0 ? p[P.tempo] / 60 / beats : p[lp.rate]);
      }
      for (const v of this.voices) if (v.active) v.render(this, outL, outR, off, len, dryL, dryR);
    }
    for (let i = 0; i < n; i++) {
      outL[i] *= OUTPUT_GAIN;
      outR[i] *= OUTPUT_GAIN;
    }
    if (dryL && dryR) {
      for (let i = 0; i < n; i++) {
        dryL[i] *= OUTPUT_GAIN;
        dryR[i] *= OUTPUT_GAIN;
      }
    }
  }
}
