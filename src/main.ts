import './styles.css';
import { startApp } from './app';
import { connectPlugin, pluginInfo, restoreSettings } from './audio/plugin';
import { h } from './ui/dom';

const root = document.getElementById('app')!;
if (pluginInfo()) {
  // Inside the plugin: start from the state it keeps with the project.
  void connectPlugin().then((init) => {
    restoreSettings(init);
    startApp(root, init);
  });
} else startApp(root);

// Service worker: precaches the app so it opens offline. A new version activates right away;
// we offer a reload rather than forcing one, since someone may be mid-performance.
// Not inside the plugin, which carries the app with it.
if ('serviceWorker' in navigator && import.meta.env.PROD && !pluginInfo()) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch((err: unknown) => {
    console.warn('Service worker registration failed', err);
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || document.querySelector('.update-toast')) return;
    const toast = h(
      'div',
      { class: 'toast update-toast', role: 'status' },
      'Donkey has been updated.',
      h('button', { type: 'button', class: 'btn btn-primary', onclick: () => location.reload() }, 'Reload'),
      h('button', { type: 'button', class: 'btn', 'aria-label': 'Dismiss', onclick: () => toast.remove() }, '✕'),
    );
    document.body.append(toast);
  });
}
