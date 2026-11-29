import { App, ItemView, Modal, WorkspaceLeaf, moment } from 'obsidian';
import { RULES, type Item, type Store } from './store';

export const VIEW_TYPE = 'agent-review-pending';

export class PendingView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private store: Store) { super(leaf); }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Agent review'; }
  getIcon() { return 'bot'; }

  async onOpen() {
    this.registerEvent(this.store.on('changed', () => this.render()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.render()));
    this.registerInterval(window.setInterval(() => this.render(), 60_000)); // keep "n minutes ago" fresh
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();
    el.addClass('air-panel');
    const items = this.store.changed;
    const total = items.length + this.store.deleted.length;
    el.createDiv({ cls: 'air-panel-head', text: total ? `${total} to review` : 'Nothing to review' });

    // Pending files that vanished (deleted, or moved outside Obsidian): offer the original back.
    for (const key of this.store.deleted) {
      const row = el.createDiv('air-row air-row-deleted');
      const info = row.createDiv('air-info-static');
      const name = info.createDiv({ cls: 'air-name', text: key.split('/').pop()!.replace(/\.md$/, '') });
      name.createSpan({ cls: 'air-badge air-badge-muted', text: 'Deleted' });
      info.createDiv({ cls: 'air-meta', text: key });
      const btns = row.createDiv('air-btns');
      btns.createEl('button', { text: 'Restore original' }).onClickEvent(() => this.store.restore(key));
      btns.createEl('button', { text: 'Discard', cls: 'air-dark' }).onClickEvent(() => this.store.clear(key));
    }

    // Rule candidates first: until they're reviewed, new Claude sessions are told to ignore them.
    const active = this.app.workspace.getActiveFile()?.path;
    const sorted = [...items].sort((x, y) => Number(y.key === RULES) - Number(x.key === RULES));
    for (const it of sorted) {
      const row = el.createDiv(it.key === RULES ? 'air-row air-row-rules' : 'air-row');
      if (it.file.path === active) row.addClass('air-row-active');
      const info = row.createDiv('air-info');
      info.onClickEvent(() => this.app.workspace.getLeaf(false).openFile(it.file));
      const name = info.createDiv({ cls: 'air-name', text: it.file.basename });
      if (it.key === RULES) name.createSpan({ cls: 'air-badge', text: 'Rule candidates' });
      else if (it.entry.isNew) name.createSpan({ cls: 'air-badge', text: 'New file' });
      const folder = it.file.parent && !it.file.parent.isRoot() ? `${it.file.parent.path} · ` : '';
      info.createDiv({ cls: 'air-meta', text: folder + moment(it.entry.since).fromNow() });

      const btns = row.createDiv('air-btns');
      btns.createEl('button', { text: 'Accept all', cls: 'air-primary' })
        .onClickEvent(() => this.store.clear(it.key));
      btns.createEl('button', { text: 'Revert all', cls: 'air-dark' })
        .onClickEvent(() => confirmRevert(this.app, this.store, it));
    }
  }
}

/** Reverting throws the AI's work away, so it always asks first. */
export function confirmRevert(app: App, store: Store, it: Item) {
  const m = new Modal(app);
  m.titleEl.setText('Revert all');
  m.contentEl.createEl('p', {
    text: it.entry.isNew
      ? `Move "${it.file.basename}", which the agent created, to the trash?`
      : `Revert "${it.file.basename}" to the original from before the agent edited it? The agent's changes will be lost.`,
  });
  const btns = m.contentEl.createDiv('modal-button-container');
  btns.createEl('button', { text: 'Cancel' }).onClickEvent(() => m.close());
  btns.createEl('button', { text: 'Revert', cls: 'air-dark' }).onClickEvent(async () => {
    m.close();
    await store.revertAll(it.key);
  });
  m.open();
}
