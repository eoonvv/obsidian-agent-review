// Paragraph-level diff between the baseline (approved/pre-AI) and the current doc.
// Pure TS, no Obsidian imports, so it runs under plain `node` for tests.

/**
 * Offsets are into baseline (old*) and current doc (new*).
 * Pure insert: oldText is whitespace-only. Pure delete: newText is whitespace-only.
 * (Not "empty": a hunk may carry the blank-line separator of the paragraph before it.)
 */
export type Hunk = {
  oldStart: number; oldEnd: number;
  newStart: number; newEnd: number;
  oldText: string; newText: string;
};

/**
 * Lossless split: blocks.join('') === text.
 * A block = a paragraph plus the blank lines after it. Fenced code (``` / ~~~)
 * and leading frontmatter stay one block even with blank lines inside.
 */
export function splitBlocks(text: string): string[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const blocks: string[] = [];
  let cur = '';
  let gap = false; // saw a blank line after content: next content starts a new block
  let fence: RegExp | null = null; // closing-line pattern while inside a fence/frontmatter
  lines.forEach((line, i) => {
    const t = line.replace(/\r?\n$/, '');
    const blank = !fence && t.trim() === '';
    const heading = !fence && /^ {0,3}#{1,6}(\s|$)/.test(t);
    if ((gap && !blank) || (heading && cur.trim())) { blocks.push(cur); cur = ''; gap = false; }
    cur += line;
    if (blank) { if (cur.trim()) gap = true; return; }
    // a closed fence or a heading always ends its block, blank line or not
    if (fence) { if (fence.test(t)) { fence = null; gap = true; } return; }
    if (heading) { gap = true; return; }
    if (i === 0 && t === '---') { fence = /^(---|\.\.\.)\s*$/; return; }
    const m = t.match(/^ {0,3}(`{3,}|~{3,})/);
    if (m) fence = new RegExp(`^ {0,3}${m[1][0] === '`' ? '`' : '~'}{${m[1].length},}\\s*$`);
  });
  if (cur) blocks.push(cur);
  return blocks;
}

/** What counts as "the same paragraph": ignores CRLF and trailing whitespace/newlines. */
const norm = (b: string) => b.replace(/\r\n/g, '\n').trimEnd();

export function diff(oldText: string, newText: string): Hunk[] {
  const A = splitBlocks(oldText), B = splitBlocks(newText);
  const a = A.map(norm), b = B.map(norm);
  const n = a.length, m = b.length;

  // LCS table from the end. ponytail: O(n·m) blocks; fine for notes (300×300 = 90k cells), Myers if huge files matter
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);

  const offs = (bl: string[]) => { const o = [0]; for (const x of bl) o.push(o[o.length - 1] + x.length); return o; };
  const oa = offs(A), ob = offs(B);
  const tail = (s: string) => s.length - s.trimEnd().length;
  const hunk = (i0: number, i1: number, j0: number, j1: number, first = true): Hunk => {
    let os = oa[i0], ns = ob[j0];
    // "Equal" ignores trailing blank lines, but they're the separator to the next
    // paragraph: "p5\n" at EOF vs "p5\n\n" before an appended paragraph. Pull that
    // separator into the (first) hunk so apply/revert splices stay byte-exact.
    if (first && i0 > 0 && j0 > 0 && a[i0 - 1] === b[j0 - 1] && A[i0 - 1] !== B[j0 - 1]) {
      os -= tail(A[i0 - 1]); ns -= tail(B[j0 - 1]);
    }
    return {
      oldStart: os, oldEnd: oa[i1], newStart: ns, newEnd: ob[j1],
      oldText: oldText.slice(os, oa[i1]), newText: newText.slice(ns, ob[j1]),
    };
  };

  const hunks: Hunk[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; continue; }
    const i0 = i, j0 = j;
    while ((i < n || j < m) && !(i < n && j < m && a[i] === b[j])) {
      if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) i++; else j++;
    }
    // Review paragraph by paragraph whenever the pairing is obvious:
    // - same number removed and added (a rewrite) → pair them 1:1
    // - only added / only removed → one hunk per paragraph
    // Otherwise (e.g. 1 paragraph became 3) keep the run as one hunk.
    const del = i - i0, add = j - j0;
    if (del === add) for (let k = 0; k < del; k++) hunks.push(hunk(i0 + k, i0 + k + 1, j0 + k, j0 + k + 1, k === 0));
    else if (del === 0) for (let k = 0; k < add; k++) hunks.push(hunk(i0, i0, j0 + k, j0 + k + 1, k === 0));
    else if (add === 0) for (let k = 0; k < del; k++) hunks.push(hunk(i0 + k, i0 + k + 1, j0, j0, k === 0));
    else hunks.push(hunk(i0, i, j0, j));
  }
  return hunks;
}

export type Action = 'apply' | 'revise' | 'revert';

const splice = (s: string, from: number, to: number, insert: string) => s.slice(0, from) + insert + s.slice(to);

/** Put `body` where the non-blank part of `template` is, keeping its surrounding separators. */
function wrap(template: string, body: string) {
  if (!body.trim()) return '';
  const lead = template.slice(0, template.length - template.trimStart().length);
  const trail = template.slice(template.trimEnd().length);
  return lead + body.trim() + trail;
}

const newlines = (ws: string) => (ws.match(/\n/g) ?? []).length;

/**
 * Text to put at s[from, to): `text`, plus blank-line padding so it stays its own paragraph.
 * Needed when hunks are resolved out of order, e.g. accepting only the 2nd of two paragraphs
 * appended at EOF: the baseline still ends "p5\n", and inserting "B\n" there would glue
 * "p5\nB" into one paragraph.
 */
function padded(s: string, from: number, to: number, text: string) {
  const before = s.slice(0, from), after = s.slice(to);
  const wsEnd = (x: string) => x.slice(x.trimEnd().length), wsStart = (x: string) => x.slice(0, x.length - x.trimStart().length);
  if (!text.trim()) {
    // Removing a paragraph: the text on both sides must not end up glued together.
    const gap = newlines(wsEnd(before)) + newlines(text) + newlines(wsStart(after));
    return before.trim() && after.trim() && gap < 2 ? text + '\n'.repeat(2 - gap) : text;
  }
  let t = text;
  const gapBefore = newlines(before.slice(before.trimEnd().length)) + newlines(t.slice(0, t.length - t.trimStart().length));
  if (before.trim() && gapBefore < 2) t = '\n'.repeat(2 - gapBefore) + t;
  const gapAfter = newlines(t.slice(t.trimEnd().length)) + newlines(after.slice(0, after.length - after.trimStart().length));
  if (after.trim() && gapAfter < 2) t = t + '\n'.repeat(2 - gapAfter);
  return t;
}

/**
 * One per-paragraph decision. Afterwards that region is the same paragraph in doc and
 * baseline, so exactly that hunk disappears.
 * - apply:  baseline takes the AI text, doc untouched
 * - revert: doc takes the original text, baseline untouched
 * - revise: both take `final` (empty = drop the paragraph)
 * Returns the new baseline and the doc edit for [h.newStart, h.newEnd) (null = doc unchanged).
 */
export function resolve(base: string, doc: string, h: Hunk, act: Action, final = '') {
  if (act === 'apply') return { base: splice(base, h.oldStart, h.oldEnd, padded(base, h.oldStart, h.oldEnd, h.newText)), insert: null };
  if (act === 'revert') return { base, insert: padded(doc, h.newStart, h.newEnd, h.oldText) };
  const text = wrap(h.newText.trim() ? h.newText : h.oldText, final);
  return {
    base: splice(base, h.oldStart, h.oldEnd, padded(base, h.oldStart, h.oldEnd, text)),
    insert: padded(doc, h.newStart, h.newEnd, text),
  };
}

/** Nearest markdown heading above `pos` ("" if none): context for the feedback log. */
// ponytail: doesn't skip "# lines" inside code fences; rare in notes
export function headingBefore(text: string, pos: number) {
  const lines = text.slice(0, pos).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) if (/^ {0,3}#{1,6}\s/.test(lines[i])) return lines[i].trim();
  return '';
}

export type Change = { from: number; to: number; insert: string };

/**
 * The user typed while a file is under review. Edits that fall entirely in text that is
 * the same on both sides (outside every hunk) are copied into the baseline, so they don't
 * show up as "AI changes". Edits inside a hunk are left alone: they become part of the
 * new text and go in with [적용]. `changes` are offsets into the doc *before* the edit.
 */
export function mirror(base: string, hunks: Hunk[], changes: Change[]): string {
  const edits: Change[] = [];
  for (const c of changes) {
    const h = hunks.find((x) => c.from < x.newEnd && c.to > x.newStart);
    if (h) { const e = mirrorInHunk(h, c) ?? mirrorWords(h, c); if (e) edits.push(e); continue; } // touches a hunk
    let prev: Hunk | undefined;
    for (const h of hunks) if (h.newEnd <= c.from) prev = h;
    const d = prev ? prev.oldEnd - prev.newEnd : 0; // doc → baseline offset shift
    edits.push({ from: c.from + d, to: c.to + d, insert: c.insert });
  }
  return edits.sort((x, y) => y.from - x.from).reduce((s, e) => splice(s, e.from, e.to, e.insert), base);
}

/** Line offsets: starts(L)[k] = where line k begins, last = total length. */
const starts = (L: string[]) => { const o = [0]; for (const l of L) o.push(o[o.length - 1] + l.length); return o; };

/** Line identity for matching. Table rows ignore padding: Obsidian re-pads every row when a table is edited. */
const rowKey = (l: string) => (l.trim().startsWith('|') ? l.trim().replace(/\s*\|\s*/g, '|').replace(/-{3,}/g, '---') : l.replace(/\n$/, ''));

/**
 * An edit inside a hunk that only touches lines the agent didn't change (same on both sides,
 * e.g. an original table row I deleted) → the same edit in baseline terms, so it isn't shown as
 * the agent's. Whole lines are replaced: a re-padded table row has different offsets. Else null.
 */
function mirrorInHunk(h: Hunk, c: Change): Change | null {
  if (c.from < h.newStart || c.to > h.newEnd) return null;
  const N = lines(h.newText), O = lines(h.oldText), ns = starts(N), os = starts(O);
  const from = c.from - h.newStart, to = c.to - h.newStart;
  const at = (p: number) => { let k = 0; while (k + 1 < N.length && ns[k + 1] <= p) k++; return k; };
  const a = at(from), b = to > from ? at(to - 1) : a;
  const old = new Map<number, number>(); // new line → its unchanged old line
  let oi = 0;
  for (const r of ops(O.map(rowKey), N.map(rowKey))) if ('eq' in r) old.set(r.eq, oi++); else oi += r.del.length;
  const oa = old.get(a), ob = old.get(b);
  if (oa === undefined || ob === undefined) return null;
  for (let k = a; k <= b; k++) if (old.get(k) !== oa + (k - a)) return null;
  const seg = N.slice(a, b + 1).join('');
  return { from: h.oldStart + os[oa], to: h.oldStart + os[ob + 1], insert: seg.slice(0, from - ns[a]) + c.insert + seg.slice(to - ns[a]) };
}

/**
 * An edit inside a hunk that only touches words the agent didn't change (fine()'s '=' parts,
 * e.g. fixing a typo next to the agent's words) → the same edit in baseline terms. An edit
 * touching or right next to the agent's words ('+'/'-') stays the agent's. Else null.
 */
function mirrorWords(h: Hunk, c: Change): Change | null {
  const lo = h.oldText.length - h.oldText.trimStart().length, ln = h.newText.length - h.newText.trimStart().length;
  let o = h.oldStart + lo, n = h.newStart + ln;
  const segs = fine(h.oldText.trim(), h.newText.trim());
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k], len = s.text.length;
    if (s.op === '-') { o += len; continue; }
    if (s.op === '+') { n += len; continue; }
    // merge the run of '=' segments, then: does the edit sit inside it, away from changed words?
    let end = k, eqLen = len;
    while (segs[end + 1]?.op === '=') eqLen += segs[++end].text.length;
    const touchesPrev = k > 0 && c.from === n, touchesNext = end < segs.length - 1 && c.to === n + eqLen;
    const same = h.oldText.slice(o - h.oldStart, o - h.oldStart + eqLen) === h.newText.slice(n - h.newStart, n - h.newStart + eqLen);
    if (same && c.from >= n && c.to <= n + eqLen && !touchesPrev && !touchesNext)
      return { from: o + c.from - n, to: o + c.to - n, insert: c.insert };
    o += eqLen; n += eqLen; k = end;
  }
  return null;
}

/**
 * One big change → per-line changes. Obsidian's table menu (delete row, move column…) replaces
 * the whole table; split, the untouched rows drop out and mirror() can place the rest.
 */
export function splitLines(before: string, c: Change): Change[] {
  const A = lines(before.slice(c.from, c.to)), B = lines(c.insert), oa = starts(A);
  const out: Change[] = [];
  let i = 0, j = 0;
  for (const r of ops(A.map(rowKey), B.map(rowKey))) {
    if ('eq' in r) { // same row, maybe re-padded: its own one-line change
      if (A[i] !== B[r.eq]) out.push({ from: c.from + oa[i], to: c.from + oa[i + 1], insert: B[r.eq] });
      i++; j = r.eq + 1; continue;
    }
    out.push({ from: c.from + oa[i], to: c.from + oa[i + r.del.length], insert: B.slice(j, j + r.add.length).join('') });
    i += r.del.length; j += r.add.length;
  }
  return out;
}

/**
 * Display-only detail inside one changed paragraph, so a 1-row table edit or a 1-word
 * deletion doesn't look like the whole paragraph was rewritten. Accept/Revert stay per paragraph.
 * Line diff first; equal-count runs of changed lines are paired and word-diffed (`words`).
 * '=' / '+' texts are new-text slices in order (they add up to newText); '-' is old text, placed
 * where it was. `line`: whole lines (with their '\n').
 */
export type Seg = { op: '=' | '+' | '-'; text: string; line: boolean };

function ops<T>(a: T[], b: T[]) {
  const n = a.length, m = b.length;
  // ponytail: O(n·m) again; callers keep inputs to one paragraph
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  // runs: [equal items..., then a changed run as {del, add}]
  const runs: ({ eq: number } | { del: number[]; add: number[] })[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { runs.push({ eq: j }); i++; j++; continue; }
    const del: number[] = [], add: number[] = [];
    while ((i < n || j < m) && !(i < n && j < m && a[i] === b[j])) {
      if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) del.push(i++); else add.push(j++);
    }
    runs.push({ del, add });
  }
  return runs;
}

export const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function fine(oldText: string, newText: string, words = true): Seg[] {
  const A = lines(oldText), B = lines(newText);
  const out: Seg[] = [];
  const push = (op: Seg['op'], text: string, line: boolean) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.op === op && last.line === line && op !== '=') last.text += text;
    else out.push({ op, text, line });
  };
  const strip = (l: string) => l.replace(/\n$/, '');
  // Table rows compare without padding (rowKey), or a one-cell change would show the whole table "removed + added".
  const key = (l: string) => (words ? strip(l) : rowKey(l));
  for (const r of ops(A.map(key), B.map(key))) {
    if ('eq' in r) { push('=', B[r.eq], true); continue; }
    if (words && r.del.length === r.add.length) r.del.forEach((d, k) => pair(A[d], B[r.add[k]]));
    else { push('-', r.del.map((d) => A[d]).join(''), true); push('+', r.add.map((a) => B[a]).join(''), true); }
  }
  return out;

  function pair(oldLine: string, newLine: string) {
    const tok = (s: string) => strip(s).match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
    const a = tok(oldLine), b = tok(newLine);
    const runs = ops(a, b);
    // mostly rewritten → word confetti is harder to read than old line / new line
    const solid = (t: string[]) => t.join('').replace(/\s/g, '').length;
    const same = solid(runs.flatMap((r) => ('eq' in r ? [b[r.eq]] : [])));
    if (same * 2 < Math.max(solid(a), solid(b))) { push('-', oldLine, true); push('+', newLine, true); return; }
    for (const r of runs) {
      if ('eq' in r) { push('=', b[r.eq], false); continue; }
      push('-', r.del.map((k) => a[k]).join(''), false);
      push('+', r.add.map((k) => b[k]).join(''), false);
    }
    if (newLine.endsWith('\n')) push('=', '\n', false);
  }
}
