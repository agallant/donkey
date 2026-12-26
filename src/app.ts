// Wires the store, audio engine and UI together.

import { Compute, Engine, type SoundEngine } from './audio/engine';
import { PluginEngine, type PluginInit, pluginEvents, pluginTables, projectSettings, projectUi, savedUi, sendControls } from './audio/plugin';
import { CLASSIC_INDEX, PERFORMANCE_PARAMS, morphPosition, pi } from './dsp/params';
import { Library } from './presets/library';
import { CATEGORIES, type Patch } from './presets/patch';
import { FACTORY, INIT } from './presets/factory';
import { PresetBrowser } from './ui/browser';
import { ShareSheet, shareBase } from './ui/share';
import { soundInHash, unpackSound } from './presets/share';
import { PatternDialog } from './ui/patterns';
import { MidiExportSheet } from './ui/midiexport';
import { RandomizerDialog } from './ui/randomizer';
import { Tour } from './ui/tour';
import { knob } from './ui/controls';
import { Scope, getScopeMode, scopeModeButtons, setResponseSampleRate, setScopeMode } from './ui/displays';
import { h } from './ui/dom';
import { loadGuardSetting, performancePanel } from './ui/performance';
import { downloadPanel } from './ui/download';
import { pluginWindowSlot } from './ui/plugin-window';
import { type TuningSetting, loadTuningSetting, tuningPanel, tuningPitches } from './ui/tuning';
import { learnBar, learnPanel } from './ui/learnbar';
import { MidiLearn } from './ui/midilearn';
import { SoundTableSheet } from './ui/soundtable';
import { TakeSheet, formatSeconds, takeFileName } from './ui/take';
import type { Recorder } from './audio/recorder';
import { type InputSink, type MidiStatus, computerKeyboard, connectMidi } from './ui/input';
import { Keyboard, wheel, xyPad } from './ui/keyboard';
import { ScaleSheet, keysSummary } from './ui/scalekeys';
import { ClockLink, clockPanel, loadClockMode } from './ui/clock';
import { ExpressionMirror, type MidiSettings, loadMidiSettings, midiSettingsPanel } from './ui/midi';
import { storage } from './ui/storage';
import { ModMap, modMap, setModMap } from './ui/modmap';
import { Store } from './ui/store';
import { filterView, fxView, matrixView, modView, oscView, playView } from './ui/views';

/** The on-screen controls as they start out. */
const PERF: Readonly<{ bend: number; wheel: number; pressure: number; aux: number; xy: readonly number[]; sustain: boolean }> = { bend: 0, wheel: 0, pressure: 0, aux: 0, xy: [0.5, 0.5, 0.5, 0.5], sustain: false };

interface UiPrefs {
  tab?: string;
  /** What the scopes show. */
  scope?: 'wave' | 'spectrum';
  octave?: number;
  keysHidden?: boolean;
  /** The first-run tour has been shown (finished or skipped). */
  toured?: boolean;
}
/** Which engine plays (on the About sheet's build line), once the audio has started. */
const engineEl = h('span', {});
const PREFS_KEY = 'donkey.v1.ui';

