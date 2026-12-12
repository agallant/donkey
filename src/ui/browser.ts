// Preset browser: factory and user presets, save / save as, import and export.

import { FACTORY } from '../presets/factory';
import type { Library } from '../presets/library';
import { Favourites, matchesSearch } from '../presets/favourites';
import { CATEGORIES, MAX_TAGS, type Patch, TAGS, parseBank, partsUsed, toBankFile } from '../presets/patch';
import { pluginSave, pluginSaves } from '../audio/plugin';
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

/**
 * Saves presets as a file: a download in a browser; inside the plugin's own window (which has no
 * downloads), the plugin writes it to the Downloads folder. Returns what to tell the user, if anything.
 */
export async function savePresetFile(name: string, patches: Patch[]): Promise<string | null> {
  const text = JSON.stringify(toBankFile(patches), null, 1);
  if (!pluginSaves()) {
    download(name, text);
    return null;
  }
  const path = await pluginSave(name, text);
  return `Saved to ${path}. Import it in the app (or another copy of the plugin) to use it there.`;
}

export class PresetBrowser {
  readonly dialog: HTMLDialogElement;
  private list = h('div', { class: 'preset-list' });
  private search = h('input', { type: 'search', class: 'input', placeholder: 'Search presets', 'aria-label': 'Search presets' });
  private nameInput = h('input', { type: 'text', class: 'input', maxlength: 60, 'aria-label': 'Preset name', required: true });
  private catSelect = h('select', { class: 'select', 'aria-label': 'Category' });
  private message = h('p', { class: 'hint', role: 'status' });
  readonly favourites = new Favourites();
  /** Filters: favourites only, recent only, and tags that must all match. */
  private favOnly = false;
  private recentOnly = false;
  private filterTags = new Set<string>();
  /** Tags chosen for the preset being saved. */
  private saveTags = new Set<string>();
  private filterRow = h('div', { class: 'chips chips-scroll', role: 'group', 'aria-label': 'Filter presets' });
  private tagRow = h('details', { class: 'tagpick' });

  /** Exports presets as a file and says how it went. */
  private exportFile(name: string, patches: Patch[]): void {
    savePresetFile(name, patches).then(
      (msg) => msg && this.say(msg),
      (err: unknown) => this.say(err instanceof Error ? err.message : 'The file couldn’t be saved.'),
    );
  }

