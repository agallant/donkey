// The app inside the native plugin (plugin/donkey): the plugin makes the sound, and this stands in
// for the Web Audio engine. Messages go to the plugin through the webview's IPC channel; the plugin
// answers each poll with what changed on its side (host automation, a restored project, meters).
//
// Parameters are the host's: an edit here becomes a host parameter change, so it can be automated
// and undone in the DAW, and automation played back by the host moves the knobs here.

import { PARAMS, PARAM_COUNT, sanitize } from '../dsp/params';
import { type MidiSettings, saveMidiSettings, sanitizeMidiSettings } from '../ui/midi';
import { GUARD_KEY } from '../ui/performance';
import { storage } from '../ui/storage';
import { TUNING_KEY } from '../ui/tuning';
import type { SoundEngine } from './engine';
import type { ToWorklet, WorkletStats } from './messages';

/** What the plugin tells the page about itself, set before any of the app's code runs. */
interface PluginInfo {
  version: string;
}

/** Everything the plugin keeps for the interface with a project. */
export interface PluginInit {
  sampleRate: number;
  /** Every parameter, as the host has them now. */
  values: number[];
  /** What the interface saved with the project last time (JSON), or ''. */
  ui: string;
  /** What a browser keeps as device settings, which the plugin keeps with the project instead. */
  settings: { mpe: string; auxCc: number; guard: boolean; tuning: string };
}

type FromPlugin =
  | ({ t: 'init' } & PluginInit)
  | { t: 'params'; changes: [number, number][] }
  | ({ t: 'stats' } & Omit<WorkletStats, 't'>);

type ToPlugin =
  | Exclude<ToWorklet, { t: 'tuning' } | { t: 'patch' }>
  | { t: 'patch'; values: number[] }
  | { t: 'tuning'; pitches: number[] | null; setting: string | null }
  | { t: 'midi'; mpe: string; aux: number }
  | { t: 'ready' }
  | { t: 'poll' }
  | { t: 'user'; o: number; data: string }
  | { t: 'ui'; data: string };

interface PluginWindow {
  __DONKEY_PLUGIN__?: PluginInfo;
  __donkeyReceive?: (m: FromPlugin) => void;
  ipc?: { postMessage(s: string): void };
}

const win = (typeof window === 'undefined' ? {} : window) as PluginWindow;

/** The plugin hosting this page, or null in a browser. */
export function pluginInfo(): PluginInfo | null {
  return win.__DONKEY_PLUGIN__ && win.ipc ? win.__DONKEY_PLUGIN__ : null;
}

/** How often the page asks the plugin for news (host automation, meters). */
const POLL_MS = 33;

function send(m: ToPlugin): void {
  win.ipc?.postMessage(JSON.stringify(m));
}

/** Where the plugin's news goes once the app is running. */
export const pluginEvents: {
  onParams: ((changes: [number, number][]) => void) | null;
  onStats: ((s: WorkletStats) => void) | null;
} = { onParams: null, onStats: null };

/**
 * Connects to the plugin: resolves with what the plugin holds, once it answers. When the host later
 * loads other state into the plugin (opening a project, a preset of its own), the page starts over
 * from that state.
 */
export function connectPlugin(): Promise<PluginInit> {
  return new Promise((resolve) => {
    let first = true;
    win.__donkeyReceive = (m) => {
      if (m.t === 'init') {
        if (first) {
          first = false;
          resolve(m);
        } else location.reload();
      } else if (m.t === 'params') pluginEvents.onParams?.(m.changes);
      else if (m.t === 'stats') pluginEvents.onStats?.({ ...m, t: 'stats' });
    };
    send({ t: 'ready' });
    window.setInterval(() => send({ t: 'poll' }), POLL_MS);
  });
}

/**
 * Puts the project's settings where the app reads its device settings, before the app starts, so
 * its panels show this project's.
 */
export function restoreSettings(init: PluginInit): void {
  const s = init.settings;
  saveMidiSettings(sanitizeMidiSettings({ mpe: s.mpe as MidiSettings['mpe'], auxCc: s.auxCc }));
  storage.set(GUARD_KEY, s.guard);
  let tuning: unknown = null;
  try {
    tuning = s.tuning ? JSON.parse(s.tuning) : null;
  } catch {
    tuning = null;
  }
  storage.set(TUNING_KEY, tuning);
}

