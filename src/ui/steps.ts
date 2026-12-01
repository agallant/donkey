// Arp step pattern editor: a row of 16 steps (bar height = velocity, number = transpose,
// dimmed = rest, faded = beyond the pattern length). Tap a step to edit it below.

import { ARP_STEPS, pi } from '../dsp/params';
import { knob, row, toggle } from './controls';
import { h } from './dom';
import type { Store } from './store';

export function stepsEditor(store: Store): HTMLElement {
  let selected = 0;
  const cells: HTMLButtonElement[] = [];
  const editor = h('div', { class: 'step-editor' });
  const ids = (s: number) => ({ on: pi(`arp.s${s + 1}.on`), tr: pi(`arp.s${s + 1}.tr`), vel: pi(`arp.s${s + 1}.vel`) });
  const steps = pi('arp.steps');

  const paint = (s: number) => {
    const c = cells[s];
    const { on, tr, vel } = ids(s);
    const v = store.values;
    const t = v[tr];
    c.style.setProperty('--vel', String(v[vel]));
    c.classList.toggle('rest', v[on] < 0.5);
    c.classList.toggle('beyond', s >= v[steps]);
    c.querySelector('.step-tr')!.textContent = t ? `${t > 0 ? '+' : ''}${t}` : '';
    c.setAttribute(
      'aria-label',
      `Step ${s + 1}: ${v[on] < 0.5 ? 'rest' : 'plays'}, ${t ? `${t > 0 ? '+' : ''}${t} semitones, ` : ''}velocity ${Math.round(v[vel] * 100)}%${s >= v[steps] ? ', beyond pattern length' : ''}`,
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
        knob(store, `arp.s${s + 1}.tr`, { group: g }),
        knob(store, `arp.s${s + 1}.vel`, { group: g }),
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
    const c = h('button', { type: 'button', class: 'step' }, h('span', { class: 'step-bar', 'aria-hidden': 'true' }), h('span', { class: 'step-tr', 'aria-hidden': 'true' }));
    c.addEventListener('click', () => select(s));
    cells.push(c);
    grid.append(c);
    const { on, tr, vel } = ids(s);
    for (const i of [on, tr, vel]) store.watch(i, () => paint(s));
  }
  store.watch(steps, () => cells.forEach((_, s) => paint(s)));
  select(selected);
  return h(
    'div',
    { class: 'panel-body' },
    row(knob(store, 'arp.steps', { group: 'Arpeggiator' })),
    grid,
    editor,
    h('p', { class: 'hint' }, 'Rests pause the arpeggio without skipping a note. Transpose and velocity apply per step.'),
  );
}