  constructor(
    private store: Store,
    private library: Library,
    private load: (p: Patch) => void,
    private openRandomizer: () => void = () => undefined,
    private openShare: () => void = () => undefined,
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
      this.tagRow,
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
      const ok = this.library.save(this.store.snapshot(name, this.catSelect.value, [...this.saveTags]));
      this.store.markSaved(name, this.catSelect.value, [...this.saveTags]);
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
            { type: 'button', class: 'btn', onclick: () => this.exportFile(`${safeFile(this.store.name)}.donkey.json`, [this.store.snapshot()]) },
            'Export sound',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                this.dialog.close();
                this.openShare();
              },
            },
            'Share sound…',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                if (!this.library.all.length) this.say('No user presets yet: save one first.');
                else this.exportFile('donkey-presets.donkey.json', [...this.library.all]);
              },
            },
            'Export my presets',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                this.dialog.close();
                this.openRandomizer();
              },
            },
            'Randomizer…',
          ),
          fileInput,
        ),
        this.message,
        this.search,
        this.filterRow,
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
    this.saveTags = new Set(this.store.tags);
    this.renderTagRow();
    this.render();
    this.dialog.showModal();
    this.list.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'center' });
  }

  /** Every preset in browsing order. */
  all(): Patch[] {
    return [...FACTORY, ...this.library.all];
  }

  /** A toggle chip (aria-pressed) that calls `onChange` with its new state. */
  private chip(label: string, pressed: boolean, onChange: (on: boolean) => void, extra = ''): HTMLButtonElement {
    const b = h('button', { type: 'button', class: `btn chip${extra}`, 'aria-pressed': pressed ? 'true' : 'false' }, label);
    b.addEventListener('click', () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      onChange(on);
    });
    return b;
  }

  private tagSummary(): string {
    return this.saveTags.size ? `Tags: ${[...this.saveTags].join(', ')}` : 'Tags (optional)';
  }

  /** Tag chips for the save form: pick up to MAX_TAGS. */
  private renderTagRow(): void {
    const summary = h('summary', {}, this.tagSummary());
    const pick = (t: string, on: boolean) => {
      if (on && this.saveTags.size >= MAX_TAGS) {
        this.say(`Up to ${MAX_TAGS} tags per preset.`);
        this.renderTagRow();
        return;
      }
      if (on) this.saveTags.add(t);
      else this.saveTags.delete(t);
      summary.textContent = this.tagSummary();
    };
    this.tagRow.replaceChildren(
      summary,
      h(
        'div',
        { class: 'chips', role: 'group', 'aria-label': 'Tags for the saved preset' },
        ...[...new Set([...TAGS, ...this.saveTags])].map((t) => this.chip(t, this.saveTags.has(t), (on) => pick(t, on))),
      ),
    );
  }

  private renderFilters(): void {
    const redraw = () => this.render();
    this.filterRow.replaceChildren(
      this.chip('★ Favourites', this.favOnly, (on) => {
        this.favOnly = on;
        redraw();
      }),
      this.chip('Recent', this.recentOnly, (on) => {
        this.recentOnly = on;
        redraw();
      }),
      ...TAGS.map((t) =>
        this.chip(t, this.filterTags.has(t), (on) => {
          if (on) this.filterTags.add(t);
          else this.filterTags.delete(t);
          redraw();
        }),
      ),
    );
  }

  render(): void {
    if (!this.filterRow.childElementCount) this.renderFilters();
    const q = this.search.value;
    this.list.replaceChildren();
    const entries: { patch: Patch; user: boolean; cat: string }[] = [
      ...FACTORY.map((patch) => ({ patch, user: false, cat: patch.category })),
      ...this.library.all.map((patch) => ({ patch, user: true, cat: `My presets · ${patch.category}` })),
    ];
    let shown = entries.filter(
      ({ patch }) =>
        matchesSearch(q, patch.name, patch.category === 'Multi' ? 'Multi Multis' : patch.category, patch.tags) &&
        (!this.favOnly || this.favourites.has(patch.name)) &&
        [...this.filterTags].every((t) => patch.tags?.includes(t)),
    );
    const groups = new Map<string, typeof shown>();
    if (this.recentOnly) {
      // Most recently loaded first, in one list.
      const order = this.favourites.recent;
      shown = shown.filter((e) => order.includes(e.patch.name)).sort((a, b) => order.indexOf(a.patch.name) - order.indexOf(b.patch.name));
      if (shown.length) groups.set('Recent', shown);
    } else {
      for (const e of shown) groups.set(e.cat, [...(groups.get(e.cat) ?? []), e]);
    }
    // Sections in category order (Multis right after Init), then the user's own presets.
    const rank = (cat: string) => (cat.startsWith('My presets') ? CATEGORIES.length : CATEGORIES.indexOf(cat as (typeof CATEGORIES)[number]));
    const ordered = this.recentOnly ? [...groups] : [...groups].sort((a, b) => rank(a[0]) - rank(b[0]));
    for (const [cat, items] of ordered) {
      const ul = h('ul', { class: 'preset-group' });
      for (const { patch, user } of items) {
        const current = patch.name === this.store.name;
        const parts = partsUsed(patch);
        const label = patch.category === 'Init' && !user ? 'Init — blank slate (plain saw)' : patch.name;
        const btn = h(
          'button',
          { type: 'button', class: 'preset-item', 'aria-current': current ? 'true' : 'false' },
          h('span', { class: 'preset-title' }, label, parts > 1 ? h('span', { class: 'preset-parts' }, `${parts} parts`) : null),
          patch.tags?.length ? h('span', { class: 'preset-tags' }, patch.tags.join(' · ')) : null,
        );
        btn.addEventListener('click', () => {
          this.load(patch);
          this.render();
        });
        const fav = this.favourites.has(patch.name);
        const star = h(
          'button',
          {
            type: 'button',
            class: 'btn btn-icon star',
            'aria-pressed': fav ? 'true' : 'false',
            'aria-label': `Favourite ${patch.name}`,
          },
          fav ? '★' : '☆',
        );
        star.addEventListener('click', () => {
          this.favourites.toggle(patch.name);
          this.render();
        });
        const li = h('li', {}, btn, star);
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
                    this.favourites.forget(patch.name);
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
      this.list.append(h('h3', { class: 'sheet-sub' }, cat === 'Multi' ? 'Multis' : cat));
      if (cat === 'Multi') this.list.append(h('p', { class: 'hint' }, 'Several parts layered or split across the keyboard, each with its own sound, voice mode and arp pattern.'));
      this.list.append(ul);
    }
    if (!this.list.childElementCount) this.list.append(h('p', { class: 'hint' }, 'No presets match.'));
  }
}
