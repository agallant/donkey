import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARAMS, PARAM_COUNT, defaultValues } from '../src/dsp/params';

// The page's side of the conversation with the native plugin (src/audio/plugin.ts), with a fake
// webview standing in for the plugin.

const pi = (id: string) => PARAMS.findIndex((d) => d.id === id);

interface FakeWindow {
  __DONKEY_PLUGIN__?: { version: string };
  __donkeyReceive?: (m: unknown) => void;
  ipc?: { postMessage(s: string): void };
  setInterval: (fn: () => void, ms: number) => number;
  setTimeout?: (fn: () => void, ms: number) => number;
}

let sent: Record<string, unknown>[];
let fake: FakeWindow;
let reloads: number;

beforeEach(() => {
  vi.resetModules();
  sent = [];
  reloads = 0;
  fake = {
    __DONKEY_PLUGIN__: { version: 'test' },
    ipc: { postMessage: (s) => sent.push(JSON.parse(s) as Record<string, unknown>) },
    setInterval: () => 0,
  };
  const store = new Map<string, string>();
  vi.stubGlobal('window', fake);
  vi.stubGlobal('location', { reload: () => reloads++ });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const init = (over: Record<string, unknown> = {}) => ({
  t: 'init',
  sampleRate: 44100,
  values: Array.from(defaultValues()),
  ui: '',
  settings: { mpe: 'on', auxCc: 2, guard: false, tuning: '' },
  ...over,
});

describe('plugin bridge (page side)', () => {
  it('is only in plugin mode inside the plugin', async () => {
    const { pluginInfo } = await import('../src/audio/plugin');
    expect(pluginInfo()).toEqual({ version: 'test' });
    delete fake.ipc;
    expect(pluginInfo()).toBeNull();
  });

  it('starts from the plugin state and starts over when the host loads another', async () => {
    const { connectPlugin, pluginEvents, pluginTables, projectSettings, savedUi } = await import('../src/audio/plugin');
    const ready = connectPlugin();
    expect(sent).toEqual([{ t: 'ready' }]);
    fake.__donkeyReceive!(init({ ui: JSON.stringify({ name: 'Mine' }), tables: ['', 'abc', '', ''] }));
    const got = await ready;
    expect(got.sampleRate).toBe(44100);
    expect(savedUi<{ name: string }>(got)?.name).toBe('Mine');
    expect(savedUi(init({ ui: '{broken' }) as never)).toBeNull();

    // The project's settings come straight from the plugin, whatever storage holds (or can't).
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    const settings = projectSettings({ ...got, settings: { ...got.settings, tuning: '{"scale":{"name":"Pyth","cents":[700,1200]},"root":2}' } });
    expect(settings.midi).toEqual({ mpe: 'on', auxCc: 2 });
    expect(settings.guard).toBe(false);
    expect(settings.tuning.root).toBe(2);
    expect(settings.tuning.scale?.name).toBe('Pyth');
    expect(projectSettings({ ...got, settings: { ...got.settings, tuning: '{broken' } }).tuning.scale).toBeNull();
    // The custom tables are the plugin's.
    expect(pluginTables(got)).toEqual(['', 'abc', '', '']);
    expect(pluginTables(init() as never)).toEqual(['', '', '', '']);

    const changes: [number, number][] = [];
    pluginEvents.onParams = (c) => changes.push(...c);
    fake.__donkeyReceive!({ t: 'params', changes: [[3, 0.5]] });
    expect(changes).toEqual([[3, 0.5]]);

    expect(reloads).toBe(0);
    fake.__donkeyReceive!(init());
    expect(reloads).toBe(1);
  });

  it('sends edits made here, not changes that came from the host', async () => {
    const { PluginEngine } = await import('../src/audio/plugin');
    const values = defaultValues();
    const e = new PluginEngine(48000, values, values, () => ['', '', '', '']);
    const cutoff = pi('f1.cutoff');

    e.paramChanged(cutoff);
    expect(sent).toEqual([]);

    values[cutoff] = 1000;
    e.paramChanged(cutoff);
    expect(sent).toEqual([{ t: 'param', i: cutoff, v: 1000 }]);

    // Automation from the host: the store takes the value, and nothing goes back.
    sent.length = 0;
    e.hostChanged(cutoff, 2000);
    values[cutoff] = 2000;
    e.paramChanged(cutoff);
    expect(sent).toEqual([]);

    // A whole patch, with the custom tables that differ from what the plugin has.
    e.patchChanged();
    expect(sent[0]).toMatchObject({ t: 'patch' });
    expect((sent[0].values as number[]).length).toBe(PARAM_COUNT);
    expect(sent.filter((m) => m.t === 'user')).toHaveLength(4);

    // Tables the plugin already holds aren't sent back to it.
    sent.length = 0;
    const tables = ['', 'abc', '', ''];
    const f = new PluginEngine(48000, values, values, () => tables, tables);
    f.sync();
    expect(sent.filter((m) => m.t === 'user')).toEqual([]);
  });

  it('leaves the plugin\'s wheels and pads alone on opening, unless moved here', async () => {
    const { sendControls } = await import('../src/audio/plugin');
    const calls: string[] = [];
    const e = {
      bend: (v: number) => calls.push(`bend ${v}`),
      wheel: (v: number) => calls.push(`wheel ${v}`),
      pressure: (v: number) => calls.push(`pressure ${v}`),
      aux: (v: number) => calls.push(`aux ${v}`),
      xy: (i: number, v: number) => calls.push(`xy${i} ${v}`),
    };
    const start = { bend: 0, wheel: 0, pressure: 0, aux: 0, xy: [0.5, 0.5, 0.5, 0.5] };
    sendControls(e, start, start);
    expect(calls).toEqual([]);
    sendControls(e, { ...start, wheel: 0.7, xy: [0.5, 0.2, 0.5, 0.5] }, start);
    expect(calls).toEqual(['wheel 0.7', 'xy1 0.2']);
    // A new browser engine takes everything.
    calls.length = 0;
    sendControls(e, start, null);
    expect(calls).toHaveLength(8);
  });

  it('keeps the patch name and tags with the project, but not the values and tables', async () => {
    const { projectUi } = await import('../src/audio/plugin');
    const ui = JSON.parse(projectUi({ name: 'Mine', category: 'Bass', tags: ['warm'], macroNames: ['Cut'], dirty: true })) as Record<string, unknown>;
    expect(ui).toEqual({ name: 'Mine', category: 'Bass', tags: ['warm'], macros: ['Cut'], dirty: true });
  });

  it('keeps the blend the plugin plays, with the host controls Morph By follows', async () => {
    const { PluginEngine } = await import('../src/audio/plugin');
    const v = defaultValues();
    v[pi('morph.amount')] = 0.25;
    const e = new PluginEngine(48000, v, v, () => []);
    const stats = { t: 'stats' as const, voices: 0, mods: [], load: 0, cap: 0 };
    // Knob only: known here at once, whatever the last report said.
    e.heard({ ...stats, morph: 0.9 });
    expect(e.morphAt()).toBe(0.25);
    // By the mod wheel, moved on the host's controller: only the plugin knows where it is.
    v[pi('morph.src')] = 1;
    expect(e.morphAt()).toBe(0.9);
    // An older plugin that doesn't report it: the controls as played here.
    const old = new PluginEngine(48000, v, v, () => []);
    old.heard(stats);
    old.wheel(0.5);
    expect(old.morphAt()).toBe(0.75);
  });

  it('keeps MIDI and tuning settings with the project', async () => {
    const { PluginEngine } = await import('../src/audio/plugin');
    const e = new PluginEngine(48000, defaultValues(), defaultValues(), () => []);
    e.midiSettings({ mpe: 'off', auxCc: 16 });
    // The setting comes from the panel with the pitches, not read back from storage.
    const scale = { name: 'x', cents: [1200] };
    e.tuning(new Float32Array(128), { scale, root: 2 });
    e.tuning(null, { scale: null, root: 2 });
    expect(sent[0]).toEqual({ t: 'midi', mpe: 'off', aux: 16 });
    expect(sent[1]).toMatchObject({ t: 'tuning', setting: '{"scale":{"name":"x","cents":[1200]},"root":2}' });
    expect((sent[1].pitches as number[]).length).toBe(128);
    expect(sent[2]).toMatchObject({ t: 'tuning', pitches: null });
  });
});

describe('plugin bridge over a WebSocket (Linux: the app in the browser)', () => {
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static last: FakeSocket | null = null;
    readyState = FakeSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    constructor(readonly url: string) {
      FakeSocket.last = this;
    }
    send(s: string) {
      this.sent.push(s);
    }
    open() {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    }
  }

  /** What the page says now ('' for nothing), and the retry waiting to run. */
  let shown: string;
  let retry: (() => void) | null;
  /** A sheet (modal dialog) open when the notice appears. */
  let sheet: { open: boolean; close(): void };

  beforeEach(() => {
    shown = '';
    retry = null;
    fake.setTimeout = (fn) => {
      retry = fn;
      return 0;
    };
    FakeSocket.last = null;
    delete fake.ipc;
    fake.__DONKEY_PLUGIN__ = { version: 'test', ws: true } as never;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { host: '127.0.0.1:47800', search: '?k=abc123', reload: () => reloads++ });
    let box: unknown = null;
    const node = () => ({
      className: '',
      text: '',
      setAttribute() {},
      set textContent(t: string) {
        this.text = t;
      },
      replaceChildren(p: { text: string }) {
        shown = p.text;
      },
      remove() {
        box = null;
        shown = '';
      },
    });
    sheet = { open: true, close() { this.open = false; } };
    vi.stubGlobal('document', {
      querySelector: () => box,
      querySelectorAll: () => (sheet.open ? [sheet] : []),
      createElement: node,
      body: { append: (b: unknown) => (box = b) },
    });
  });

  it('connects with the token from its address, and waits for the socket to send', async () => {
    const { connectPlugin, pluginInfo, socketUrl } = await import('../src/audio/plugin');
    expect(pluginInfo()).toEqual({ version: 'test', ws: true });
    expect(socketUrl({ host: 'h:1', search: '' })).toBeNull();
    const ready = connectPlugin();
    const ws = FakeSocket.last!;
    expect(ws.url).toBe('ws://127.0.0.1:47800/ws?k=abc123');
    expect(ws.sent).toEqual([]);
    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s) as unknown)).toEqual([{ t: 'ready' }]);
    ws.onmessage!({ data: JSON.stringify(init()) });
    ws.onmessage!({ data: '{broken' });
    expect((await ready).sampleRate).toBe(44100);
  });

  it('waits while the DAW window is closed, and reconnects when it opens', async () => {
    const { connectPlugin, goneMessage } = await import('../src/audio/plugin');
    const ready = connectPlugin();
    const first = FakeSocket.last!;
    first.open();
    first.onmessage!({ data: JSON.stringify(init()) });
    await ready;
    // The window closes: the page says so and tries again.
    first.onclose!({ code: 4002 });
    expect(shown).toBe(goneMessage(4002));
    expect(sheet.open).toBe(false);
    retry!();
    const second = FakeSocket.last!;
    expect(second).not.toBe(first);
    // Turned away while the window is still closed: it keeps trying.
    retry = null;
    second.onclose!({ code: 1006 });
    expect(retry).not.toBeNull();
    retry!();
    const third = FakeSocket.last!;
    third.open();
    expect(shown).toBe('');
    expect(third.sent.map((s) => JSON.parse(s) as unknown)).toEqual([{ t: 'ready' }]);
    // The plugin's full picture again: the page starts over from it.
    third.onmessage!({ data: JSON.stringify(init()) });
    expect(reloads).toBe(1);
  });

  it('hears when the DAW window can show the interface, once the plugin has checked', async () => {
    const { connectPlugin, pluginEvents, pluginInfo } = await import('../src/audio/plugin');
    fake.__DONKEY_PLUGIN__ = { version: 'test', ws: true, embed: { ok: false, on: false } } as never;
    let told = 0;
    pluginEvents.onEmbed = () => told++;
    void connectPlugin();
    const ws = FakeSocket.last!;
    ws.open();
    ws.onmessage!({ data: JSON.stringify(init()) });
    ws.onmessage!({ data: JSON.stringify({ t: 'embed', ok: true, on: false }) });
    expect(told).toBe(1);
    expect(pluginInfo()?.embed).toEqual({ ok: true, on: false, reopen: false });
    // The answer to a choice made here, even one that changes nothing shown so far.
    ws.onmessage!({ data: JSON.stringify({ t: 'embed', ok: true, on: true, reopen: true }) });
    expect(told).toBe(2);
    expect(pluginInfo()?.embed).toEqual({ ok: true, on: true, reopen: true });
    pluginEvents.onEmbed = null;
  });

  it('steps aside for a newer tab', async () => {
    const { connectPlugin, goneMessage, REPLACED } = await import('../src/audio/plugin');
    void connectPlugin();
    FakeSocket.last!.open();
    FakeSocket.last!.onclose!({ code: REPLACED });
    expect(shown).toBe(goneMessage(REPLACED));
    expect(retry).toBeNull();
  });
});

