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

/**
 * Beats in one pass: through the pattern, or through the whole chain when it's on. Swing makes odd
 * steps (counted from 1, across passes and chain slots) longer and even ones shorter, so a pass with
 * an odd number of steps doesn't last exactly steps × step length.
 */
export function passBeats(v: ArrayLike<number>): number {
  let n = 0;
  let beats = 0;
  const run = (steps: number, len: number, swing: number) => {
    for (let i = 0; i < steps; i++) beats += len * (++n % 2 === 1 ? 1 + swing : 1 - swing);
  };
  const ownSteps = Math.max(1, v[pi('arp.steps')]);
  const ownLen = DIVISIONS[v[pi('arp.rate')]][1];
  const ownSwing = v[pi('arp.swing')];
  if (v[pi('arp.chain.on')] < 0.5) {
    run(ownSteps, ownLen, ownSwing);
    return beats;
  }
  const len = Math.max(1, v[pi('arp.chain.len')]);
  for (let s = 1; s <= len; s++) {
    const pat = patternData(CHAIN_PATTERNS[v[pi(`arp.chain.s${s}.pat`)]]);
    for (let r = 0; r < v[pi(`arp.chain.s${s}.rep`)]; r++) {
      if (pat) run(Math.max(1, pat.steps), pat.beats, pat.swing);
      else run(ownSteps, ownLen, ownSwing);
    }
  }
  return beats;
}

/** The shortest length in BARS that holds one whole pass (the longest when none does). */
export function defaultBars(v: ArrayLike<number>): number {
  const bars = passBeats(v) / 4;
  return BARS.find((b) => b >= bars - 1e-9) ?? BARS[BARS.length - 1];
}

/**
 * `exportPattern` in slices: yields how far through it is (0..1) so the caller can let the page draw
 * between slices, and returns the file.
 */
export function* exportPatternSteps(values: ArrayLike<number>, keys: readonly number[], bars: number, name: string, rnd: () => number = Math.random): Generator<number, Uint8Array, void> {
  const synth = new Synth(48000, rnd);
  synth.setAll(values);
  const tempo = values[pi('global.tempo')];
  const seconds = (bars * 4 * 60) / tempo;
  const notes = yield* synth.recordArpSteps(keys, seconds);
  return midiFile(notes, tempo, name, 0, seconds);
}

/** The pattern as a MIDI file: `bars` of 4/4 at the patch's tempo, holding `keys`. */
export function exportPattern(values: ArrayLike<number>, keys: readonly number[], bars: number, name: string, rnd: () => number = Math.random): Uint8Array {
  const run = exportPatternSteps(values, keys, bars, name, rnd);
  let r = run.next();
  while (!r.done) r = run.next();
  return r.value;
}

export class MidiExportSheet {
  readonly dialog: HTMLDialogElement;
  private bars = h('select', { class: 'select', 'aria-label': 'Length' });
  private hold = h('select', { class: 'select', 'aria-label': 'Notes held' });
  private saveBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Save MIDI file');
  private shareBtn = h('button', { type: 'button', class: 'btn' }, 'Share…');
  private status = h('p', { class: 'hint', role: 'status' });
  /** Bumped when the sheet opens or closes, so an export still running for an earlier visit stops. */
  private session = 0;
  private busy = false;
  /** The last file made, so a share that the browser refused can be tried again without waiting. */
  private made: { key: string; file: File } | null = null;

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
    this.saveBtn.addEventListener('click', () => void this.save(false));
    this.shareBtn.addEventListener('click', () => void this.save(true));
    this.dialog.addEventListener('close', () => this.stop());
  }

  open(): void {
    this.stop();
    this.made = null;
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

  /** Stops an export in progress and makes the buttons usable again. */
  private stop(): void {
    this.session++;
    if (this.busy) {
      this.busy = false;
      this.saveBtn.disabled = this.shareBtn.disabled = false;
      this.status.textContent = '';
    }
  }

  private async save(share: boolean): Promise<void> {
    if (this.busy) return;
    const values = Float32Array.from(this.store.values);
    const keys = HOLDS[Number(this.hold.value)]?.[1] ?? HOLDS[0][1];
    const bars = Number(this.bars.value);
    const title = this.store.name;
    const name = `${title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'pattern'}.mid`;
    const key = JSON.stringify([Array.from(values), keys, bars, title]);
    let file = this.made?.key === key ? this.made.file : null;
    if (!file) {
      const session = this.session;
      this.busy = true;
      this.saveBtn.disabled = this.shareBtn.disabled = true;
      this.status.textContent = 'Making the file…';
      // A long pattern takes a while to play through: do it in slices so the page keeps drawing.
      const run = exportPatternSteps(values, keys, bars, title);
      let slice = performance.now();
      let r = run.next();
      while (!r.done) {
        if (performance.now() - slice > 12) {
          this.status.textContent = `Making the file… ${Math.round(r.value * 100)}%`;
          await new Promise((done) => setTimeout(done, 0));
          if (session !== this.session) return;
          slice = performance.now();
        }
        r = run.next();
      }
      this.busy = false;
      this.saveBtn.disabled = this.shareBtn.disabled = false;
      file = new File([r.value as BlobPart], name, { type: 'audio/midi' });
      this.made = { key, file };
    }
    if (share) {
      this.status.textContent = '';
      try {
        await navigator.share({ files: [file] });
      } catch (e) {
        // Safari only shares straight from a tap, and making the file may have taken too long.
        if (e instanceof DOMException && e.name === 'NotAllowedError') this.status.textContent = 'The file is ready: tap Share… again.';
      }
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
