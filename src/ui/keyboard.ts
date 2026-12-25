// On-screen performance controls: a multi-touch keyboard (slide between keys; the height you
// strike a key at sets velocity; sliding up after striking adds pressure), pitch bend and mod
// wheels, octave shift and a hold (sustain) button. Also the XY pads.

import { inScale } from '../dsp/keys';
import { h } from './dom';

export interface NoteSink {
  noteOn(note: number, velocity: number): void;
  noteOff(note: number): void;
  pressure(v: number): void;
}

const WHITE = [0, 2, 4, 5, 7, 9, 11];
/** Does a black key sit to the right of this white degree? */
const HAS_BLACK = [true, true, false, true, true, true, false];
const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const noteName = (n: number) => `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`;

interface Touch {
  note: number;
  startY: number;
}

export class Keyboard {
  readonly el: HTMLElement;
  private keys: HTMLElement;
  private start = 48;
  private whites = 14;
  private keyEls = new Map<number, HTMLElement>();
  private touches = new Map<number, Touch>();
  /** How many sources (touch, MIDI, computer keys) are holding each note. */
  private lit = new Map<number, number>();

  constructor(private sink: NoteSink, octave: number) {
    this.start = octave * 12 + 12;
    this.keys = h('div', { class: 'keys', role: 'group', 'aria-label': 'Piano keyboard (or play with your computer keys A to L)' });
    this.el = this.keys;
    this.keys.addEventListener('pointerdown', (e) => this.down(e));
    this.keys.addEventListener('pointermove', (e) => this.move(e));
    this.keys.addEventListener('pointerup', (e) => this.up(e));
    this.keys.addEventListener('pointercancel', (e) => this.up(e));
    this.keys.addEventListener('lostpointercapture', (e) => this.up(e));
    this.keys.addEventListener('contextmenu', (e) => e.preventDefault());
    new ResizeObserver(() => this.layout()).observe(this.keys);
  }

  get octave(): number {
    return Math.floor(this.start / 12) - 1;
  }

  setOctave(octave: number): void {
    this.releaseAll();
    this.start = (Math.max(0, Math.min(7, octave)) + 1) * 12;
    this.layout(true);
  }

  private root = 0;
  private scale = 0;

  /** Shades keys outside the scale (they play the scale note below) and marks the key's root. */
  setScale(root: number, scale: number): void {
    this.root = root;
    this.scale = scale;
    this.shade();
  }

  private shade(): void {
    for (const [note, el] of this.keyEls) {
      el.classList.toggle('off-scale', !inScale(note, this.root, this.scale));
      el.classList.toggle('root', this.scale > 0 && (note - this.root) % 12 === 0);
    }
  }

  /** Lights a key from any source (MIDI, computer keyboard, touch). */
  light(note: number, on: boolean): void {
    const n = (this.lit.get(note) ?? 0) + (on ? 1 : -1);
    if (n <= 0) this.lit.delete(note);
    else this.lit.set(note, n);
    this.keyEls.get(note)?.classList.toggle('down', n > 0);
  }

  private layout(force = false): void {
    const w = this.keys.clientWidth;
    if (!w) return;
    // Aim for keys about 44 px wide on phones, a little wider on big screens.
    const target = w < 500 ? 44 : w < 900 ? 46 : 52;
    const whites = Math.max(7, Math.min(36, Math.round(w / target)));
    if (whites === this.whites && this.keyEls.size && !force) return;
    this.whites = whites;
    this.keys.replaceChildren();
    this.keyEls.clear();
    const ww = 100 / whites;
    for (let i = 0; i < whites; i++) {
      const note = this.whiteNote(i);
      const k = h('div', { class: 'key white', style: `left:${i * ww}%;width:${ww}%` });
      if (note % 12 === 0) k.append(h('span', { class: 'key-name' }, noteName(note)));
      this.keyEls.set(note, k);
      this.keys.append(k);
    }
    for (let i = 0; i < whites - 1; i++) {
      if (!HAS_BLACK[i % 7]) continue;
      const note = this.whiteNote(i) + 1;
      const k = h('div', { class: 'key black', style: `left:${(i + 1) * ww - ww * 0.31}%;width:${ww * 0.62}%` });
      this.keyEls.set(note, k);
      this.keys.append(k);
    }
    for (const [note] of this.lit) this.keyEls.get(note)?.classList.add('down');
    this.shade();
  }

  private whiteNote(i: number): number {
    return this.start + Math.floor(i / 7) * 12 + WHITE[i % 7];
  }

  /** Note under a point (relative to the keys element), and the velocity for striking there. */
  private hit(x: number, y: number): { note: number; velocity: number } | null {
    const w = this.keys.clientWidth;
    const hgt = this.keys.clientHeight;
    if (x < 0 || x >= w || y < 0 || y > hgt) return null;
    const ww = w / this.whites;
    const wi = Math.floor(x / ww);
    const blackH = hgt * 0.6;
    const bw = ww * 0.62;
    if (y < blackH) {
      const vel = 0.3 + 0.7 * (y / blackH);
      if (wi > 0 && HAS_BLACK[(wi - 1) % 7] && x < wi * ww + bw / 2) return { note: this.whiteNote(wi - 1) + 1, velocity: vel };
      if (wi < this.whites - 1 && HAS_BLACK[wi % 7] && x > (wi + 1) * ww - bw / 2) return { note: this.whiteNote(wi) + 1, velocity: vel };
    }
    return { note: this.whiteNote(wi), velocity: 0.3 + 0.7 * (y / hgt) };
  }

