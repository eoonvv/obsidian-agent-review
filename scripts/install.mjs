// Usage: npm run install-vault -- "/path/to/vault"
// 1) symlinks this repo into <vault>/.obsidian/plugins/agent-review
// 2) adds the hooks to <vault>/.claude/settings.json (merging, idempotent)
// 3) copies the /agent-review-rules skill into <vault>/.claude/skills/
import fs from 'node:fs';
import path from 'node:path';

const vault = process.argv[2];
if (!vault || !fs.existsSync(path.join(vault, '.obsidian'))) {
  console.error('Not an Obsidian vault (no .obsidian folder):', vault);
  process.exit(1);
}
const repo = path.resolve(import.meta.dirname, '..');

const link = path.join(vault, '.obsidian', 'plugins', 'agent-review');
fs.mkdirSync(path.dirname(link), { recursive: true });
if (!fs.existsSync(link)) fs.symlinkSync(repo, link, 'dir');
console.log('plugin →', link);

const settingsPath = path.join(vault, '.claude', 'settings.json');
let settings = {};
if (fs.existsSync(settingsPath)) settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const addHook = (event, matcher, script) => {
  const command = `node "${path.join(repo, 'hooks', script)}"`;
  const list = ((settings.hooks ??= {})[event] ??= []);
  if (!list.some((m) => m.hooks?.some((h) => h.command === command)))
    list.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] });
};
addHook('PreToolUse', 'Edit|Write|MultiEdit', 'snapshot.mjs');
addHook('SessionStart', null, 'session-start.mjs');
fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
console.log('hooks →', settingsPath);

const skill = path.join(vault, '.claude', 'skills', 'agent-review-rules');
fs.mkdirSync(skill, { recursive: true });
fs.copyFileSync(path.join(repo, 'templates', 'skills', 'agent-review-rules', 'SKILL.md'), path.join(skill, 'SKILL.md'));
console.log('skill →', skill);
console.log('Now enable "Agent Review" in Obsidian → Settings → Community plugins.');
