// Run: node src/diff.test.ts   (Node ≥ 23 runs TypeScript directly)
import assert from 'node:assert/strict';
import { diff, fine, headingBefore, mirror, resolve, splitBlocks, splitLines, type Hunk } from './diff.ts';

// Replace ranges right-to-left so earlier offsets stay valid.
const applyAll = (base: string, hs: Hunk[]) =>
  [...hs].reverse().reduce((s, h) => s.slice(0, h.oldStart) + h.newText + s.slice(h.oldEnd), base);
const revertAll = (doc: string, hs: Hunk[]) =>
  [...hs].reverse().reduce((s, h) => s.slice(0, h.newStart) + h.oldText + s.slice(h.newEnd), doc);

// --- splitBlocks is lossless and respects fences / frontmatter
const md = '---\ntitle: x\n\ntags: [a]\n---\n\n# H\n\npara one\nline two\n\n```js\na()\n\nb()\n```\n\n~~~\n\n~~~\nlast';
const bl = splitBlocks(md);
assert.equal(bl.join(''), md);
assert.deepEqual(bl.map((b) => b.trimEnd()), [
  '---\ntitle: x\n\ntags: [a]\n---', '# H', 'para one\nline two', '```js\na()\n\nb()\n```', '~~~\n\n~~~', 'last',
]);
// headings split even without blank lines around them (Claude often writes "## 제목\n본문")
assert.deepEqual(splitBlocks('intro\n## 제목\n본문\n').map((b) => b.trimEnd()), ['intro', '## 제목', '본문']);
assert.equal(splitBlocks('\n\nfirst\n').join(''), '\n\nfirst\n'); // leading blanks don't make an empty block
assert.equal(splitBlocks('').length, 0);

// --- no-op cases
assert.deepEqual(diff('a\n\nb\n', 'a\n\nb\n'), []);
assert.deepEqual(diff('a\r\n\r\nb\r\n', 'a\n\nb\n'), [], 'CRLF only');
assert.deepEqual(diff('a\n\nb', 'a\n\nb\n\n'), [], 'trailing newline only');

// --- fixture: modify #2, delete #4, append one
const base = 'p1\n\np2\n\np3\n\np4\n\np5\n';
const doc = 'p1\n\np2 edited\n\np3\n\np5\n\np6 new\n';
const hs = diff(base, doc);
assert.equal(hs.length, 3);
assert.equal(hs[0].oldText.trim(), 'p2');
assert.equal(hs[0].newText.trim(), 'p2 edited');
assert.equal(hs[1].oldText.trim(), 'p4');
assert.equal(hs[1].newText.trim(), '', 'pure delete');
assert.equal(hs[2].newText.trim(), 'p6 new');
assert.equal(hs[2].oldText.trim(), '', 'pure insert');
assert.equal(applyAll(base, hs), doc);
assert.equal(revertAll(doc, hs), base);

// --- full rewrite of 3 paragraphs → 3 separate hunks, not one giant one
assert.equal(diff('a\n\nb\n\nc\n', 'x\n\ny\n\nz\n').length, 3);
// unequal counts stay grouped
assert.equal(diff('a\n\nb\n', 'x\n\ny\n\nz\n').length, 1);

// --- pure inserts / deletes split per paragraph (e.g. a heading + 2 rules appended)
assert.deepEqual(diff('', 'hello\n\nworld\n').map((h) => h.newText.trim()), ['hello', 'world']);
assert.deepEqual(diff('r\n', 'r\n\n## H\n\nrule 1\n\nrule 2\n').map((h) => h.newText.trim()), ['## H', 'rule 1', 'rule 2']);
assert.deepEqual(diff('a\n\nx\n\ny\n\nb\n', 'a\n\nb\n').map((h) => h.oldText.trim()), ['x', 'y']);

