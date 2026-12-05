import { App, Events, Notice, TFile } from 'obsidian';
import { diff } from './diff.ts';
import type { Settings } from './settings';

// Shared with hooks/snapshot.mjs — keep in sync.
export const DIR = '.agent-review';
const PENDING = `${DIR}/pending.json`;
/** Where approved rules live. Shared with hooks/session-start.mjs. */
export const RULES = 'CLAUDE.md';
const FEEDBACK = `${DIR}/feedback.jsonl`;
const baselinePath = (key: string) => `${DIR}/baselines/${key}`;

export type Entry = { isNew: boolean; since: string };
export type Feedback = {
  file: string; action: 'revise' | 'revert'; heading: string;
  original: string; ai: string; final?: string;
};
export type Item = { key: string; file: TFile; entry: Entry };

/** Reads/writes .agent-review/. Keys are NFC vault-relative paths (as the hook writes them). */
export class Store extends Events {
  pending: Record<string, Entry> = {};
  /** Pending files whose content really differs from the baseline, newest first. */
  changed: Item[] = [];
  /** Pending files that disappeared (deleted/moved outside the review flow) but have an original to restore. */
  deleted: string[] = [];
  private seq = 0;
  /**
   * Baselines edited in this session. Memory is the source of truth (the editor updates it on
   * every keystroke via mirror); disk follows shortly after. The hook never rewrites a baseline
   * that already exists, so memory can't go stale behind our back.
   */
  private mem = new Map<string, string>();
  private timers = new Map<string, number>();

  constructor(private app: App, private settings: () => Settings) { super(); }

  private get a() { return this.app.vault.adapter; }

  fileFor(key: string): TFile | null {
    return this.app.vault.getMarkdownFiles().find((f) => f.path.normalize('NFC') === key) ?? null;
  }

  keyFor(file: TFile | null): string | null {
    const key = file?.path.normalize('NFC');
    return key && this.pending[key] ? key : null;
  }

  async getBaseline(key: string): Promise<string | null> {
    return this.mem.get(key) ?? this.a.read(baselinePath(key)).catch(() => null);
  }

  /** What the editor diffs against: '' for an AI-created file, null if not under review. */
  async baselineFor(key: string): Promise<string | null> {
    const entry = this.pending[key];
    if (!entry) return null;
    return entry.isNew && !this.mem.has(key) ? '' : this.getBaseline(key);
  }

  private async readPending(): Promise<Record<string, Entry>> {
    try { return JSON.parse(await this.a.read(PENDING)); } catch { return {}; }
  }

  /** Read-modify-write pending.json (re-read right before writing: the hook may have added entries). */
  // ponytail: still a tiny race with the hook; a lock file if it ever bites
  private async editPending(fn: (p: Record<string, Entry>) => void) {
    const p = await this.readPending();
    fn(p);
    await this.a.write(PENDING, JSON.stringify(p, null, 2));
  }

  async refresh() {
    const seq = ++this.seq;
    const pending = await this.readPending();
    const byNfc = new Map(this.app.vault.getMarkdownFiles().map((f) => [f.path.normalize('NFC'), f]));
    const changed: Item[] = [];
    const deleted: string[] = [];
    for (const [key, entry] of Object.entries(pending)) {
      const file = byNfc.get(key);
      if (!file) { if (!entry.isNew) deleted.push(key); continue; }
      // The hook runs *before* the write, so a denied/failed write leaves an unchanged entry: hide it.
      // ponytail: such ghost entries stay in pending.json (hidden). Auto-deleting them races a slow permission prompt.
      if (!entry.isNew || this.mem.has(key)) {
        const base = await this.getBaseline(key);
        // "no reviewable paragraph" (incl. whitespace/CRLF-only changes) = nothing to review
        if (base !== null && diff(base, await this.app.vault.read(file)).length === 0) continue;
      }
      changed.push({ key, file, entry });
    }
    if (seq !== this.seq) return; // a newer refresh started meanwhile
    this.pending = pending;
    this.changed = changed.sort((x, y) => y.entry.since.localeCompare(x.entry.since));
    this.deleted = deleted;
    this.trigger('changed');
  }

