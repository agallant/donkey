// The Morph panel: pick another preset for the sound to morph into, then the Morph knob (and
// whatever Morph By follows: the mod wheel, a macro, an XY pad, Aux) blends every setting from this
// sound to that one. "Keep this blend" makes the sound where the knob is into a sound of its own.

import { morphBlend, morphPosition, pi } from '../dsp/params';
import { type Patch, patchToValues } from '../presets/patch';
import { knob, panel, row, select } from './controls';
import { h } from './dom';
import type { Store } from './store';

/** Every setting `at` (0..1) of the way from `a` to `b`, as the engine blends them. */
export const blend = morphBlend;

/**
 * `morphAt` says how far into the target the sound plays now (the Morph knob plus what Morph By
 * follows); without it, the knob and the macros alone.
 */
export function morphPanel(
  store: Store,
  presets: () => readonly { group: string; patches: readonly Patch[] }[],
  morphAt: () => number = () => morphPosition(store.values, { wheel: 0, aux: 0, xy: [0.5, 0.5] }),
): HTMLElement {
  const g = 'Morph';
  const pick = h('select', { class: 'select', id: 'morph-target' }) as HTMLSelectElement;
  /** What each option stands for, by its value. */
  let choices = new Map<string, Patch>();
  const fill = () => {
    choices = new Map();
    const opts: Node[] = [h('option', { value: '' }, 'Nothing (off)')];
    const current = store.morph;
    if (current) opts.push(h('option', { value: 'current' }, current.name));
    presets().forEach(({ group, patches }, gi) => {
      if (!patches.length) return;
      const og = h('optgroup', { label: group });
      patches.forEach((p, i) => {
        const v = `${gi}:${i}`;
        choices.set(v, p);
        og.append(h('option', { value: v }, p.name));
      });
      opts.push(og);
    });
    pick.replaceChildren(...opts);
    pick.value = current ? 'current' : '';
  };
  pick.addEventListener('focus', fill);
  pick.addEventListener('change', () => {
    const p = choices.get(pick.value);
    if (pick.value === 'current') return;
    store.setMorph(p ? { name: p.name, values: patchToValues(p) } : null);
  });

  const keep = h('button', { type: 'button', class: 'btn' }, 'Keep this blend') as HTMLButtonElement;
  keep.addEventListener('click', () => {
    const m = store.morph;
    if (!m) return;
    // Where it plays now, Morph By's control included, so what's kept is what's heard.
    const values = blend(store.values, m.values, morphAt());
    values[pi('morph.amount')] = 0;
    store.keepMorph(values);
  });
  const amount = knob(store, 'morph.amount', { group: g });
  const by = select(store, 'morph.src', { group: g });
  const status = h('p', { class: 'hint', role: 'status' });
  const show = () => {
    fill();
    const on = !!store.morph;
    keep.disabled = !on;
    amount.classList.toggle('is-off', !on);
    status.textContent = on ? `Morphing into ${store.morph?.name}. Only this sound’s own custom tables and recordings play.` : 'Pick a preset to morph into, then turn Morph.';
  };
  store.onMorph(show);
  store.onPatch(show);
  show();
  return panel(
    g,
    {},
    h(
      'div',
      { class: 'panel-body' },
      row(h('label', { class: 'field', for: 'morph-target' }, h('span', { class: 'field-label' }, 'Morph into'), pick)),
      row(amount, by),
      h('div', { class: 'btn-row' }, keep),
      status,
      h('p', { class: 'hint' }, 'Every knob glides from this sound to that one; switches and choices change halfway. Morph By adds the mod wheel, a macro, an XY pad or Aux to the knob. The target is saved with the patch, and a DAW can automate Morph.'),
    ),
  );
}
