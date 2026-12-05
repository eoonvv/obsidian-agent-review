// CodeMirror 6 side: paints the diff between baseline and the open note
// (Live Preview + source mode), per-paragraph Accept / Revert / Edit,
// an edit mode (AI paragraphs editable, the rest faded + locked) and a review bar on top.
import { ChangeSet, EditorState, Line, Prec, Range, StateEffect, StateField, Text, Transaction } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, Panel, ViewPlugin, ViewUpdate, WidgetType, keymap, showPanel } from '@codemirror/view';
import { App, editorInfoField, setIcon } from 'obsidian';
import { diff, fine, headingBefore, lines, mirror, resolve, splitLines, type Change, type Hunk } from './diff.ts';
import type { Feedback, Store } from './store';
import type { Settings } from './settings';

type Review = { key: string | null; base: string | null; hunks: Hunk[]; big: boolean };

const MIRRORED = ['input', 'delete', 'move'];

const setBaseline = StateEffect.define<{ key: string; base: string | null }>();

/**
 * Edit mode: the doc + hunks when it started, every edit since (to undo on Cancel), and the
 * per-paragraph Accept/Revert picks — only recorded here, applied on Done.
 * A pick is keyed by its hunk's anchorOf() position, mapped through my typing.
 */
type Mark = { pos: number; act: 'apply' | 'revert' };
type Edit = { key: string; start: Text; base: string; hunks: Hunk[]; edits: ChangeSet; marks: Mark[] };
const setEdit = StateEffect.define<Edit | null>();
const toggleMark = StateEffect.define<Mark>();
const USER = ['input', 'delete', 'move', 'undo', 'redo'];

const keyOf = (state: EditorState) => state.field(editorInfoField, false)?.file?.path.normalize('NFC') ?? null;

/** Where a hunk sits in the doc: the first non-blank char of the new text, or (pure delete) its end. */
export function anchorOf(h: Hunk) {
  const lead = h.newText.length - h.newText.trimStart().length;
  return h.newText.trim() ? h.newStart + lead : h.newEnd;
}

// ponytail: pipe tables only when every line starts with '|'; "a | b" style tables get the paragraph view
const isTable = (t: string) => t.trim().split('\n').every((l) => l.trim().startsWith('|'));

/** An original piece the agent removed: inline (a few words) or block (whole lines). */
class DelWidget extends WidgetType {
  constructor(readonly text: string, readonly block: boolean) { super(); }
  eq(o: DelWidget) { return o.text === this.text && o.block === this.block; }
  toDOM() {
    if (!this.block) return createSpan({ cls: 'air-del', text: this.text });
    const el = createDiv({ cls: 'air-hunk' });
    el.createDiv({ cls: 'air-old', text: this.text });
    return el;
  }
}

