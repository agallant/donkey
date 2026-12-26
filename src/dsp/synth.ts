// The synth engine: voice allocation (poly / mono / legato), sustain pedal, arpeggiator,
// free-running LFOs and parameter state. Runs inside the AudioWorklet but has no Web Audio
// dependencies, so tests can drive it directly.

import { Allocator, type AllocHost } from './alloc';
import { Arp, ArpMode, type ArpOutput, type ArpSettings } from './arp';
import type { PlayedNote } from './midifile';
import { D, P } from './layout';
import { MAX_CHORD, keyNotes } from './keys';
import { Lfo } from './lfo';
import {
  ARP_MODES,
  ARP_STEPS,
  CHAIN_PATTERNS,
  DIVISIONS,
  LFO_COUNT,
  MOD_SLOTS,
  OSC_COUNT,
  PART_ARP,
  PART_COUNT,
  PARAMS,
  PARAM_COUNT,
  userIndex,
  defaultValues,
  morphKeeps,
  morphValue,
  sanitize,
  syncBeats,
  toNorm,
  STEP_LANES,
} from './params';

/** Settings a morph leaves alone (morphKeeps), by index. */
const MORPH_KEEP = Uint8Array.from(PARAMS, (d) => (morphKeeps(d.id) ? 1 : 0));
import { PATTERN_NAMES, type PatternData, patternData } from './patterns';
import { BLOCK, type NoteSource, type Voice, VoiceScratch } from './voice';
import { KEYS, tuningTable } from './tuning';
import { sineTable } from './wavetables';

const OUTPUT_GAIN = 0.35;

/** Is `m` among the first `n` of `xs`? */
function has(xs: readonly number[], n: number, m: number): boolean {
  for (let i = 0; i < n; i++) if (xs[i] === m) return true;
  return false;
}

/** The tempos an outside clock may set (MIDI clock), wider than the tempo knob's. */
export const CLOCK_TEMPO_MIN = 20;
export const CLOCK_TEMPO_MAX = 300;

export class Synth implements AllocHost {
  /** The settings it plays: the sound's own (`base`), blended into its morph target when it has one. */
  readonly params: Float32Array = defaultValues();
  /** The sound's own settings, as set. */
  private readonly base: Float32Array = defaultValues();
  /** The morph target's settings, or null for none. */
  private morphTo: Float32Array | null = null;
  /** How far into the target the settings are now (0..1). */
  private morphAt = 0;
  /** Something changed that the blend has to take in. */
  private morphDirty = false;
  readonly norm = new Float32Array(PARAM_COUNT);
  readonly samples: (Float32Array | null)[] = Array.from({ length: OSC_COUNT }, () => null);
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
  /** The pitch each key plays (src/dsp/tuning.ts); equal temperament until setTuning. */
  readonly tuning = tuningTable(null);
  /** Which voice plays each note (src/dsp/alloc.ts). */
  readonly alloc: Allocator;

  private freeLfos: Lfo[];
  private sustain = false;
  /** Keys let go while the sustain pedal is down (channel * 128 + note). */
  private sustained = new Set<number>();
  /**
   * Per-note expression on held keys (channel * 128 + note), kept apart from the stack so it
   * outlives any one source's entry: a voice an arp starts on the key later takes it too.
   */
  private keyExpr = new Map<number, Partial<Record<'bend' | 'pressure' | 'slide', number>>>();
  private arp: Arp;
  /** Lane values for the voice about to start: the shared arp's step's, else 0. */
  readonly nextLane = new Float32Array(STEP_LANES);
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
  private arpOut: ArpOutput = {
    on: (n, v, ch = 0, key = n) => {
      // The notes a step starts carry its lane values (Step A / Step B in the mod matrix).
      const ps = this.arp.playing;
      if (ps >= 0 && ps < ARP_STEPS) for (let k = 0; k < STEP_LANES; k++) this.nextLane[k] = this.params[P.arp.step[ps].lane[k]];
      this.play(n, v, 'arp', ch, key);
      this.nextLane.fill(0);
    },
    off: (n, ch = 0) => this.stop(n, ch, 'arp'),
    adopt: (n, ch, key) => this.alloc.adopt(n, ch, 'arp', key),
  };
  /** One arp per part, for parts on their own arp. */
  private partArps: Arp[] = [];
  private partArpSettings: ArpSettings[] = [];
  private partArpOut: ArpOutput[] = [];
  private partPat: number[] = [];
  private loadedTables = new Set<number>();

