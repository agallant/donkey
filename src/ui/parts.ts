// Parts ("band in a box"): group oscillators into parts that can be layered or split across the
// keyboard, each with its own level, pan, envelope, key range, MIDI channel and arp on/off.
// Tucked away in a closed section: a patch with every oscillator in Part A needs none of it.

import { OSC_COUNT, PART_COUNT, PART_NAMES, pi } from '../dsp/params';
import { knob, row, select, toggle } from './controls';
import { h } from './dom';
import type { Store } from './store';

const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const noteName = (n: number): string => `${NOTE_NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;

export function partsPanel(store: Store): HTMLElement {
  const assigns: { el: HTMLElement; id: number }[] = [];
  for (let o = 1; o <= OSC_COUNT; o++) assigns.push({ el: select(store, `osc${o}.part`, { label: `Osc ${o}` }), id: pi(`osc${o}.part`) });
  assigns.push({ el: select(store, 'noise.part', { label: 'Noise' }), id: pi('noise.part') });

  const summary = h('summary', {}, 'Parts: layer and split (optional)');
  const sections: HTMLElement[] = [];
  for (let q = 1; q <= PART_COUNT; q++) {
    const g = `Part ${PART_NAMES[q - 1]}`;
    const k = `part${q}`;
    const sec = h(
      'div',
      { class: 'part' },
      h('h3', { class: 'sheet-sub' }, g),
      row(knob(store, `${k}.level`, { group: g }), knob(store, `${k}.pan`, { group: g }), toggle(store, `${k}.mute`, { group: g }), toggle(store, `${k}.arp`, { group: g })),
      row(
        knob(store, `${k}.lo`, { group: g, format: (v) => noteName(Math.round(v)) }),
        knob(store, `${k}.hi`, { group: g, format: (v) => noteName(Math.round(v)) }),
        select(store, `${k}.chan`, { group: g }),
        select(store, `${k}.env`, { group: g }),
      ),
    );
    sections.push(sec);
  }

  // Show only the parts something is assigned to, and say how many are in use.
  const refresh = () => {
    const used = new Set(assigns.map((a) => Math.round(store.values[a.id])));
    sections.forEach((s, q) => (s.hidden = !used.has(q)));
    summary.textContent = used.size > 1 ? `Parts: ${used.size} in use` : 'Parts: layer and split (optional)';
  };
  for (const a of assigns) store.watch(a.id, refresh);

  return h(
    'details',
    { class: 'panel parts' },
    summary,
    h(
      'div',
      { class: 'panel-body' },
      h('p', { class: 'hint' }, 'Put oscillators in different parts to layer sounds or split the keyboard: give each part a key range, and a MIDI channel to play it from a controller. A part that is not arpeggiated plays the keys while the arp plays the others. Part envelopes shape that part on top of the amp envelope.'),
      row(...assigns.map((a) => a.el)),
      ...sections,
    ),
  );
}
