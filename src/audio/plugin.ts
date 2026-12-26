// The app inside the native plugin (plugin/donkey): the plugin makes the sound, and this stands in
// for the Web Audio engine. Messages go to the plugin through the webview's IPC channel (macOS and
// Windows) or, on Linux, where the app opens in the user's browser, a WebSocket to the plugin's own
// server; the plugin answers each poll with what changed on its side (host automation, a restored
// project, meters).
//
// Parameters are the host's: an edit here becomes a host parameter change, so it can be automated
// and undone in the DAW, and automation played back by the host moves the knobs here.

import { PARAMS, PARAM_COUNT, morphPosition, pi, sanitize } from '../dsp/params';
import { type MidiSettings, sanitizeMidiSettings } from '../ui/midi';
import { type TuningSetting, cleanTuningSetting } from '../ui/tuning';
import type { SoundEngine } from './engine';
import type { ToWorklet, WorkletStats } from './messages';

/** What the plugin tells the page about itself, set before any of the app's code runs. */
interface PluginInfo {
  version: string;
  /** In the user's browser (Linux): the page talks to the plugin over a WebSocket. */
  ws?: boolean;
  /** Linux: the DAW's own window as the interface's place. */
  embed?: PluginEmbed;
}

/**
 * Linux: whether the interface can be shown in the DAW's own window here (`ok`: the plugin has
 * checked that its window helper runs), whether the user has chosen that (`on`), and whether it
 * waits for that window to be opened again (`reopen`: the DAW kept the window's size).
 */
export interface PluginEmbed {
  ok: boolean;
  on: boolean;
  reopen?: boolean;
}

/** Everything the plugin keeps for the interface with a project. */
export interface PluginInit {
  sampleRate: number;
  /** Every parameter, as the host has them now. */
  values: number[];
  /** What the interface saved with the project last time (JSON), or ''. */
  ui: string;
  /** Each oscillator's custom table as the plugin holds it ('' for none). */
  tables: string[];
  /** What a browser keeps as device settings, which the plugin keeps with the project instead. */
  settings: { mpe: string; auxCc: number; guard: boolean; tuning: string };
  /** The sound the patch morphs into (every setting), as the plugin holds it, or null. */
  morph?: number[] | null;
}

type FromPlugin =
  | ({ t: 'init' } & PluginInit)
  | { t: 'params'; changes: [number, number][] }
  | ({ t: 'stats' } & Omit<WorkletStats, 't'>)
  | ({ t: 'embed' } & PluginEmbed)
  /** The answer to a `save`: where the file went, or why it couldn't be written. */
  | { t: 'saved'; id: number; path?: string; error?: string };

type ToPlugin =
  | Exclude<ToWorklet, { t: 'tuning' } | { t: 'patch' } | { t: 'morph' }>
  | { t: 'patch'; values: number[] }
  | { t: 'morph'; values: number[] | null }
  | { t: 'tuning'; pitches: number[] | null; setting: string | null }
  | { t: 'midi'; mpe: string; aux: number }
  | { t: 'ready' }
  | { t: 'embed'; on: boolean }
  | { t: 'poll' }
  | { t: 'user'; o: number; data: string }
  | { t: 'ui'; data: string }
  | { t: 'save'; id: number; name: string; text: string; kind?: 'wav' | 'mid' };

interface PluginWindow {
  __DONKEY_PLUGIN__?: PluginInfo;
  __donkeyReceive?: (m: FromPlugin) => void;
  ipc?: { postMessage(s: string): void };
}

const win = (typeof window === 'undefined' ? {} : window) as PluginWindow;

/** The plugin hosting this page, or null in a browser. */
export function pluginInfo(): PluginInfo | null {
  const info = win.__DONKEY_PLUGIN__;
  return info && (win.ipc || info.ws) ? info : null;
}

/** How often the page asks the plugin for news (host automation, meters). */
const POLL_MS = 33;

/** The close code the plugin's server gives a page when a newer one takes over. */
export const REPLACED = 4001;
/** How long the page waits before trying the plugin's server again. */
const RETRY_MS = 1000;

