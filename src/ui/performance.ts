// Device settings for how the synth copes with a slow device: overload protection on or off.

import { h } from './dom';
import { storage } from './storage';

export const GUARD_KEY = 'donkey.guard';
const KEY = GUARD_KEY;

/** Whether overload protection is on (it is unless the player turned it off). */
export function loadGuardSetting(): boolean {
  return storage.get<boolean>(KEY) !== false;
}

/** `initial` is the setting to show (the device's, unless the plugin's project has its own). */
export function performancePanel(onChange: (on: boolean) => void, initial = loadGuardSetting()): HTMLElement {
  const sel = h('select', { id: 'perf-guard', class: 'select' }, h('option', { value: 'on' }, 'On'), h('option', { value: 'off' }, 'Off')) as HTMLSelectElement;
  sel.value = initial ? 'on' : 'off';
  sel.addEventListener('change', () => {
    const on = sel.value === 'on';
    storage.set(KEY, on);
    onChange(on);
  });
  return h(
    'div',
    { class: 'midi-settings' },
    h('label', { for: 'perf-guard' }, 'Overload protection'),
    sel,
    h(
      'p',
      { class: 'hint' },
      'The percentage under the voice count (beside Hide on a phone) is the synth’s load: how much of the time it has, it spends making sound. Near 100% the audio crackles. If it stays above 90% for a second and a half, protection lowers the voice limit (shown in amber, like ≤ 6) and raises it again once there is room. If that happens when nothing crackled, turn it off.',
    ),
  );
}