/** The interface state the plugin kept with the project, or null for a new instance. */
export function savedUi<T extends object>(init: PluginInit): T | null {
  try {
    const v: unknown = init.ui ? JSON.parse(init.ui) : null;
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}

/** Stands in for the Web Audio engine when the plugin makes the sound. */
export class PluginEngine implements SoundEngine {
  readonly analyser = null;
  readonly running = true;
  readonly micContext = null;
  onStats: ((s: WorkletStats) => void) | null = null;
  /** The value each parameter last had on the host's side, so host changes aren't sent back. */
  private host: Float32Array;

  constructor(
    readonly sampleRate: number,
    private values: Float32Array,
    hostValues: ArrayLike<number>,
    private userTables: () => readonly string[],
  ) {
    this.host = Float32Array.from(hostValues);
  }

  resume(): Promise<void> {
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    return Promise.resolve();
  }
  onStateChange(): void {
    // Always running: the host decides when the plugin plays.
  }
  record(): null {
    return null;
  }

  /** A change made in the host (automation, undo there, a preset it loaded). */
  hostChanged(index: number, value: number): void {
    if (index >= 0 && index < PARAM_COUNT) this.host[index] = sanitize(PARAMS[index], value);
  }

  /** Sends whatever differs here from what the plugin holds. */
  sync(): void {
    for (let i = 0; i < PARAM_COUNT; i++) this.paramChanged(i);
    for (let o = 0; o < 4; o++) this.userTableChanged(o);
  }

  paramChanged(index: number): void {
    const v = this.values[index];
    if (v === this.host[index]) return;
    this.host[index] = v;
    send({ t: 'param', i: index, v });
  }

  patchChanged(): void {
    this.host.set(this.values);
    send({ t: 'patch', values: Array.from(this.values.subarray(0, PARAM_COUNT)) });
    for (let o = 0; o < 4; o++) this.userTableChanged(o);
  }

  private sentTables: string[] = [];

  userTableChanged(o: number): void {
    const data = this.userTables()[o] ?? '';
    if (this.sentTables[o] === data) return;
    this.sentTables[o] = data;
    send({ t: 'user', o, data });
  }

  /** What the interface keeps with the project (the patch's name, tags, macro names...). */
  saveUi(data: string): void {
    send({ t: 'ui', data });
  }

  noteOn(note: number, vel: number, ch = 0): void {
    send({ t: 'on', note, vel, ch });
  }
  noteOff(note: number, ch = 0): void {
    send({ t: 'off', note, ch });
  }
  bend(v: number): void {
    send({ t: 'bend', v });
  }
  wheel(v: number): void {
    send({ t: 'wheel', v });
  }
  pressure(v: number): void {
    send({ t: 'pressure', v });
  }
  expression(kind: 'bend' | 'pressure' | 'slide', ch: number, v: number, note = -1): void {
    send({ t: 'expr', k: kind === 'bend' ? 0 : kind === 'pressure' ? 1 : 2, ch, v, note });
  }
  resetExpression(): void {
    send({ t: 'exprReset' });
  }
  aux(v: number): void {
    send({ t: 'aux', v });
  }
  xy(i: number, v: number): void {
    send({ t: 'xy', i, v });
  }
  sustain(on: boolean): void {
    send({ t: 'sustain', on });
  }
  panic(): void {
    send({ t: 'panic' });
  }
  guard(on: boolean): void {
    send({ t: 'guard', on });
  }
  tuning(pitches: ArrayLike<number> | null): void {
    // The scale and root as the tuning panel saved them, so it shows them when the project reopens.
    const setting = storage.get<unknown>(TUNING_KEY);
    send({ t: 'tuning', pitches: pitches ? Array.from(pitches) : null, setting: setting ? JSON.stringify(setting) : null });
  }
  midiSettings(s: MidiSettings): void {
    send({ t: 'midi', mpe: s.mpe, aux: s.auxCc });
  }
}
