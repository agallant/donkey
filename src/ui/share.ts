// "Share sound": the current sound as a link and a QR code. Whoever opens the link hears it.

import type { Patch } from '../presets/patch';
import { MAX_PACKED, packSound, shareLink } from '../presets/share';
import { isSample } from '../dsp/grains';
import { h, svg } from './dom';

/** The live app, which links made inside the plugin point to (the plugin's own page isn't reachable from elsewhere). */
export const LIVE_URL = 'https://agallant.github.io/donkey/';
/** Longest link drawn as a QR code: beyond this the code gets too dense for a phone camera to read off a screen. */
export const MAX_QR_LINK = 2000;

/** Where links made on this page point: this app's own address, or the live app inside the plugin. */
export function shareBase(inPlugin: boolean, loc: Pick<Location, 'origin' | 'protocol'>, basePath: string): string {
  if (inPlugin || !/^https?:$/.test(loc.protocol)) return LIVE_URL;
  return loc.origin + basePath;
}

/** A QR code for `text` as an SVG with a quiet zone, dark on light whatever the theme (scanners expect that). */
async function qrCode(text: string): Promise<SVGSVGElement> {
  // Loaded only when someone shares, so it costs nothing at start-up.
  const { encode } = await import('uqr');
  const qr = encode(text, { ecc: 'L', border: 0 });
  const q = 4;
  const n = qr.size + q * 2;
  let d = '';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) if (qr.data[y][x]) d += `M${x + q} ${y + q}h1v1h-1z`;
  }
  const el = svg('svg', { viewBox: `0 0 ${n} ${n}`, class: 'share-qr', role: 'img', 'shape-rendering': 'crispEdges' });
  el.setAttribute('aria-label', 'QR code for the link');
  el.append(svg('rect', { width: n, height: n, fill: '#fff' }), svg('path', { d, fill: '#000' }));
  return el;
}

export class ShareSheet {
  readonly dialog: HTMLDialogElement;
  private title = h('h2', { id: 'share-title' }, 'Share sound');
  private qr = h('div', { class: 'share-qr-box' });
  private link = h('input', { type: 'text', class: 'input share-link', readonly: true, 'aria-label': 'Link to this sound' });
  private copyBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Copy link');
  private shareBtn = h('button', { type: 'button', class: 'btn' }, 'Share…');
  private status = h('p', { class: 'hint', role: 'status' });
  private name = '';
  /** Counts openings, so a link still being made for an earlier opening doesn't land in a later one. */
  private session = 0;

  constructor(
    private snapshot: () => Patch,
    private base: string,
  ) {
    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'share-title' },
      h('div', { class: 'sheet-head' }, this.title, h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done')),
      h(
        'div',
        { class: 'sheet-body share-body' },
        h('p', { class: 'hint' }, 'Anyone who opens this link hears this sound in Donkey, on any device: scan the code with a phone, or send the link. The sound travels inside the link itself, not through any server.'),
        this.qr,
        this.link,
        h('div', { class: 'btn-row' }, this.copyBtn, this.shareBtn),
        this.status,
      ),
    );
    this.link.addEventListener('focus', () => this.link.select());
    this.copyBtn.addEventListener('click', () => void this.copy());
    this.shareBtn.addEventListener('click', () => void this.share());
    this.dialog.addEventListener('close', () => this.session++);
  }

  async open(): Promise<void> {
    const session = ++this.session;
    const patch = this.snapshot();
    this.name = patch.name;
    this.title.textContent = `Share “${patch.name}”`;
    this.link.value = '';
    this.qr.replaceChildren();
    this.qr.hidden = true;
    this.say('');
    this.copyBtn.disabled = true;
    this.shareBtn.disabled = true;
    this.shareBtn.hidden = typeof navigator.share !== 'function';
    if (!this.dialog.open) this.dialog.showModal();
    let url: string;
    let packed: string;
    try {
      packed = await packSound(patch);
      url = shareLink(this.base, packed);
    } catch {
      if (session === this.session) this.say('Could not make a link for this sound.');
      return;
    }
    if (session !== this.session) return;
    const sampled = Object.values(patch.tables ?? {}).some(isSample);
    // Past what a link may hold (a long recording does it), the link wouldn't open: offer none.
    if (packed.length > MAX_PACKED) {
      this.say(sampled ? 'This sound’s recording is too long to fit in a link. Send it as a file instead: Presets → Export sound.' : 'This sound is too big to fit in a link. Send it as a file instead: Presets → Export sound.');
      return;
    }
    this.link.value = url;
    this.copyBtn.disabled = false;
    this.shareBtn.disabled = false;
    if (url.length > MAX_QR_LINK) {
      this.say(`This sound carries ${sampled ? 'a recording' : 'a custom wavetable'}, which makes its link too long for a QR code. The link itself works: copy or share it.`);
      return;
    }
    try {
      const code = await qrCode(url);
      if (session !== this.session) return;
      this.qr.replaceChildren(code);
      this.qr.hidden = false;
    } catch {
      // The link still works without the code.
    }
  }

  private say(text: string): void {
    this.status.textContent = text;
  }

  private async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.link.value);
      this.say('Link copied.');
    } catch {
      // Clipboard blocked (or not offered, as in some plugin windows): leave it selected to copy by hand.
      this.link.focus();
      this.link.select();
      this.say('Select the link above and copy it.');
    }
  }

  private async share(): Promise<void> {
    try {
      await navigator.share({ title: `${this.name} · Donkey`, text: `“${this.name}”, a sound for Donkey`, url: this.link.value });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) void this.copy();
    }
  }
}
