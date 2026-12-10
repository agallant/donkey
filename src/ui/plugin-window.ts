// Linux plugin: where the interface shows, the DAW's own window or the browser. Offered only
// where the plugin has checked that its window helper runs (plugin/donkey/src/embed.rs).

import { pluginInfo, setPluginWindow } from '../audio/plugin';
import { h } from './dom';

/** The About sheet's section for it, or null where there's no choice to make. */
export function pluginWindowPanel(info = pluginInfo()): HTMLElement | null {
  const embed = info?.embed;
  if (!embed?.ok) return null;
  const sel = h('select', { id: 'plugin-window', class: 'select' }, h('option', { value: 'browser' }, 'Browser'), h('option', { value: 'window' }, 'DAW’s window')) as HTMLSelectElement;
  sel.value = embed.on ? 'window' : 'browser';
  sel.addEventListener('change', () => setPluginWindow(sel.value === 'window'));
  return h(
    'div',
    { class: 'midi-settings' },
    h('label', { for: 'plugin-window' }, 'Show the interface in'),
    sel,
    h('p', { class: 'hint' }, 'It switches right away, and the choice is kept on this computer for every project.'),
  );
}
