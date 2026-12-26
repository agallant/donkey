// The tab pages: oscillators, filters, modulators, matrix, effects and play settings.

import { LfoShape } from '../dsp/lfo';
import { drawnEditor } from './drawn';
import { morphPanel } from './morph';
import type { Patch } from '../presets/patch';
import { isSample } from '../dsp/grains';
import type { SoundKind } from './soundtable';
import type { Compute } from '../audio/engine';
import {
  DESTS,
  ENV_COUNT,
  FM_RATIOS,
  FILTER_COUNT,
  LFO_COUNT,
  MOD_SLOTS,
  OSC_COUNT,
  OSC_TYPE,
  PITCH_MOD_RANGE,
  SHAPE,
  TABLE_HOME,
  pi,
} from '../dsp/params';
import { knob, panel, row, segmented, select, toggle } from './controls';
import { envView, responseView, waveView } from './displays';
import { h } from './dom';
import { harmonicBars } from './additive';
import { partsPanel } from './parts';
import { chainPanel } from './patterns';
import { stepsEditor } from './steps';
import { keysRow } from './scalekeys';
import type { Store } from './store';

/** One-tap FM starting points (ratio, index and feedback together). */
const FM_FLAVOURS = [
  { name: 'Pure', ratio: 1, index: 0, feedback: 0 },
  { name: 'E-Piano', ratio: 1, index: 0.35, feedback: 0 },
  { name: 'Bell', ratio: 3.5, index: 0.5, feedback: 0 },
  { name: 'Bass', ratio: 2, index: 0.4, feedback: 0.3 },
  { name: 'Metal', ratio: 1.41, index: 0.7, feedback: 0.2 },
] as const;

/** Tap this in time and the tempo follows (average of the last few taps; a pause starts over). */
function tapTempo(store: Store): HTMLElement {
  const taps: number[] = [];
  const btn = h('button', { type: 'button', class: 'btn' }, 'Tap');
  btn.setAttribute('aria-label', 'Tap tempo');
  const tap = () => {
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2000) taps.length = 0;
    taps.push(now);
    if (taps.length > 6) taps.shift();
    if (taps.length >= 2) {
      const bpm = 60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1));
      store.set(pi('global.tempo'), Math.max(40, Math.min(240, Math.round(bpm))));
    }
  };
  // Pointer and keyboard presses tap at once (low latency). The click such a press causes is
  // skipped (however long the press was held); a click on its own (assistive technology) counts.
  let pressed = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const begin = () => {
    clearTimeout(settleTimer); // a release from an earlier press must not clear this one
    pressed = true;
    tap();
  };
  const settle = () => {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => (pressed = false), 50); // after the click that follows
  };
  btn.addEventListener('pointerdown', (e) => {
    // Capture the pointer so its release always reaches the button, even if it ends outside it.
    try {
      btn.setPointerCapture(e.pointerId);
    } catch {
      /* not every pointer can be captured */
    }
    begin();
  });
  btn.addEventListener('pointerup', settle);
  btn.addEventListener('pointercancel', settle);
  btn.addEventListener('lostpointercapture', settle);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!e.repeat) begin();
    }
  });
  btn.addEventListener('keyup', settle);
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (!pressed) tap();
  });
  return btn;
}

/**
 * `fromSound` opens the sheet that gives an oscillator (0-based) a sound of its own: a wavetable
 * made from it, or the recording itself for the Sample type.
 */
