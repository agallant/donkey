// Parameter controls bound to the store: rotary knobs, drop-downs and on/off toggles.
//
// Knobs: drag up/down (anywhere on the knob, mouse or finger). Drag sideways while dragging for
// finer steps, or hold Shift. Double-tap resets to the default. Keyboard: arrows, Page Up/Down,
// Home/End, Delete resets.

import { type ParamDef, formatValue, fromNorm, paramDef, pi, toNorm } from '../dsp/params';
import { h, nextId, svg } from './dom';
import { modMap } from './modmap';
import type { Store } from './store';

const START = -135;
const SWEEP = 270;
const R = 15;

const R_MOD = 18.5;

function polar(deg: number, r = R): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [20 + r * Math.cos(a), 20 + r * Math.sin(a)];
}

function arc(from: number, to: number, r = R): string {
  if (Math.abs(to - from) < 0.01) return '';
  const [a, b] = from < to ? [from, to] : [to, from];
  const [x1, y1] = polar(a, r);
  const [x2, y2] = polar(b, r);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

export interface KnobOptions {
  /** Visible label (defaults to the parameter's label). */
  label?: string;
  /** Prefix for the accessible name, e.g. "Osc 1". */
  group?: string;
  format?: (v: number) => string;
  small?: boolean;
  /** Other parameters whose changes should re-render this knob's value text. */
  refreshOn?: string[];
}

const isDiscrete = (d: ParamDef) => d.kind === 'int' || d.kind === 'choice' || d.kind === 'bool';

export function knob(store: Store, id: string, opts: KnobOptions = {}): HTMLElement {
  const index = pi(id);
  const def = paramDef(id);
  const label = opts.label ?? def.label;
  const fmt = opts.format ?? ((v: number) => formatValue(def, v));
  const track = svg('path', { class: 'knob-track', d: arc(START, START + SWEEP) });
  const fill = svg('path', { class: 'knob-fill' });
  const dot = svg('line', { class: 'knob-pointer', x1: 20, y1: 20, x2: 20, y2: 6 });
  const ring = svg('path', { class: 'knob-mod' });
  // Where modulation has the parameter right now, while a note plays.
  const liveDot = svg('circle', { class: 'knob-live', r: 2.2, cx: 20, cy: 20 - R_MOD });
  const face = svg('svg', { viewBox: '0 0 40 40', class: 'knob-face', 'aria-hidden': 'true' });
  face.append(svg('circle', { class: 'knob-body', cx: 20, cy: 20, r: 11 }), track, fill, ring, liveDot, dot);
  const valueEl = h('span', { class: 'knob-value' });
  const labelId = nextId('kl');
  const el = h(
    'div',
    {
      class: `knob${opts.small ? ' knob-sm' : ''}`,
      'data-param': id,
      role: 'slider',
      tabindex: 0,
      'aria-labelledby': labelId,
      'aria-valuemin': def.min,
      'aria-valuemax': def.max,
    },
    face,
    h('span', { class: 'knob-label', id: labelId }, opts.group ? h('span', { class: 'sr-only' }, `${opts.group} `) : null, label),
    valueEl,
  );

  let current = def.def;
  let modRange: { lo: number; hi: number } | undefined;
  let live: number | undefined;
  const renderLive = (n: number) => {
    if (live === undefined || !modRange) {
      liveDot.setAttribute('visibility', 'hidden');
      return;
    }
    const at = START + Math.max(0, Math.min(1, n + live)) * SWEEP;
    liveDot.setAttribute('visibility', 'visible');
    liveDot.setAttribute('transform', `rotate(${at.toFixed(1)} 20 20)`);
  };
  const render = (v: number) => {
    current = v;
    const n = toNorm(def, v);
    renderLive(n);
    // Teal ring: how far the mod matrix can move this parameter from where the knob sits.
    if (modRange) {
      const lo = Math.max(0, Math.min(1, n + modRange.lo));
      const hi = Math.max(0, Math.min(1, n + modRange.hi));
      ring.setAttribute('d', arc(START + lo * SWEEP, START + hi * SWEEP, R_MOD));
    } else {
      ring.setAttribute('d', '');
    }
    const angle = START + n * SWEEP;
    const origin = def.bipolar ? START + toNorm(def, def.min < 0 ? 0 : def.min) * SWEEP : START;
    fill.setAttribute('d', arc(origin, angle));
    dot.setAttribute('transform', `rotate(${angle.toFixed(1)} 20 20)`);
    const text = fmt(v);
    valueEl.textContent = text;
    el.setAttribute('aria-valuenow', String(Math.round(v * 1000) / 1000));
    el.setAttribute('aria-valuetext', text);
  };
  store.watch(index, render);
  modMap()?.watch(index, (r) => {
    modRange = r;
    el.classList.toggle('is-modulated', Boolean(r));
    render(current);
  });
  modMap()?.watchLive(index, (o) => {
    live = o;
    renderLive(toNorm(def, current));
  });
  for (const other of opts.refreshOn ?? []) store.watch(pi(other), () => render(current));

  // Dragging works in knob-position space, so exponential and stepped params feel the same.
  let pointer = -1;
  let lastY = 0;
  let startX = 0;
  let acc = 0;
  let moved = 0;
  let lastTap = 0;
  el.addEventListener('pointerdown', (e) => {
    if (pointer !== -1 || e.button > 0) return;
    pointer = e.pointerId;
    el.setPointerCapture(e.pointerId);
    lastY = e.clientY;
    startX = e.clientX;
    acc = toNorm(def, current);
    moved = 0;
    el.classList.add('active');
    store.beginDrag();
    // Also listen on the document: if this knob is hidden or removed mid-drag, the release may
    // never reach it, and the drag (with its undo step) must still end exactly once.
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
    document.addEventListener('lostpointercapture', end, true);
    e.preventDefault();
    el.focus({ preventScroll: true });
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointer) return;
    // Hidden (e.g. its step panel was switched away) or removed: stop editing and end the drag.
    if (!el.isConnected || el.getClientRects().length === 0) {
      finish(e, false);
      return;
    }
    const dy = lastY - e.clientY;
    lastY = e.clientY;
    moved += Math.abs(dy);
    const fine = (e.shiftKey ? 0.2 : 1) / (1 + Math.abs(e.clientX - startX) / 50);
    const span = isDiscrete(def) ? Math.max(120, (def.max - def.min) * 14) : 200;
    acc = Math.max(0, Math.min(1, acc + (dy / span) * fine));
    store.set(index, fromNorm(def, acc));
  });
  /** Ends the drag once. Only a real release (pointerup) can count as a tap or double-tap reset. */
  const finish = (e: PointerEvent, maybeTap: boolean) => {
    if (e.pointerId !== pointer) return;
    pointer = -1;
    document.removeEventListener('pointerup', end, true);
    document.removeEventListener('pointercancel', end, true);
    document.removeEventListener('lostpointercapture', end, true);
    el.classList.remove('active');
    store.endDrag();
    if (maybeTap && moved < 4) {
      const now = performance.now();
      if (now - lastTap < 320) {
        store.set(index, def.def);
        lastTap = 0;
      } else {
        lastTap = now;
      }
    }
  };
  const end = (e: PointerEvent) => finish(e, e.type === 'pointerup');
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  // Fires if the knob is hidden or removed mid-drag, so the drag (and its undo step) always ends.
  el.addEventListener('lostpointercapture', end);
  el.addEventListener('keydown', (e) => {
    const step = isDiscrete(def) ? 1 : (def.max - def.min) / 100;
    const big = isDiscrete(def) ? Math.max(1, Math.round((def.max - def.min) / 10)) : (def.max - def.min) / 10;
    let v: number | null = null;
    const n = toNorm(def, current);
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowRight':
        v = isDiscrete(def) ? current + step : fromNorm(def, n + (e.shiftKey ? 0.002 : 0.01));
        break;
      case 'ArrowDown':
      case 'ArrowLeft':
        v = isDiscrete(def) ? current - step : fromNorm(def, n - (e.shiftKey ? 0.002 : 0.01));
        break;
      case 'PageUp':
        v = isDiscrete(def) ? current + big : fromNorm(def, n + 0.1);
        break;
      case 'PageDown':
        v = isDiscrete(def) ? current - big : fromNorm(def, n - 0.1);
        break;
      case 'Home':
        v = def.min;
        break;
      case 'End':
        v = def.max;
        break;
      case 'Delete':
      case 'Backspace':
        v = def.def;
        break;
    }
    if (v !== null) {
      e.preventDefault();
      e.stopPropagation();
      store.set(index, v);
    }
  });
  return el;
}