/** Starts the app in `root`; `pluginInit` is the plugin's state when it runs inside the plugin. */
export function startApp(root: HTMLElement, pluginInit: PluginInit | null = null): void {
  const prefs: UiPrefs = storage.get<UiPrefs>(PREFS_KEY) ?? {};
  const savePrefs = () => storage.set(PREFS_KEY, prefs);
  // Read before the shared-sound handler below takes the sound out of the address.
  const openedFromLink = !pluginInit && soundInHash(location.hash) !== null;
  const pickScope = (m: 'wave' | 'spectrum') => {
    setScopeMode(m);
    prefs.scope = m;
    savePrefs();
  };
  const store = new Store();
  setModMap(new ModMap(store));
  const compute = new Compute();
  const library = new Library();
  const scope = new Scope();
  const bigScope = new Scope();
  if (prefs.scope === 'spectrum') setScopeMode('spectrum');

  // ---- Audio engine, started on the first gesture --------------------------------------------
  // Inside the native plugin, the plugin makes the sound and the host owns the parameters.
  const plugin = pluginInit !== null;
  let pluginEngine: PluginEngine | null = null;
  root.classList.toggle('in-plugin', plugin);
  let engine: SoundEngine | null = null;
  // The settings a browser keeps on the device; inside the plugin, the project's (held here, not
  // read back from storage, which may be blocked or hold another project's).
  const project = pluginInit ? projectSettings(pluginInit) : null;
  /** Overload protection on or off: kept here as well as in storage, so a change made while sound starts up (or with storage blocked) still holds. */
  let guardOn = project ? project.guard : loadGuardSetting();
  /** Microtuning (each key's pitch, or null for equal temperament), kept here for the same reason. */
  let tuningSetting: TuningSetting = project ? project.tuning : loadTuningSetting();
  let tuning = tuningPitches(tuningSetting);
  let starting: Promise<SoundEngine> | null = null;
  /** The context sound is starting in, so later gestures can keep asking it to run. */
  let startingCtx: AudioContext | null = null;
  const queue: ((e: SoundEngine) => void)[] = [];
  /** Called when sound fails to start, for anything waiting on it to put itself back. */
  const onStartFail: (() => void)[] = [];
  /** Pedal state the engine last received (it starts released). */
  let sentSustain = false;
  const perf = { ...PERF, xy: PERF.xy.slice() };
  const statusEl = h('span', { class: 'status', role: 'status' }, plugin ? '' : 'Tap to start sound');
  const voicesEl = h('span', { class: 'voices', 'aria-label': 'Active voices' }, '0');
  const loadEl = h('span', { class: 'load', 'aria-label': 'Synth load' }, '');
  // Phones hide the scope: the same readings sit in the keyboard bar there.
  const loadMini = h('span', { class: 'load-mini', 'aria-label': 'Synth load' }, '');

  const expressionMirror = new ExpressionMirror();
  /** A start attempt failed: drop what was waiting so the next tap retries from scratch. */
  const startFailed = (err: unknown) => {
    starting = null;
    startingCtx = null;
    queue.length = 0;
    for (const fn of onStartFail) fn();
    statusEl.textContent = 'Sound could not start. Tap to retry.';
    console.warn('Audio failed to start', err);
  };
  /** Connects to the plugin and takes over the state it keeps with the project. */
  const startPlugin = (init: PluginInit): Promise<SoundEngine> => {
    const tables = pluginTables(init);
    const pe = new PluginEngine(init.sampleRate, store.values, init.values, () => store.userTables, tables);
    pluginEvents.onParams = (changes) => {
      for (const [i, v] of changes) {
        pe.hostChanged(i, v);
        store.setFromHost(i, v);
      }
    };
    pluginEvents.onStats = (s) => {
      pe.heard(s);
      pe.onStats?.(s);
    };
    // The project's sound: the host's values and the plugin's custom tables, with the name, tags
    // and macro names the interface kept alongside them (a new instance has none: Init).
    const morph = Array.isArray(init.morph) ? { name: savedUi<{ morphName?: string }>(init)?.morphName ?? 'Morph', values: Float32Array.from(init.morph) } : null;
    store.adopt(savedUi<Patch & { dirty?: boolean }>(init) ?? INIT, init.values, tables, morph);
    // Those go to the plugin with every change, so a project saved at any moment has them (the
    // values and tables it holds itself).
    let sentUi = init.ui;
    const commitUi = () => {
      const ui = projectUi(store);
      if (ui !== sentUi) pe.saveUi((sentUi = ui));
    };
    store.onChange(commitUi);
    commitUi();
    pluginEngine = pe;
    return Promise.resolve(pe);
  };
  const ensureEngine = () => {
    if (engine) {
      if (!engine.running) void engine.resume().catch(() => undefined);
      return;
    }
    if (starting) {
      if (startingCtx && startingCtx.state !== 'running') void startingCtx.resume().catch(() => undefined);
      return;
    }
    // Pedal state when this attempt began; later changes are queued and replay in order.
    const initialSustain = perf.sustain;
    if (pluginInit) {
      starting = startPlugin(pluginInit);
    } else {
      let ctx: AudioContext;
      try {
        ctx = Engine.context();
      } catch (err) {
        startFailed(err);
        return;
      }
      startingCtx = ctx;
      statusEl.textContent = 'Starting sound…';
      starting = Engine.start(ctx, compute, store.values, () => store.userTables);
    }
    starting.then(
      (e) => {
        startingCtx = null;
        engine = e;
        sendControls(e, perf, plugin ? PERF : null);
        // Channel expression from before sound started (or before a failed attempt), then the queue.
        expressionMirror.replay((kind, ch, v) => e.expression(kind, ch, v));
        // Start from the pedal as it was when this attempt began, replay notes and pedal changes
        // in the order they happened, then make sure the pedal ends up where the player left it.
        // (The plugin's pedal may be down on a MIDI controller: it only hears a press made here.)
        sentSustain = initialSustain;
        if (!plugin || initialSustain) e.sustain(initialSustain);
        // The plugin keeps these with the project; only changes made here are sent to it.
        if (!plugin) {
          e.guard(guardOn);
          if (tuning) e.tuning(tuning);
          if (store.morph) e.morph(store.morph.values);
        } else {
          // Anything the project's state differs in from what the plugin holds.
          pluginEngine?.sync();
        }
        for (const fn of queue.splice(0)) fn(e);
        if (sentSustain !== perf.sustain) e.sustain(perf.sustain);
        if (e.analyser) Scope.attachAll(e.analyser);
        setResponseSampleRate(e.sampleRate);
        if (!plugin && document.hidden) {
          // Hidden while starting up: don't keep playing in the background (the plugin plays on,
          // and its synth carries the host's notes too).
          e.panic();
          Scope.stopAll();
          void e.suspend();
        }
        e.onStats = (s) => {
          if (s.engine) engineEl.textContent = s.engine === 'rust' ? ' · Rust engine' : ' · TypeScript engine';
          // Under overload protection the count shows the limit too, in amber.
          voicesEl.textContent = s.cap > 0 ? `${s.voices} ≤ ${s.cap}` : String(s.voices);
          voicesEl.classList.toggle('limited', s.cap > 0);
          voicesEl.setAttribute('aria-label', s.cap > 0 ? `Active voices, limited to ${s.cap} by overload protection` : 'Active voices');
          loadEl.textContent = `${Math.min(999, Math.round(s.load * 100))}%`;
          loadMini.textContent = s.cap > 0 ? `${loadEl.textContent} ≤${s.cap}` : loadEl.textContent;
          loadMini.setAttribute('aria-label', s.cap > 0 ? `Synth load, voices limited to ${s.cap}` : 'Synth load');
          loadMini.classList.toggle('limited', s.cap > 0);
          meters.update(s.mods);
          // Knobs the matrix moves show where it has them, while a note plays.
          modMap()?.setLive(s.voices > 0 && s.slots ? s.slots : null);
        };
        const showState = () => {
          statusEl.textContent = e.running ? '' : 'Tap to resume sound';
          root.classList.toggle('audio-on', e.running);
        };
        e.onStateChange(showState);
        showState();
      },
      startFailed,
    );
  };
  const withEngine = (fn: (e: SoundEngine) => void) => {
    if (engine) fn(engine);
    else {
      queue.push(fn);
      ensureEngine();
    }
  };
  // Browsers only allow audio to start from a user gesture. On touch screens that's the release
  // (pointerup, touchend, click), not the press, so listen for both: the press starts loading the
  // synth straight away and the release lets it make sound.
  const unlock = () => ensureEngine();
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(type, unlock, { capture: true, passive: true });
  }

  store.onParam((i) => engine?.paramChanged(i));
  // The morph target goes with the sound: to the engine (and inside the plugin, into the project).
  store.onMorph(() => engine?.morph(store.morph?.values ?? null));
  store.onTables((o) => {
    engine?.userTableChanged(o);
    // A new table can change no parameter (Custom at Position 0 already), but the preset has changed.
    renderName();
  });
  store.onPatch(() => {
    engine?.patchChanged();
    renderName();
  });
  store.onParam(() => renderName());

  const sink: InputSink = {
    noteOn: (n, v, ch) => withEngine((e) => e.noteOn(n, v, ch)),
    // Before the engine is up, releases queue behind their note-ons so nothing sticks.
    noteOff: (n, ch) => (engine ? engine.noteOff(n, ch) : starting && queue.push((e) => e.noteOff(n, ch))),
    bend: (v) => {
      perf.bend = v;
      engine?.bend(v);
    },
    wheel: (v) => {
      perf.wheel = v;
      engine?.wheel(v);
    },
    pressure: (v) => {
      perf.pressure = v;
      engine?.pressure(v);
    },
    // Expression that arrives while the engine starts replays in order with the queued notes.
    expression: (kind, ch, v, note) => {
      if (note === undefined || note < 0) expressionMirror.set(kind, ch, v);
      if (engine) engine.expression(kind, ch, v, note);
      else if (starting) queue.push((e) => e.expression(kind, ch, v, note));
    },
    resetExpression: () => {
      expressionMirror.clear();
      if (engine) engine.resetExpression();
      else if (starting) queue.push((e) => e.resetExpression());
    },
    aux: (v) => {
      perf.aux = v;
      engine?.aux(v);
    },
    sustain: (on) => {
      perf.sustain = on;
      if (engine) {
        engine.sustain(on);
        sentSustain = on;
      } else if (starting) {
        queue.push((e) => {
          e.sustain(on);
          sentSustain = on;
        });
      }
      holdBtn.setAttribute('aria-pressed', String(on));
    },
  };

  // ---- Presets ------------------------------------------------------------------------------
  const loadPatch = (p: Patch) => store.load(p);
  const share = new ShareSheet(() => store.snapshot(), shareBase(plugin, location, import.meta.env.BASE_URL));
  // Only presets picked in the browser (or imported) count as "recent"; stepping with ‹ › doesn't.
  const browser: PresetBrowser = new PresetBrowser(
    store,
    library,
    (p) => {
      loadPatch(p);
      browser.favourites.touch(p.name);
    },
    () => randomizer.open(),
    () => void share.open(),
  );
  const randomizer = new RandomizerDialog(store);
  // A long press suppresses the click that follows it; if that click never arrives, don't let the flag outlive the dialog.
  randomizer.dialog.addEventListener('close', () => {
    diceHeld = false;
  });
  const patterns = new PatternDialog(store);
  const midiExport = new MidiExportSheet(store, compute, () => tuning);
  const nameEl = h('span', { class: 'preset-name-text' });
  const catEl = h('span', { class: 'preset-cat' });
  const renderName = () => {
    nameEl.textContent = store.name + (store.dirty ? ' *' : '');
    catEl.textContent = store.category === 'Init' ? 'Init · blank slate, plain saw' : store.category;
  };
  renderName();
  let diceHeld = false;
  let diceTimer = 0;
  const step = (d: number) => {
    const all = browser.all();
    const i = all.findIndex((p) => p.name === store.name);
    loadPatch(all[(i + d + all.length) % all.length]);
  };

  // ---- Header -------------------------------------------------------------------------------
  const undoBtn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Undo', title: 'Undo (Ctrl+Z)', onclick: () => store.undo() }, '↶');
  const redoBtn = h('button', { type: 'button', class: 'btn btn-icon redo', 'aria-label': 'Redo', title: 'Redo (Ctrl+Shift+Z)', onclick: () => store.redo() }, '↷');
  const syncHistory = () => {
    undoBtn.disabled = !store.canUndo;
    redoBtn.disabled = !store.canRedo;
  };
  store.onHistory(syncHistory);
  syncHistory();
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'))) return;
    // Leave the patch alone while a dialog (presets, help) is open.
    if (document.querySelector('dialog[open]')) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) store.undo();
    else if ((key === 'z' && e.shiftKey) || key === 'y') store.redo();
    else return;
    e.preventDefault();
  });
  const midiSettings = project ? project.midi : loadMidiSettings();
  // MIDI clock (web only): follow another device's tempo and beats, or send clock to it.
  const clockUi = clockPanel(loadClockMode(), (m) => clock.setMode(m));
  const clock = new ClockLink(loadClockMode(), (bpm, beat) => engine?.clock(bpm, beat), () => store.get('global.tempo'), clockUi.status);
  // MIDI learn: hardware controls tied to knobs (only offered once a MIDI device is connected).
  const midiLearn = new MidiLearn((id, v) => store.set(pi(id), v), () => midiSettings.auxCc);
  const aboutDialog = buildAbout(
    sink,
    (n, on) => keyboard.light(n, on),
    () => withEngine((e) => e.panic()),
    (on) => {
      guardOn = on;
      engine?.guard(on);
    },
    (pitches, setting) => {
      tuning = pitches;
      tuningSetting = setting;
      engine?.tuning(pitches, setting);
    },
    { guard: guardOn, tuning: tuningSetting },
    midiSettings,
    (s) => pluginEngine?.midiSettings(s),
    midiLearn,
    clock,
    clockUi.el,
  );
  aboutDialog.addEventListener('learn', () => {
    aboutDialog.close();
    midiLearn.setActive(true);
  });
  const header = h(
    'header',
    { class: 'top' },
    h(
      'div',
      { class: 'brand' },
      h('img', { class: 'logo', src: `${import.meta.env.BASE_URL}icons/icon.svg`, alt: '', width: 32, height: 32 }),
      h('span', { class: 'brand-name' }, 'Donkey'),
    ),
    h(
      'div',
      { class: 'preset-nav' },
      h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Previous preset', onclick: () => step(-1) }, '‹'),
      h(
        'button',
        { type: 'button', class: 'preset-name', onclick: () => browser.open() },
        h('span', { class: 'sr-only' }, 'Browse presets, current: '),
        nameEl,
        catEl,
      ),
      h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Next preset', onclick: () => step(1) }, '›'),
    ),
    undoBtn,
    redoBtn,
    h(
      'button',
      {
        type: 'button',
        class: 'btn btn-icon',
        'aria-label': 'Randomize sound',
        title: 'Randomize sound',
        onclick: () => {
          // A long press opens the settings instead (the click that follows it is ignored).
          if (diceHeld) diceHeld = false;
          else randomizer.run();
        },
        onpointerdown: () => {
          diceHeld = false;
          clearTimeout(diceTimer);
          diceTimer = window.setTimeout(() => {
            diceHeld = true;
            randomizer.open();
          }, 500);
        },
        onpointerup: () => clearTimeout(diceTimer),
        onpointerleave: () => clearTimeout(diceTimer),
        onpointercancel: () => clearTimeout(diceTimer),
        oncontextmenu: (e) => {
          e.preventDefault();
          randomizer.open();
        },
      },
      '🎲',
    ),
    // The readings sit beside the switch, not inside it, so they keep their own accessible names.
    h(
      'div',
      { class: 'scope-wrap' },
      h(
        'button',
        {
          type: 'button',
          class: 'scope-toggle',
          title: 'Waveform or spectrum',
          'aria-label': 'Output display: tap to switch between waveform and spectrum',
          onclick: () => pickScope(getScopeMode() === 'wave' ? 'spectrum' : 'wave'),
        },
        scope.el,
      ),
      voicesEl,
      loadEl,
    ),
    knob(store, 'master.volume', { label: 'Vol', small: true }),
    h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Menu and help', onclick: () => aboutDialog.showModal() }, '☰'),
  );

  // ---- Tabs ---------------------------------------------------------------------------------
  const mod = modView(store);
  const meters = mod.meters;
  const xy = h(
    'section',
    { class: 'panel', 'aria-label': 'XY pads' },
    h('header', { class: 'panel-head' }, h('h2', {}, 'XY pads')),
    h(
      'div',
      { class: 'xy-row' },
      xyPad(1, (x, y) => {
        perf.xy[0] = x;
        perf.xy[1] = y;
        engine?.xy(0, x);
        engine?.xy(1, y);
      }),
      xyPad(2, (x, y) => {
        perf.xy[2] = x;
        perf.xy[3] = y;
        engine?.xy(2, x);
        engine?.xy(3, y);
      }),
    ),
    h('p', { class: 'hint' }, 'Route X 1, Y 1, X 2 and Y 2 to anything in the Matrix tab.'),
  );
  const tabs: [string, string, () => HTMLElement][] = [
    ['osc', 'Osc', () => oscView(store, compute, (o, kind) => soundTables.open(o, kind))],
    ['filter', 'Filter', () => filterView(store)],
    ['mod', 'Mod', () => mod.el],
    ['matrix', 'Matrix', () => matrixView(store)],
    ['fx', 'FX', () => fxView(store, { canvas: bigScope.el, modes: scopeModeButtons(pickScope) })],
    [
      'play',
      'Play',
      () =>
        playView(
          store,
          xy,
          () => patterns.open(),
          () => midiExport.open(),
          // The presets a sound can morph into: yours, then the factory's by category.
          () => [{ group: 'Your presets', patches: library.all }, ...CATEGORIES.map((c) => ({ group: c, patches: FACTORY.filter((p) => p.category === c) }))],
          // Where the sound plays in its morph, Morph By's control included (before the engine starts, from the controls as they are here).
          () => engine?.morphAt() ?? morphPosition(store.values, perf),
        ),
    ],
  ];
  const tablist = h('nav', { class: 'tabs', role: 'tablist', 'aria-label': 'Sections' });
  const pages = h('main', { class: 'pages' });
  const tabButtons: HTMLButtonElement[] = [];
  const tabPanels: HTMLElement[] = [];
  const built = new Set<number>();
  const select = (i: number, focus = false) => {
    tabButtons.forEach((b, j) => {
      b.setAttribute('aria-selected', String(i === j));
      b.tabIndex = i === j ? 0 : -1;
      tabPanels[j].hidden = i !== j;
    });
    if (!built.has(i)) {
      built.add(i);
      tabPanels[i].append(tabs[i][2]());
    }
    if (focus) tabButtons[i].focus();
    pages.scrollTop = 0;
    prefs.tab = tabs[i][0];
    savePrefs();
  };
  tabs.forEach(([key, label], i) => {
    const b = h('button', { type: 'button', role: 'tab', id: `tab-${key}`, 'aria-controls': `page-${key}` }, label);
    b.addEventListener('click', () => select(i));
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (d) {
        e.preventDefault();
        e.stopPropagation();
        select((i + d + tabs.length) % tabs.length, true);
      }
    });
    tabButtons.push(b);
    tablist.append(b);
    const page = h('div', { role: 'tabpanel', id: `page-${key}`, 'aria-labelledby': `tab-${key}`, class: 'page' });
    tabPanels.push(page);
    pages.append(page);
  });

  // ---- Keyboard -----------------------------------------------------------------------------
  const keyboard = new Keyboard(sink, prefs.octave ?? 3);
  const octLabel = h('span', { class: 'oct-label', 'aria-live': 'polite' });
  const setOctave = (o: number) => {
    keyboard.setOctave(o);
    prefs.octave = keyboard.octave;
    octLabel.textContent = `C${keyboard.octave}`;
    savePrefs();
  };
  octLabel.textContent = `C${keyboard.octave}`;
  // Scale and chord keys: the button names what's on, and the keys shade what's off the scale.
  const scaleSheet = new ScaleSheet(store);
  const scaleFull = h('span', { class: 'scale-full' });
  const scaleBtn = h('button', { type: 'button', class: 'btn scale-btn', 'aria-haspopup': 'dialog', onclick: () => scaleSheet.open() }, scaleFull, h('span', { class: 'scale-short', 'aria-hidden': 'true' }, 'Key'));
  const showKeys = () => {
    const v = store.values;
    const summary = keysSummary(v);
    scaleFull.textContent = summary;
    scaleBtn.setAttribute('aria-label', summary === 'Scale' ? 'Key, scale and chords: off' : `Key, scale and chords: ${summary}`);
    scaleBtn.classList.toggle('is-on', v[pi('key.scale')] > 0 || v[pi('key.chord')] > 0);
    keyboard.setScale(v[pi('key.root')], v[pi('key.scale')]);
  };
  for (const id of PERFORMANCE_PARAMS) store.watch(pi(id), showKeys);
  const holdBtn = h('button', { type: 'button', class: 'toggle', 'aria-pressed': 'false' }, 'Hold');
  holdBtn.addEventListener('click', () => sink.sustain(!perf.sustain));
  const hideBtn = h('button', { type: 'button', class: 'btn', 'aria-expanded': 'true' }, 'Hide');
  // Recording: what plays (after the effects and limiter) becomes a WAV take.
  const takes = new TakeSheet();
  const soundTables = new SoundTableSheet(store, compute, withEngine);
  const recBtn = h('button', { type: 'button', class: 'btn btn-icon rec', 'aria-label': 'Record', 'aria-pressed': 'false' }, '●') as HTMLButtonElement;
  // idle → starting (sound starting up) → recording → saving (the take is being encoded) → idle.
  let recState: 'idle' | 'starting' | 'recording' | 'saving' = 'idle';
  let recorder: Recorder | null = null;
  let recTimer = 0;
  const showRec = () => {
    const busy = recState === 'starting' || recState === 'recording';
    recBtn.classList.toggle('on', busy);
    recBtn.setAttribute('aria-pressed', String(busy));
    recBtn.setAttribute('aria-label', recState === 'saving' ? 'Saving the take' : busy ? 'Stop recording' : 'Record');
    recBtn.disabled = recState === 'saving';
    if (recState === 'idle') recBtn.textContent = '●';
    else if (recState === 'saving') recBtn.textContent = '…';
    else if (recState === 'starting') recBtn.textContent = '0:00';
  };
  onStartFail.push(() => soundTables.startFailed());
  // Sound failed to start: the take it was waiting for never began, so the next tap records.
  onStartFail.push(() => {
    if (recState !== 'starting') return;
    recState = 'idle';
    showRec();
  });
  const stopRecording = async () => {
    const r = recorder;
    if (!r || recState !== 'recording') return;
    recorder = null;
    recState = 'saving';
    clearInterval(recTimer);
    showRec();
    try {
      const take = await r.stop((left, right, sr) => compute.wav(left, right, sr));
      takes.show(take, takeFileName(store.name, new Date()));
    } catch {
      takes.fail();
    } finally {
      recState = 'idle';
      showRec();
    }
  };
  recBtn.addEventListener('click', () => {
    if (recState === 'recording') {
      void stopRecording();
      return;
    }
    if (recState === 'starting') {
      // Tapped again while sound was still starting: never mind.
      recState = 'idle';
      showRec();
      return;
    }
    if (recState !== 'idle') return;
    recState = 'starting';
    showRec();
    withEngine((e) => {
      if (recState !== 'starting') return;
      const started = e.record();
      if (!started) {
        recState = 'idle';
        showRec();
        return;
      }
      recorder = started;
      recState = 'recording';
      // Only this take's own limit stops it.
      started.onLimit = () => {
        if (recorder === started) void stopRecording();
      };
      showRec();
      // While recording, the button shows the take's length; tapping it stops.
      recTimer = window.setInterval(() => {
        if (recorder === started) recBtn.textContent = formatSeconds(started.seconds);
      }, 250);
    });
  });
  const perform = h(
    'section',
    { class: 'perform', 'aria-label': 'Keyboard' },
    h(
      'div',
      { class: 'perform-bar' },
      h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Octave down', onclick: () => setOctave(keyboard.octave - 1) }, '−'),
      octLabel,
      h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': 'Octave up', onclick: () => setOctave(keyboard.octave + 1) }, '+'),
      holdBtn,
      scaleBtn,
      h('button', { type: 'button', class: 'btn', onclick: () => withEngine((e) => e.panic()) }, 'Panic'),
      recBtn,
      h('span', { class: 'spacer' }),
      loadMini,
      hideBtn,
    ),
    h(
      'div',
      { class: 'perform-main' },
      wheel('Pitch bend', { bipolar: true, onChange: sink.bend }),
      wheel('Mod wheel', { bipolar: false, onChange: sink.wheel }),
      h('div', { class: 'keys-wrap' }, keyboard.el, statusEl),
    ),
  );
  const setKeysHidden = (hidden: boolean) => {
    root.classList.toggle('keys-hidden', hidden);
    hideBtn.textContent = hidden ? 'Keys' : 'Hide';
    hideBtn.setAttribute('aria-label', hidden ? 'Show keyboard' : 'Hide keyboard');
    hideBtn.setAttribute('aria-expanded', String(!hidden));
    prefs.keysHidden = hidden;
    savePrefs();
  };
  hideBtn.addEventListener('click', () => setKeysHidden(!root.classList.contains('keys-hidden')));
  setKeysHidden(Boolean(prefs.keysHidden));

  const releaseKeys = computerKeyboard(sink, () => keyboard.octave, setOctave, (n, on) => keyboard.light(n, on));

  root.replaceChildren(header, tablist, pages, perform, browser.dialog, randomizer.dialog, patterns.dialog, aboutDialog, takes.dialog, soundTables.dialog, share.dialog, midiExport.dialog, scaleSheet.dialog, learnBar(midiLearn, root));

  // ---- A shared sound: a link with #sound=… opens it -----------------------------------------
  // Not inside the plugin, whose page has no address of its own to follow a link to.
  if (!plugin) {
    let sharedToast: HTMLElement | null = null;
    // The sound a toast's Save refers to: once another sound takes its place (a preset, Undo), the
    // toast goes, so Save can't keep something it didn't name.
    let sharedName: string | null = null;
    store.onHistory(() => {
      if (sharedName !== null && store.name !== sharedName) {
        sharedName = null;
        sharedToast?.remove();
      }
    });
    // Each link opened counts up: a slower one finishing late mustn't load over (or report over) a newer one.
    let request = 0;
    const tell = (text: string, opened: boolean) => {
      sharedToast?.remove();
      const t: HTMLElement = h(
        'div',
        { class: 'toast shared-toast', role: 'status' },
        h('span', {}, text),
        opened && h('button', { type: 'button', class: 'btn btn-primary', onclick: () => { t.remove(); browser.open(); } }, 'Save…'),
        h('button', { type: 'button', class: 'btn', 'aria-label': 'Dismiss', onclick: () => t.remove() }, '✕'),
      );
      sharedToast = t;
      document.body.append(t);
    };
    const openShared = async () => {
      const packed = soundInHash(location.hash);
      if (!packed) return;
      const mine = ++request;
      // The link has done its job: take it out of the address, so a reload (or adding the app to
      // the home screen from here) doesn't load the sound over later edits.
      history.replaceState(history.state, '', location.pathname + location.search);
      try {
        const p = await unpackSound(packed);
        if (mine !== request) return;
        sharedName = null;
        store.load(p);
        sharedName = store.name;
        tell(`Opened the shared sound “${p.name}”. Undo (↶) brings yours back.`, true);
      } catch (err) {
        if (mine !== request) return;
        sharedName = null;
        tell(err instanceof Error ? err.message : 'Could not open that sound.', false);
      }
    };
    void openShared();
    window.addEventListener('hashchange', () => void openShared());
  }
  const start = Math.max(0, tabs.findIndex(([k]) => k === prefs.tab));
  select(start);

  // A quick look around on the first visit; the menu starts it again.
  const tour = new Tour(root, () => {
    prefs.toured = true;
    savePrefs();
  });
  root.append(tour.el);
  aboutDialog.addEventListener('tour', () => {
    aboutDialog.close();
    tour.start();
  });
  // Someone arriving through a shared link came to hear that sound: the tour waits for their next visit.
  if (!prefs.toured && !openedFromLink) tour.start();

  // Stop sound and save battery when the app is hidden; resume on return. (The plugin keeps
  // playing what the host sends with its window closed.)
  document.addEventListener('visibilitychange', () => {
    if (plugin) return;
    if (document.hidden) {
      keyboard.releaseAll();
      releaseKeys();
      Scope.stopAll();
      modMap()?.setLive(null);
      if (engine) {
        engine.panic();
        void engine.suspend();
      }
    } else if (engine) {
      Scope.startAll();
      void engine.resume().catch(() => undefined);
    }
  });

  // Inside the plugin there is no gesture to wait for: connect right away.
  if (plugin) ensureEngine();

  // Make sure the first preset's tables are on their way before the first note.
  for (let o = 1; o <= 4; o++) compute.peekTable(store.get(`osc${o}.table`));
  // Basic and FM oscillators (the Init patch among them) read the shared classic table.
  compute.peekTable(CLASSIC_INDEX);
}