describe('saving files from the plugin', () => {
  it('asks the plugin to write the file (a webview has no downloads) and hears where it went', async () => {
    fake.setTimeout = () => 0;
    const { connectPlugin, pluginSave, pluginSaves } = await import('../src/audio/plugin');
    void connectPlugin();
    expect(pluginSaves()).toBe(true);
    const ok = pluginSave('Pad.donkey.json', '{"x":1}');
    const req = sent.find((m) => m.t === 'save')!;
    expect(req).toMatchObject({ name: 'Pad.donkey.json', text: '{"x":1}' });
    fake.__donkeyReceive!({ t: 'saved', id: req.id, path: '/home/me/Downloads/Pad.donkey.json' });
    await expect(ok).resolves.toBe('/home/me/Downloads/Pad.donkey.json');
    const bad = pluginSave('Pad.donkey.json', '{}');
    const req2 = sent.filter((m) => m.t === 'save')[1];
    fake.__donkeyReceive!({ t: 'saved', id: req2.id, error: 'Disk full' });
    await expect(bad).rejects.toThrow('Disk full');
  });

  it('turns away a file too big for the plugin without sending it', async () => {
    fake.setTimeout = () => 0;
    const { connectPlugin, pluginSave, PLUGIN_MAX_SAVE } = await import('../src/audio/plugin');
    void connectPlugin();
    const before = sent.filter((m) => m.t === 'save').length;
    // Under the limit in characters but over it in bytes.
    await expect(pluginSave('Big', 'é'.repeat(PLUGIN_MAX_SAVE / 2 + 1))).rejects.toThrow('too much');
    expect(sent.filter((m) => m.t === 'save').length).toBe(before);
  });

  it('leaves saving to the browser on Linux, where the page is in a real browser tab', async () => {
    fake.__DONKEY_PLUGIN__ = { version: 'test', ws: true } as never;
    delete fake.ipc;
    const { pluginSaves } = await import('../src/audio/plugin');
    expect(pluginSaves('?k=abc')).toBe(false);
    // The Linux window helper's page has no downloads either: the plugin saves the file.
    expect(pluginSaves('?k=abc&in=window')).toBe(true);
  });
});