// --- property test: random paragraph edits, seeded so failures reproduce
let seed = 42;
const rnd = (k: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % k);
for (let run = 0; run < 500; run++) {
  const paras = Array.from({ length: rnd(8) }, (_, i) => `para ${run}-${i}${rnd(3) ? '' : '\nsecond line'}`);
  const edited = [...paras];
  for (let e = rnd(5); e > 0; e--) {
    const at = rnd(edited.length + 1);
    const op = rnd(3);
    if (op === 0) edited.splice(at, 0, `ins ${run}-${e}`);
    else if (op === 1 && edited.length) edited.splice(at % edited.length, 1);
    else if (edited.length) edited[at % edited.length] += ' (ai)';
  }
  // real files end with a single "\n" (or none), not a blank line
  const end = ['\n\n', '\n', ''][run % 3];
  const join = (ps: string[]) => ps.map((p) => p + '\n\n').join('').replace(/\n\n$/, end);
  const b0 = join(paras), d0 = join(edited);
  const h = diff(b0, d0);
  assert.equal(applyAll(b0, h), d0, `apply run ${run}`);
  assert.equal(revertAll(d0, h), b0, `revert run ${run}`);
  for (let k = 1; k < h.length; k++) assert.ok(h[k].oldStart >= h[k - 1].oldEnd && h[k].newStart >= h[k - 1].newEnd, 'sorted, no overlap');
}

console.log('diff ok');

// --- resolve(): each action removes exactly its hunk and leaves the others alone
{
  const doIt = (b: string, d: string, k: number, act: 'apply' | 'revise' | 'revert', final = '') => {
    const h = diff(b, d)[k];
    const r = resolve(b, d, h, act, final);
    const d2 = r.insert === null ? d : d.slice(0, h.newStart) + r.insert + d.slice(h.newEnd);
    return { b: r.base, d: d2 };
  };
  const texts = (b: string, d: string) => diff(b, d).map((h) => [h.oldText.trim(), h.newText.trim()]);
  for (const k of [0, 1, 2]) for (const act of ['apply', 'revert', 'revise'] as const) {
    const before = texts(base, doc);
    const r = doIt(base, doc, k, act, 'my words');
    const after = texts(r.b, r.d);
    assert.deepEqual(after, before.filter((_, i) => i !== k), `${act} hunk ${k}`);
    if (act === 'revise') assert.ok(r.d.includes('my words') && r.b.includes('my words'));
    if (act === 'apply') assert.equal(r.d, doc);
    if (act === 'revert') assert.equal(r.b, base);
  }
  // resolving every hunk one by one (re-diffing each time) ends with nothing left
  for (const act of ['apply', 'revert', 'revise'] as const) {
    let b = base, d = doc;
    while (diff(b, d).length) ({ b, d } = doIt(b, d, 0, act, 'x'));
    if (act === 'apply') assert.equal(d, doc);
    if (act === 'revert') assert.equal(d, base);
  }
  // revise to empty drops the paragraph cleanly
  const r = doIt('a\n\nb\n\nc\n', 'a\n\nB\n\nc\n', 0, 'revise', '  ');
  assert.equal(r.d, 'a\n\nc\n');
  assert.deepEqual(diff(r.b, r.d), []);
  // new file: apply the only hunk → baseline becomes the doc
  assert.equal(doIt('', 'new\n', 0, 'apply').b, 'new\n');

  // out of order at EOF: accept only rule 2 / revert only the 2nd deleted paragraph → no gluing
  const B0 = 'r\n', D0 = 'r\n\n## H\n\nrule 1\n\nrule 2\n';
  for (const k of [0, 1, 2]) for (const act of ['apply', 'revert', 'revise'] as const) {
    const r2 = doIt(B0, D0, k, act, 'mine');
    const left = diff(r2.b, r2.d).map((h) => h.newText.trim());
    assert.deepEqual(left, ['## H', 'rule 1', 'rule 2'].filter((_, i) => i !== k), `EOF ${act} ${k}`);
  }
  const B1 = 'p\n\nX\n\nY\n', D1 = 'p\n';
  for (const k of [0, 1]) {
    const r3 = doIt(B1, D1, k, 'revert');
    assert.deepEqual(diff(r3.b, r3.d).map((h) => h.oldText.trim()), ['X', 'Y'].filter((_, i) => i !== k), `EOF revert del ${k}`);
  }
  // every order of resolving the 3 appended paragraphs ends clean
  for (const order of [[2, 1, 0], [1, 2, 0], [0, 2, 1]]) for (const act of ['apply', 'revert'] as const) {
    let b = B0, d = D0;
    for (const want of order) {
      const all = diff(b, d), labels = ['## H', 'rule 1', 'rule 2'];
      const k = all.findIndex((h) => h.newText.trim() === labels[want]);
      ({ b, d } = doIt(b, d, k, act));
    }
    assert.deepEqual(diff(b, d), [], `order ${order} ${act}`);
    assert.deepEqual(diff(act === 'apply' ? D0 : B0, d), [], 'end state');
  }
}

