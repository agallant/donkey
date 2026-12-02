// The randomizer sheet: choose what to randomise (oscillators, filters…), how far, and whether
// to nudge the current sound (Mutate) or build a new one (Roll). The dice button in the header
// runs it with these settings; a long press on the dice (or the Presets sheet) opens this sheet.

import { DEFAULT_RANDOM, type RandomOptions, SECTIONS, SECTION_LABELS, type Section, randomize } from '../presets/random';
import { h } from './dom';
import { storage } from './storage';
import type { Store } from './store';

const KEY = 'donkey.v1.randomizer';

function load(): RandomOptions {
  const saved = storage.get<Partial<RandomOptions>>(KEY);
  const sections = Array.isArray(saved?.sections) ? saved.sections.filter((s): s is Section => (SECTIONS as readonly string[]).includes(s)) : null;
  return {
    mode: saved?.mode === 'roll' ? 'roll' : 'mutate',
    amount: typeof saved?.amount === 'number' && saved.amount >= 0 && saved.amount <= 1 ? saved.amount : DEFAULT_RANDOM.amount,
    // A saved empty selection is a choice the user made: keep it (the default is only for a missing or invalid one).
    sections: sections ?? DEFAULT_RANDOM.sections,
  };
}

export class RandomizerDialog {
  readonly dialog: HTMLDialogElement;
  private options = load();
  private modeBtns: HTMLButtonElement[] = [];
  private amount = h('input', { type: 'range', min: 0, max: 100, step: 5, class: 'range', 'aria-label': 'Amount' });
  private amountText = h('output', { class: 'range-value' });
  private sectionBtns = new Map<Section, HTMLButtonElement>();
  private explain = h('p', { class: 'hint', role: 'status' });

  constructor(private store: Store) {
    const modes = [
      { id: 'mutate', label: 'Mutate' },
      { id: 'roll', label: 'Roll new' },
    ] as const;
    this.modeBtns = modes.map((m) => {
      const b = h('button', { type: 'button', class: 'seg-btn', role: 'radio', 'aria-checked': 'false' }, m.label);
      b.addEventListener('click', () => {
        this.options = { ...this.options, mode: m.id };
        this.refresh();
      });
      return b;
    });
    this.amount.addEventListener('input', () => {
      this.options = { ...this.options, amount: Number(this.amount.value) / 100 };
      this.refresh();
    });
    const chips = h(
      'div',
      { class: 'chips', role: 'group', 'aria-label': 'What to randomise' },
      ...SECTIONS.map((s) => {
        const b = h('button', { type: 'button', class: 'btn chip', 'aria-pressed': 'false' }, SECTION_LABELS[s]);
        b.addEventListener('click', () => {
          const on = new Set(this.options.sections);
          if (on.has(s)) on.delete(s);
          else on.add(s);
          this.options = { ...this.options, sections: SECTIONS.filter((x) => on.has(x)) };
          this.refresh();
        });
        this.sectionBtns.set(s, b);
        return b;
      }),
    );
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'random-title' },
      h(
        'div',
        { class: 'sheet-head' },
        h('h2', { id: 'random-title' }, 'Randomizer'),
        h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done'),
      ),
      h(
        'div',
        { class: 'sheet-body' },
        h('h3', { class: 'sheet-sub' }, 'What to change'),
        chips,
        h('h3', { class: 'sheet-sub' }, 'How'),
        h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Mode' }, ...this.modeBtns),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Amount ', this.amountText), this.amount),
        this.explain,
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => this.run() }, '🎲 Randomise'),
        h('p', { class: 'hint' }, 'The dice button in the header does this with these settings. Undo (↶) brings the sound back.'),
      ),
    );
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
    this.refresh();
  }

  private refresh(): void {
    const { mode, amount, sections } = this.options;
    this.modeBtns.forEach((b, i) => b.setAttribute('aria-checked', (i === 0) === (mode === 'mutate') ? 'true' : 'false'));
    this.amount.value = String(Math.round(amount * 100));
    this.amountText.textContent = `${Math.round(amount * 100)}%`;
    for (const [s, b] of this.sectionBtns) b.setAttribute('aria-pressed', sections.includes(s) ? 'true' : 'false');
    this.explain.textContent =
      mode === 'mutate'
        ? 'Nudges the current sound. Low amounts stay close to it; high amounts wander far.'
        : 'Builds new settings for the chosen parts. Higher amounts allow more oscillators, wilder modulation and sharper filters.';
    storage.set(KEY, this.options);
  }

  open(): void {
    this.dialog.showModal();
  }

  /** Randomises with the saved settings as one undoable step. */
  run(): void {
    const { sections, mode } = this.options;
    if (!sections.length) {
      this.explain.textContent = 'Pick at least one thing to change.';
      return;
    }
    const values = randomize(this.store.values, this.options);
    // A full new sound gets a new name; changes to part of the patch keep the preset's.
    const wholeSound = mode === 'roll' && (['osc', 'filter', 'env'] as const).every((s) => sections.includes(s));
    if (wholeSound) this.store.edit(values, 'Random', 'User');
    else this.store.edit(values);
  }
}