function buildAbout(
  sink: InputSink,
  light: (n: number, on: boolean) => void,
  panic: () => void,
  setGuard: (on: boolean) => void,
  setTuning: (pitches: Float32Array | null, setting: TuningSetting) => void,
  initial: { guard: boolean; tuning: TuningSetting },
  midiSettings: MidiSettings,
  onMidiSettings: (s: MidiSettings) => void,
  learn: MidiLearn,
  clock: ClockLink,
  clockEl: HTMLElement,
): HTMLDialogElement {
  const learnSection = learnPanel(learn, () => dialog.dispatchEvent(new Event('learn')));
  learnSection.hidden = true;
  const midiStatus = h('p', { class: 'hint', role: 'status' }, 'Connect a USB or Bluetooth MIDI keyboard, then press Connect.');
  const showMidi = (s: MidiStatus) => {
    if (s.state === 'unsupported') midiStatus.textContent = 'This browser has no Web MIDI (iPhone and iPad Safari don’t). Use the on-screen keys.';
    else if (s.state === 'denied') midiStatus.textContent = `MIDI access was refused: ${s.error}`;
    else midiStatus.textContent = s.inputs.length ? `Listening to: ${s.inputs.join(', ')}` : 'MIDI is on, but no devices are connected yet.';
    learnSection.hidden = s.state !== 'ready';
  };
  const dialog: HTMLDialogElement = h(
    'dialog',
    { class: 'sheet', 'aria-labelledby': 'about-title' },
    h('div', { class: 'sheet-head' }, h('h2', { id: 'about-title' }, 'Donkey'), h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, 'Done')),
    h(
      'div',
      { class: 'sheet-body prose' },
      h('p', {}, 'A polyphonic wavetable synthesizer: four morphing oscillators with unison and warp, two multimode filters, four envelopes, four LFOs, a 16-slot modulation matrix, XY pads, an arpeggiator and an effects rack.'),
      h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn', onclick: () => dialog.dispatchEvent(new Event('tour')) }, 'Take the tour')),
      h('h3', { class: 'sheet-sub' }, 'MIDI'),
      h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn-primary web-only', onclick: () =>
              void connectMidi(
                sink,
                light,
                showMidi,
                () => midiSettings,
                (cc, v) => learn.handle(cc, v),
                (d, at) => clock.system(d, at),
                (access) => clock.setAccess(access),
              ),
          },
          'Connect MIDI',
        ), h('button', { type: 'button', class: 'btn', onclick: panic }, 'All notes off')),
      midiStatus,
      midiSettingsPanel(midiSettings, onMidiSettings),
      clockEl,
      learnSection,
      h('h3', { class: 'sheet-sub' }, 'Playing'),
      h(
        'ul',
        {},
        h('li', {}, 'Keys: strike lower on a key to play louder; slide up after striking to add pressure; slide sideways to glide between keys.'),
        h('li', {}, 'Computer keyboard: A S D F G H J K L are white keys, W E T Y U O P black keys; Z and X change octave.'),
        h('li', {}, 'Knobs: drag up or down. Move your finger sideways while dragging (or hold Shift) for fine control. Double-tap to reset.'),
        h('li', {}, 'Hold sustains notes like a pedal. Panic stops everything.'),
        h('li', {}, 'Undo and redo any edit or preset change with ↶ ↷ (Ctrl/⌘+Z and Ctrl/⌘+Shift+Z).'),
      ),
      h('h3', { class: 'sheet-sub' }, 'Tuning'),
      tuningPanel(setTuning, initial.tuning),
      h('h3', { class: 'sheet-sub' }, 'Performance'),
      performancePanel(setGuard, initial.guard),
      pluginWindowSlot(),
      downloadPanel(),
      h('h3', { class: 'sheet-sub web-only' }, 'Install & offline'),
      h('p', { class: 'web-only' }, 'Add Donkey to your home screen (Share → Add to Home Screen on iPhone and iPad; Install app in Chrome). It then works offline. Your presets live on this device: use Export in the preset browser to back them up.'),
      h('p', { class: 'web-only' }, 'On iPhone, sound plays even with the silent switch on in recent iOS versions; if you hear nothing, check the volume and the switch.'),
      h('p', { class: 'build' }, `Build ${__BUILD_LABEL__} · ${__BUILD_SHA__}`, engineEl),
    ),
  );
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  return dialog;
}