export function reviewExtension(app: App, store: Store, settings: () => Settings) {
  /**
   * Edit mode: a green underline under the paragraph under review, with Accept/Revert sitting
   * on it in the right margin. A pick only previews (see build()); Done applies it.
   */
  function underline(view: EditorView, host: HTMLElement, h: Hunk, mark?: Mark['act']) {
    const acts = host.createDiv({ cls: 'air-underline' }).createDiv({ cls: 'air-hunk-acts' });
    // under the line, not beside the buttons: a long last line would run into it
    const label = !h.oldText.trim() ? 'Added by agent' : !h.newText.trim() ? 'Deleted by agent' : '';
    if (label) host.createDiv({ cls: 'air-label air-label-below', text: label });
    const btn = (label: string, icon: string, cls: string, act: Mark['act']) => {
      const b = acts.createEl('button', { cls: act === mark ? `${cls} is-active` : cls, attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.addEventListener('mousedown', (e) => e.preventDefault()); // don't move the cursor
      b.onClickEvent(() => {
        const live = liveHunk(view, host, h);
        if (live) view.dispatch({ effects: toggleMark.of({ pos: anchorOf(live), act }) });
      });
    };
    btn('Accept', 'check', 'mod-warning', 'apply');
    btn('Revert', 'undo-2', 'air-dark', 'revert');
  }

  /** Above the AI text: the original (struck through). `acts`: also the underline (no AI text below). */
  class HunkWidget extends WidgetType {
    constructor(readonly h: Hunk, readonly mark: Mark['act'] | undefined, readonly acts: boolean) { super(); }
    eq(o: HunkWidget) { return o.h.oldText === this.h.oldText && o.h.newText === this.h.newText && o.mark === this.mark && o.acts === this.acts; }
    toDOM(view: EditorView) {
      const old = this.h.oldText.trim();
      const el = createDiv({ cls: 'air-hunk' });
      if (this.mark) el.addClass('air-marked', `air-marked-${this.mark}`);
      if (this.acts) el.addClass('air-has-acts');
      if (old) el.createDiv({ cls: 'air-old', text: old });
      if (this.acts) underline(view, el, this.h, this.mark);
      return el;
    }
  }

  /** Edit mode, below the AI text: the underline + buttons. */
  class EndWidget extends WidgetType {
    constructor(readonly h: Hunk, readonly mark?: Mark['act']) { super(); }
    eq(o: EndWidget) { return o.h.oldText === this.h.oldText && o.h.newText === this.h.newText && o.mark === this.mark; }
    toDOM(view: EditorView) {
      const el = createDiv({ cls: this.mark ? `air-hunk-end air-marked air-marked-${this.mark}` : 'air-hunk-end' });
      underline(view, el, this.h, this.mark);
      return el;
    }
  }

  /**
   * Review mode, a changed paragraph: mark only what changed inside it (fine()).
   * Tables: whole rows, and removed rows go under the table — Live Preview draws the table
   * itself, so nothing placed inside it would show (added rows get tagged by tableRows instead).
   */
  function detail(doc: Text, h: Hunk, pos: number, last: Line, ranges: Range<Decoration>[], hideDel = false) {
    const table = isTable(h.newText), gone: string[] = [];
    let p = pos;
    for (const s of fine(h.oldText.trim(), h.newText.trim(), !table)) {
      const len = s.text.length;
      if (s.op === '=') { p += len; continue; }
      if (s.op === '+') {
        if (s.line) for (let n = doc.lineAt(p).number; n <= doc.lineAt(p + len - 1).number; n++)
          ranges.push(Decoration.line({ class: 'air-added' }).range(doc.line(n).from));
        else ranges.push(Decoration.mark({ class: 'air-ins' }).range(p, p + len));
        p += len;
        continue;
      }
      const text = s.text.replace(/\n$/, '');
      if (hideDel) continue;
      if (table) gone.push(text);
      else if (!s.line) ranges.push(Decoration.widget({ widget: new DelWidget(text, false), side: -1 }).range(p));
      else if (doc.lineAt(p).from === p) ranges.push(Decoration.widget({ widget: new DelWidget(text, true), block: true, side: -1 }).range(p));
      else ranges.push(Decoration.widget({ widget: new DelWidget(text, true), block: true, side: 1 }).range(doc.lineAt(p).to));
    }
    if (gone.length) ranges.push(Decoration.widget({ widget: new DelWidget(gone.join('\n'), true), block: true, side: 1 }).range(last.to));
  }

  const markOf = (e: Edit | null, h: Hunk) => e?.marks.find((m) => m.pos === anchorOf(h))?.act;

  function build(doc: Text, hunks: Hunk[], e: Edit | null): DecorationSet {
    const ranges: Range<Decoration>[] = [];
    for (const h of hunks) {
      const pos = anchorOf(h);
      const line = doc.lineAt(pos);
      const mark = markOf(e, h);
      const last = h.newText.trim() ? doc.lineAt(h.newStart + h.newText.trimEnd().length) : null;
      // Revert picked (edit mode preview): the widget, showing the original, stands in for the AI lines.
      if (mark === 'revert' && last) {
        ranges.push(Decoration.replace({ widget: new HunkWidget(h, mark, true), block: true }).range(line.from, last.to));
        continue;
      }
      // A changed paragraph: only what changed, in review and edit mode alike (Accept picked: no struck pieces).
      if (last && h.oldText.trim()) {
        detail(doc, h, pos, last, ranges, mark === 'apply');
        if (e) {
          ranges.push(Decoration.widget({ widget: new EndWidget(h, mark), block: true, side: 1 }).range(last.to));
          // the whole paragraph stays sharp in edit mode, not just its changed lines
          for (let n = line.number; n <= last.number; n++) ranges.push(Decoration.line({ class: 'air-in-hunk' }).range(doc.line(n).from));
        }
        continue;
      }
      const widget = new HunkWidget(h, mark, !!e && !last);
      const empty = !h.oldText.trim() && !widget.acts; // pure add outside the underline case: nothing to show above
      if (e && last) ranges.push(Decoration.widget({ widget: new EndWidget(h, mark), block: true, side: 1 }).range(last.to));
      // Old text + buttons go above the new text; for a delete at a line's end, below that line.
      if (!empty) ranges.push(pos === line.from || last
        ? Decoration.widget({ widget, block: true, side: -1 }).range(line.from)
        : Decoration.widget({ widget, block: true, side: 1 }).range(line.to));
      if (last) {
        for (let n = line.number; n <= last.number; n++)
          ranges.push(Decoration.line({ class: 'air-added' }).range(doc.line(n).from));
      }
    }
    return Decoration.set(ranges, true);
  }

  function compute(state: EditorState, key: string | null, base: string | null): Review {
    // Obsidian reuses one editor across files: never paint file B with file A's baseline.
    const active = base !== null && key !== null && key === keyOf(state);
    // Re-diffing on every keystroke is fine for notes; past this size, file-level buttons only.
    // ponytail: counts characters, not bytes (≈ KB for Latin, ⅓ of it for Korean); close enough for a speed limit
    const limit = settings().largeFileKB * 1024;
    const big = active && Math.max(base.length, state.doc.length) > limit;
    const hunks = active && !big ? diff(base, state.doc.toString()) : [];
    return { key, base, hunks, big };
  }

  /**
   * Obsidian's table menu (delete row, move column…) swaps in a rebuilt table with no userEvent,
   * so it looks like a reload. Tell it apart: one change, table → table, right after I clicked or typed.
   * ponytail: 1s "just touched" window; an agent write landing on a table within 1s of a click would count as mine
   */
  let touched = 0;
  const touch = () => { touched = Date.now(); };
  function tableMenu(tr: Transaction) {
    if (!tr.docChanged || tr.annotation(Transaction.userEvent) !== undefined || Date.now() - touched > 1000) return false;
    let n = 0, ok = true;
    tr.changes.iterChanges((from, to, _f, _t, ins) => { n++; ok &&= isTable(tr.startState.doc.sliceString(from, to)) && isTable(ins.toString()); });
    return n === 1 && ok;
  }

  const field = StateField.define<Review>({
    create: (state) => compute(state, null, null),
    update(v, tr) {
      for (const e of tr.effects) if (e.is(setBaseline)) return compute(tr.state, e.value.key, e.value.base);
      if (!tr.docChanged) return v;
      // My own typing in unchanged text is copied into the baseline (see mirror()).
      // Only real keyboard/mouse edits: NOT undo/redo (undoing a 되돌리기 would silently
      // approve the AI text), NOT Obsidian reloading the file after Claude wrote it.
      let base = v.base;
      const menu = tableMenu(tr);
      if (base !== null && !v.big && (menu || MIRRORED.some((ev) => tr.isUserEvent(ev)))) {
        let changes: Change[] = [];
        tr.changes.iterChanges((from, to, _f, _t, ins) => changes.push({ from, to, insert: ins.toString() }));
        if (menu) changes = splitLines(tr.startState.doc.toString(), changes[0]);
        base = mirror(base, v.hunks, changes);
      }
      return compute(tr.state, v.key, base);
    },
  });

  const editField = StateField.define<Edit | null>({
    create: () => null,
    update(v, tr) {
      for (const e of tr.effects) if (e.is(setEdit)) return e.value;
      if (!v) return v;
      for (const e of tr.effects) if (e.is(toggleMark)) {
        const marks: Mark[] = v.marks, same = marks.find((m) => m.pos === e.value.pos);
        const rest = marks.filter((m) => m !== same);
        v = { ...v, marks: same?.act === e.value.act ? rest : [...rest, e.value] }; // click again = undo the pick
      }
      // Switched file, or the file changed on disk (Claude wrote again): leave edit mode, keep the text.
      if (keyOf(tr.state) !== v.key) return null;
      if (!tr.docChanged) return v;
      if (!USER.some((ev) => tr.isUserEvent(ev)) && !tableMenu(tr)) return null;
      return { ...v, edits: v.edits.compose(tr.changes), marks: v.marks.map((m) => ({ ...m, pos: tr.changes.mapPos(m.pos, -1) })) };
    },
    provide: (f) => EditorView.editorAttributes.from(f, (v): Record<string, string> => (v ? { class: 'air-editing' } : {})),
  });

  /** In edit mode my own edits may only touch AI paragraphs; the faded rest is locked. */
  const lock = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || !tr.startState.field(editField) || !(USER.some((ev) => tr.isUserEvent(ev)) || tableMenu(tr))) return tr;
    const hunks = tr.startState.field(field).hunks;
    let ok = true;
    tr.changes.iterChangedRanges((a, b) => { if (!hunks.some((h) => a >= h.newStart && b <= h.newEnd)) ok = false; });
    return ok ? tr : [];
  });

  const editKeys = Prec.highest(keymap.of([
    { key: 'Mod-Enter', run: (v) => finishEdit(v, true) },
    { key: 'Escape', run: (v) => finishEdit(v, false) },
  ]));

  const deco = EditorView.decorations.compute([field, editField], (s) => build(s.doc, s.field(field).hunks, s.field(editField)));

  /** Live Preview renders tables as its own widget: tag the added rows in its DOM. */
  const tableRows = ViewPlugin.fromClass(class {
    constructor(readonly view: EditorView) { this.update(); }
    update() { this.view.requestMeasure({ key: this, read: () => null, write: () => this.tag() }); }
    tag() {
      const s = this.view.state, { hunks } = s.field(field), editing = !!s.field(editField);
      this.view.contentDOM.querySelectorAll('.cm-table-widget').forEach((w) => {
        w.querySelectorAll('.air-row-added').forEach((r) => r.removeClass('air-row-added'));
        w.removeClass('air-table-added', 'air-table-in-hunk');
        let at: number;
        try { at = s.doc.lineAt(this.view.posAtDOM(w)).from; } catch { return; }
        // edit mode: a table inside an agent change stays sharp (the fade is for what's locked)
        if (editing && hunks.some((x) => x.newText.trim() && x.newStart <= at && at < x.newEnd)) w.addClass('air-table-in-hunk');
        // a brand-new table (pure insert, maybe with text around it): the whole table is the agent's
        if (hunks.some((x) => !x.oldText.trim() && x.newText.trim() && x.newStart <= at && at < x.newEnd)) return void w.addClass('air-table-added');
        const h = hunks.find((x) => x.oldText.trim() && x.newText.trim() && isTable(x.newText) && s.doc.lineAt(anchorOf(x)).from === at);
        if (!h) return;
        const added: number[] = [];
        let k = 0; // line index in the new table
        for (const seg of fine(h.oldText.trim(), h.newText.trim(), false)) {
          if (seg.op === '-') continue;
          const n = lines(seg.text).length;
          if (seg.op === '+') for (let i = 0; i < n; i++) added.push(k + i);
          k += n;
        }
        // <tr>s = every line but the |---| one. Anything else: Obsidian changed its DOM, highlight the whole table.
        const trs = w.querySelectorAll('tr');
        if (trs.length !== k - 1) return void w.addClass('air-table-added');
        for (const i of added) if (i !== 1) trs[i === 0 ? 0 : i - 1].addClass('air-row-added');
      });
    }
  });

  const panel = showPanel.compute([field, editField], (s) => {
    const v = s.field(field);
    return v.hunks.length || v.big || s.field(editField) ? reviewBar : null;
  });

  /**
   * A widget's DOM can outlive edits elsewhere (eq() keeps it), so its Hunk offsets may be
   * stale. Re-find the live hunk: same texts, nearest to where the widget is now.
   */
  function liveHunk(view: EditorView, el: HTMLElement, h: Hunk) {
    const at = view.posAtDOM(el);
    return view.state.field(field).hunks
      .filter((x) => x.oldText === h.oldText && x.newText === h.newText)
      .sort((x, y) => Math.abs(anchorOf(x) - at) - Math.abs(anchorOf(y) - at))[0];
  }

  function startEdit(view: EditorView) {
    const v = view.state.field(field);
    if (!v.key || !v.hunks.length) return;
    view.dispatch({ effects: setEdit.of({ key: v.key, start: view.state.doc, base: v.base!, hunks: v.hunks, edits: ChangeSet.empty(view.state.doc.length), marks: [] }) });
    view.focus();
  }

  /**
   * Done: apply the picks in ONE transaction (doc + new baseline). Revert → the doc takes the
   * original; Accept, or a paragraph I typed in → the baseline takes it (typed ones are logged
   * as 'revise'). Paragraphs left alone stay under review.
   * Cancel: undo everything typed in edit mode and drop the picks — back to the red/green view.
   */
  function finishEdit(view: EditorView, save: boolean) {
    const e = view.state.field(editField);
    if (!e) return false;
    if (!save) {
      // my typing in unchanged words went into the baseline (mirror()): put that back too
      view.dispatch({ changes: e.edits.invert(e.start), effects: [setEdit.of(null), setBaseline.of({ key: e.key, base: e.base })] });
      store.mirrorBaseline(e.key, e.base);
      return true;
    }
    const s = settle(view.state);
    if (!s) return false;
    s.logs.forEach((l) => store.logFeedback(l));
    view.dispatch({ changes: s.changes, effects: [setEdit.of(null), setBaseline.of({ key: e.key, base: s.newBase })] });
    // Nothing left to review → turn the red dot off (only after an explicit user action).
    if (view.state.field(field).hunks.length === 0) store.clear(e.key);
    else if (s.newBase !== s.base) store.setBaseline(e.key, s.newBase);
    return true;
  }

  /** What Done would do in `state`: doc changes (reverts), the new baseline, feedback to log. */
  function settle(state: EditorState) {
    const e = state.field(editField), { base, hunks } = state.field(field);
    if (!e || base === null) return null;
    const doc = state.doc.toString();
    const logs: Feedback[] = [];
    const log = (h: Hunk, action: 'revert' | 'revise', ai: string, final: string) => logs.push({
      file: e.key, action, heading: headingBefore(doc, anchorOf(h)), original: h.oldText.trim(), ai: ai.trim(), final: final.trim(),
    });
    const changes: Change[] = [];
    let newBase = base;
    // back to front: splicing the baseline never shifts the offsets of hunks still to do
    // what the agent changed in a hunk; my edits to its unchanged words don't count (mirror() took them)
    const agent = (x: Hunk) => fine(x.oldText.trim(), x.newText.trim()).filter((s) => s.op !== '=').map((s) => s.op + s.text).join('\0');
    for (const [i, h] of [...hunks.entries()].reverse()) {
      const act = markOf(e, h);
      // mirror() may have changed oldText, so same count → same hunk by position
      const was = e.hunks.length === hunks.length ? e.hunks[i] : e.hunks.find((x) => x.oldStart === h.oldStart && x.oldText === h.oldText);
      const ai = was?.newText ?? h.newText, typed = !!was && agent(was) !== agent(h);
      if (act === 'revert') {
        changes.push({ from: h.newStart, to: h.newEnd, insert: resolve(base, doc, h, 'revert').insert ?? '' });
        log(h, 'revert', ai, '');
      } else if (act === 'apply' || typed) {
        newBase = resolve(newBase, doc, h, 'apply').base;
        if (typed) log(h, 'revise', ai, h.newText);
      }
    }
    return { key: e.key, base, doc, changes, newBase, logs };
  }

  /**
   * Edit mode ended without Done/Cancel (switched file, closed the tab, the agent wrote again):
   * save it as Done would, from the state just before. The editor may now hold another doc, so
   * reverts go to the file on disk — only if it still matches what I saw; else they stay under review.
   */
  async function autoDone(state: EditorState) {
    const s = settle(state);
    if (!s) return;
    // by key, not editorInfoField: after a file switch that already points at the new file
    const file = app.vault.getMarkdownFiles().find((f) => f.path.normalize('NFC') === s.key);
    if (!file) return;
    let final = s.doc;
    if (s.changes.length) {
      const after = ChangeSet.of(s.changes, s.doc.length).apply(state.doc).toString();
      await app.vault.process(file, (data) => (data === s.doc ? (final = after) : data));
    }
    s.logs.filter((l) => l.action === 'revise' || final !== s.doc).forEach((l) => store.logFeedback(l));
    if (diff(s.newBase, final).length === 0) await store.clear(s.key);
    else if (s.newBase !== s.base) await store.setBaseline(s.key, s.newBase);
  }

  function reviewBar(view: EditorView): Panel {
    const dom = createDiv({ cls: 'air-bar' });
    const count = dom.createSpan({ cls: 'air-bar-count' });
    const acts = dom.createDiv({ cls: 'air-bar-group' });
    const edit = acts.createEl('button', { text: 'Edit', cls: 'air-dark' });
    edit.onClickEvent(() => startEdit(view));
    const editActs = dom.createDiv({ cls: 'air-bar-group' });
    for (const [dir, icon, label] of [[-1, 'arrow-up', 'Previous change'], [1, 'arrow-down', 'Next change']] as const) {
      const b = editActs.createEl('button', { cls: 'air-bar-nav', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.onClickEvent(() => jump(view, dir));
    }
    const pos = editActs.createSpan({ cls: 'air-bar-pos' });
    editActs.createEl('button', { text: 'Cancel (Esc)' }).onClickEvent(() => finishEdit(view, false));
    editActs.createEl('button', { text: 'Done (⌘↵)', cls: 'air-primary' }).onClickEvent(() => finishEdit(view, true));
    const render = (s: EditorState) => {
      const v = s.field(field), editing = !!s.field(editField);
      count.setText(editing ? 'Editing agent changes' : v.big ? 'Large file: review the whole file only' : `${v.hunks.length} agent change${v.hunks.length === 1 ? '' : 's'}`);
      acts.toggle(!editing);
      edit.toggle(!v.big && v.hunks.length > 0);
      editActs.toggle(editing);
      // the hunk the cursor is in, or the last one above it (hunks are sorted, never overlap)
      const at = s.selection.main.head, n = v.hunks.filter((h) => h.newStart <= at).length;
      pos.setText(`${n || '–'}/${v.hunks.length} agent change${v.hunks.length === 1 ? '' : 's'}`);
    };
    render(view.state);
    return { dom, top: true, update: (u) => render(u.state) };
  }

  /** Move the cursor to the next/previous hunk (wrapping) and center it. */
  function jump(view: EditorView, dir: 1 | -1) {
    const ps = view.state.field(field).hunks.map(anchorOf);
    if (!ps.length) return;
    const cur = view.state.selection.main.head;
    const pos = dir > 0 ? ps.find((p) => p > cur) ?? ps[0] : [...ps].reverse().find((p) => p < cur) ?? ps[ps.length - 1];
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    view.focus();
  }

  // Feeds each editor its file's baseline: on open, on file switch, and whenever the store changes.
  const loader = ViewPlugin.fromClass(class {
    key: string | null = null;
    dead = false;
    ref = store.on('changed', () => this.load());
    // Accept all / Revert all from the panel overrides edit mode: leave it without Done/Cancel,
    // so autoDone and Cancel can't write the old baseline back.
    // ponytail: my typing in edit mode stays as-is (Accept all keeps it, Revert all reverts to the mirrored original)
    off = store.on('override', (key: unknown) => {
      if (this.view.state.field(editField)?.key === key) this.view.dispatch({ effects: setEdit.of(null) });
    });
    constructor(readonly view: EditorView) { this.load(); }
    update(u: ViewUpdate) {
      if (u.startState.field(editField) && !u.state.field(editField) && !u.transactions.some((tr) => tr.effects.some((e) => e.is(setEdit))))
        void autoDone(u.startState);
      if (keyOf(this.view.state) !== this.key) return void this.load();
      // Persist baselines that mirror() changed while I typed (not ones set via setBaseline).
      const v = u.state.field(field), pv = u.startState.field(field);
      const viaEffect = u.transactions.some((tr) => tr.effects.some((e) => e.is(setBaseline)));
      if (!viaEffect && v.key && v.key === pv.key && v.base !== null && v.base !== pv.base) store.mirrorBaseline(v.key, v.base);
    }
    async load() {
      const key = (this.key = keyOf(this.view.state));
      const base = key ? await store.baselineFor(key) : null;
      if (this.dead || key !== keyOf(this.view.state)) return; // closed or switched file while reading
      // A table cell's inline editor shares the file's info but holds only the cell text: no baseline, no review.
      // Checked after the await: Obsidian builds the cell editor first and only then puts it in the cell.
      if (this.view.dom.parentElement?.closest('.cm-editor')) return;
      const v = this.view.state.field(field);
      if (v.key === key && v.base === base) return;
      if (key) this.view.dispatch({ effects: setBaseline.of({ key, base }) });
    }
    destroy() {
      this.dead = true;
      store.offref(this.ref);
      store.offref(this.off);
      if (this.view.state.field(editField)) void autoDone(this.view.state); // tab closed mid-edit
    }
  });

  return { extension: [field, editField, deco, tableRows, lock, editKeys, panel, loader], jump, touch };
}
