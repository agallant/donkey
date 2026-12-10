// Device setting for microtuning: equal temperament unless the player picks a built-in scale or
// loads a Scala .scl file. It applies to every patch on this device, like the MIDI settings.

import { SCALES, type Scale, builtinIndex, cleanScale, parseScl, tuningTable } from '../dsp/tuning';
import { h } from './dom';
import { storage } from './storage';

export const TUNING_KEY = 'donkey.tuning';
const KEY = TUNING_KEY;
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

export interface TuningSetting {
  scale: Scale | null;
  root: number;
}

/** A tuning setting as saved (on the device, or with a plugin project), checked. */
export function cleanTuningSetting(saved: unknown): TuningSetting {
  const s = saved && typeof saved === 'object' ? (saved as Record<string, unknown>) : null;
  const root = s && Number.isInteger(s.root) && (s.root as number) >= 0 && (s.root as number) < 12 ? (s.root as number) : 0;
  return { scale: s ? cleanScale(s.scale) : null, root };
}

/** The tuning saved on this device. */
export function loadTuningSetting(): TuningSetting {
  return cleanTuningSetting(storage.get<unknown>(KEY));
}

/** Each key's pitch under a tuning, or null for equal temperament. */
export function tuningPitches(t: TuningSetting): Float32Array | null {
  return t.scale ? tuningTable(t.scale, t.root) : null;
}

/** `initial` is the tuning to show (the device's, unless the plugin's project has its own). */
export function tuningPanel(onChange: (pitches: Float32Array | null, setting: TuningSetting) => void, initial = loadTuningSetting()): HTMLElement {
  let setting = initial;
  const scaleSel = h('select', { id: 'tuning-scale', class: 'select' }) as HTMLSelectElement;
  const rootSel = h('select', { id: 'tuning-root', class: 'select' }, ...NOTE_NAMES.map((n, i) => h('option', { value: String(i) }, n))) as HTMLSelectElement;
  const rootRow = h('div', { class: 'midi-settings' }, h('label', { for: 'tuning-root' }, 'Root'), rootSel);
  const status = h('p', { class: 'hint', role: 'status' });
  const file = h('input', { type: 'file', accept: '.scl,text/plain', hidden: true }) as HTMLInputElement;

  const fill = () => {
    scaleSel.replaceChildren(h('option', { value: 'equal' }, 'Equal (12-TET)'), ...SCALES.map((s, i) => h('option', { value: `b${i}` }, s.name)));
    const builtin = setting.scale ? builtinIndex(setting.scale) : -1;
    if (setting.scale && builtin < 0) scaleSel.append(h('option', { value: 'file' }, setting.scale.name));
    scaleSel.append(h('option', { value: 'load' }, 'Load a Scala file…'));
    scaleSel.value = !setting.scale ? 'equal' : builtin >= 0 ? `b${builtin}` : 'file';
    rootSel.value = String(setting.root);
    rootRow.hidden = !setting.scale;
  };
  // Bumped by every scale choice and file read, so a slow read can't undo a later choice.
  let generation = 0;
  const apply = (next: TuningSetting) => {
    setting = next;
    storage.set(KEY, next.scale ? next : null);
    fill();
    onChange(tuningPitches(next), next);
  };

  scaleSel.addEventListener('change', () => {
    status.textContent = '';
    const v = scaleSel.value;
    if (v === 'load') {
      fill(); // back to the current choice until a file is read
      file.click();
    } else if (v === 'equal') {
      generation++;
      apply({ scale: null, root: setting.root });
    } else if (v.startsWith('b')) {
      generation++;
      apply({ scale: SCALES[Number(v.slice(1))], root: setting.root });
    }
  });
  rootSel.addEventListener('change', () => apply({ scale: setting.scale, root: Number(rootSel.value) }));
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    const mine = ++generation;
    if (f.size > 256e3) {
      status.textContent = 'That file is too big for a scale.';
      return;
    }
    f.text()
      .then((text) => {
        if (mine !== generation) return;
        const scale = parseScl(text, f.name.replace(/\.scl$/i, ''));
        apply({ scale, root: setting.root });
        status.textContent = `Loaded ${scale.name} (${scale.cents.length} steps).`;
      })
      .catch((err: unknown) => {
        if (mine !== generation) return;
        // parseScl's errors are written for the player; a failed read isn't.
        status.textContent = err instanceof Error && !(err instanceof DOMException) ? err.message : 'That file couldn’t be read.';
      });
  });
  fill();

  return h(
    'div',
    {},
    h('div', { class: 'midi-settings' }, h('label', { for: 'tuning-scale' }, 'Tuning'), scaleSel),
    rootRow,
    file,
    h(
      'p',
      { class: 'hint' },
      'Equal temperament unless you choose otherwise. Each key plays the next step of the scale, starting from the root (which keeps its usual pitch), so a 12-step scale keeps the keyboard’s layout. It applies to every preset on this device.',
    ),
    status,
  );
}