export function oscView(store: Store, compute: Compute, fromSound?: (osc: number, kind: SoundKind) => void): HTMLElement {
  const wrap = h('div', { class: 'panels' });
  for (let o = 1; o <= OSC_COUNT; o++) {
    const k = `osc${o}`;
    const g = `Osc ${o}`;
    const tableSelect = select(store, `${k}.table`, { group: g });
    // Picking a table starts it at its own home position (a saw for Analog, "E" for Formant…),
    // not wherever the previous table's Position happened to be.
    tableSelect.querySelector('select')?.addEventListener('change', (e) => {
      store.set(pi(`${k}.pos`), TABLE_HOME[Number((e.target as HTMLSelectElement).value)] ?? 0.5);
    });
    const soundBtn = h('button', { type: 'button', class: 'btn', onclick: () => fromSound?.(o - 1, 'table') }, 'From a sound…');
    const sampleBtn = h('button', { type: 'button', class: 'btn', onclick: () => fromSound?.(o - 1, 'sample') }, 'Sound…');
    const grainKnobs = (['grain', 'density', 'spray', 'scan'] as const).map((n) => knob(store, `${k}.${n}`, { group: g }));
    const shapeSeg = segmented(store, `${k}.shape`, { group: g });
    const posKnob = knob(store, `${k}.pos`, { group: g });
    const pwKnob = knob(store, `${k}.pw`, { group: g });
    const warpSelect = select(store, `${k}.warpMode`, { group: g });
    const warpKnob = knob(store, `${k}.warp`, { group: g });
    const ratioSelect = select(store, `${k}.fmRatio`, { group: g });
    const indexKnob = knob(store, `${k}.fmIndex`, { group: g });
    const feedbackKnob = knob(store, `${k}.fmFeedback`, { group: g });
    // Starting points for FM: each sets ratio, index and feedback together (one undo step).
    const flavours = h(
      'div',
      { class: 'chips', role: 'group', 'aria-label': `${g} FM starting points` },
      ...FM_FLAVOURS.map((f) =>
        h(
          'button',
          {
            type: 'button',
            class: 'btn chip',
            onclick: () => {
              store.beginDrag();
              store.set(pi(`${k}.fmRatio`), FM_RATIOS.indexOf(f.ratio as (typeof FM_RATIOS)[number]));
              store.set(pi(`${k}.fmIndex`), f.index);
              store.set(pi(`${k}.fmFeedback`), f.feedback);
              store.endDrag();
            },
          },
          f.name,
        ),
      ),
    );
    // Only show what the chosen type uses: shape (+ width for a square), wavetable + position, or FM.
    const bars = harmonicBars(store, k, g);
    const morphKnob = knob(store, `${k}.pos`, { group: g, label: 'A ↔ B' });
    const tiltKnob = knob(store, `${k}.addTilt`, { group: g });
    const oddKnob = knob(store, `${k}.addOdd`, { group: g });
    const unisonRow = row(
      knob(store, `${k}.unison`, { group: g }),
      knob(store, `${k}.detune`, { group: g }),
      knob(store, `${k}.spread`, { group: g }),
    );
    const showFor = () => {
      const type = store.values[pi(`${k}.type`)];
      const basic = type === OSC_TYPE.basic;
      const fm = type === OSC_TYPE.fm;
      const additive = type === OSC_TYPE.additive;
      bars.hidden = !additive;
      morphKnob.hidden = !additive;
      tiltKnob.hidden = !additive;
      oddKnob.hidden = !additive;
      const sample = type === OSC_TYPE.sample;
      tableSelect.hidden = type !== OSC_TYPE.table;
      soundBtn.hidden = type !== OSC_TYPE.table || !fromSound;
      sampleBtn.hidden = !sample || !fromSound;
      posKnob.hidden = type !== OSC_TYPE.table && !sample;
      for (const kn of grainKnobs) kn.hidden = !sample;
      // Grains already make a cloud, and warping has no single cycle to bend.
      unisonRow.hidden = sample;
      shapeSeg.hidden = !basic;
      pwKnob.hidden = !(basic && store.values[pi(`${k}.shape`)] === SHAPE.square);
      warpSelect.hidden = fm || sample;
      warpKnob.hidden = fm || sample;
      ratioSelect.hidden = !fm;
      indexKnob.hidden = !fm;
      feedbackKnob.hidden = !fm;
      flavours.hidden = !fm;
    };
    store.watch(pi(`${k}.type`), showFor);
    store.watch(pi(`${k}.shape`), showFor);
    const body = h(
      'div',
      { class: 'panel-body' },
      row(
        segmented(store, `${k}.type`, {
          group: g,
          // A new type starts at a sensible Position: spectrum A for additive, the table's own home otherwise.
          onPick: (i) => {
            if (i === OSC_TYPE.additive) store.set(pi(`${k}.pos`), 0);
            else if (i === OSC_TYPE.table) store.set(pi(`${k}.pos`), TABLE_HOME[store.values[pi(`${k}.table`)]] ?? 0.5);
            else if (i === OSC_TYPE.sample) {
              // Grains play from the start of the sound, unwarped (Sample has no warp controls).
              store.set(pi(`${k}.pos`), 0);
              store.set(pi(`${k}.warpMode`), 0);
              // Nothing to play yet: offer to load or record a sound straight away.
              if (!isSample(store.userTables[o - 1])) fromSound?.(o - 1, 'sample');
            }
          },
        }),
      ),
      row(shapeSeg),
      row(flavours),
      bars,
      row(tableSelect, soundBtn, sampleBtn, warpSelect, ratioSelect),
      waveView(store, compute, o),
      row(
        posKnob,
        ...grainKnobs,
        morphKnob,
        tiltKnob,
        oddKnob,
        pwKnob,
        indexKnob,
        feedbackKnob,
        warpKnob,
        knob(store, `${k}.level`, { group: g }),
        knob(store, `${k}.pan`, { group: g }),
      ),
      row(
        knob(store, `${k}.octave`, { group: g }),
        knob(store, `${k}.semi`, { group: g }),
        knob(store, `${k}.fine`, { group: g }),
      ),
      unisonRow,
      row(select(store, `${k}.retrig`, { group: g }), select(store, `${k}.route`, { group: g })),
    );
    const p = panel(g, { headerExtra: [toggle(store, `${k}.on`, { group: g })] }, body);
    store.watch(pi(`${k}.on`), (v) => p.classList.toggle('is-off', v < 0.5));
    wrap.append(p);
  }
  wrap.append(
    panel(
      'Noise',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(knob(store, 'noise.level', { label: 'Level', group: 'Noise' }), knob(store, 'noise.color', { group: 'Noise' })),
        row(select(store, 'noise.route', { group: 'Noise' })),
      ),
    ),
  );
  wrap.append(partsPanel(store));
  return wrap;
}

