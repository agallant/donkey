// Step pattern editor: up to 32 steps (bar height = velocity, number = transpose, dimmed = rest,
// dashed = beyond the pattern length). Small marks show repeats (×2…), chance (?) and ties (⁀).
// Tap a step to edit it below.

import { ARP_STEPS, pi } from '../dsp/params';
import { knob, row, toggle } from './controls';
import { h } from './dom';
import type { Store } from './store';

export function stepsEditor(store: Store): HTMLElement {
  let selected = 0;
  const cells: HTMLButtonElement[] = [];
  const editor = h('div', { class: 'step-editor' });
  const ids = (s: number) => ({
    on: pi(`arp.s${s + 1}.on`),
    tr: pi(`arp.s${s + 1}.tr`),
    vel: pi(`arp.s${s + 1}.vel`),
    gate: pi(`arp.s${s + 1}.gate`),
    prob: pi(`arp.s${s + 1}.prob`),
    rat: pi(`arp.s${s + 1}.rat`),
    tie: pi(`arp.s${s + 1}.tie`),
  });
  const steps = pi('arp.steps');

  const paint = (s: number) => {
    const c = cells[s];
    const { on, tr, vel, prob, rat, tie } = ids(s);
    const v = store.values;
    const t = v[tr];
    c.style.setProperty('--vel', String(v[vel]));
    c.classList.toggle('rest', v[on] < 0.5);
    c.classList.toggle('beyond', s >= v[steps]);
    // Steps past the pattern length show only within the first 16, so a long pattern doesn't leave a wall of dashes.
    c.hidden = s >= v[steps] && s >= 16;
    c.querySelector('.step-tr')!.textContent = t ? `${t > 0 ? '+' : ''}${t}` : '';
    const flags = `${v[rat] > 1 ? `×${v[rat]}` : ''}${v[prob] < 1 ? '?' : ''}${v[tie] > 0.5 ? '⁀' : ''}`;
    c.querySelector('.step-flags')!.textContent = flags;
    const notes = [
      v[rat] > 1 ? `${v[rat]} repeats` : '',
      v[prob] < 1 ? `${Math.round(v[prob] * 100)}% chance` : '',
      v[tie] > 0.5 ? 'tied' : '',
    ].filter(Boolean);
    c.setAttribute(
      'aria-label',
      `Step ${s + 1}: ${v[on] < 0.5 ? 'rest' : 'plays'}, ${t ? `${t > 0 ? '+' : ''}${t} semitones, ` : ''}velocity ${Math.round(v[vel] * 100)}%${notes.length ? `, ${notes.join(', ')}` : ''}${s >= v[steps] ? ', beyond pattern length' : ''}`,
    );
  };

  // Each step's controls are built once and shown or hidden, so selecting steps never piles up
  // listeners or detached elements.
  const panels: HTMLElement[] = [];
  for (let s = 0; s < ARP_STEPS; s++) {
    const g = `Step ${s + 1}`;
    const p = h(
      'div',
      { class: 'step-panel', hidden: s !== selected },
      h('span', { class: 'step-title' }, g),
      row(
        toggle(store, `arp.s${s + 1}.on`, { group: g }),
        toggle(store, `arp.s${s + 1}.tie`, { group: g }),
        knob(store, `arp.s${s + 1}.tr`, { group: g }),
        knob(store, `arp.s${s + 1}.vel`, { group: g }),
      ),
      row(
        knob(store, `arp.s${s + 1}.gate`, { group: g }),
        knob(store, `arp.s${s + 1}.prob`, { group: g }),
        knob(store, `arp.s${s + 1}.rat`, { group: g }),
      ),
    );
    panels.push(p);
    editor.append(p);
  }

  const select = (s: number) => {
    selected = s;
    cells.forEach((c, i) => c.setAttribute('aria-pressed', String(i === s)));
    panels.forEach((p, i) => (p.hidden = i !== s));
  };

  const grid = h('div', { class: 'steps', role: 'group', 'aria-label': 'Arp steps' });
  for (let s = 0; s < ARP_STEPS; s++) {
    const c = h('button', { type: 'button', class: 'step' }, h('span', { class: 'step-bar', 'aria-hidden': 'true' }), h('span', { class: 'step-tr', 'aria-hidden': 'true' }), h('span', { class: 'step-flags', 'aria-hidden': 'true' }));
    c.addEventListener('click', () => select(s));
    cells.push(c);
    grid.append(c);
    for (const i of Object.values(ids(s))) store.watch(i, () => paint(s));
  }
  store.watch(steps, () => cells.forEach((_, s) => paint(s)));
  select(selected);
  return h(
    'div',
    { class: 'panel-body' },
    row(knob(store, 'arp.steps', { group: 'Arpeggiator' })),
    grid,
    editor,
    h('p', { class: 'hint' }, 'Rests pause the pattern without skipping a note. Each step has its own transpose, velocity, gate, chance to play, repeats and tie. In Seq mode the steps play the lowest key you hold, transposed.'),
  );
}
