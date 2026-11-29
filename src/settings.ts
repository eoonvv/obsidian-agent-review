import { App, FileSystemAdapter, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';

export type Settings = {
  /** Log per-paragraph Edit/Revert to .agent-review/feedback.jsonl (Accept is never logged). */
  feedback: boolean;
  /** Above this size (either side), only file-level review: re-diffing per keystroke gets slow. */
  largeFileKB: number;
};

export const DEFAULT_SETTINGS: Settings = { feedback: true, largeFileKB: 300 };

type Host = Plugin & { settings: Settings; saveSettings(): Promise<void> };

export class SettingTab extends PluginSettingTab {
  constructor(app: App, private host: Host) { super(app, host); }

  display() {
    const el = this.containerEl;
    const s = this.host.settings;
    el.empty();

    new Setting(el)
      .setName('Learn from my edits')
      .setDesc('Log paragraphs you Edit or Revert to .agent-review/feedback.jsonl. Run /agent-review-rules in Claude Code to turn them into rule candidates. Accept is never logged.')
      .addToggle((t) => t.setValue(s.feedback).onChange(async (v) => { s.feedback = v; await this.host.saveSettings(); }));

    new Setting(el)
      .setName('Large file limit (KB)')
      .setDesc('Files larger than this are reviewed as a whole (Accept all / Revert all), without per-paragraph changes, so typing stays fast. Applies the next time a file is opened.')
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.min = '1';
        t.setValue(String(s.largeFileKB)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) { s.largeFileKB = n; await this.host.saveSettings(); }
        });
      });

    new Setting(el).setName('Claude Code').setHeading();
    const hooks = new Setting(el).setName('Hooks').setDesc('Checking…');
    const skill = new Setting(el).setName('/agent-review-rules skill').setDesc('Checking…');
    hooks.addButton((b) => b.setButtonText('Copy hook config').onClick(async () => {
      await navigator.clipboard.writeText(this.hookConfig());
      new Notice('Copied. Merge it into .claude/settings.json in your vault.');
    }));
    this.status().then(({ snapshot, session, hasSkill }) => {
      hooks.setDesc(snapshot && session
        ? '✓ Installed in this vault (.claude/settings.json).'
        : `Missing: ${[!snapshot && 'change tracking (PreToolUse)', !session && 'unapproved-rule warning (SessionStart)'].filter(Boolean).join(', ')}. ` +
          'Without them, Claude\'s edits are not tracked. Copy the config below into .claude/settings.json, or run the install script.');
      skill.setDesc(hasSkill
        ? '✓ Installed in .claude/skills/agent-review-rules.'
        : 'Not installed. Copy templates/skills/agent-review-rules from the plugin folder to .claude/skills/ in your vault, or run the install script.');
    });
  }

  private async status() {
    const a = this.app.vault.adapter;
    const cfg = await a.read('.claude/settings.json').catch(() => '');
    return {
      snapshot: cfg.includes('hooks/snapshot.mjs'),
      session: cfg.includes('hooks/session-start.mjs'),
      hasSkill: await a.exists('.claude/skills/agent-review-rules/SKILL.md'),
    };
  }

  /** settings.json snippet with absolute paths to this plugin's hook scripts. */
  private hookConfig() {
    const a = this.app.vault.adapter;
    const base = a instanceof FileSystemAdapter ? a.getBasePath() : '';
    const dir = `${base}/${this.host.manifest.dir}/hooks`;
    const cmd = (f: string) => [{ type: 'command', command: `node "${dir}/${f}"` }];
    return JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Edit|Write|MultiEdit', hooks: cmd('snapshot.mjs') }],
        SessionStart: [{ hooks: cmd('session-start.mjs') }],
      },
    }, null, 2);
  }
}
