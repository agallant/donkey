// Pattern picker (browse and apply the factory step patterns) and the pattern chain panel.

import { FACTORY_PATTERNS, PATTERN_TAGS } from '../dsp/patterns';
import { CHAIN_SLOTS, pi } from '../dsp/params';
import { applyPattern, currentPatternName } from '../presets/pattern-apply';
import { knob, panel, row, select, toggle } from './controls';
import { h } from './dom';
import type { Store } from './store';

export class PatternDialog {
  readonly dialog: HTMLDialogElement;
  private list = h('div', { class: 'preset-list' });
  private filters = new Set<string>();
  private chipRow = h('div', { class: 'chips chips-scroll', role: 'group', 'aria-label': 'Filter patterns' });

  constructor(private store: Store) {
    this.chipRow.append(
      ...PATTERN_TAGS.map((t) => {
        const b = h('button', { type: 'button', class: 'btn chip', 'aria-pressed': 'false' }, t);
        b.addEventListener('click', () => {
          if (this.filters.delete(t)) b.setAttribute('aria-pressed', 'false');
          else {
            this.filters.add(t);
            b.setAttribute('aria-pressed', 'true');
          }
          this.render();
        });
        return b;
      }),
    );
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'patterns-title' },
      h(
        'div',
        { class: 'sheet-head' },
        h('h2', { id: 'patterns-title' }, 'Patterns'),
        h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done'),
      ),
      h(
        'div',
        { class: 'sheet-body' },
        h('p', { class: 'hint' }, 'A pattern sets the sequencer only (steps, speed, swing, mode), so it works with any sound. Undo (↶) puts yours back.'),
        this.chipRow,
        this.list,
      ),
    );
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
  }

  open(): void {
    this.render();
    this.dialog.showModal();
  }

  private render(focusName?: string): void {
    const current = currentPatternName(this.store.values);
    this.list.replaceChildren();
    const shown = FACTORY_PATTERNS.filter((p) => [...this.filters].every((t) => p.tags.includes(t)));
    const ul = h('ul', { class: 'preset-group' });
    let refocus: HTMLElement | undefined;
    for (const p of shown) {
      const btn = h(
        'button',
        { type: 'button', class: 'preset-item', 'aria-current': p.name === current ? 'true' : 'false' },
        h('span', { class: 'preset-title' }, p.name),
        h('span', { class: 'preset-tags' }, `${p.mode} · ${p.rate} · ${p.tags.join(' · ')}`),
      );
      btn.addEventListener('click', () => {
        this.store.editParams(applyPattern(this.store.values, p.name));
        this.render(p.name);
      });
      ul.append(h('li', {}, btn));
      if (p.name === focusName) refocus = btn;
    }
    this.list.append(shown.length ? ul : h('p', { class: 'hint' }, 'No patterns match.'));
    // Rebuilding the list drops the focused button: put focus back for keyboard users.
    refocus?.focus();
  }
}

/** Chain panel: play several patterns in turn, each for a number of passes. */
export function chainPanel(store: Store): HTMLElement {
  const g = 'Chain';
  const rows: HTMLElement[] = [];
  for (let s = 1; s <= CHAIN_SLOTS; s++) {
    const label = h('span', { class: 'chain-slot' }, String.fromCharCode(64 + s));
    const r = row(label, select(store, `arp.chain.s${s}.pat`, { group: `${g} ${String.fromCharCode(64 + s)}`, label: 'Pattern' }), knob(store, `arp.chain.s${s}.rep`, { group: `${g} ${String.fromCharCode(64 + s)}` }));
    r.classList.add('chain-row');
    rows.push(r);
  }
  const len = pi('arp.chain.len');
  store.watch(len, (v) => rows.forEach((r, i) => (r.hidden = i >= v)));
  return panel(
    'Pattern chain',
    { headerExtra: [toggle(store, 'arp.chain.on', { group: g })] },
    h(
      'div',
      { class: 'panel-body' },
      row(knob(store, 'arp.chain.len', { group: g })),
      ...rows,
      h('p', { class: 'hint' }, 'Plays the slots in order, each for its number of passes, then loops. Each slot plays in its own pattern\'s mode, speed and swing; "Current" uses the arpeggiator settings above. Needs the arpeggiator mode on.'),
    ),
  );
}
