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
    const { connectPlugin, pluginEvents, restoreSettings, savedUi } = await import('../src/audio/plugin');
    const { loadMidiSettings } = await import('../src/ui/midi');
    const { loadGuardSetting } = await import('../src/ui/performance');
    const ready = connectPlugin();
    expect(sent).toEqual([{ t: 'ready' }]);
    fake.__donkeyReceive!(init({ ui: JSON.stringify({ name: 'Mine' }) }));
    const got = await ready;
    expect(got.sampleRate).toBe(44100);
    expect(savedUi<{ name: string }>(got)?.name).toBe('Mine');
    expect(savedUi(init({ ui: '{broken' }) as never)).toBeNull();

    restoreSettings(got);
    expect(loadMidiSettings()).toEqual({ mpe: 'on', auxCc: 2 });
    expect(loadGuardSetting()).toBe(false);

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
  });

  it('keeps MIDI and tuning settings with the project', async () => {
    const { PluginEngine } = await import('../src/audio/plugin');
    const { storage } = await import('../src/ui/storage');
    const { TUNING_KEY } = await import('../src/ui/tuning');
    const e = new PluginEngine(48000, defaultValues(), defaultValues(), () => []);
    e.midiSettings({ mpe: 'off', auxCc: 16 });
    storage.set(TUNING_KEY, { scale: { name: 'x' }, root: 2 });
    e.tuning(new Float32Array(128));
    e.tuning(null);
    expect(sent[0]).toEqual({ t: 'midi', mpe: 'off', aux: 16 });
    expect(sent[1]).toMatchObject({ t: 'tuning', setting: '{"scale":{"name":"x"},"root":2}' });
    expect((sent[1].pitches as number[]).length).toBe(128);
    expect(sent[2]).toMatchObject({ t: 'tuning', pitches: null });
  });
});
