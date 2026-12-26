// The Drawn LFO shape's editor: a bar per step, drawn across with a finger or the mouse (up is
// positive, the middle line is zero), with the shape the LFO actually plays (steps, glides and all)
// traced over them. Each bar is also a keyboard slider.

import { type DrawnLayout, drawnValue } from '../dsp/lfo';
import { DRAWN_STEPS, LFO_MODES, pi } from '../dsp/params';

/** The LFO mode that plays its shape once and holds the end. */
const LFO_MODE_ONE_SHOT = LFO_MODES.indexOf('One Shot');
import { h } from './dom';
import type { Store } from './store';

const SVG = 'http://www.w3.org/2000/svg';
/** Points along the traced line. */
const TRACE = 128;

/** Ready-made shapes, as a level (-1..1) for step `s` of `n`. */
export const DRAWN_SHAPES: Record<string, (s: number, n: number) => number> = {
  Ramp: (s, n) => 1 - (2 * s) / (n - 1),
  Rise: (s, n) => -1 + (2 * s) / (n - 1),
  Pulse: (s, n) => (s < n / 2 ? 1 : -1),
  Steps: (s, n) => Math.round((1 - (2 * s) / (n - 1)) * 2) / 2,
  Random: () => Math.round((Math.random() * 2 - 1) * 20) / 20,
};

export function drawnEditor(store: Store, l: number, group: string): HTMLElement {
  const k = `lfo${l}`;
  const layout: DrawnLayout = { steps: pi(`${k}.steps`), smooth: pi(`${k}.smooth`), points: Array.from({ length: DRAWN_STEPS }, (_, s) => pi(`${k}.pt${s + 1}`)) };
  const mode = pi(`${k}.mode`);
  const steps = () => Math.max(2, Math.min(DRAWN_STEPS, Math.round(store.values[layout.steps])));
  const fills: HTMLElement[] = [];
  const bars: HTMLElement[] = [];
  const track = h('div', { class: 'bars drawn-bars' });
  const line = document.createElementNS(SVG, 'polyline');
  const trace = document.createElementNS(SVG, 'svg');
  trace.setAttribute('class', 'drawn-trace');
  trace.setAttribute('viewBox', `0 0 ${TRACE} 100`);
  trace.setAttribute('preserveAspectRatio', 'none');
  trace.setAttribute('aria-hidden', 'true');
  trace.append(line);

  const set = (s: number, v: number) => store.set(layout.points[s], Math.max(-1, Math.min(1, Math.round(v * 100) / 100)));

  for (let s = 0; s < DRAWN_STEPS; s++) {
    const fill = h('div', { class: 'bar-fill drawn-fill' });
    const bar = h('div', { class: 'bar', role: 'slider', tabindex: 0, 'aria-valuemin': -100, 'aria-valuemax': 100, 'aria-label': `${group} step ${s + 1}` }, fill);
    bar.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.01 : 0.05;
      const cur = store.values[layout.points[s]];
      let v: number | null = null;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') v = cur + step;
      else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') v = cur - step;
      else if (e.key === 'Home') v = -1;
      else if (e.key === 'End') v = 1;
      else if (e.key === '0') v = 0;
      if (v === null) return;
      e.preventDefault();
      set(s, v);
    });
    fills.push(fill);
    bars.push(bar);
    track.append(bar);
  }
  track.append(trace);

  const refresh = () => {
    const n = steps();
    for (let s = 0; s < DRAWN_STEPS; s++) {
      const v = store.values[layout.points[s]];
      const on = s < n;
      bars[s].hidden = !on;
      // From the middle line up (positive) or down (negative).
      fills[s].style.top = `${(50 - Math.max(0, v) * 50).toFixed(2)}%`;
      fills[s].style.bottom = `${(50 + Math.min(0, v) * 50).toFixed(2)}%`;
      bars[s].setAttribute('aria-valuenow', String(Math.round(v * 100)));
    }
    // As the LFO plays it: One Shot holds the last step at the end; looping, the right edge shows
    // where the shape is heading just before it wraps, not the value at the wrap itself.
    const once = store.values[mode] === LFO_MODE_ONE_SHOT;
    let pts = '';
    for (let i = 0; i <= TRACE; i++) {
      const phase = i === TRACE && !once ? 1 - 1e-9 : i / TRACE;
      pts += `${i},${(50 - 48 * drawnValue(store.values, layout, phase, once)).toFixed(2)} `;
    }
    line.setAttribute('points', pts);
  };

  // Drawing: one gesture (one undo step) across as many steps as the pointer crosses.
  let pointer = -1;
  /** Where the stroke was at the last pointer event, so a fast stroke fills the steps between. */
  let last: { s: number; v: number; n: number } | null = null;
  const paint = (e: PointerEvent) => {
    const r = track.getBoundingClientRect();
    // A hidden editor (the shape changed mid-stroke) has no size: nothing to draw on.
    if (r.width <= 0 || r.height <= 0) return;
    const n = steps();
    const s = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)));
    let v = 1 - (2 * (e.clientY - r.top)) / r.height;
    // Near the middle means zero, so it's easy to hit.
    if (Math.abs(v) < 0.05) v = 0;
    // Only within the same step count: Steps changed mid-stroke means the old position is stale.
    if (last && last.n === n && Math.abs(s - last.s) > 1) {
      const dir = Math.sign(s - last.s);
      for (let t = last.s + dir; t !== s; t += dir) set(t, last.v + ((v - last.v) * (t - last.s)) / (s - last.s));
    }
    set(s, v);
    last = { s, v, n };
  };
  const end = (e: PointerEvent) => {
    if (e.pointerId !== pointer) return;
    pointer = -1;
    last = null;
    store.endDrag();
  };
  track.addEventListener('pointerdown', (e) => {
    if (pointer !== -1 || e.button > 0) return;
    pointer = e.pointerId;
    last = null;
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

  const shapes = h(
    'div',
    { class: 'chips', role: 'group', 'aria-label': `${group} ready-made shapes` },
    ...Object.entries(DRAWN_SHAPES).map(([name, fn]) =>
      h(
        'button',
        {
          type: 'button',
          class: 'btn chip',
          onclick: () => {
            const n = steps();
            store.beginDrag();
            for (let s = 0; s < n; s++) set(s, fn(s, n));
            store.endDrag();
          },
        },
        name,
      ),
    ),
  );

  for (const id of [layout.steps, layout.smooth, mode, ...layout.points]) store.watch(id, refresh);
  return h('div', { class: 'additive drawn' }, shapes, track);
}
