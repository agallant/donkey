// Note input from a computer keyboard and from MIDI devices (Web MIDI, where the browser has it).

import { DEFAULT_MIDI_SETTINGS, MidiParser, type MidiSettings } from './midi';

export interface InputSink {
  /** `channel` is the MIDI channel 1–16 (omitted for the on-screen and computer keyboards). */
  noteOn(note: number, velocity: number, channel?: number): void;
  noteOff(note: number, channel?: number): void;
  bend(v: number): void;
  wheel(v: number): void;
  pressure(v: number): void;
  sustain(on: boolean): void;
  /**
   * Expressive MIDI: a pitch offset in semitones, pressure (0..1) or slide (0..1) for one channel,
   * or, with a `note`, for just that note (polyphonic aftertouch). MPE controllers send these per note.
   */
  expression(kind: 'bend' | 'pressure' | 'slide', channel: number, value: number, note?: number): void;
  /** Puts per-note and per-channel expression back to rest. */
  resetExpression(): void;
  /** The mappable Aux controller (a ribbon, say), 0..1. */
  aux(v: number): void;
}

/** Two rows of a piano: the home row is white keys, the row above holds the black keys. */
const KEYMAP: Record<string, number> = {
  KeyA: 0,
  KeyW: 1,
  KeyS: 2,
  KeyE: 3,
  KeyD: 4,
  KeyF: 5,
  KeyT: 6,
  KeyG: 7,
  KeyY: 8,
  KeyH: 9,
  KeyU: 10,
  KeyJ: 11,
  KeyK: 12,
  KeyO: 13,
  KeyL: 14,
  KeyP: 15,
  Semicolon: 16,
  Quote: 17,
};

function typingInto(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

/**
 * Plays notes from the computer keyboard. Z / X shift the octave.
 * @returns a function that releases any held keys (e.g. when the page is hidden).
 */
export function computerKeyboard(sink: InputSink, getOctave: () => number, setOctave: (o: number) => void, light: (n: number, on: boolean) => void): () => void {
  const held = new Map<string, number>();
  const release = () => {
    for (const [, note] of held) {
      sink.noteOff(note);
      light(note, false);
    }
    held.clear();
  };
  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || typingInto(e.target) || document.querySelector('dialog[open]')) return;
    if (e.code === 'KeyZ' || e.code === 'KeyX') {
      setOctave(getOctave() + (e.code === 'KeyZ' ? -1 : 1));
      e.preventDefault();
      return;
    }
    const offset = KEYMAP[e.code];
    if (offset === undefined || held.has(e.code)) return;
    const note = (getOctave() + 1) * 12 + offset;
    held.set(e.code, note);
    sink.noteOn(note, e.shiftKey ? 1 : 0.8);
    light(note, true);
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    const note = held.get(e.code);
    if (note === undefined) return;
    held.delete(e.code);
    sink.noteOff(note);
    light(note, false);
  });
  window.addEventListener('blur', release);
  return release;
}

export type MidiStatus = { state: 'unsupported' } | { state: 'denied'; error: string } | { state: 'ready'; inputs: string[] };

/** Connects every MIDI input (omni). Must be called from a user gesture in some browsers. */
export async function connectMidi(
  sink: InputSink,
  light: (n: number, on: boolean) => void,
  onStatus: (s: MidiStatus) => void,
  settings: () => MidiSettings = () => DEFAULT_MIDI_SETTINGS,
  learned?: (cc: number, value: number) => boolean,
  /** Clock and transport messages (0xF2, 0xF8–0xFC), with when they arrived. */
  system?: (data: Uint8Array, at: number) => void,
  /** The MIDI access once granted (for sending clock to its outputs). */
  onAccess?: (access: MIDIAccess) => void,
): Promise<void> {
  const nav = navigator as Navigator & { requestMIDIAccess?: (o?: { sysex?: boolean }) => Promise<MIDIAccess> };
  if (!nav.requestMIDIAccess) {
    onStatus({ state: 'unsupported' });
    return;
  }
  let access: MIDIAccess;
  try {
    access = await nav.requestMIDIAccess({ sysex: false });
  } catch (err) {
    onStatus({ state: 'denied', error: err instanceof Error ? err.message : String(err) });
    return;
  }
  // One parser per input port, so each controller keeps its own MPE zones and ranges, and a
  // replacement controller starts from a clean slate.
  const parsers = new Map<string, MidiParser>();
  const attach = () => {
    const names: string[] = [];
    const live = new Set<string>();
    access.inputs.forEach((input) => {
      if (input.state === 'disconnected') return;
      live.add(input.id);
      let parser = parsers.get(input.id);
      if (!parser) {
        parser = new MidiParser(sink, light, settings, learned);
        parsers.set(input.id, parser);
      }
      const mine = parser;
      input.onmidimessage = (e) => {
        const d = e.data;
        if (d && d.length > 0 && (d[0] === 0xf2 || (d[0] >= 0xf8 && d[0] <= 0xfc))) system?.(d, e.timeStamp);
        else mine.handle(d);
      };
      names.push(input.name || 'MIDI input');
    });
    // A device went away: anything it was holding would otherwise never be released,
    // including a pedal it was holding down (and the notes that pedal sustains).
    for (const [id, parser] of parsers) {
      if (live.has(id)) continue;
      parser.dispose();
      parsers.delete(id);
    }
    onStatus({ state: 'ready', inputs: names });
  };
  access.onstatechange = attach;
  attach();
  onAccess?.(access);
}