describe('plugin window choice (Linux)', () => {
  it('is offered only where the window helper works, and sends the choice', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        const el = { tag, value: '', children: [] as unknown[], listeners: {} as Record<string, () => void>, setAttribute() {}, append(...c: unknown[]) { el.children.push(...c); }, addEventListener(k: string, f: () => void) { el.listeners[k] = f; } };
        return el;
      },
      createTextNode: (t: string) => t,
    });
    const { pluginWindowPanel } = await import('../src/ui/plugin-window');
    expect(pluginWindowPanel(null)).toBeNull();
    expect(pluginWindowPanel({ version: 't', ws: true, embed: { ok: false, on: false } })).toBeNull();
    const panel = pluginWindowPanel({ version: 't', ws: true, embed: { ok: true, on: true } }) as unknown as { children: { tag: string; value: string; listeners: Record<string, () => void> }[] };
    const sel = panel.children.find((c) => c.tag === 'select')!;
    expect(sel.value).toBe('window');
    sel.value = 'browser';
    sel.listeners.change();
    expect(sent).toContainEqual({ t: 'embed', on: false });
    // The DAW kept its window's size: the section says what to do.
    const waiting = pluginWindowPanel({ version: 't', ws: true, embed: { ok: true, on: true, reopen: true } }) as unknown as { children: { tag: string; children: unknown[] }[] };
    expect(String(waiting.children.find((c) => c.tag === 'p')!.children[0])).toContain('open it again');
  });
});
