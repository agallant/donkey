// MIDI learn on screen: the panel in About (shown once a MIDI device is connected) and the bar
// along the bottom while learn mode is on, when tapping a knob picks it instead of moving it.

import { h } from './dom';
import { type MidiLearn, paramName } from './midilearn';

/** The About section: start learning, and the pairings made so far. */
export function learnPanel(learn: MidiLearn, start: () => void): HTMLElement {
  const list = h('ul', { class: 'learn-list' });
  const clearBtn = h('button', { type: 'button', class: 'btn', onclick: () => learn.clear() }, 'Forget all');
  const render = () => {
    list.replaceChildren(
      ...[...learn.map]
        .sort((a, b) => a[0] - b[0])
        .map(([cc, id]) =>
          h('li', {}, h('span', {}, `CC ${cc} → ${paramName(id)}`), h('button', { type: 'button', class: 'btn', 'aria-label': `Forget CC ${cc}`, onclick: () => learn.forget(cc) }, '×')),
        ),
    );
    clearBtn.hidden = learn.map.size === 0;
  };
  learn.onChange(render);
  render();
  return h(
    'div',
    { class: 'learn-panel' },
    h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: start }, 'MIDI learn'), clearBtn),
    h('p', { class: 'hint' }, 'Tie your controller’s knobs and faders to knobs here: tap MIDI learn, tap a knob, move a control. Pairings stay on this device for every patch.'),
    list,
  );
}

/** The learn-mode bar, and tap-to-pick on knobs while it's up. */
export function learnBar(learn: MidiLearn, root: HTMLElement): HTMLElement {
  const text = h('span', { role: 'status' });
  const bar = h('div', { class: 'toast learn-bar' }, text, h('button', { type: 'button', class: 'btn btn-primary', onclick: () => learn.setActive(false) }, 'Done'));
  bar.hidden = true;
  let marked: Element | null = null;
  const render = () => {
    bar.hidden = !learn.active;
    root.classList.toggle('midi-learn', learn.active);
    marked?.classList.remove('learn-target');
    marked = learn.target ? root.querySelector(`.knob[data-param="${CSS.escape(learn.target)}"]`) : null;
    marked?.classList.add('learn-target');
    if (learn.target) text.textContent = `${paramName(learn.target)}: now move a control`;
    else if (learn.last) text.textContent = `CC ${learn.last.cc} → ${paramName(learn.last.id)}. Tap another knob, or Done.`;
    else text.textContent = 'Tap a knob, then move a control on your MIDI device.';
  };
  learn.onChange(render);
  // In learn mode a tap on a knob picks it; it doesn't turn it.
  root.addEventListener(
    'pointerdown',
    (e) => {
      if (!learn.active) return;
      const knob = (e.target as Element | null)?.closest?.('.knob[data-param]');
      if (!knob) return;
      e.preventDefault();
      e.stopPropagation();
      learn.select((knob as HTMLElement).dataset.param ?? '');
    },
    { capture: true },
  );
  root.addEventListener(
    'keydown',
    (e) => {
      if (!learn.active || (e.key !== 'Enter' && e.key !== ' ')) return;
      const knob = (e.target as Element | null)?.closest?.('.knob[data-param]');
      if (!knob) return;
      e.preventDefault();
      learn.select((knob as HTMLElement).dataset.param ?? '');
    },
    { capture: true },
  );
  return bar;
}
