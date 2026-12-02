// Note input from a computer keyboard and from MIDI devices (Web MIDI, where the browser has it).

export interface InputSink {
  /** `channel` is the MIDI channel 1–16 (omitted for the on-screen and computer keyboards). */
  noteOn(note: number, velocity: number, channel?: number): void;
  noteOff(note: number, channel?: number): void;
  bend(v: number): void;
  wheel(v: number): void;
  pressure(v: number): void;
  sustain(on: boolean): void;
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
export async function connectMidi(sink: InputSink, light: (n: number, on: boolean) => void, onStatus: (s: MidiStatus) => void): Promise<void> {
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
  // Notes held via MIDI (channel * 128 + note: one note on two channels is two keys), so a panic
  // message or an unplugged device can release them.
  const held = new Set<number>();
  /** Whether a MIDI sustain pedal is down (the on-screen Hold button is left alone otherwise). */
  let midiSustain = false;
  const releaseAll = () => {
    for (const k of held) {
      sink.noteOff(k % 128, Math.floor(k / 128));
      light(k % 128, false);
    }
    held.clear();
  };
  const handle = (e: MIDIMessageEvent) => {
    const d = e.data;
    if (!d || d.length < 1) return;
    const type = d[0] & 0xf0;
    const a = d[1] ?? 0;
    const b = d[2] ?? 0;
    const channel = (d[0] & 0x0f) + 1;
    const key = channel * 128 + a;
    switch (type) {
      case 0x90:
        // A note-on with velocity 0 is a note-off.
        if (b > 0) {
          if (held.has(key)) light(a, false); // retrigger without a note-off: keep the key count right
          held.add(key);
          sink.noteOn(a, b / 127, channel);
          light(a, true);
        } else if (held.delete(key)) {
          sink.noteOff(a, channel);
          light(a, false);
        }
        break;
      case 0x80:
        if (held.delete(key)) {
          sink.noteOff(a, channel);
          light(a, false);
        }
        break;
      case 0xb0:
        if (a === 1) sink.wheel(b / 127);
        else if (a === 64) {
          midiSustain = b >= 64;
          sink.sustain(midiSustain);
        }
        else if (a === 120 || a === 123) {
          // All Sound Off / All Notes Off.
          midiSustain = false;
          sink.sustain(false);
          releaseAll();
        }
        break;
      case 0xe0:
        sink.bend(Math.max(-1, ((b << 7) + a - 8192) / 8191));
        break;
      case 0xd0:
        sink.pressure(a / 127);
        break;
      case 0xa0:
        sink.pressure(b / 127);
        break;
    }
  };
  const attach = () => {
    // A device came or went: anything it was holding would otherwise never be released,
    // including a pedal it was holding down (and the notes that pedal sustains).
    if (midiSustain) {
      midiSustain = false;
      sink.sustain(false);
    }
    releaseAll();
    const names: string[] = [];
    access.inputs.forEach((input) => {
      input.onmidimessage = handle;
      names.push(input.name || 'MIDI input');
    });
    onStatus({ state: 'ready', inputs: names });
  };
  access.onstatechange = attach;
  attach();
}
