import { Editor, Plugin, debounce } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { Store } from './src/store';
import { reviewExtension } from './src/editor';
import { DEFAULT_SETTINGS, SettingTab, type Settings } from './src/settings';
import { PendingView, VIEW_TYPE, confirmRevert } from './src/pendingView';

const cssStr = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export default class AgentReview extends Plugin {
  store!: Store;
  settings: Settings = { ...DEFAULT_SETTINGS };
  styleEl!: HTMLStyleElement;
  statusEl!: HTMLElement;

  async onload() {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.addSettingTab(new SettingTab(this.app, this));
    this.store = new Store(this.app, () => this.settings);
    this.styleEl = document.head.createEl('style');
    this.register(() => this.styleEl.remove());

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('mod-clickable');
    this.statusEl.onClickEvent(() => this.openPanel());
    this.registerEvent(this.store.on('changed', () => this.render()));

    this.registerView(VIEW_TYPE, (leaf) => new PendingView(leaf, this.store));
    this.addRibbonIcon('bot', 'Open agent review panel', () => this.openPanel());

    const review = reviewExtension(this.app, this.store, () => this.settings);
    this.registerEditorExtension(review.extension);
    // lets the editor tell Obsidian's table menu edits (no userEvent) from file reloads
    this.registerDomEvent(window, 'pointerdown', review.touch, { capture: true });
    this.registerDomEvent(window, 'keydown', review.touch, { capture: true });
    // Obsidian's Editor wraps a CM6 EditorView at `.cm` (undocumented but stable and widely used).
    const cmOf = (editor: Editor) => (editor as unknown as { cm: EditorView }).cm;
    this.addCommand({ id: 'next-change', name: 'Go to next agent change', editorCallback: (e) => review.jump(cmOf(e), 1) });
    this.addCommand({ id: 'prev-change', name: 'Go to previous agent change', editorCallback: (e) => review.jump(cmOf(e), -1) });

    this.addCommand({ id: 'open-panel', name: 'Open review panel', callback: () => this.openPanel() });
    this.addCommand({
      id: 'accept-file',
      name: 'Accept all changes in this file',
      checkCallback: (checking) => {
        const key = this.store.keyFor(this.app.workspace.getActiveFile());
        if (!key) return false;
        if (!checking) this.store.clear(key);
        return true;
      },
    });
    this.addCommand({
      id: 'revert-file',
      name: 'Revert all changes in this file',
      checkCallback: (checking) => {
        const key = this.store.keyFor(this.app.workspace.getActiveFile());
        const item = this.store.changed.find((i) => i.key === key);
        if (!item) return false;
        if (!checking) confirmRevert(this.app, this.store, item);
        return true;
      },
    });

    const refresh = debounce(() => this.store.refresh(), 300, true);
    this.app.workspace.onLayoutReady(() => {
      this.store.refresh();
      // pending.json lives in a hidden folder (no vault events), but every AI write
      // also touches a note, so note events are our trigger.
      this.registerEvent(this.app.vault.on('modify', refresh));
      this.registerEvent(this.app.vault.on('create', refresh));
      // A deleted pending file stays listed as "삭제됨" (restorable), unless the AI created it.
      this.registerEvent(this.app.vault.on('delete', (f) => {
        const key = f.path.normalize('NFC');
        if (this.store.pending[key]?.isNew) this.store.clear(key);
        else refresh();
      }));
      this.registerEvent(this.app.vault.on('rename', (f, oldPath) => this.store.rename(oldPath, f.path)));
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async onunload() {
    await this.store.flush(); // don't lose baseline edits typed in the last 500ms
  }

  /** Red dots in the file explorer + status bar count. */
  render() {
    const paths = this.store.changed.map((i) => i.file.path);
    this.styleEl.textContent = paths.length
      ? paths.map((p) => `.nav-file-title[data-path="${cssStr(p)}"] .nav-file-title-content::before`).join(',\n') +
        ' { content: ""; display: inline-block; width: 7px; height: 7px; margin-right: 6px;' +
        ' border-radius: 50%; background: var(--color-red); vertical-align: middle; }'
      : '';
    const n = paths.length + this.store.deleted.length;
    this.statusEl.setText(n ? `Agent review ${n}` : '');
  }

  async openPanel() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false)!;
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }
}
