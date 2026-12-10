// "Download plugin": the native plugin (plugin/) for desktop DAWs, from the repository's latest
// GitHub release, which CI publishes from main (.github/workflows/plugin.yaml).

import { h } from './dom';

export const RELEASES = 'https://github.com/agallant/donkey/releases/latest';

export type PluginOs = 'macOS' | 'Windows' | 'Linux';
const ALL: readonly PluginOs[] = ['macOS', 'Windows', 'Linux'];

export function downloadUrl(os: PluginOs): string {
  return `${RELEASES}/download/Donkey-${os}.zip`;
}

/**
 * The desktop system this browser runs on, or null on a phone or tablet (the plugin is for
 * desktop DAWs). iPads ask for desktop sites as a Mac; their touch screen gives them away.
 */
export function detectOs(userAgent: string, maxTouchPoints: number): PluginOs | null {
  if (/iPhone|iPad|iPod|Android/i.test(userAgent)) return null;
  if (/Macintosh|Mac OS X/i.test(userAgent)) return maxTouchPoints > 1 ? null : 'macOS';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/CrOS/i.test(userAgent)) return null;
  if (/Linux|X11/i.test(userAgent)) return 'Linux';
  return null;
}

/** The About sheet's section offering the plugin. */
export function downloadPanel(os: PluginOs | null = detectOs(navigator.userAgent, navigator.maxTouchPoints || 0)): HTMLElement {
  const others = ALL.filter((o) => o !== os);
  return h(
    'div',
    { class: 'web-only download' },
    h('h3', { class: 'sheet-sub' }, 'Plugin for your DAW'),
    h(
      'p',
      {},
      'Donkey also comes as an instrument plugin (VST3 and CLAP, plus Audio Unit on Mac) for Ableton Live, Logic, Bitwig, Reaper, FL Studio and other music software on a computer. It sounds the same as here, with the same screens (on Linux, in your browser).',
    ),
    h(
      'div',
      { class: 'btn-row' },
      h('a', { class: 'btn btn-primary', href: os ? downloadUrl(os) : RELEASES, target: '_blank', rel: 'noopener' }, os ? `Download plugin for ${os}` : 'Download plugin'),
    ),
    h(
      'p',
      { class: 'hint' },
      os ? 'Other systems: ' : 'For a computer: ',
      ...others.flatMap((o, i) => [i ? ' · ' : '', h('a', { href: downloadUrl(o), target: '_blank', rel: 'noopener' }, o)]),
      '. INSTALL.txt in the zip says where the files go.',
    ),
  );
}