/** The page's connection to the plugin's server (Linux), and what waits for it to open. */
let socket: WebSocket | null = null;
const queued: string[] = [];

/** Where the page connects to the plugin: its server, with the token in the address it opened. */
export function socketUrl(loc: { host: string; search: string }): string | null {
  const k = new URLSearchParams(loc.search).get('k');
  return k ? `ws://${loc.host}/ws?k=${encodeURIComponent(k)}` : null;
}

function send(m: ToPlugin): void {
  const s = JSON.stringify(m);
  if (win.ipc) win.ipc.postMessage(s);
  else if (socket?.readyState === WebSocket.OPEN) socket.send(s);
  else if (socket?.readyState === WebSocket.CONNECTING && m.t !== 'poll') queued.push(s);
}

/** What the page says while it can't reach the plugin (null: it wasn't opened by the plugin). */
export function goneMessage(code: number | null): string {
  if (code === REPLACED) return "Donkey's interface is open somewhere else now (another tab, or Donkey's window in your DAW). You can close this one.";
  if (code === null) return "This page wasn't opened by the plugin. Open Donkey's window in your DAW.";
  return "Donkey's window is closed in your DAW, or the plugin was removed. Open Donkey's window to carry on here: this page reconnects by itself.";
}

/** Says why the page can't reach the plugin, or (null) clears that once it can. */
function showGone(text: string | null): void {
  let box = document.querySelector<HTMLElement>('.plugin-gone');
  if (!text) return box?.remove();
  if (!box) {
    // Above everything, including an open sheet (a modal dialog sits above the rest of the page).
    for (const d of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) d.close();
    box = document.createElement('div');
    box.className = 'plugin-gone';
    box.setAttribute('role', 'alert');
    document.body.append(box);
  }
  const p = document.createElement('p');
  p.textContent = text;
  box.replaceChildren(p);
}

/** Connects to the plugin's server: `again` once the page has been connected or turned away. */
function openSocket(receive: (m: FromPlugin) => void, again = false): void {
  const url = socketUrl(location);
  if (!url) return showGone(goneMessage(null));
  const ws = new WebSocket(url);
  socket = ws;
  ws.onopen = () => {
    showGone(null);
    // The plugin answers with the full picture (and the page starts over from it).
    if (again) ws.send(JSON.stringify({ t: 'ready' } satisfies ToPlugin));
    else for (const s of queued.splice(0)) ws.send(s);
  };
  ws.onmessage = (e: MessageEvent) => {
    if (typeof e.data !== 'string') return;
    let m: FromPlugin;
    try {
      m = JSON.parse(e.data) as FromPlugin;
    } catch {
      return;
    }
    receive(m);
  };
  ws.onclose = (e: CloseEvent) => {
    showGone(goneMessage(e.code));
    // Turned away, or the host's window has closed: it may open again. A newer tab is the
    // interface now: this one stays out of its way.
    if (e.code !== REPLACED) window.setTimeout(() => openSocket(receive, true), RETRY_MS);
  };
}

/** Linux: shows the interface in the DAW's window (`on`) or in the browser from now on. */
export function setPluginWindow(on: boolean): void {
  send({ t: 'embed', on });
}

/** Where the plugin's news goes once the app is running. */
export const pluginEvents: {
  onParams: ((changes: [number, number][]) => void) | null;
  onStats: ((s: WorkletStats) => void) | null;
  /** Linux: whether the DAW's window can show the interface, or shows it, has changed. */
  onEmbed: (() => void) | null;
} = { onParams: null, onStats: null, onEmbed: null };

/** Saves waiting for the plugin's answer, by id. */
const saving = new Map<number, { resolve: (path: string) => void; reject: (e: Error) => void }>();
let saveId = 0;

/**
 * True when a file has to be saved by the plugin: a webview (macOS, Windows) has no downloads of
 * its own. On Linux the page is in the user's browser, which downloads as usual.
 */
