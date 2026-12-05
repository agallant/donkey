// The sheet that appears when a recording stops: listen back, then share or save the take as a
// WAV file, or throw it away.

import type { Take } from '../audio/recorder';
import { h } from './dom';

/** A file name for a take: the preset's name and the time it was recorded. */
export function takeFileName(preset: string, when: Date): string {
  const slug =
    preset
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .toLowerCase()
      .slice(0, 40) || 'take';
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}${p(when.getMonth() + 1)}${p(when.getDate())}-${p(when.getHours())}${p(when.getMinutes())}${p(when.getSeconds())}`;
  return `donkey-${slug}-${stamp}.wav`;
}

export function formatSeconds(s: number): string {
  const t = Math.floor(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

export class TakeSheet {
  readonly dialog: HTMLDialogElement;
  private audio = h('audio', { controls: true, class: 'take-audio' }) as HTMLAudioElement;
  private info = h('p', { class: 'hint' });
  private shareBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Share') as HTMLButtonElement;
  private saveLink = h('a', { class: 'btn' }, 'Save') as HTMLAnchorElement;
  private url = '';
  private file: File | null = null;

  constructor() {
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'take-title' },
      h('div', { class: 'sheet-head' }, h('h2', { id: 'take-title' }, 'Recording'), h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Discard')),
      h('div', { class: 'sheet-body' }, this.audio, this.info, h('div', { class: 'btn-row' }, this.shareBtn, this.saveLink)),
    );
    this.shareBtn.addEventListener('click', () => {
      if (this.file) void navigator.share({ files: [this.file] }).catch(() => undefined);
    });
    // Closing the sheet (Discard, Escape or a tap outside) lets the take go.
    this.dialog.addEventListener('close', () => this.release());
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
  }

  show(take: Take, name: string): void {
    this.release();
    this.file = new File([take.wav], name, { type: 'audio/wav' });
    this.url = URL.createObjectURL(take.wav);
    this.audio.src = this.url;
    this.saveLink.href = this.url;
    this.saveLink.download = name;
    const mb = (take.wav.size / 1e6).toFixed(1);
    this.info.textContent = `${formatSeconds(take.seconds)} · ${mb} MB · 24-bit WAV. It isn't kept: share or save it before you close this.`;
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    this.shareBtn.hidden = !(nav.canShare && nav.canShare({ files: [this.file] }));
    this.audio.hidden = this.saveLink.hidden = false;
    this.dialog.showModal();
  }

  /** The take couldn't be made into a file (most likely the device ran out of memory). */
  fail(): void {
    this.release();
    this.audio.hidden = this.shareBtn.hidden = this.saveLink.hidden = true;
    this.info.textContent = 'The take couldn’t be saved: the device may be short of memory. Try a shorter take.';
    this.dialog.showModal();
  }

  private release(): void {
    this.audio.pause();
    this.audio.removeAttribute('src');
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
    this.file = null;
  }
}
