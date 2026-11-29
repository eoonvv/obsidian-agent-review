#!/usr/bin/env node
// Claude Code SessionStart hook, inside a vault. Always: tell Claude to edit notes only with
// Edit/Write (the snapshot hook can't see Bash edits, so they'd skip review). And while CLAUDE.md
// has rule candidates the user hasn't approved yet, tell Claude to follow the approved version
// instead — otherwise a new session would read them as rules. Never blocks: always exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DIR, findVault } from './snapshot.mjs';

export const RULES = 'CLAUDE.md';

export const EDIT_RULE = 'Agent Review: this is an Obsidian vault whose note edits the user reviews. ' +
  'Change .md files ONLY with the Edit/Write tools, never via Bash (sed, echo, cat >, mv, cp, etc.): ' +
  'Bash edits skip the review.';

export function sessionContext(cwd) {
  const vault = findVault(path.join(cwd, '_')); // findVault starts at the parent of its argument
  if (!vault) return null;
  let pending = {};
  try { pending = JSON.parse(fs.readFileSync(path.join(vault, DIR, 'pending.json'), 'utf8')); } catch {}
  if (!pending[RULES]) return EDIT_RULE;
  const approved = `${DIR}/baselines/${RULES}`;
  return EDIT_RULE + '\n' + (pending[RULES].isNew
    ? `Agent Review: ${RULES} was written by Claude and the user has NOT approved any of it yet. Do not follow ${RULES}.`
    : `Agent Review: ${RULES} contains rule candidates the user has NOT approved yet. ` +
      `Follow the approved version at ${approved} instead, and ignore anything in ${RULES} that differs from it.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      let cwd = process.cwd();
      try { cwd = JSON.parse(raw).cwd ?? cwd; } catch {}
      const ctx = sessionContext(cwd);
      if (ctx) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }));
    } catch (e) { process.stderr.write(`agent-review session hook: ${e.message}\n`); }
    process.exit(0);
  });
}