export function filterView(store: Store): HTMLElement {
  const wrap = h('div', { class: 'panels' });
  wrap.append(
    panel(
      'Routing',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(select(store, 'filter.routing', { label: 'Filter routing' })),
        responseView(store),
        h(
          'p',
          { class: 'hint' },
          h('span', { class: 'legend legend-f1' }, 'Filter 1'),
          ' ',
          h('span', { class: 'legend legend-f2' }, 'Filter 2'),
          ' ',
          h('span', { class: 'legend legend-sum' }, 'Combined'),
          ' (before modulation). Serial: Filter 1 feeds Filter 2. Parallel: both run side by side. Each oscillator picks its filter with Route.',
        ),
      ),
    ),
  );
  for (let f = 1; f <= FILTER_COUNT; f++) {
    const k = `f${f}`;
    const g = `Filter ${f}`;
    wrap.append(
      panel(
        g,
        {},
        h(
          'div',
          { class: 'panel-body' },
          row(select(store, `${k}.type`, { group: g })),
          row(
            knob(store, `${k}.cutoff`, { group: g }),
            knob(store, `${k}.res`, { group: g }),
            knob(store, `${k}.drive`, { group: g }),
          ),
          row(knob(store, `${k}.key`, { group: g }), knob(store, `${k}.env`, { group: g })),
        ),
      ),
    );
  }
  wrap.append(
    panel(
      'Amp',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(knob(store, 'amp.level', { group: 'Amp' }), knob(store, 'amp.pan', { group: 'Amp' }), knob(store, 'amp.vel', { group: 'Amp' })),
        h('p', { class: 'hint' }, 'Envelope 1 always shapes the amp. Envelope 2 has a dedicated amount on each filter.'),
      ),
    ),
  );
  return wrap;
}

export interface ModMeters {
  /** Called with Env 1-4 then LFO 1-4 levels. */
  update(values: number[]): void;
}

export function modView(store: Store): { el: HTMLElement; meters: ModMeters } {
  const wrap = h('div', { class: 'panels' });
  const bars: HTMLElement[] = [];
  const meter = () => {
    const bar = h('span', { class: 'meter-fill' });
    bars.push(bar);
    return h('span', { class: 'meter', 'aria-hidden': 'true' }, bar);
  };
  const envNames = ['Env 1 · Amp', 'Env 2 · Filter', 'Env 3', 'Env 4'];
  for (let e = 1; e <= ENV_COUNT; e++) {
    const k = `env${e}`;
    const g = `Env ${e}`;
    wrap.append(
      panel(
        envNames[e - 1],
        { headerExtra: [meter()] },
        h(
          'div',
          { class: 'panel-body' },
          envView(store, e),
          row(
            knob(store, `${k}.attack`, { group: g }),
            knob(store, `${k}.decay`, { group: g }),
            knob(store, `${k}.sustain`, { group: g }),
            knob(store, `${k}.release`, { group: g }),
          ),
          row(
            knob(store, `${k}.delay`, { group: g }),
            knob(store, `${k}.hold`, { group: g }),
            knob(store, `${k}.curve`, { group: g }),
            knob(store, `${k}.vel`, { group: g }),
          ),
        ),
      ),
    );
  }
  for (let l = 1; l <= LFO_COUNT; l++) {
    const k = `lfo${l}`;
    const g = `LFO ${l}`;
    const rate = knob(store, `${k}.rate`, { group: g });
    store.watch(pi(`${k}.sync`), (v) => rate.classList.toggle('is-off', v > 0));
    // The Drawn shape's own controls, shown only for it.
    const drawn = h('div', { class: 'drawn-section' }, drawnEditor(store, l, g), row(knob(store, `${k}.steps`, { group: g }), knob(store, `${k}.smooth`, { group: g })));
    store.watch(pi(`${k}.shape`), (v) => (drawn.hidden = v !== LfoShape.Drawn));
    wrap.append(
      panel(
        g,
        { headerExtra: [meter()] },
        h(
          'div',
          { class: 'panel-body' },
          row(select(store, `${k}.shape`, { group: g }), select(store, `${k}.sync`, { group: g })),
          row(rate, knob(store, `${k}.phase`, { group: g }), knob(store, `${k}.delay`, { group: g }), knob(store, `${k}.fade`, { group: g })),
          row(select(store, `${k}.mode`, { group: g }), select(store, `${k}.polarity`, { group: g })),
          drawn,
        ),
      ),
    );
  }
  const meters: ModMeters = {
    update(values) {
      for (let i = 0; i < bars.length; i++) {
        const v = values[i] ?? 0;
        // Envelopes are 0..1; LFOs are shown centred.
        // A 12%-wide marker: -1 at the left edge, 0 in the middle, +1 at the right edge.
        bars[i].style.transform = i < ENV_COUNT ? `scaleX(${v})` : `translateX(${(44 + v * 44).toFixed(1)}%) scaleX(0.12)`;
      }
    },
  };
  return { el: wrap, meters };
}

