// MIDI input: turns raw messages into calls on an InputSink. Notes, pitch bend, mod wheel, sustain
// and aftertouch work with any controller; MPE (per-note pitch, pressure and slide), polyphonic
// aftertouch and one mappable "Aux" controller (a ribbon, say) are extras that a patch can use or
// ignore. Anything unrecognised or malformed is dropped, and every expressive source rests at zero,
// so a patch that listens to them still plays on a plain keyboard.

import { h } from './dom';
import type { InputSink } from './input';

export type MpeMode = 'auto' | 'on' | 'off';

export interface MidiSettings {
  /** Auto follows the controller's own MPE configuration message; On assumes the lower zone (channels 2-16). */
  mpe: MpeMode;
  /** The controller number that feeds the Aux source (a ribbon, say); 0 = none. */
  auxCc: number;
}

export const DEFAULT_MIDI_SETTINGS: MidiSettings = { mpe: 'auto', auxCc: 0 };

/** Controllers with a fixed meaning here (or in MIDI itself): they can't be the Aux controller. */
const RESERVED_CC = new Set([0, 1, 6, 32, 38, 64, 74, 98, 99, 100, 101]);

export function validAuxCc(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 119 && !RESERVED_CC.has(n);
}

const STORAGE_KEY = 'donkey.midi';

export function loadMidiSettings(): MidiSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<MidiSettings> | null;
    return sanitizeMidiSettings(raw ?? {});
  } catch {
    return { ...DEFAULT_MIDI_SETTINGS };
  }
}

export function saveMidiSettings(s: MidiSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* storage can be unavailable or full: the settings just won't be remembered */
  }
}

