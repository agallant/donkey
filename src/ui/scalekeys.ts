// Scale and chord keys: the sheet behind the keyboard bar's Scale button, and the line that
// button shows. The settings themselves are parameters (key.root, key.scale, key.chord) applied
// in the sound engine (src/dsp/keys.ts), so MIDI and a DAW's notes follow them too.

import { CHORD_NAMES, KEY_NAMES, SCALE_NAMES } from '../dsp/keys';
import { pi } from '../dsp/params';
import { select } from './controls';
import { h } from './dom';
import type { Store } from './store';

/** What the Scale button says: "Scale" when everything is off, else e.g. "D Minor · Triad". */
export function keysSummary(values: ArrayLike<number>): string {
  const scale = values[pi('key.scale')];
  const chord = values[pi('key.chord')];
  const parts: string[] = [];
  if (scale > 0) parts.push(`${KEY_NAMES[values[pi('key.root')]] ?? ''} ${SCALE_NAMES[scale] ?? ''}`);
  if (chord > 0) parts.push(CHORD_NAMES[chord] ?? '');
  return parts.length ? parts.join(' · ') : 'Scale';
}

/** Key, scale and chord pickers in a row (the Scale sheet and the Play tab's Voice panel). */
export function keysRow(store: Store, group: string): HTMLElement {
  return h(
    'div',
    { class: 'row' },
    select(store, 'key.root', { group }),
    select(store, 'key.scale', { group }),
    select(store, 'key.chord', { group }),
  );
}

export class ScaleSheet {
  readonly dialog: HTMLDialogElement;

  constructor(store: Store) {
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'scale-title' },
      h('div', { class: 'sheet-head' }, h('h2', { id: 'scale-title' }, 'Scale and chords'), h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done')),
      h(
        'div',
        { class: 'sheet-body' },
        keysRow(store, 'Scale keys'),
        h(
          'p',
          { class: 'hint' },
          'With a scale on, every key plays a note of it: shaded keys play the scale note below them. A chord plays from one finger and fits the scale (in C Major, a Triad on D is D minor). Works for a MIDI keyboard and, in the plugin, for your DAW’s notes too. Stays as it is when you change presets.',
        ),
        h(
          'div',
          { class: 'btn-row' },
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                store.setId('key.scale', 0);
                store.setId('key.chord', 0);
              },
            },
            'Turn off',
          ),
        ),
      ),
    );
  }

  open(): void {
    this.dialog.showModal();
  }
}