function amountFormat(store: Store, slot: number) {
  const dst = pi(`mod${slot}.dst`);
  return (v: number) => {
    const d = DESTS[store.values[dst]];
    if (d && (d.kind === 'pitch' || d.kind === 'oscPitch')) {
      const st = v * PITCH_MOD_RANGE;
      return `${st > 0 ? '+' : ''}${Math.abs(st) < 1 ? st.toFixed(2) : st.toFixed(1)} st`;
    }
    return `${v > 0 ? '+' : ''}${(v * 100).toFixed(Math.abs(v) < 0.1 ? 1 : 0)}%`;
  };
}

export function matrixView(store: Store): HTMLElement {
  const list = h('div', { class: 'matrix' });
  for (let s = 1; s <= MOD_SLOTS; s++) {
    const k = `mod${s}`;
    const g = `Slot ${s}`;
    // Pitch targets show the amount in semitones, so re-render when the target changes.
    const amt = knob(store, `${k}.amt`, { group: g, small: true, format: amountFormat(store, s), refreshOn: [`${k}.dst`] });
    const r = h(
      'div',
      { class: 'matrix-row' },
      h('span', { class: 'matrix-num', 'aria-hidden': 'true' }, String(s)),
      select(store, `${k}.src`, { group: g }),
      select(store, `${k}.dst`, { group: g }),
      amt,
      select(store, `${k}.via`, { group: g, label: 'Scaled by' }),
    );
    const sync = () => r.classList.toggle('is-off', store.values[pi(`${k}.src`)] === 0 || store.values[pi(`${k}.dst`)] === 0);
    store.watch(pi(`${k}.src`), sync);
    store.watch(pi(`${k}.dst`), sync);
    list.append(r);
  }
  return h(
    'div',
    { class: 'panels panels-wide' },
    panel(
      'Modulation matrix',
      {},
      h(
        'p',
        { class: 'hint' },
        'Each slot sends a source to a target. Amount is relative to the target’s whole range; “Scaled by” multiplies it by a second source (e.g. LFO scaled by Mod Wheel for vibrato).',
      ),
      list,
    ),
  );
}