export function sanitizeMidiSettings(s: Partial<MidiSettings>): MidiSettings {
  return {
    mpe: s.mpe === 'on' || s.mpe === 'off' ? s.mpe : 'auto',
    auxCc: typeof s.auxCc === 'number' && validAuxCc(s.auxCc) ? s.auxCc : 0,
  };
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** MPE's default pitch-bend range on member channels, in semitones. */
const MPE_MEMBER_RANGE = 48;

/**
 * The latest channel-wide expression, kept on the main thread so it survives the time before the
 * audio engine exists (and a failed start followed by a retry): it is replayed when sound starts.
 */
export class ExpressionMirror {
  private values = new Map<string, number>();

  set(kind: 'bend' | 'pressure' | 'slide', channel: number, value: number): void {
    this.values.set(`${kind}:${channel}`, value);
  }

  clear(): void {
    this.values.clear();
  }

  replay(send: (kind: 'bend' | 'pressure' | 'slide', channel: number, value: number) => void): void {
    for (const [key, value] of this.values) {
      const [kind, channel] = key.split(':');
      send(kind as 'bend' | 'pressure' | 'slide', Number(channel), value);
    }
  }
}

export class MidiParser {
  /** Notes held via MIDI (channel * 128 + note: one note on two channels is two keys). */
  private held = new Set<number>();
  /** Whether a MIDI sustain pedal is down (the on-screen Hold button is left alone otherwise). */
  private midiSustain = false;
  /** Selected registered parameter per channel (RPN MSB/LSB; 127/127 = none) and its data entry. */
  private rpnMsb = new Array<number>(17).fill(127);
  private rpnLsb = new Array<number>(17).fill(127);
  private dataMsb = new Array<number>(17).fill(0);
  /** MPE member channels set by the controller's configuration message (lower zone: 2.., upper zone: ..15). */
  private lower = 0;
  private upper = 0;
  private memberRange = new Array<number>(17).fill(MPE_MEMBER_RANGE);
  private wasMpe = false;
  /** Channels this input has sent expression on. */
  private touched = new Set<number>();

  constructor(
    private sink: InputSink,
    private light: (n: number, on: boolean) => void,
    private settings: () => MidiSettings,
    /** Controllers without a fixed meaning go here first (MIDI learn); true if it used one. */
    private learned: (cc: number, value: number) => boolean = () => false,
  ) {}

  /** Whether the controller is in MPE mode right now. */
  get mpe(): boolean {
    const mode = this.settings().mpe;
    if (mode === 'off') return false;
    return mode === 'on' || this.lower > 0 || this.upper > 0;
  }

  private isMember(ch: number): boolean {
    if (!this.mpe) return false;
    // "On" forces the usual layout, whatever the controller advertised.
    if (this.settings().mpe === 'on') return ch >= 2 && ch <= 16;
    return (this.lower > 0 && ch >= 2 && ch <= 1 + this.lower) || (this.upper > 0 && ch >= 16 - this.upper && ch <= 15);
  }

  private releaseNotes(): void {
    if (this.midiSustain) {
      this.midiSustain = false;
      this.sink.sustain(false);
    }
    for (const k of this.held) {
      this.sink.noteOff(k % 128, Math.floor(k / 128));
      this.light(k % 128, false);
    }
    this.held.clear();
  }

  /**
   * This input went away: lets go of its notes and puts back only the channels it moved, so
   * another controller that is still connected keeps its own expression.
   */
  dispose(): void {
    this.releaseNotes();
    this.clearTouched();
  }

  /** Puts the channels this input has moved back to rest, leaving other inputs' channels alone. */
  private clearTouched(): void {
    for (const ch of this.touched) {
      this.sink.expression('bend', ch, 0);
      this.sink.expression('pressure', ch, 0);
      this.sink.expression('slide', ch, 0);
    }
    this.touched.clear();
  }

  handle(d: ArrayLike<number> | null | undefined): void {
    if (!d || d.length < 1) return;
    const status = d[0];
    if (!Number.isInteger(status) || !(status >= 0x80 && status < 0xf0)) return; // system messages (clock, sysex...) aren't used
    const type = status & 0xf0;
    // Program change and channel pressure carry one data byte; the rest carry two. Anything
    // shorter, or with a data byte outside 0..127, is damaged and dropped whole.
    const need = type === 0xc0 || type === 0xd0 ? 1 : 2;
    if (d.length < 1 + need) return;
    for (let i = 1; i <= need; i++) if (!Number.isInteger(d[i]) || d[i] < 0 || d[i] > 127) return;
    // Switching MPE off (the setting, or the controller's own message) puts per-note expression back at rest.
    const mpe = this.mpe;
    if (this.wasMpe && !mpe) this.clearTouched();
    this.wasMpe = mpe;
    const ch = (status & 0x0f) + 1;
    if (type === 0xa0 || type === 0xd0 || type === 0xe0 || (type === 0xb0 && (d[1] === 74 || d[1] === 121))) this.touched.add(ch);
    const a = (d[1] ?? 0) & 0x7f;
    const b = (d[2] ?? 0) & 0x7f;
    const key = ch * 128 + a;
    switch (type) {
      case 0x90:
        // A note-on with velocity 0 is a note-off.
        if (b > 0) {
          if (this.held.has(key)) this.light(a, false); // retrigger without a note-off: keep the key count right
          this.held.add(key);
          this.sink.noteOn(a, b / 127, ch);
          this.light(a, true);
        } else if (this.held.delete(key)) {
          this.sink.noteOff(a, ch);
          this.light(a, false);
        }
        break;
      case 0x80:
        if (this.held.delete(key)) {
          this.sink.noteOff(a, ch);
          this.light(a, false);
        }
        break;
      case 0xa0:
        // Polyphonic aftertouch: pressure for that one note.
        this.sink.expression('pressure', ch, b / 127, a);
        break;
      case 0xb0:
        this.controller(ch, a, b);
        break;
      case 0xd0:
        // Channel aftertouch: the whole channel on an MPE member channel, otherwise everything.
        if (this.isMember(ch)) this.sink.expression('pressure', ch, a / 127);
        else this.sink.pressure(a / 127);
        break;
      case 0xe0: {
        const bend = clamp(((b << 7) + a - 8192) / 8191, -1, 1);
        // On an MPE member channel the bend belongs to that channel's note(s), in the channel's own range.
        if (this.isMember(ch)) this.sink.expression('bend', ch, bend * this.memberRange[ch]);
        else this.sink.bend(bend);
        break;
      }
    }
  }

  private controller(ch: number, cc: number, v: number): void {
    switch (cc) {
      case 1:
        this.sink.wheel(v / 127);
        return;
      case 64:
        this.midiSustain = v >= 64;
        this.sink.sustain(this.midiSustain);
        return;
      case 74:
        // Slide (brightness): per channel, so on an MPE controller it is per note.
        this.sink.expression('slide', ch, v / 127);
        return;
      case 120:
      case 123:
        // All Sound Off / All Notes Off: this input's notes and expression (the on-screen panic is global).
        this.dispose();
        return;
      case 121:
        // Reset All Controllers: this channel's expression returns to rest.
        this.sink.expression('bend', ch, 0);
        this.sink.expression('pressure', ch, 0);
        this.sink.expression('slide', ch, 0);
        return;
      case 101:
        this.rpnMsb[ch] = v;
        return;
      case 100:
        this.rpnLsb[ch] = v;
        return;
      case 99:
      case 98:
        // NRPN selected: the data entry that follows isn't an RPN, so ignore it.
        this.rpnMsb[ch] = 127;
        this.rpnLsb[ch] = 127;
        return;
      case 6:
        this.dataMsb[ch] = v;
        this.registered(ch, v, 0);
        return;
      case 38:
        this.registered(ch, this.dataMsb[ch], v);
        return;
    }
    const aux = this.settings().auxCc;
    if (aux > 0 && cc === aux) this.sink.aux(v / 127);
    else this.learned(cc, v);
  }

  /** Data entry for the selected registered parameter. */
  private registered(ch: number, msb: number, lsb: number): void {
    if (this.rpnMsb[ch] !== 0) return;
    if (this.rpnLsb[ch] === 0) {
      // Pitch bend sensitivity: semitones (+ cents). It matters for MPE member channels.
      this.memberRange[ch] = clamp(msb + lsb / 100, 0, 96);
    } else if (this.rpnLsb[ch] === 6 && (ch === 1 || ch === 16) && this.settings().mpe !== 'off') {
      // MPE configuration: how many member channels the zone has (0 switches it off).
      const members = clamp(msb, 0, 15);
      if (ch === 1) this.lower = members;
      else this.upper = members;
      this.memberRange.fill(MPE_MEMBER_RANGE);
      this.clearTouched();
    }
  }
}

/**
 * The small MIDI settings section: MPE mode and the Aux controller. It edits `settings` in place
 * (the parser reads it live) and remembers the choice on the device.
 */
export function midiSettingsPanel(settings: MidiSettings, onChange?: (s: MidiSettings) => void): HTMLElement {
  const mpe = h(
    'select',
    { id: 'midi-mpe', class: 'select' },
    h('option', { value: 'auto' }, 'Auto (follow the controller)'),
    h('option', { value: 'on' }, 'On (channels 2–16)'),
    h('option', { value: 'off' }, 'Off'),
  ) as HTMLSelectElement;
  mpe.value = settings.mpe;
  mpe.addEventListener('change', () => {
    settings.mpe = sanitizeMidiSettings({ ...settings, mpe: mpe.value as MpeMode }).mpe;
    saveMidiSettings(settings);
    onChange?.(settings);
  });
  const aux = h('input', { id: 'midi-aux', class: 'input', type: 'number', min: '0', max: '119', step: '1', inputmode: 'numeric' }) as HTMLInputElement;
  aux.value = settings.auxCc ? String(settings.auxCc) : '';
  aux.placeholder = 'Off';
  aux.addEventListener('change', () => {
    const n = Number(aux.value);
    settings.auxCc = validAuxCc(n) ? n : 0;
    aux.value = settings.auxCc ? String(settings.auxCc) : '';
    saveMidiSettings(settings);
    onChange?.(settings);
  });
  return h(
    'div',
    { class: 'midi-settings' },
    h('label', { for: 'midi-mpe' }, 'MPE'),
    mpe,
    h('label', { for: 'midi-aux' }, 'Aux controller (CC number)'),
    aux,
    h(
      'p',
      { class: 'hint' },
      'Patches can listen to Pressure, Slide and Aux in the mod matrix; none of them is needed. MPE gives each note its own pitch, pressure and slide. Aux feeds one controller (say, a ribbon) to the Aux source.',
    ),
  );
}
