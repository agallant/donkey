// "Export MIDI": what the arpeggiator or step sequencer plays, as a MIDI file to drag into a DAW.
// A silent copy of the synth plays the pattern (swing, chance, ratchets, ties and the pattern
// chain included), so the file holds what you hear.

import { ArpMode } from '../dsp/arp';
import { midiFile } from '../dsp/midifile';
import { ARP_MODES, CHAIN_PATTERNS, DIVISIONS, pi } from '../dsp/params';
import { patternData } from '../dsp/patterns';
import { Synth } from '../dsp/synth';
import { h } from './dom';
import type { Store } from './store';

/** Notes the export holds down, from middle C. */
export const HOLDS = [
  ['One key (C)', [60]],
  ['C minor chord', [60, 63, 67]],
  ['C major chord', [60, 64, 67]],
  ['C minor 7th', [60, 63, 67, 70]],
] as const;

export const BARS = [1, 2, 4, 8, 16] as const;

/** Beats in one pass: through the pattern, or through the whole chain when it's on. */
export function passBeats(v: ArrayLike<number>): number {
  const own = () => v[pi('arp.steps')] * DIVISIONS[v[pi('arp.rate')]][1];
  if (v[pi('arp.chain.on')] < 0.5) return own();
  let beats = 0;
  const len = Math.max(1, v[pi('arp.chain.len')]);
  for (let s = 1; s <= len; s++) {
    const pat = patternData(CHAIN_PATTERNS[v[pi(`arp.chain.s${s}.pat`)]]);
    beats += v[pi(`arp.chain.s${s}.rep`)] * (pat ? pat.steps * pat.beats : own());
  }
  return beats;
}

/** The shortest length in BARS that holds one whole pass (the longest when none does). */
export function defaultBars(v: ArrayLike<number>): number {
  const bars = passBeats(v) / 4;
  return BARS.find((b) => b >= bars - 1e-9) ?? BARS[BARS.length - 1];
}

/** The pattern as a MIDI file: `bars` of 4/4 at the patch's tempo, holding `keys`. */
export function exportPattern(values: ArrayLike<number>, keys: readonly number[], bars: number, name: string, rnd: () => number = Math.random): Uint8Array {
  const synth = new Synth(48000, rnd);
  synth.setAll(values);
  const tempo = values[pi('global.tempo')];
  const notes = synth.recordArp(keys, (bars * 4 * 60) / tempo);
  return midiFile(notes, tempo, name);
}

export class MidiExportSheet {
  readonly dialog: HTMLDialogElement;
  private bars = h('select', { class: 'select', 'aria-label': 'Length' });
  private hold = h('select', { class: 'select', 'aria-label': 'Notes held' });
  private saveBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Save MIDI file');
  private shareBtn = h('button', { type: 'button', class: 'btn' }, 'Share…');
  private status = h('p', { class: 'hint', role: 'status' });

  constructor(private store: Store) {
    for (const b of BARS) this.bars.append(h('option', { value: b }, `${b} bar${b === 1 ? '' : 's'}`));
    HOLDS.forEach(([label], i) => this.hold.append(h('option', { value: i }, label)));
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'midi-title' },
      h('div', { class: 'sheet-head' }, h('h2', { id: 'midi-title' }, 'Export MIDI'), h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done')),
      h(
        'div',
        { class: 'sheet-body' },
        h('p', { class: 'hint' }, 'Saves what the arpeggiator or step sequencer plays as a MIDI file, at this patch’s tempo, to drag into a DAW. Swing, chance, repeats, ties and the pattern chain are played out just as you hear them. Parts on an arp of their own aren’t included.'),
        h('div', { class: 'midi-fields' }, h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Length'), this.bars), h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Notes held'), this.hold)),
        h('div', { class: 'btn-row' }, this.saveBtn, this.shareBtn),
        this.status,
      ),
    );
    this.saveBtn.addEventListener('click', () => this.save(false));
    this.shareBtn.addEventListener('click', () => this.save(true));
  }

  open(): void {
    const v = this.store.values;
    this.bars.value = String(defaultBars(v));
    // The step sequencer plays one key; an arpeggio needs a chord to move through.
    this.hold.value = v[pi('arp.mode')] === ArpMode.seq ? '0' : '1';
    const off = v[pi('arp.mode')] === ArpMode.off;
    this.saveBtn.disabled = this.shareBtn.disabled = off;
    this.status.textContent = off ? `The arpeggiator is off: pick a mode (${ARP_MODES.slice(1).join(', ')}) on the Play tab first.` : '';
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    this.shareBtn.hidden = !(nav.canShare && nav.canShare({ files: [new File([], 'x.mid', { type: 'audio/midi' })] }));
    this.dialog.showModal();
  }

  private save(share: boolean): void {
    const v = this.store.values;
    const keys = HOLDS[Number(this.hold.value)]?.[1] ?? HOLDS[0][1];
    const bytes = exportPattern(v, keys, Number(this.bars.value), this.store.name);
    const name = `${this.store.name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'pattern'}.mid`;
    const file = new File([bytes as BlobPart], name, { type: 'audio/midi' });
    if (share) {
      void navigator.share({ files: [file] }).catch(() => undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.status.textContent = `Saved ${name}.`;
  }
}