  constructor(
    readonly sr: number,
    private readonly rnd: () => number = Math.random,
  ) {
    const sine = sineTable();
    this.tables = Array.from({ length: userIndex(OSC_COUNT - 1) + 1 }, () => sine);
    this.alloc = new Allocator(this, rnd);
    this.freeLfos = Array.from({ length: LFO_COUNT }, () => new Lfo(rnd));
    this.arp = new Arp(rnd);
    for (let q = 0; q < PART_COUNT; q++) {
      const src: NoteSource = `part${q}`;
      this.partArps.push(new Arp(rnd));
      this.partArpOut.push({
        on: (n, v, ch = 0, key = n) => this.play(n, v, src, ch, key),
        off: (n, ch = 0) => this.stop(n, ch, src),
        adopt: (n, ch, key) => this.alloc.adopt(n, ch, src, key),
      });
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

  /** A voice limit from overload protection (src/dsp/guard.ts), 0 for none. */
  voiceCap = 0;

  /** Sets the overload limit; lowering it lets the voices above it fade out. */
  /**
   * Microtuning: the pitch of each of the 128 keys, in semitones, or null for equal temperament.
   * Notes already sounding keep their pitch; the next ones are tuned.
   */
  setTuning(pitches: ArrayLike<number> | null): void {
    const equal = tuningTable(null);
    for (let k = 0; k < KEYS; k++) {
      const v = pitches && pitches.length === KEYS ? Number(pitches[k]) : NaN;
      this.tuning[k] = Number.isFinite(v) ? Math.max(-36, Math.min(160, v)) : equal[k];
    }
  }

  setVoiceCap(n: number): void {
    const cap = Math.max(0, Math.floor(n));
    const lower = cap > 0 && (this.voiceCap === 0 || cap < this.voiceCap);
    this.voiceCap = cap;
    if (lower) this.alloc.shrink();
  }

  /** Every voice: the poly pool, then any parts' mono lanes. */
  get voices(): Voice[] {
    return this.alloc.voices;
  }

  /** Oscillator `o`'s recorded sound for the Sample type, at grains.ts's SAMPLE_RATE (null for none). */
  setSample(o: number, data: Float32Array | null): void {
    if (o >= 0 && o < OSC_COUNT) this.samples[o] = data && data.length > 1 ? data : null;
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
    this.base[index] = v;
    if (this.morphTo && !MORPH_KEEP[index]) this.apply(index, morphValue(def, v, this.morphTo[index], this.morphAt));
    else this.apply(index, v);
    if (index === P.morphAmount || index === P.morphSrc) this.morphDirty = true;
  }

  /** Puts a setting into what the synth plays, with what changing it does. */
  private apply(index: number, value: number): void {
    const def = PARAMS[index];
    const prev = this.params[index];
    const v = Math.fround(value); // as the array holds it, so an unchanged blend compares equal
    if (prev === v) return;
    this.params[index] = v;
    this.norm[index] = toNorm(def, v);
    if (def.id.startsWith('mod')) this.updateSlots();
    if (index === P.arp.mode && prev !== v) {
      if (v === ArpMode.off) this.arp.clear(this.arpOut);
      // Turning the arp on: the arpeggiated parts hand their held keys over to the arp, so they
      // stop playing them directly. Parts that aren't arpeggiated keep sounding the held keys.
      else if (prev === ArpMode.off) this.handOverDirect(this.arpedParts());
    }
    if (index === P.voiceCount && v < prev) {
      this.alloc.shrink();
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
      this.base[i] = this.params[i] = sanitize(def, values[i]);
      this.norm[i] = toNorm(def, this.params[i]);
    }
    this.updateSlots();
    this.morphDirty = true;
    this.updateMorph();
  }

  /**
   * The sound to morph into (every setting, as for setAll), or null for none. Morph and Morph By
   * say how far into it the sound is; a setting changed later changes the sound's own side.
   */
  setMorph(values: ArrayLike<number> | null): void {
    if (values) {
      const to = (this.morphTo ??= new Float32Array(PARAM_COUNT));
      for (let i = 0; i < PARAM_COUNT; i++) to[i] = i < values.length ? sanitize(PARAMS[i], values[i]) : this.base[i];
    } else this.morphTo = null;
    this.morphDirty = true;
    this.updateMorph();
  }

  /** How far into the morph target the settings are now (0 without one). */
  get morph(): number {
    return this.morphTo ? this.morphAt : 0;
  }

  /** What Morph By adds to the Morph knob. */
  private morphControl(): number {
    switch (this.base[P.morphSrc]) {
      case 1:
        return this.modWheel;
      case 2:
      case 3:
      case 4:
      case 5:
        return this.base[P.macro[this.base[P.morphSrc] - 2]];
      case 6:
        return this.xy[0];
      case 7:
        return this.xy[1];
      case 8:
        return this.aux;
      default:
        return 0;
    }
  }

  /** Blends the settings again if the morph moved or something it blends changed. */
  private updateMorph(): void {
    const at = this.morphTo ? Math.max(0, Math.min(1, this.base[P.morphAmount] + this.morphControl())) : 0;
    if (at === this.morphAt && !this.morphDirty) return;
    this.morphAt = at;
    this.morphDirty = false;
    const to = this.morphTo;
    for (let i = 0; i < PARAM_COUNT; i++) {
      if (MORPH_KEEP[i]) continue;
      this.apply(i, to ? morphValue(PARAMS[i], this.base[i], to[i], at) : this.base[i]);
    }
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

  // Scale and chord keys (keys.ts): a key can play other notes than its own. What each held key
  // plays is kept from when it was pressed, so changing the scale or chord while keys are down
  // can't leave a note stuck, and a note two held keys play lasts until both are let go.
  /** How many notes each held key plays (channel * 128 + note); 0 when it isn't held. */
  private readonly keyCount = new Uint8Array(17 * 128);
  /** The notes each held key plays, MAX_CHORD to a key. */
  private readonly keyPlays = new Uint8Array(17 * 128 * MAX_CHORD);
  /** How many held keys play each note (channel * 128 + note). */
  private readonly noteRefs = new Uint8Array(17 * 128);
  private readonly chordScratch: number[] = new Array<number>(MAX_CHORD).fill(0);

  /** `channel` is the MIDI channel (1–16); 0 means it didn't come from MIDI and matches every part. */
  noteOn(note: number, velocity: number, channel = 0): void {
    if (velocity <= 0) {
      this.noteOff(note, channel);
      return;
    }
    // A morph moved since the last block plays in the voice mode and routing it blends to, so the
    // note doesn't start under the old ones and get cut off when the block applies the new.
    if (this.morphTo || this.morphDirty) this.updateMorph();
    if (!(note >= 0 && note <= 127 && channel >= 0 && channel <= 16)) return this.keyOn(note, velocity, channel);
    const k = channel * 128 + note;
    const p = this.params;
    const out = this.chordScratch;
    const n = keyNotes(note, p[P.keyRoot], p[P.keyScale], p[P.keyChord], out);
    // Pressed again without being let go: what it played before, and doesn't now, ends.
    for (let i = 0; i < this.keyCount[k]; i++) {
      const m = this.keyPlays[k * MAX_CHORD + i];
      if (this.noteRefs[channel * 128 + m] > 0 && --this.noteRefs[channel * 128 + m] === 0 && !has(out, n, m)) this.keyOff(m, channel);
    }
    this.keyCount[k] = n;
    for (let i = 0; i < n; i++) {
      this.keyPlays[k * MAX_CHORD + i] = out[i];
      this.noteRefs[channel * 128 + out[i]]++;
      this.keyOn(out[i], velocity, channel);
    }
  }

  /** `channel` is the one the note-on came in on (0 for keys that didn't come from MIDI). */
  noteOff(note: number, channel = 0): void {
    if (!(note >= 0 && note <= 127 && channel >= 0 && channel <= 16)) return this.keyOff(note, channel);
    const k = channel * 128 + note;
    const n = this.keyCount[k];
    // A key that isn't held (it was let go by a panic, say) is passed on as it is, unless a key
    // pressed since then plays its note.
    if (n === 0) {
      if (this.noteRefs[k] === 0) this.keyOff(note, channel);
      return;
    }
    this.keyCount[k] = 0;
    for (let i = 0; i < n; i++) {
      const m = this.keyPlays[k * MAX_CHORD + i];
      if (this.noteRefs[channel * 128 + m] > 0 && --this.noteRefs[channel * 128 + m] === 0) this.keyOff(m, channel);
    }
  }

  private keyOn(note: number, velocity: number, channel: number): void {
    this.sustained.delete(channel * 128 + note);
    this.keyExpr.delete(channel * 128 + note); // a fresh press starts without the last one's expression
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

  private keyOff(note: number, channel: number): void {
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
    // The key's expression stays while anything can still play it: a voice or stack entry, or an
    // arp that keeps the key (latched) for its next steps.
    const kept = this.alloc.sounding(note, channel) || this.arp.holds(note, channel) || this.partArps.some((a) => a.holds(note, channel));
    if (!kept) this.keyExpr.delete(channel * 128 + note);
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
    const held = this.alloc.heldDirect();
    this.alloc.dropParts(mask);
    for (const h of held) {
      for (let q = 0; q < PART_COUNT; q++) {
        if ((mask & h.partMask & (1 << q)) === 0) continue;
        const src = this.partSource(q);
        // Only a key the part would take from its arp now (its range, channel and mute as they are).
        if (src === 'direct' || (this.partMask(h.note, src, h.channel) & (1 << q)) === 0) continue;
        if (src === 'arp') {
          this.arp.keyDown(h.note, h.velocity, this.params[P.arp.latch] > 0.5, h.channel);
          this.alloc.joinShared(h.note, h.channel, q);
        } else this.partArps[q].keyDown(h.note, h.velocity, this.params[P.part[q].latch] > 0.5, h.channel);
      }
    }
  }

  /** Lets go of the keys held directly (or from the shared arp) on these parts, which now take their notes from elsewhere. */
  private releaseDirect(mask: number): void {
    this.alloc.dropParts(mask);
  }

  allNotesOff(hard = false): void {
    this.keyCount.fill(0);
    this.noteRefs.fill(0);
    this.arp.clear(this.arpOut);
    for (let q = 0; q < PART_COUNT; q++) this.partArps[q].clear(this.partArpOut[q]);
    this.sustained.clear();
    this.alloc.clear(hard);
  }

  get activeVoices(): number {
    let n = 0;
    for (const v of this.voices) if (v.active) n++;
    return n;
  }

  /**
   * A voice starting on a key takes its channel's current expression, and the key's own where it
   * has any (poly aftertouch, per-note expression). `key` is the key it plays for: an arp note a
   * step transposed follows the key it comes from.
   */
  prime(v: Voice, channel: number, key: number): void {
    const e = this.chanExpr[channel >= 1 && channel <= 16 ? channel : 0];
    v.exprBend = e.bend;
    v.exprPressure = e.pressure;
    v.exprSlide = e.slide;
    const k = this.keyExpr.get(channel * 128 + key);
    if (k?.bend !== undefined) v.exprBend = k.bend;
    if (k?.pressure !== undefined) v.exprPressure = k.pressure;
    if (k?.slide !== undefined) v.exprSlide = k.slide;
  }

  /** Starts a note on the voice layer (after the arpeggiator). */
  private play(note: number, velocity: number, source: NoteSource = 'arp', channel = 0, key = note): void {
    this.alloc.play(note, velocity, source, channel, this.partMask(note, source, channel), key);
  }

  /**
   * Expressive MIDI. `kind` is the pitch offset in semitones, pressure (0..1) or slide (0..1).
   * With a `note`, only that note on that channel moves (polyphonic aftertouch, a plugin host's
   * per-note expression), including notes an arp starts on that key later; without one, the
   * whole channel does, including notes that start on it later (MPE member channels).
   * Channel 0 and out-of-range values are ignored, and everything is clamped.
   */
  expression(kind: 'bend' | 'pressure' | 'slide', channel: number, value: number, note = -1): void {
    if (!(channel >= 1 && channel <= 16) || !Number.isFinite(value)) return;
    const v = kind === 'bend' ? Math.max(-96, Math.min(96, value)) : Math.max(0, Math.min(1, value));
    // A key's own expression goes to every note it plays (scale and chord keys).
    const k = channel * 128 + note;
    const n = note >= 0 && note <= 127 ? this.keyCount[k] : 0;
    if (n === 0) this.express(kind, channel, v, note);
    for (let i = 0; i < n; i++) this.express(kind, channel, v, this.keyPlays[k * MAX_CHORD + i]);
  }

  private express(kind: 'bend' | 'pressure' | 'slide', channel: number, v: number, note: number): void {
    if (note < 0) {
      this.chanExpr[channel][kind] = v;
      // A channel-wide value replaces the per-note ones on its channel (they drive the same value).
      for (const [k, e] of this.keyExpr) if (Math.floor(k / 128) === channel) delete e[kind];
    } else {
      // Remembered for the key: voices an arp starts on it later, and a mono or legato voice
      // coming back to it when it's the top key again, take it too.
      const k = channel * 128 + note;
      const e = this.keyExpr.get(k) ?? {};
      e[kind] = v;
      this.keyExpr.set(k, e);
    }
    for (const voice of this.voices) {
      // A note follows its key, whatever pitch an arp step moved it to.
      if (!voice.active || voice.channel !== channel || (note >= 0 && voice.key !== note)) continue;
      if (kind === 'bend') voice.exprBend = v;
      else if (kind === 'pressure') voice.exprPressure = v;
      else voice.exprSlide = v;
    }
  }

  /** Forgets all per-channel and per-note expression (MPE switched off, panic). */
  resetExpression(): void {
    for (const c of this.chanExpr) c.bend = c.pressure = c.slide = 0;
    for (const voice of this.voices) voice.exprBend = voice.exprPressure = voice.exprSlide = 0;
    // A held mono key must not bring back an expression that was just cleared.
    this.keyExpr.clear();
  }

  /** Ends a note; `channel` -1 ends it whichever MIDI channel it came from. */
  private stop(note: number, channel = -1, source?: NoteSource): void {
    this.alloc.stop(note, channel, source);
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

  /**
   * What the shared arpeggiator plays over `seconds` with `keys` held (at `velocity`), pattern
   * chain included, without making a sound: for exporting a pattern. Starts from the top of the
   * pattern; a fresh synth (or one that isn't playing) gives the same result as playing it.
   */
  recordArp(keys: readonly number[], seconds: number, velocity = 0.8): PlayedNote[] {
    const run = this.recordArpSteps(keys, seconds, velocity);
    let r = run.next();
    while (!r.done) r = run.next();
    return r.value;
  }

  /**
   * `recordArp` in slices: yields how far through it is (0..1) every so often, so a long export can
   * let the page draw between slices. Returns the notes.
   */
  *recordArpSteps(keys: readonly number[], seconds: number, velocity = 0.8): Generator<number, PlayedNote[], void> {
    const played: PlayedNote[] = [];
    const sounding = new Map<number, PlayedNote>();
    let t = 0;
    const end = (n: number) => {
      const x = sounding.get(n);
      if (x) {
        x.end = t;
        sounding.delete(n);
      }
    };
    const out: ArpOutput = {
      on: (n, v) => {
        // A step transposed out of every arp part's range is silent live, so it isn't recorded.
        if (this.partMask(n, 'arp', 0) === 0) return;
        end(n);
        const x = { note: n, velocity: v, start: t, end: t };
        sounding.set(n, x);
        played.push(x);
      },
      off: (n) => end(n),
    };
    const arp = new Arp(this.rnd);
    // Each key plays what it plays live: snapped to the scale, as a chord, and only the notes the
    // arpeggiator's parts take (their key ranges).
    const p = this.params;
    const notes: number[] = [];
    for (const k of keys) {
      const n = keyNotes(k, p[P.keyRoot], p[P.keyScale], p[P.keyChord], notes);
      for (let j = 0; j < n; j++) if (this.partMask(notes[j], 'arp', 0) !== 0) arp.keyDown(notes[j], velocity, false);
    }
    // As when the chain was already on before the keys went down: it starts at slot A.
    this.fillArp();
    this.chainWaiting = false;
    // Small steps keep the timing to a fraction of a MIDI tick.
    const step = 16;
    const total = Math.round(seconds * this.sr);
    for (let at = 0, i = 0; at < total; at += step, i++) {
      if (i > 0 && i % 1024 === 0) yield at / total;
      t = at / this.sr;
      this.fillArp();
      this.arpSettings.grid = -1; // an export plays from its own start, on no clock
      arp.process(Math.min(step, total - at), this.sr, this.arpSettings, out);
    }
    t = total / this.sr;
    for (const n of [...sounding.keys()]) end(n);
    return played;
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

  // ---- Clock ------------------------------------------------------------------------------

  /**
   * Where a running clock (a DAW's transport, MIDI clock) is, in beats, at the start of the next
   * process(); negative when none is running. It moves on by itself at the tempo, so it needs
   * setting only when the clock jumps or to stay in step with it. The arpeggiators follow its grid.
   */
  private beat = -1;

  /**
   * Plays at an outside clock's tempo, which needn't be a whole number (the tempo knob is) nor in
   * the knob's 40–240 range: as a DAW's tempo does in the plugin. A later change of the knob
   * replaces it.
   */
  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm)) return;
    this.params[P.tempo] = Math.max(CLOCK_TEMPO_MIN, Math.min(CLOCK_TEMPO_MAX, bpm));
    this.norm[P.tempo] = toNorm(PARAMS[P.tempo], this.params[P.tempo]);
  }

  setTransport(beat: number | null): void {
    this.beat = beat !== null && Number.isFinite(beat) && beat >= 0 ? beat : -1;
  }

  get transport(): number | null {
    return this.beat >= 0 ? this.beat : null;
  }

  // ---- Audio ------------------------------------------------------------------------------

  /**
   * Renders n samples into outL/outR (overwriting them). With dryL/dryR, the share of each part
   * outside its FX Send is written there instead (the path around the effects); without them,
   * everything goes to outL/outR.
   */
  process(outL: Float32Array, outR: Float32Array, n: number, dryL?: Float32Array, dryR?: Float32Array): void {
    if (this.morphTo || this.morphDirty) this.updateMorph();
    outL.fill(0, 0, n);
    outR.fill(0, 0, n);
    dryL?.fill(0, 0, n);
    dryR?.fill(0, 0, n);
    const p = this.params;
    const a = this.arpSettings;
    this.fillArp();
    for (let q = 0; q < PART_COUNT; q++) if (this.partSource(q) === `part${q}`) this.fillPartArp(q);
    const bps = p[P.tempo] / 60 / this.sr;
    for (let off = 0; off < n; off += BLOCK) {
      const len = Math.min(BLOCK, n - off);
      const dt = len / this.sr;
      const grid = this.beat >= 0 ? this.beat + off * bps : -1;
      a.grid = grid;
      this.arp.process(len, this.sr, a, this.arpOut);
      for (let q = 0; q < PART_COUNT; q++) {
        if (this.partSource(q) !== `part${q}`) continue;
        this.partArpSettings[q].grid = grid;
        this.partArps[q].process(len, this.sr, this.partArpSettings[q], this.partArpOut[q]);
      }
      for (let l = 0; l < LFO_COUNT; l++) {
        const lp = P.lfo[l];
        const lfo = this.freeLfos[l];
        this.freeLfo[l] = lfo.value(p[lp.shape], p, lp);
        const beats = syncBeats(p[lp.sync]);
        lfo.advance(dt, beats > 0 ? p[P.tempo] / 60 / beats : p[lp.rate]);
      }
      for (const v of this.voices) if (v.active) v.render(this, outL, outR, off, len, dryL, dryR);
    }
    if (this.beat >= 0) this.beat += n * bps;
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