console.log('resolve ok');

// --- headingBefore
assert.equal(headingBefore('# A\n\nx\n\n## B\n\ny\n', 14), '## B');
assert.equal(headingBefore('# A\n\nx\n', 5), '# A');
assert.equal(headingBefore('no heading\n', 5), '');
assert.equal(headingBefore('#hashtag\n\nx', 10), '', 'tags are not headings');
console.log('heading ok');

// --- mirror(): my typing outside AI changes goes into the baseline too
{
  const hs = diff(base, doc); // base/doc fixture from above: 3 hunks
  const texts = (b: string, d: string) => diff(b, d).map((h) => [h.oldText.trim(), h.newText.trim()]);
  const type = (d: string, at: number, s: string) => d.slice(0, at) + s + d.slice(at);

  // typing inside an unchanged paragraph (p3) → same 3 hunks, nothing new
  const at = doc.indexOf('p3') + 1;
  const b1 = mirror(base, hs, [{ from: at, to: at, insert: ' 내 글' }]);
  assert.deepEqual(texts(b1, type(doc, at, ' 내 글')), texts(base, doc));
  assert.ok(b1.includes('p 내 글3'));

  // deleting inside an unchanged paragraph (p1, before any hunk)
  const b2 = mirror(base, hs, [{ from: 0, to: 1, insert: '' }]);
  assert.deepEqual(texts(b2, doc.slice(1)), texts(base, doc));

  // typing inside an AI paragraph → baseline untouched, the hunk's new text grows
  const inAi = doc.indexOf('edited');
  assert.equal(mirror(base, hs, [{ from: inAi, to: inAi, insert: 'X' }]), base);

  // property: random typing anywhere keeps "outside" text in sync → hunks only change where typed inside
  let s = 7;
  const rnd = (k: number) => ((s = (s * 1103515245 + 12345) % 2 ** 31) % k);
  for (let run = 0; run < 300; run++) {
    const pos = rnd(doc.length + 1);
    const ins = rnd(2) ? 'zz' : '';
    const to = ins ? pos : Math.min(doc.length, pos + 1);
    const d2 = doc.slice(0, pos) + ins + doc.slice(to);
    const b2r = mirror(base, hs, [{ from: pos, to, insert: ins }]);
    const inside = hs.some((h) => pos < h.newEnd && to > h.newStart);
    if (!inside) assert.equal(diff(b2r, d2).length, 3, `run ${run}: outside edit must not add hunks`);
    // inside: lines the agent didn't change go into the baseline — never more hunks than leaving it alone
    // (deleting a blank line can merge two paragraphs into one hunk either way)
    else assert.ok(diff(b2r, d2).length <= diff(base, d2).length, `run ${run}: inside edit must not add hunks`);
  }

  // Obsidian's table menu deletes an original row from a table the agent added a row to:
  // the whole table is replaced (and re-padded); only the agent's row stays a change.
  const tb = 'intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nend\n';
  const td = 'intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n\nend\n';
  const th = diff(tb, td);
  const tFrom = td.indexOf('| a'), tTo = td.indexOf('\n\nend');
  const rebuilt = '| a   | b |\n| --- | --- |\n| 3   | 4 |\n| 5   | 6 |';
  const td2 = td.slice(0, tFrom) + rebuilt + td.slice(tTo);
  const tb2 = mirror(tb, th, splitLines(td, { from: tFrom, to: tTo, insert: rebuilt }));
  const left = diff(tb2, td2);
  assert.equal(left.length, 1);
  assert.equal(fine(left[0].oldText.trim(), left[0].newText.trim(), false).filter((x) => x.op !== '=').map((x) => x.op + x.text).join(''), '+| 5   | 6 |');
}
// my edit to a word the agent didn't touch, inside its paragraph → baseline; next to its words → the agent's
{
  const base = '오늘은 회의에서 논의했다. 다음 주까지.\n', doc = '오늘은 팀 회의에서 논의했다. 다음 주까지.\n';
  const hs = diff(base, doc), at = doc.indexOf('다음');
  assert.equal(mirror(base, hs, [{ from: at, to: at + 2, insert: '이번' }]), '오늘은 회의에서 논의했다. 이번 주까지.\n');
  const t = doc.indexOf('팀') + 1; // typing right after the agent's word
  assert.equal(mirror(base, hs, [{ from: t, to: t, insert: '장' }]), base);
}
console.log('mirror ok');