export function pluginSaves(search: string = typeof location === 'undefined' ? '' : location.search): boolean {
  const info = pluginInfo();
  // A browser tab downloads files itself; a webview (the plugin's window, including the Linux
  // window helper, whose address says so) has no downloads.
  return !!info && (!info.ws || new URLSearchParams(search).get('in') === 'window');
}

/** The largest file the plugin writes (its `MAX_SAVE`), in bytes. */
export const PLUGIN_MAX_SAVE = 64 << 20;

/** Standard base64 of some bytes (the plugin decodes it: see `base64_decode` in bridge.rs). */
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Has the plugin write a file into the Downloads folder; resolves with where it went. Text is a
 * preset file; bytes are a bounced loop (`wav`) or a MIDI file (`mid`), whose ending the plugin fixes.
 */
export function pluginSave(name: string, file: string | { kind: 'wav' | 'mid'; bytes: Uint8Array }): Promise<string> {
  const size = typeof file === 'string' ? file.length : file.bytes.length;
  // Too big for the plugin to take: say so here rather than send it (UTF-8 is 1 to 3 bytes a unit).
  if (size > PLUGIN_MAX_SAVE || (typeof file === 'string' && size * 3 > PLUGIN_MAX_SAVE && new TextEncoder().encode(file).length > PLUGIN_MAX_SAVE)) {
    return Promise.reject(new Error('That’s too much to save in one file.'));
  }
  const id = ++saveId;
  return new Promise((resolve, reject) => {
    saving.set(id, { resolve, reject });
    if (typeof file === 'string') send({ t: 'save', id, name, text: file });
    else send({ t: 'save', id, name, text: toBase64(file.bytes), kind: file.kind });
    // No answer (an older plugin, say): say so rather than wait for ever.
    window.setTimeout(() => {
      if (saving.delete(id)) reject(new Error('The plugin didn’t answer. Update it from the Download plugin button in the menu.'));
    }, 10000);
  });
}

/**
 * Connects to the plugin: resolves with what the plugin holds, once it answers. When the host later
 * loads other state into the plugin (opening a project, a preset of its own), the page starts over
 * from that state.
 */
export function connectPlugin(): Promise<PluginInit> {
  return new Promise((resolve) => {
    let first = true;
    const receive = (m: FromPlugin): void => {
      if (m.t === 'init') {
        if (first) {
          first = false;
          resolve(m);
        } else location.reload();
      } else if (m.t === 'params') pluginEvents.onParams?.(m.changes);
      else if (m.t === 'stats') pluginEvents.onStats?.({ ...m, t: 'stats' });
      else if (m.t === 'saved') {
        const done = saving.get(m.id);
        saving.delete(m.id);
        if (m.path) done?.resolve(m.path);
        else done?.reject(new Error(m.error || 'The file couldn’t be saved.'));
      } else if (m.t === 'embed') {
        // Sent when it changes, and in answer to a choice made here: the section shows how it
        // went (the choice as the plugin has it, even when that's what it showed already).
        const info = win.__DONKEY_PLUGIN__;
        if (info) {
          info.embed = { ok: m.ok, on: m.on, reopen: m.reopen === true };
          pluginEvents.onEmbed?.();
        }
      }
    };
    win.__donkeyReceive = receive;
    if (!win.ipc) openSocket(receive);
    send({ t: 'ready' });
    window.setInterval(() => send({ t: 'poll' }), POLL_MS);
  });
}

/** The settings a browser keeps on the device, as this project has them. */
export interface ProjectSettings {
  midi: MidiSettings;
  guard: boolean;
  tuning: TuningSetting;
}

/** The project's settings, for the app and its panels to start from (instead of the device's). */
export function projectSettings(init: PluginInit): ProjectSettings {
  const s = init.settings;
  let tuning: unknown = null;
  try {
    tuning = s.tuning ? JSON.parse(s.tuning) : null;
  } catch {
    tuning = null;
  }
  return {
    midi: sanitizeMidiSettings({ mpe: s.mpe as MidiSettings['mpe'], auxCc: s.auxCc }),
    guard: s.guard !== false,
    tuning: cleanTuningSetting(tuning),
  };
}

