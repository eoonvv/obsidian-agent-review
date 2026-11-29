// Run: node hooks/snapshot.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { snapshot } from './snapshot.mjs';

const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
fs.mkdirSync(path.join(vault, '.obsidian'));
fs.mkdirSync(path.join(vault, 'notes'));
const note = path.join(vault, 'notes', 'a.md');
fs.writeFileSync(note, 'original');
const read = (p) => fs.readFileSync(path.join(vault, '.agent-review', p), 'utf8');

// first touch saves the original
assert.equal(snapshot(note), 'notes/a.md');
assert.equal(read('baselines/notes/a.md'), 'original');

// second touch keeps the pre-AI original
fs.writeFileSync(note, 'ai v1');
assert.equal(snapshot(note), null);
assert.equal(read('baselines/notes/a.md'), 'original');

// new file: recorded, no baseline
assert.equal(snapshot(path.join(vault, 'new.md')), 'new.md');
const pending = JSON.parse(read('pending.json'));
assert.deepEqual(Object.keys(pending).sort(), ['new.md', 'notes/a.md']);
assert.equal(pending['new.md'].isNew, true);
assert.equal(pending['notes/a.md'].isNew, false);

// NFD Korean filename is stored under its NFC key
const nfd = path.join(vault, '회의.md'.normalize('NFD'));
fs.writeFileSync(nfd, 'k');
assert.equal(snapshot(nfd), '회의.md'.normalize('NFC'));

// ignored: non-md, hidden folders, outside any vault
assert.equal(snapshot(path.join(vault, 'x.png')), null);
assert.equal(snapshot(path.join(vault, '.obsidian', 'app.md')), null);
assert.equal(snapshot(path.join(os.tmpdir(), 'nowhere.md')), null);

// CLI: hook stdin, always exit 0 even on garbage
const hook = new URL('./snapshot.mjs', import.meta.url).pathname;
const b = path.join(vault, 'b.md');
fs.writeFileSync(b, 'bee');
execFileSync('node', [hook], { input: JSON.stringify({ tool_input: { file_path: b } }) });
assert.equal(read('baselines/b.md'), 'bee');
execFileSync('node', [hook], { input: 'not json', stdio: ['pipe', 'pipe', 'pipe'] });

console.log('snapshot ok');

// --- SessionStart hook: always the Edit/Write rule; plus a warning while CLAUDE.md is under review
const { sessionContext, EDIT_RULE } = await import('./session-start.mjs');
assert.equal(sessionContext(vault), EDIT_RULE, 'CLAUDE.md not pending → only the Edit/Write rule');
fs.writeFileSync(path.join(vault, 'CLAUDE.md'), '# rules\n');
snapshot(path.join(vault, 'CLAUDE.md')); // Claude is about to write rule candidates
assert.match(sessionContext(vault), /NOT approved.*baselines\/CLAUDE\.md/s);
assert.ok(sessionContext(vault).startsWith(EDIT_RULE), 'keeps the Edit/Write rule');
assert.match(sessionContext(path.join(vault, 'notes')), /NOT approved/, 'works from a subfolder');
assert.equal(sessionContext(os.tmpdir()), null, 'outside a vault');
const session = new URL('./session-start.mjs', import.meta.url).pathname;
const out = execFileSync('node', [session], { input: JSON.stringify({ cwd: vault }) }).toString();
assert.equal(JSON.parse(out).hookSpecificOutput.hookEventName, 'SessionStart');
console.log('session-start ok');

fs.rmSync(vault, { recursive: true });