// --- property: on random edits, resolving ANY one hunk with ANY action removes exactly that hunk
{
  let s = 99;
  const rnd = (k: number) => ((s = (s * 1103515245 + 12345) % 2 ** 31) % k);
  const acts = ['apply', 'revert', 'revise'] as const;
  for (let run = 0; run < 800; run++) {
    const paras = Array.from({ length: rnd(7) }, (_, i) => `p${run}-${i}`);
    const edited = [...paras];
    for (let e = rnd(5); e > 0; e--) {
      const at = rnd(edited.length + 1), op = rnd(3);
      if (op === 0) edited.splice(at, 0, `ins${run}-${e}`);
      else if (op === 1 && edited.length) edited.splice(at % edited.length, 1);
      else if (edited.length) edited[at % edited.length] += ' ai';
    }
    const join = (ps: string[], end: string) => ps.map((p) => p + '\n\n').join('').replace(/\n\n$/, end);
    const b = join(paras, ['\n\n', '\n', ''][rnd(3)]), d = join(edited, ['\n\n', '\n', ''][rnd(3)]);
    const hs = diff(b, d);
    if (!hs.length) continue;
    const k = rnd(hs.length), act = acts[rnd(3)];
    const r = resolve(b, d, hs[k], act, `mine${run}`);
    const d2 = r.insert === null ? d : d.slice(0, hs[k].newStart) + r.insert + d.slice(hs[k].newEnd);
    const key = (h: { oldText: string; newText: string }) => h.oldText.trim() + '→' + h.newText.trim();
    assert.deepEqual(diff(r.base, d2).map(key), hs.filter((_, i) => i !== k).map(key), `run ${run} ${act} #${k}\n${JSON.stringify(b)}\n${JSON.stringify(d)}`);
  }
}
console.log('resolve property ok');

// --- fine(): only the changed part of a paragraph
{
  const show = (o: string, n: string, w = true) => fine(o, n, w).map((s) => (s.op === '=' ? '' : s.op) + JSON.stringify(s.text)).join(' ');
  // a table row added: only that row
  assert.equal(show('| a | b |\n|---|---|\n| 1 | 2 |', '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |', false),
    '"| a | b |\\n" "|---|---|\\n" "| 1 | 2 |\\n" +"| 3 | 4 |"');
  // Obsidian re-padded the table + a row added: still only that row
  assert.equal(show('| a | b |\n|---|---|\n| 1 | 2 |', '| a   | b |\n| --- | ----- |\n| 1   | 2 |\n| 333 | 4 |', false),
    '"| a   | b |\\n" "| --- | ----- |\\n" "| 1   | 2 |\\n" +"| 333 | 4 |"');
  // one word deleted
  assert.equal(show('오늘은 매우 좋은 날', '오늘은 좋은 날'), '"오늘은" " " -"매우 " "좋은" " " "날"');
  // mostly rewritten line → whole old line / whole new line
  assert.equal(show('the quick brown fox', 'a slow red cat'), '-"the quick brown fox" +"a slow red cat"');
  // '=' and '+' always rebuild the new text
  let seed2 = 7;
  const r2 = (k: number) => ((seed2 = (seed2 * 1103515245 + 12345) % 2 ** 31) % k);
  const W = ['a', 'b', 'c', '가', '나', '!', ' ', '\n'];
  for (let run = 0; run < 300; run++) {
    const o = Array.from({ length: r2(30) }, () => W[r2(W.length)]).join('');
    const n = Array.from({ length: r2(30) }, () => W[r2(W.length)]).join('');
    for (const w of [true, false]) {
      const s = fine(o, n, w);
      assert.equal(s.filter((x) => x.op !== '-').map((x) => x.text).join(''), n, `new ${run}`);
      assert.equal(s.filter((x) => x.op !== '+').map((x) => x.text).join('').replace(/\n/g, ''), o.replace(/\n/g, ''), `old ${run}`);
    }
  }
}
console.log('fine ok');