/** The custom tables the plugin holds: they win over any copy in the interface's saved state. */
export function pluginTables(init: PluginInit): string[] {
  return Array.from({ length: 4 }, (_, o) => (typeof init.tables?.[o] === 'string' ? init.tables[o] : ''));
}

/**
 * What the interface keeps with the project (JSON): the patch's name, category, tags, macro names
 * and whether it was edited. The plugin holds the values and custom tables itself.
 */
export function projectUi(s: { name: string; category: string; tags: string[]; macroNames: string[]; dirty: boolean; morph?: { name: string } | null }): string {
  const ui: Record<string, unknown> = { name: s.name, category: s.category, tags: s.tags, macros: s.macroNames, dirty: s.dirty };
  // The morph target's settings are kept by the plugin itself; its name, here.
  if (s.morph) ui.morphName = s.morph.name;
  return JSON.stringify(ui);
}

/** The on-screen controls (wheels, pads, the pedal) as the page has them. */
export interface Controls {
  bend: number;
  wheel: number;
  pressure: number;
  aux: number;
  xy: readonly number[];
}

/**
 * Sends the on-screen controls to an engine that has just started. A new browser engine takes all
 * of them; the plugin is already playing, perhaps with a MIDI controller's wheel or pedal, so only
 * those moved away from `start` here go to it.
 */
export function sendControls(e: Pick<SoundEngine, 'bend' | 'wheel' | 'pressure' | 'aux' | 'xy'>, c: Controls, start: Controls | null): void {
  if (!start || c.bend !== start.bend) e.bend(c.bend);
  if (!start || c.wheel !== start.wheel) e.wheel(c.wheel);
  if (!start || c.pressure !== start.pressure) e.pressure(c.pressure);
  if (!start || c.aux !== start.aux) e.aux(c.aux);
  c.xy.forEach((v, i) => (!start || v !== start.xy[i]) && e.xy(i, v));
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
  /** The custom table the plugin last had for each oscillator. */
  private sentTables: string[];

  constructor(
    readonly sampleRate: number,
    private values: Float32Array,
    hostValues: ArrayLike<number>,
    private userTables: () => readonly string[],
    hostTables: readonly string[] = [],
  ) {
    this.host = Float32Array.from(hostValues);
    this.sentTables = hostTables.slice();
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
    this.controls.wheel = v;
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
    this.controls.aux = v;
  }
  xy(i: number, v: number): void {
    send({ t: 'xy', i, v });
    if (i === 0 || i === 1) this.controls.xy[i] = v;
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
  /** `setting` is the scale and root behind `pitches`, so the panel shows them when the project reopens. */
  /** The DAW is the clock inside the plugin. */
  clock(): void {}

  /** The controls Morph By can follow, as sent from this window (see morphAt). */
  private controls = { wheel: 0, aux: 0, xy: [0.5, 0.5] };
  /** Where the plugin last said its morph is (see WorkletStats.morph). */
  private played: number | null = null;
  /** Takes in what the plugin reports about itself. */
  heard(s: WorkletStats): void {
    if (typeof s.morph === 'number' && Number.isFinite(s.morph)) this.played = s.morph;
  }
  morphAt(): number {
    // Morph By can follow the host's mod wheel or Aux, which only the plugin sees: it reports
    // where it plays (a few times a second). The knob alone is known here at once.
    if (this.values[pi('morph.src')] === 0 || this.played === null) return morphPosition(this.values, this.controls);
    return this.played;
  }
  /** The plugin keeps the morph target with the project, and plays it with the window closed. */
  morph(values: ArrayLike<number> | null): void {
    send({ t: 'morph', values: values ? Array.from(values) : null });
  }

  tuning(pitches: ArrayLike<number> | null, setting?: TuningSetting): void {
    send({ t: 'tuning', pitches: pitches ? Array.from(pitches) : null, setting: setting?.scale ? JSON.stringify(setting) : null });
  }
  midiSettings(s: MidiSettings): void {
    send({ t: 'midi', mpe: s.mpe, aux: s.auxCc });
  }
}
