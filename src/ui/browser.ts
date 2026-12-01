// Preset browser: factory and user presets, save / save as, import and export.

import { FACTORY } from '../presets/factory';
import type { Library } from '../presets/library';
import { CATEGORIES, type Patch, parseBank, toBankFile } from '../presets/patch';
import { h } from './dom';
import type { Store } from './store';

export function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const safeFile = (s: string) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'patch';

export class PresetBrowser {
  readonly dialog: HTMLDialogElement;
  private list = h('div', { class: 'preset-list' });
  private search = h('input', { type: 'search', class: 'input', placeholder: 'Search presets', 'aria-label': 'Search presets' });
  private nameInput = h('input', { type: 'text', class: 'input', maxlength: 60, 'aria-label': 'Preset name', required: true });
  private catSelect = h('select', { class: 'select', 'aria-label': 'Category' });
  private message = h('p', { class: 'hint', role: 'status' });

  constructor(
    private store: Store,
    private library: Library,
    private load: (p: Patch) => void,
  ) {
    for (const c of CATEGORIES.slice(1)) this.catSelect.append(h('option', { value: c }, c));
    this.catSelect.value = 'User';
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', class: 'sr-only', tabindex: -1, 'aria-hidden': 'true' });
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (!f) return;
      try {
        const { added, stored } = this.library.import(parseBank(await f.text()));
        const n = added.length;
        this.say(
          `Imported ${n} preset${n === 1 ? '' : 's'}.` +
            (stored ? '' : ' The browser would not store them, so they last only this session: export them to keep them.'),
        );
        if (n === 1) this.load(added[0]);
        this.render();
      } catch (err) {
        this.say(err instanceof Error ? err.message : 'Could not import that file.');
      }
    });
    const saveForm = h(
      'form',
      { class: 'save-form' },
      this.nameInput,
      this.catSelect,
      h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save'),
    );
    saveForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = this.nameInput.value.trim();
      if (!name) return;
      if (FACTORY.some((p) => p.name === name)) {
        this.say('That name belongs to a factory preset. Pick another.');
        return;
      }
      if (this.library.has(name) && !confirm(`Replace your preset “${name}”?`)) return;
      const ok = this.library.save(this.store.snapshot(name, this.catSelect.value));
      this.store.markSaved(name, this.catSelect.value);
      this.say(ok ? `Saved “${name}”.` : 'Saved for this session, but the browser would not store it. Export a bank to keep it.');
      this.render();
    });
    this.search.addEventListener('input', () => this.render());

    this.dialog = h(
      'dialog',
      { class: 'sheet', 'aria-labelledby': 'presets-title' },
      h(
        'div',
        { class: 'sheet-head' },
        h('h2', { id: 'presets-title' }, 'Presets'),
        h('button', { type: 'button', class: 'btn', onclick: () => this.dialog.close() }, 'Done'),
      ),
      h('div', { class: 'sheet-body' },
        h('h3', { class: 'sheet-sub' }, 'Save current sound'),
        saveForm,
        h(
          'div',
          { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn', onclick: () => fileInput.click() }, 'Import…'),
          h(
            'button',
            { type: 'button', class: 'btn', onclick: () => download(`${safeFile(this.store.name)}.donkey.json`, JSON.stringify(toBankFile([this.store.snapshot()]), null, 1)) },
            'Export sound',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                if (!this.library.all.length) this.say('No user presets yet: save one first.');
                else download('donkey-presets.donkey.json', JSON.stringify(toBankFile([...this.library.all]), null, 1));
              },
            },
            'Export my presets',
          ),
          fileInput,
        ),
        this.message,
        this.search,
        this.list,
      ),
    );
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
  }

  private say(text: string): void {
    this.message.textContent = text;
  }

  open(): void {
    this.nameInput.value = this.store.category === 'User' || this.library.has(this.store.name) ? this.store.name : `${this.store.name} copy`;
    this.say('');
    this.render();
    this.dialog.showModal();
    this.list.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'center' });
  }

  /** Every preset in browsing order. */
  all(): Patch[] {
    return [...FACTORY, ...this.library.all];
  }

  render(): void {
    const q = this.search.value.trim().toLowerCase();
    this.list.replaceChildren();
    const groups = new Map<string, { patch: Patch; user: boolean }[]>();
    for (const p of FACTORY) groups.set(p.category, [...(groups.get(p.category) ?? []), { patch: p, user: false }]);
    for (const p of this.library.all) {
      const cat = `My presets · ${p.category}`;
      groups.set(cat, [...(groups.get(cat) ?? []), { patch: p, user: true }]);
    }
    for (const [cat, items] of groups) {
      const shown = items.filter(({ patch }) => !q || patch.name.toLowerCase().includes(q) || cat.toLowerCase().includes(q));
      if (!shown.length) continue;
      const ul = h('ul', { class: 'preset-group' });
      for (const { patch, user } of shown) {
        const current = patch.name === this.store.name;
        const btn = h('button', { type: 'button', class: 'preset-item', 'aria-current': current ? 'true' : 'false' }, patch.category === 'Init' && !user ? 'Init — blank slate (plain saw)' : patch.name);
        btn.addEventListener('click', () => {
          this.load(patch);
          this.render();
        });
        const li = h('li', {}, btn);
        if (user) {
          li.append(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-icon',
                'aria-label': `Delete ${patch.name}`,
                onclick: () => {
                  if (confirm(`Delete your preset “${patch.name}”?`)) {
                    const stored = this.library.remove(patch.name);
                    this.render();
                    if (!stored) this.say('Deleted for this session only: the browser would not save the change, so it may come back after a reload.');
                  }
                },
              },
              '✕',
            ),
          );
        }
        ul.append(li);
      }
      this.list.append(h('h3', { class: 'sheet-sub' }, cat), ul);
    }
    if (!this.list.childElementCount) this.list.append(h('p', { class: 'hint' }, 'No presets match.'));
  }
}