export function fxView(store: Store, output?: { canvas: HTMLElement; modes: HTMLElement }): HTMLElement {
  const wrap = h('div', { class: 'panels' });
  // What comes out, after every effect (in the browser, which has the audio to look at).
  if (output) wrap.append(panel('Output', { className: 'web-only', headerExtra: [output.modes] }, h('div', { class: 'panel-body' }, h('div', { class: 'output-view' }, output.canvas))));
  const fx = (title: string, key: string, ...rows: Node[]) => {
    const p = panel(title, { headerExtra: [toggle(store, `fx.${key}.on`, { group: title })] }, h('div', { class: 'panel-body' }, ...rows));
    store.watch(pi(`fx.${key}.on`), (v) => p.classList.toggle('is-off', v < 0.5));
    wrap.append(p);
  };
  const k = (id: string, group: string) => knob(store, id, { group });
  fx('Distortion', 'dist', row(select(store, 'fx.dist.type', { group: 'Distortion' })), row(k('fx.dist.drive', 'Distortion'), k('fx.dist.tone', 'Distortion'), k('fx.dist.mix', 'Distortion')));
  fx('Chorus', 'chorus', row(k('fx.chorus.rate', 'Chorus'), k('fx.chorus.depth', 'Chorus'), k('fx.chorus.mix', 'Chorus')));
  fx('Phaser', 'phaser', row(k('fx.phaser.rate', 'Phaser'), k('fx.phaser.depth', 'Phaser'), k('fx.phaser.feedback', 'Phaser'), k('fx.phaser.mix', 'Phaser')));
  const time = k('fx.delay.time', 'Delay');
  store.watch(pi('fx.delay.sync'), (v) => time.classList.toggle('is-off', v > 0));
  fx(
    'Delay',
    'delay',
    row(select(store, 'fx.delay.sync', { group: 'Delay' }), toggle(store, 'fx.delay.pingpong', { group: 'Delay' })),
    row(time, k('fx.delay.feedback', 'Delay'), k('fx.delay.tone', 'Delay'), k('fx.delay.mix', 'Delay')),
  );
  fx('Reverb', 'reverb', row(k('fx.reverb.size', 'Reverb'), k('fx.reverb.damp', 'Reverb'), k('fx.reverb.predelay', 'Reverb'), k('fx.reverb.mix', 'Reverb')));
  fx('EQ', 'eq', row(k('fx.eq.low', 'EQ'), k('fx.eq.mid', 'EQ'), k('fx.eq.midFreq', 'EQ'), k('fx.eq.high', 'EQ')));
  fx('Compressor', 'comp', row(k('fx.comp.amount', 'Compressor')));
  wrap.append(
    panel(
      'Output',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(knob(store, 'master.volume', { group: 'Output' })),
        h('p', { class: 'hint' }, 'A limiter after the volume keeps loud patches from clipping.'),
      ),
    ),
  );
  return wrap;
}

export function playView(
  store: Store,
  xyPads: HTMLElement,
  openPatterns: () => void = () => undefined,
  openMidi: () => void = () => undefined,
  presets: () => readonly { group: string; patches: readonly Patch[] }[] = () => [],
  morphAt?: () => number,
): HTMLElement {
  const wrap = h('div', { class: 'panels' });
  const g = 'Voice';
  wrap.append(
    panel(
      'Voice',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(select(store, 'voice.mode', { group: g })),
        row(knob(store, 'voice.count', { group: g }), knob(store, 'voice.glide', { group: g }), knob(store, 'voice.bend', { group: g }), knob(store, 'voice.drift', { group: g })),
        row(knob(store, 'voice.transpose', { group: g }), knob(store, 'voice.tune', { group: g }), knob(store, 'global.tempo', { group: g }), tapTempo(store)),
        keysRow(store, g),
      ),
    ),
  );
  const a = 'Arpeggiator';
  wrap.append(
    panel(
      a,
      { headerExtra: [toggle(store, 'arp.latch', { group: a })] },
      h(
        'div',
        { class: 'panel-body' },
        row(select(store, 'arp.mode', { group: a, label: 'Mode' }), select(store, 'arp.rate', { group: a })),
        row(knob(store, 'arp.octaves', { group: a }), knob(store, 'arp.gate', { group: a }), knob(store, 'arp.swing', { group: a })),
      ),
    ),
  );
  wrap.append(
    panel(
      'Pattern',
      { headerExtra: [h('button', { type: 'button', class: 'btn', onclick: openMidi, 'aria-label': 'Export the pattern as MIDI or a WAV loop' }, 'Export…'), h('button', { type: 'button', class: 'btn', onclick: openPatterns }, 'Patterns…')] },
      stepsEditor(store),
    ),
  );
  wrap.append(chainPanel(store));
  // A patch can name its macros ("Brightness", "Movement"…): show those names on the knobs.
  const macroKnobs = [1, 2, 3, 4].map((m) => knob(store, `macro${m}`, { group: 'Macros' }));
  const showMacroNames = () =>
    macroKnobs.forEach((el, i) => {
      const label = el.querySelector('.knob-label');
      if (label?.lastChild) label.lastChild.textContent = store.macroNames[i] || `Macro ${i + 1}`;
    });
  store.onPatch(showMacroNames);
  showMacroNames();
  wrap.append(
    panel(
      'Macros',
      {},
      h(
        'div',
        { class: 'panel-body' },
        row(...macroKnobs),
        h('p', { class: 'hint' }, 'Saved with the patch. Route Macro 1–4 to anything in the Matrix to make one-knob tweaks.'),
      ),
    ),
  );
  wrap.append(morphPanel(store, presets, morphAt));
  wrap.append(xyPads);
  return wrap;
}
