// Step pattern editor: up to 32 steps (bar height = velocity, number = transpose, dimmed = rest,
// dashed = beyond the pattern length). Small marks show repeats (×2…), chance (?) and ties (⁀).
// The bars can show a modulation lane instead of velocity (up from the middle for positive values).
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
    la: pi(`arp.s${s + 1}.la`),
    lb: pi(`arp.s${s + 1}.lb`),
  });
  /** What the bars show: velocity, or one of the lanes. */
  let view: 'vel' | 'la' | 'lb' = 'vel';
  const steps = pi('arp.steps');

  const paint = (s: number) => {
    const c = cells[s];
    const { on, tr, vel, prob, rat, tie, la, lb } = ids(s);
    const v = store.values;
    const t = v[tr];
    const lane = view === 'la' ? v[la] : view === 'lb' ? v[lb] : 0;
    c.style.setProperty('--vel', String(v[vel]));
    c.style.setProperty('--lane-top', `${50 - Math.max(0, lane) * 50}%`);
    c.style.setProperty('--lane-bottom', `${50 + Math.min(0, lane) * 50}%`);
    c.classList.toggle('lane', view !== 'vel');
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
      v[la] ? `lane A ${Math.round(v[la] * 100)}%` : '',
      v[lb] ? `lane B ${Math.round(v[lb] * 100)}%` : '',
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
      row(
        knob(store, `arp.s${s + 1}.la`, { group: g }),
        knob(store, `arp.s${s + 1}.lb`, { group: g }),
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

  // In a lane view, dragging across the steps draws their values: top +100%, middle 0, bottom −100%.
  let drawing = -1;
  // The lane a stroke draws is the one shown when it began. Between two pointer events the stroke
  // is traced along the straight line it moved, so a fast stroke writes every step it crossed (across
  // a row, a wrap or diagonally) and none it went around, outside the grid or between cells.
  let drawLane: 'la' | 'lb' = 'la';
  let lastX = NaN;
  let lastY = NaN;
  // A stroke segment's hits: all read (hit cell and its rect) before any is written, so one
  // pointermove forces at most one layout however many points it samples.
  const hitStep: number[] = [];
  const hitValue: number[] = [];
  const hit = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y)?.closest('.step');
    const s = el ? cells.indexOf(el as HTMLButtonElement) : -1;
    if (s < 0 || cells[s].hidden) return;
    const r = cells[s].getBoundingClientRect();
    const v = Math.max(-1, Math.min(1, 1 - (2 * (y - r.top)) / r.height));
    // Near the middle snaps to zero, so a lane is easy to clear.
    hitStep.push(s);
    hitValue.push(Math.abs(v) < 0.06 ? 0 : Math.round(v * 100) / 100);
  };
  const drawAt = (e: PointerEvent) => {
    const [x, y] = [e.clientX, e.clientY];
    hitStep.length = hitValue.length = 0;
    if (Number.isFinite(lastX)) {
      // A point every few pixels: finer than any cell, so none the line crosses is missed.
      const n = Math.min(200, Math.ceil(Math.hypot(x - lastX, y - lastY) / 4));
      for (let i = 1; i < n; i++) hit(lastX + ((x - lastX) * i) / n, lastY + ((y - lastY) * i) / n);
    }
    hit(x, y);
    lastX = x;
    lastY = y;
    for (let i = 0; i < hitStep.length; i++) store.set(ids(hitStep[i])[drawLane], hitValue[i]);
    const s = hitStep[hitStep.length - 1];
    if (s !== undefined && s !== selected) select(s);
  };
  grid.addEventListener('pointerdown', (e) => {
    // One drawing gesture at a time (isPrimary is per pointer type: a touch and a mouse can both be
    // primary), and only with the main button: a right-click opens the context menu, not a stroke.
    if (view === 'vel' || !e.isPrimary || e.button !== 0 || drawing !== -1) return;
    drawing = e.pointerId;
    drawLane = view === 'lb' ? 'lb' : 'la';
    lastX = lastY = NaN;
    grid.setPointerCapture(e.pointerId);
    store.beginDrag();
    drawAt(e);
  });
  grid.addEventListener('pointermove', (e) => {
    if (e.pointerId === drawing) drawAt(e);
  });
  const stopDrawing = (e: PointerEvent) => {
    if (e.pointerId !== drawing) return;
    drawing = -1;
    store.endDrag();
  };
  grid.addEventListener('pointerup', stopDrawing);
  grid.addEventListener('pointercancel', stopDrawing);
  const views = [
    ['vel', 'Velocity'],
    ['la', 'Lane A'],
    ['lb', 'Lane B'],
  ] as const;
  const viewBtns = views.map(([k, label]) => {
    const b = h('button', { type: 'button', class: 'btn chip', 'aria-pressed': String(k === view) }, label);
    b.addEventListener('click', () => {
      view = k;
      grid.classList.toggle('drawing', view !== 'vel');
      viewBtns.forEach((x, i) => x.setAttribute('aria-pressed', String(views[i][0] === view)));
      cells.forEach((_, s) => paint(s));
    });
    return b;
  });
  const viewRow = h('div', { class: 'chips', role: 'group', 'aria-label': 'Step bars show' }, h('span', { class: 'chip-label' }, 'Bars show'), ...viewBtns);
  return h(
    'div',
    { class: 'panel-body' },
    row(knob(store, 'arp.steps', { group: 'Arpeggiator' })),
    viewRow,
    grid,
    editor,
    h('p', { class: 'hint' }, 'Rests pause the pattern without skipping a note. Each step has its own transpose, velocity, gate, chance to play, repeats and tie. In Seq mode the steps play the lowest key you hold, transposed.'),
    h(
      'p',
      { class: 'hint' },
      'Lanes A and B give each step a value of its own, from −100% to +100%: show a lane above and drag across the steps to draw it, or set it on the step. Notes a step plays carry its values as the sources Step A and Step B: route them in the Matrix to move a filter, a wavetable position, a level or pan, or (as Via) how much another route moves, from step to step.',
    ),
  );
}
