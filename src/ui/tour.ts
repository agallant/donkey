// First-run guided tour: a few cards, each pointing at one part of the screen (the keys, the
// preset name, the dice, the sections, the menu). It shows once, on the first visit, and the menu
// can start it again. Nothing is blocked while it runs: the card sits beside what it points at,
// and everything still works (play the keys it points at, say).

import { h } from './dom';

export interface TourStep {
  /** What the card points at; none (or one that isn't on screen) centres the card. */
  target?: string;
  title: string;
  text: string;
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    title: 'Welcome to Donkey',
    text: 'A synth in your pocket. Here’s a quick look around: six cards, and you can skip at any time.',
  },
  {
    target: '.perform',
    title: 'Play',
    text: 'Tap or slide on the keys. − and + change octave, Hold keeps notes ringing, and ● records what you play. On a computer, the A to L keys play too.',
  },
  {
    target: '.preset-name',
    title: 'Pick a sound',
    text: 'Tap the name to browse every preset by category and tag, and to save your own. ‹ and › step through them one by one.',
  },
  {
    target: '[aria-label="Randomize sound"]',
    title: 'Roll something new',
    text: 'The dice make a new sound. Press and hold them to choose what changes. Undo (↶) brings back the one before.',
  },
  {
    target: '.tabs',
    title: 'Shape it',
    text: 'Each tab is one part of the synth: oscillators, filters, envelopes, LFOs, modulation, effects and the sequencer.',
  },
  {
    target: '[aria-label="Menu and help"]',
    title: 'Menu and help',
    text: 'MIDI keyboards, tuning, exporting presets and recordings, and this tour again, any time.',
  },
];

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

const MARGIN = 12;
const GAP = 10;

/**
 * Where the card goes: below what it points at if it fits, else above, else whichever side has
 * more room (overlapping the target a little rather than leaving the screen). Centred with no target.
 */
export function placeCard(target: Box | null, card: { width: number; height: number }, view: { width: number; height: number }): { top: number; left: number } {
  const clampLeft = (x: number) => Math.max(MARGIN, Math.min(view.width - card.width - MARGIN, x));
  const clampTop = (y: number) => Math.max(MARGIN, Math.min(view.height - card.height - MARGIN, y));
  if (!target) return { top: clampTop((view.height - card.height) / 2), left: clampLeft((view.width - card.width) / 2) };
  const left = clampLeft(target.left + target.width / 2 - card.width / 2);
  const below = target.top + target.height + GAP;
  const above = target.top - GAP - card.height;
  if (below + card.height <= view.height - MARGIN) return { top: below, left };
  if (above >= MARGIN) return { top: above, left };
  const roomBelow = view.height - (target.top + target.height);
  return { top: clampTop(roomBelow >= target.top ? below : above), left };
}

/** The tour's overlay. `root` is searched for each step's target. */
export class Tour {
  readonly el: HTMLElement;
  private ring = h('div', { class: 'tour-ring', 'aria-hidden': 'true' });
  private title = h('h2', { id: 'tour-title', class: 'tour-title' });
  private text = h('p', { id: 'tour-text' });
  private count = h('span', { class: 'tour-count' });
  private back = h('button', { type: 'button', class: 'btn' }, 'Back') as HTMLButtonElement;
  private next = h('button', { type: 'button', class: 'btn btn-primary' }, 'Next') as HTMLButtonElement;
  private card: HTMLElement;
  private i = 0;
  private steps: TourStep[] = [];
  private returnFocus: HTMLElement | null = null;
  // Follows the pointed-at element's size (the keyboard hiding, a panel opening).
  private watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.place());

  constructor(
    private root: HTMLElement,
    private onEnd: () => void = () => undefined,
    steps: readonly TourStep[] = TOUR_STEPS,
  ) {
    this.steps = steps.slice();
    const skip = h('button', { type: 'button', class: 'btn tour-skip' }, 'Skip tour');
    this.card = h(
      'div',
      { class: 'tour-card', role: 'dialog', 'aria-labelledby': 'tour-title', 'aria-describedby': 'tour-text' },
      this.title,
      this.text,
      h('div', { class: 'tour-foot' }, this.count, skip, this.back, this.next),
    );
    this.el = h('div', { class: 'tour', hidden: true }, this.ring, this.card);
    skip.addEventListener('click', () => this.stop());
    this.back.addEventListener('click', () => this.show(this.i - 1));
    this.next.addEventListener('click', () => (this.i >= this.steps.length - 1 ? this.stop() : this.show(this.i + 1)));
    // Escape ends the tour wherever focus is (the app stays usable around it),
    // but an open dialog keeps Escape for itself.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || this.el.hidden || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      this.stop();
    });
    const follow = () => {
      if (!this.el.hidden) this.place();
    };
    window.addEventListener('resize', follow);
    window.addEventListener('scroll', follow, true);
  }

  get running(): boolean {
    return !this.el.hidden;
  }

  start(): void {
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.el.hidden = false;
    this.show(0);
  }

  stop(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.watch?.disconnect();
    this.onEnd();
    this.returnFocus?.focus?.();
  }

  /** What step `i` points at, if it's on screen. */
  private target(i: number): HTMLElement | null {
    const sel = this.steps[i]?.target;
    const el = sel ? this.root.querySelector<HTMLElement>(sel) : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? el : null;
  }

  private show(i: number): void {
    // A step whose target is hidden on this screen (or this host) is passed over.
    const dir = i < this.i ? -1 : 1;
    while (i > 0 && i < this.steps.length - 1 && this.steps[i].target && !this.target(i)) i += dir;
    this.i = Math.max(0, Math.min(this.steps.length - 1, i));
    const s = this.steps[this.i];
    this.title.textContent = s.title;
    this.text.textContent = s.text;
    this.count.textContent = `${this.i + 1} of ${this.steps.length}`;
    this.back.hidden = this.i === 0;
    this.next.textContent = this.i === this.steps.length - 1 ? 'Done' : 'Next';
    const t = this.target(this.i);
    t?.scrollIntoView({ block: 'nearest' });
    this.watch?.disconnect();
    if (t) this.watch?.observe(t);
    this.place();
    this.next.focus();
  }

  private place(): void {
    if (this.el.hidden) return;
    const t = this.target(this.i);
    const view = { width: window.innerWidth, height: window.innerHeight };
    let box: Box | null = null;
    if (t) {
      const r = t.getBoundingClientRect();
      const pad = 4;
      box = { top: r.top - pad, left: r.left - pad, width: r.width + pad * 2, height: r.height + pad * 2 };
      Object.assign(this.ring.style, { top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px` });
    }
    this.ring.hidden = !t;
    const c = this.card.getBoundingClientRect();
    const at = placeCard(box, { width: c.width, height: c.height }, view);
    this.card.style.top = `${at.top}px`;
    this.card.style.left = `${at.left}px`;
  }
}
