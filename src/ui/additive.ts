// Additive oscillator controls: sixteen harmonic bars for two spectra (A and B) that the
// oscillator's Position knob morphs between. Paint across the bars with a finger or the mouse;
// each bar is also a keyboard slider.

import { ADDITIVE_SHAPES, HARMONICS, pi } from '../dsp/params';
import { h } from './dom';
import type { Store } from './store';

export function harmonicBars(store: Store, k: string, group: string): HTMLElement {
  let edit: 'A' | 'B' = 'A';
  const id = (snap: string, n: number) => pi(`${k}.add${snap}${n}`);
  const fills: HTMLElement[] = [];
  const ghosts: HTMLElement[] = [];
  const bars: HTMLElement[] = [];

  const refresh = () => {
    const other = edit === 'A' ? 'B' : 'A';
    for (let n = 1; n <= HARMONICS; n++) {
      const v = store.values[id(edit, n)];
      const o = store.values[id(other, n)];
      fills[n - 1].style.height = `${v * 100}%`;
      // Keep the 2 px marker inside the bar even at full amplitude.
      ghosts[n - 1].style.bottom = `calc(${o * 100}% - ${o * 2}px)`;
      bars[n - 1].setAttribute('aria-valuenow', String(Math.round(v * 100)));
      bars[n - 1].setAttribute('aria-label', `${group} harmonic ${n}, spectrum ${edit}`);
    }
  };

  const track = h('div', { class: 'bars' });
  for (let n = 1; n <= HARMONICS; n++) {
    const fill = h('div', { class: 'bar-fill' });
    const ghost = h('div', { class: 'bar-ghost' });
    const bar = h('div', { class: 'bar', role: 'slider', tabindex: 0, 'aria-valuemin': 0, 'aria-valuemax': 100 }, fill, ghost);
    bar.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.01 : 0.05;
      const cur = store.values[id(edit, n)];
      let v: number | null = null;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') v = cur + step;
      else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') v = cur - step;
      else if (e.key === 'Home') v = 0;
      else if (e.key === 'End') v = 1;
      if (v === null) return;
      e.preventDefault();
      store.set(id(edit, n), Math.max(0, Math.min(1, Math.round(v * 100) / 100)));
    });
    fills.push(fill);
    ghosts.push(ghost);
    bars.push(bar);
    track.append(bar);
  }

  // Painting: one gesture (one undo step) across as many bars as the pointer crosses.
  let pointer = -1;
  const paint = (e: PointerEvent) => {
    const r = track.getBoundingClientRect();
    const n = Math.max(0, Math.min(HARMONICS - 1, Math.floor(((e.clientX - r.left) / r.width) * HARMONICS)));
    let v = 1 - (e.clientY - r.top) / r.height;
    v = Math.max(0, Math.min(1, v));
    // Near the floor means "off", so a harmonic is easy to clear with a finger.
    v = v < 0.04 ? 0 : Math.round(v * 100) / 100;
    store.set(id(edit, n + 1), v);
  };
  const end = (e: PointerEvent) => {
    if (e.pointerId !== pointer) return;
    pointer = -1;
    store.endDrag();
  };
  track.addEventListener('pointerdown', (e) => {
    if (pointer !== -1 || e.button > 0) return;
    pointer = e.pointerId;
    track.setPointerCapture(e.pointerId);
    store.beginDrag();
    paint(e);
    e.preventDefault();
  });
  track.addEventListener('pointermove', (e) => {
    if (e.pointerId === pointer) paint(e);
  });
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
  track.addEventListener('lostpointercapture', end);

  const labels = h('div', { class: 'bar-labels', 'aria-hidden': 'true' });
  for (let n = 1; n <= HARMONICS; n++) labels.append(h('span', {}, String(n)));

  // Which spectrum the bars edit; the other one shows as a thin marker.
  const snapBtns = (['A', 'B'] as const).map((s) => {
    const b = h('button', { type: 'button', class: 'seg-btn', role: 'radio', 'aria-checked': s === edit ? 'true' : 'false', tabindex: s === edit ? 0 : -1 }, `Edit ${s}`);
    b.addEventListener('click', () => pickSnap(s));
    b.addEventListener('keydown', (e) => {
      // Radio-group keys: arrows move the selection (and focus); only the selected button is a Tab stop.
      const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      // Radio groups wrap: ArrowRight on B goes back to A.
      const next = (['A', 'B'] as const)[((s === 'A' ? 0 : 1) + dir + 2) % 2];
      pickSnap(next);
      snapBtns[next === 'A' ? 0 : 1].focus();
    });
    return b;
  });
  function pickSnap(s: 'A' | 'B'): void {
    edit = s;
    snapBtns.forEach((x, i) => {
      const on = i === (s === 'A' ? 0 : 1);
      x.setAttribute('aria-checked', on ? 'true' : 'false');
      x.tabIndex = on ? 0 : -1;
    });
    refresh();
  }
  const snapSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': `${group} spectrum to edit` }, ...snapBtns);

  const shapes = h(
    'div',
    { class: 'chips', role: 'group', 'aria-label': `${group} spectrum shapes` },
    ...Object.entries(ADDITIVE_SHAPES).map(([name, fn]) =>
      h(
        'button',
        {
          type: 'button',
          class: 'btn chip',
          onclick: () => {
            store.beginDrag();
            for (let n = 1; n <= HARMONICS; n++) store.set(id(edit, n), Math.round(fn(n) * 100) / 100);
            store.endDrag();
          },
        },
        name,
      ),
    ),
  );

  for (const snap of ['A', 'B']) for (let n = 1; n <= HARMONICS; n++) store.watch(id(snap, n), refresh);
  return h('div', { class: 'additive' }, snapSeg, shapes, track, labels);
}