  private local(e: PointerEvent): [number, number] {
    const r = this.keys.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private down(e: PointerEvent): void {
    if (e.button > 0) return;
    e.preventDefault();
    const [x, y] = this.local(e);
    const hit = this.hit(x, y);
    if (!hit) return;
    this.keys.setPointerCapture(e.pointerId);
    this.touches.set(e.pointerId, { note: hit.note, startY: y });
    this.light(hit.note, true);
    this.sink.noteOn(hit.note, hit.velocity);
  }

  private move(e: PointerEvent): void {
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    const [x, y] = this.local(e);
    const hit = this.hit(x, Math.max(0, Math.min(this.keys.clientHeight, y)));
    if (hit && hit.note !== t.note) {
      // Glissando: slide onto the next key.
      this.light(t.note, false);
      this.sink.noteOff(t.note);
      t.note = hit.note;
      t.startY = y;
      this.light(hit.note, true);
      this.sink.noteOn(hit.note, hit.velocity);
    }
    this.updatePressure(e.pointerId, y);
  }

  private pressures = new Map<number, number>();
  private updatePressure(id: number, y: number): void {
    const t = this.touches.get(id);
    if (!t) return;
    this.pressures.set(id, Math.max(0, Math.min(1, (t.startY - y) / 70)));
    let max = 0;
    for (const p of this.pressures.values()) max = Math.max(max, p);
    this.sink.pressure(max);
  }

  private up(e: PointerEvent): void {
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    this.touches.delete(e.pointerId);
    this.pressures.delete(e.pointerId);
    this.light(t.note, false);
    this.sink.noteOff(t.note);
    if (this.touches.size === 0) this.sink.pressure(0);
  }

  releaseAll(): void {
    for (const t of this.touches.values()) {
      this.light(t.note, false);
      this.sink.noteOff(t.note);
    }
    this.touches.clear();
    this.pressures.clear();
    this.sink.pressure(0);
  }
}

/** Vertical touch strip: pitch bend (springs back to centre) or mod wheel (stays). */
export function wheel(label: string, opts: { bipolar: boolean; onChange: (v: number) => void }): HTMLElement {
  const thumb = h('span', { class: 'wheel-thumb' });
  const el = h(
    'div',
    {
      class: `wheel${opts.bipolar ? ' wheel-bipolar' : ''}`,
      role: 'slider',
      tabindex: 0,
      'aria-label': label,
      'aria-valuemin': opts.bipolar ? -100 : 0,
      'aria-valuemax': 100,
    },
    h('span', { class: 'wheel-label', 'aria-hidden': 'true' }, label === 'Pitch bend' ? 'Bend' : 'Mod'),
    thumb,
  );
  let value = 0;
  const set = (v: number) => {
    value = Math.max(opts.bipolar ? -1 : 0, Math.min(1, v));
    const pos = opts.bipolar ? (1 - value) / 2 : 1 - value;
    // Keep the 18 px thumb inside the strip at both ends.
    thumb.style.top = `calc(9px + (100% - 18px) * ${pos.toFixed(3)})`;
    el.setAttribute('aria-valuenow', String(Math.round(value * 100)));
    opts.onChange(value);
  };
  set(0);
  let id = -1;
  const fromY = (e: PointerEvent) => {
    const r = el.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
    return opts.bipolar ? 1 - t * 2 : 1 - t;
  };
  el.addEventListener('pointerdown', (e) => {
    if (id !== -1) return;
    id = e.pointerId;
    el.setPointerCapture(id);
    e.preventDefault();
    set(fromY(e));
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId === id) set(fromY(e));
  });
  const end = (e: PointerEvent) => {
    if (e.pointerId !== id) return;
    id = -1;
    if (opts.bipolar) set(0);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowUp' ? 0.1 : e.key === 'ArrowDown' ? -0.1 : 0;
    if (step) {
      e.preventDefault();
      e.stopPropagation();
      set(value + step);
    }
  });
  el.addEventListener('keyup', (e) => {
    if (opts.bipolar && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) set(0);
  });
  return el;
}

/** Two-axis touch pad driving the X/Y modulation sources. */
export function xyPad(n: number, onChange: (x: number, y: number) => void): HTMLElement {
  const dot = h('span', { class: 'xy-dot' });
  const pad = h(
    'div',
    { class: 'xy', role: 'slider', tabindex: 0, 'aria-label': `XY pad ${n}`, 'aria-valuemin': 0, 'aria-valuemax': 100 },
    h('span', { class: 'xy-label', 'aria-hidden': 'true' }, `X ${n} / Y ${n}`),
    dot,
  );
  let x = 0.5;
  let y = 0.5;
  const set = (nx: number, ny: number) => {
    x = Math.max(0, Math.min(1, nx));
    y = Math.max(0, Math.min(1, ny));
    dot.style.left = `${x * 100}%`;
    dot.style.top = `${(1 - y) * 100}%`;
    pad.setAttribute('aria-valuenow', String(Math.round(x * 100)));
    pad.setAttribute('aria-valuetext', `X ${Math.round(x * 100)}%, Y ${Math.round(y * 100)}%`);
    onChange(x, y);
  };
  set(0.5, 0.5);
  let id = -1;
  const at = (e: PointerEvent) => {
    const r = pad.getBoundingClientRect();
    set((e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height);
  };
  pad.addEventListener('pointerdown', (e) => {
    if (id !== -1) return;
    id = e.pointerId;
    pad.setPointerCapture(id);
    e.preventDefault();
    at(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (e.pointerId === id) at(e);
  });
  const end = (e: PointerEvent) => {
    if (e.pointerId === id) id = -1;
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
  pad.addEventListener('keydown', (e) => {
    const d = e.shiftKey ? 0.01 : 0.05;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, d], ArrowDown: [0, -d] };
    const m = moves[e.key];
    if (m) {
      e.preventDefault();
      e.stopPropagation();
      set(x + m[0], y + m[1]);
    }
  });
  return pad;
}
