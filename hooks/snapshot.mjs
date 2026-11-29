#!/usr/bin/env node
// Claude Code PreToolUse hook (Edit|Write|MultiEdit).
// On the FIRST AI touch of a vault .md file, saves the pre-AI original to
// <vault>/.agent-review/baselines/<rel> and records it in <vault>/.agent-review/pending.json.
// Never blocks the tool: always exits 0.
// ponytail: edits made via Bash (sed, heredoc) are not seen. Tell Claude to use Edit/Write in the vault CLAUDE.md.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DIR = '.agent-review';

export function findVault(abs) {
  let d = path.dirname(abs);
  for (;;) {
    if (fs.existsSync(path.join(d, '.obsidian'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

export function snapshot(filePath, now = new Date()) {
  if (!filePath) return null;
  const abs = path.resolve(filePath);
  const vault = findVault(abs);
  if (!vault) return null;
  // NFC: macOS may hand us NFD Korean names; the plugin matches on NFC too
  const rel = path.relative(vault, abs).split(path.sep).join('/').normalize('NFC');
  // skip non-notes and hidden folders (.obsidian, .agent-review, .claude, ...)
  if (!rel.endsWith('.md') || rel.split('/').some((s) => s.startsWith('.'))) return null;

  const dir = path.join(vault, DIR);
  const pendingPath = path.join(dir, 'pending.json');
  let pending = {};
  try { pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch {}
  if (pending[rel]) return null; // keep the pre-AI original, not an intermediate AI version

  const isNew = !fs.existsSync(abs);
  if (!isNew) {
    const base = path.join(dir, 'baselines', rel);
    fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.copyFileSync(abs, base);
  }
  pending[rel] = { isNew, since: now.toISOString() };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = pendingPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(pending, null, 2));
  fs.renameSync(tmp, pendingPath); // atomic: plugin never reads half a file
  return rel;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try { snapshot(JSON.parse(raw).tool_input?.file_path); }
    catch (e) { process.stderr.write(`agent-review hook: ${e.message}\n`); }
    process.exit(0);
  });
}