/** Native drop-down for a choice parameter (best on phones: uses the system picker). */
export function select(store: Store, id: string, opts: { label?: string; group?: string; choices?: readonly string[] } = {}): HTMLElement {
  const index = pi(id);
  const def = paramDef(id);
  const choices = opts.choices ?? def.choices ?? [];
  const sel = h('select', { class: 'select' });
  choices.forEach((c, i) => sel.append(h('option', { value: i }, c)));
  sel.addEventListener('change', () => store.set(index, Number(sel.value)));
  store.watch(index, (v) => {
    sel.value = String(Math.round(v));
  });
  return h(
    'label',
    { class: 'field' },
    h('span', { class: 'field-label' }, opts.group ? h('span', { class: 'sr-only' }, `${opts.group} `) : null, opts.label ?? def.label),
    sel,
  );
}

/** A row of mutually exclusive buttons for a choice parameter (best for 2–5 short options). */
export function segmented(
  store: Store,
  id: string,
  opts: { label?: string; group?: string; choices?: readonly string[]; onPick?: (index: number) => void } = {},
): HTMLElement {
  const index = pi(id);
  const def = paramDef(id);
  const choices = opts.choices ?? def.choices ?? [];
  const label = opts.label ?? def.label;
  const buttons = choices.map((c, i) => {
    const b = h('button', { type: 'button', class: 'seg-btn', role: 'radio', 'aria-checked': 'false', tabindex: -1 }, c);
    b.addEventListener('click', () => {
      const changed = Math.round(store.values[index]) !== i;
      store.set(index, i);
      if (changed) opts.onPick?.(i);
    });
    return b;
  });
  const group = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': `${opts.group ? `${opts.group} ` : ''}${label}` }, ...buttons);
  group.addEventListener('keydown', (e) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    // Radio groups wrap around at either end.
    const next = (Math.round(store.values[index]) + dir + choices.length) % choices.length;
    const changed = Math.round(store.values[index]) !== next;
    store.set(index, next);
    if (changed) opts.onPick?.(next);
    buttons[next].focus();
  });
  store.watch(index, (v) => {
    const sel = Math.round(v);
    buttons.forEach((b, i) => {
      b.setAttribute('aria-checked', i === sel ? 'true' : 'false');
      // Roving tabindex: one stop for the whole group, arrow keys move within it.
      b.tabIndex = i === sel ? 0 : -1;
    });
  });
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, opts.group ? h('span', { class: 'sr-only' }, `${opts.group} `) : null, label), group);
}

/** Push button for a bool parameter. */
export function toggle(store: Store, id: string, opts: { label?: string; group?: string; className?: string } = {}): HTMLButtonElement {
  const index = pi(id);
  const def = paramDef(id);
  const btn = h(
    'button',
    { type: 'button', class: `toggle ${opts.className ?? ''}` },
    opts.group ? h('span', { class: 'sr-only' }, `${opts.group} `) : null,
    opts.label ?? def.label,
  );
  btn.addEventListener('click', () => store.set(index, store.values[index] > 0.5 ? 0 : 1));
  store.watch(index, (v) => btn.setAttribute('aria-pressed', v > 0.5 ? 'true' : 'false'));
  return btn;
}

/** A titled panel. `headerExtra` sits on the right of the title (e.g. an On toggle). */
export function panel(title: string, opts: { headerExtra?: Node[]; className?: string } = {}, ...body: Node[]): HTMLElement {
  return h(
    'section',
    { class: `panel ${opts.className ?? ''}`, 'aria-label': title },
    h('header', { class: 'panel-head' }, h('h2', {}, title), ...(opts.headerExtra ?? [])),
    ...body,
  );
}

export function row(...children: Node[]): HTMLElement {
  return h('div', { class: 'row' }, ...children);
}