  /**
   * Learning signal: only per-paragraph 수정/되돌리기 (never 적용 or 전체 적용/되돌리기 —
   * skimming past something is not "the user agrees with this style").
   * One JSON object per line; append-only so a crash can't corrupt earlier records.
   */
  async logFeedback(rec: Feedback) {
    if (!this.settings().feedback) return;
    const cut = (s: string) => (s.length > 2000 ? s.slice(0, 2000) + '…' : s);
    const line = JSON.stringify({
      ts: new Date().toISOString(), file: rec.file, action: rec.action, heading: rec.heading,
      original: cut(rec.original), ai: cut(rec.ai), ...(rec.action === 'revise' ? { final: cut(rec.final ?? '') } : {}),
    }) + '\n';
    if (await this.a.exists(FEEDBACK)) await this.a.append(FEEDBACK, line);
    else await this.a.write(FEEDBACK, line);
  }

  private async writeBaseline(key: string) {
    const text = this.mem.get(key);
    if (text === undefined || !this.pending[key]) return;
    const path = baselinePath(key);
    const folder = path.slice(0, path.lastIndexOf('/'));
    if (!(await this.a.exists(folder))) await this.a.mkdir(folder);
    await this.a.write(path, text);
    // An AI-created file now has a real (partly approved) baseline on disk.
    if (this.pending[key].isNew) await this.editPending((p) => { if (p[key]) p[key].isNew = false; });
  }

  /** Save a partially-approved baseline (after per-paragraph 적용/수정). */
  async setBaseline(key: string, text: string) {
    this.mem.set(key, text);
    await this.writeBaseline(key);
    await this.refresh();
  }

  /** The editor copied my typing into the baseline: keep it in memory now, write to disk a bit later. */
  mirrorBaseline(key: string, text: string) {
    this.mem.set(key, text);
    window.clearTimeout(this.timers.get(key));
    this.timers.set(key, window.setTimeout(() => { this.timers.delete(key); this.writeBaseline(key); }, 500));
  }

  /** Write any not-yet-saved baselines (on plugin unload). */
  async flush() {
    for (const [key, t] of this.timers) { window.clearTimeout(t); await this.writeBaseline(key); }
    this.timers.clear();
  }

  /** Accept the AI version as-is: forget the baseline. */
  async clear(key: string) {
    this.trigger('override', key); // an editor in edit mode on this file drops it first
    window.clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.mem.delete(key);
    if (await this.a.exists(baselinePath(key))) await this.a.remove(baselinePath(key));
    await this.editPending((p) => { delete p[key]; });
    await this.refresh();
  }

  /** Throw the AI version away: restore the pre-AI original (or trash an AI-created file). */
  async revertAll(key: string) {
    this.trigger('override', key); // before the file write: the reload must not auto-save edit mode
    const entry = this.pending[key];
    const file = this.fileFor(key);
    if (!entry) return;
    if (file) {
      if (entry.isNew && !this.mem.has(key)) {
        await this.app.fileManager.trashFile(file);
      } else {
        const base = await this.getBaseline(key);
        if (base === null) { new Notice("Can't revert: the original file is missing."); return; }
        await this.app.vault.modify(file, base);
      }
    }
    await this.clear(key);
  }

  /** A pending file was renamed/moved inside Obsidian: its review moves with it. */
  async rename(oldPath: string, newPath: string) {
    const moves: [string, string][] = [];
    const o = oldPath.normalize('NFC'), n = newPath.normalize('NFC');
    // A folder rename moves every pending file under it.
    for (const key of Object.keys(await this.readPending())) {
      if (key === o) moves.push([key, n]);
      else if (key.startsWith(o + '/')) moves.push([key, n + key.slice(o.length)]);
    }
    if (!moves.length) return;
    for (const [from, to] of moves) {
      if (this.mem.has(from)) { this.mem.set(to, this.mem.get(from)!); this.mem.delete(from); }
      const t = this.timers.get(from);
      if (t !== undefined) { window.clearTimeout(t); this.timers.delete(from); }
      if (await this.a.exists(baselinePath(from))) {
        const folder = baselinePath(to).slice(0, baselinePath(to).lastIndexOf('/'));
        if (!(await this.a.exists(folder))) await this.a.mkdir(folder);
        await this.a.rename(baselinePath(from), baselinePath(to));
      }
    }
    await this.editPending((p) => { for (const [from, to] of moves) if (p[from]) { p[to] = p[from]; delete p[from]; } });
    for (const [, to] of moves) if (this.mem.has(to)) await this.writeBaseline(to);
    await this.refresh();
  }

  /** "Deleted" row → [Restore original]: recreate the file from its pre-AI original. */
  async restore(key: string) {
    const base = await this.getBaseline(key);
    if (base === null) { new Notice("Can't restore: the original file is missing."); return; }
    const folder = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';
    if (folder && !(await this.a.exists(folder))) await this.a.mkdir(folder);
    await this.app.vault.create(key, base);
    await this.clear(key);
  }
}
