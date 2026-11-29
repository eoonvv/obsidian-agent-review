---
name: agent-review-rules
description: Turn the user's Agent Review feedback (paragraphs they edited or reverted in Obsidian) into rule candidates in CLAUDE.md, for the user to approve one by one. Use when the user runs /agent-review-rules or asks to learn from their edits.
---

# Agent Review → rule candidates

The Agent Review Obsidian plugin logs every paragraph the user **edited** or **reverted** after
Claude wrote it. Your job: find the user's consistent preferences in that log and propose
them as rules in `CLAUDE.md`. The user approves each rule in Obsidian; you never decide alone.

## Inputs (vault root)

- `.agent-review/feedback.jsonl` — one JSON object per line:
  - `action: "revise"` — the user rewrote Claude's text. Compare `ai` (what Claude wrote) with
    `final` (what the user kept). `original` is the text before Claude touched it ("" = Claude added it).
  - `action: "revert"` — the user threw Claude's text (`ai`) away and kept `original`.
    `ai: ""` means Claude deleted `original` and the user wanted it back.
  - `file`, `heading` — where it happened. Use them as context ("in meeting notes", "under ## 요약").
- `CLAUDE.md` — current rules. Approved rules live under `## Agent Review rules`.
- `.agent-review/feedback-archive/*.jsonl` — older logs. Read them ONLY for records with
  `file: "CLAUDE.md"` and `action: "revert"`: those are rules the user already rejected.

## Steps

1. If `.agent-review/pending.json` has a `"CLAUDE.md"` key, STOP: earlier candidates are still
   waiting for review. Tell the user to finish reviewing `CLAUDE.md` in Obsidian first.
2. Read `feedback.jsonl`. If it is missing or empty, tell the user there is nothing to learn yet and stop.
3. Ignore records with `file: "CLAUDE.md"` (those are reviews of rules, not of notes),
   except to learn which rules were rejected.
4. Find patterns. **A rule needs at least 2 supporting records.** One-off edits are not rules.
   Good rules are concrete and say *when* they apply:
   - weak: "Write concisely."
   - good: "In meeting notes, keep the summary to 3 bullet points or fewer; drop background explanation."
   - good: "Don't delete paragraphs the user wrote, even if they look redundant." (from reverts with `ai: ""`)
5. Skip candidates that duplicate an existing rule or resemble a rejected one. If new evidence
   refines an existing rule, edit that rule's paragraph instead of adding a new one.
6. Write the candidates into `CLAUDE.md` under `## Agent Review rules` (add the heading at the end
   of the file if it doesn't exist). Format, so the plugin can review each rule on its own:
   - **one rule per paragraph, with a blank line between rules** — NOT a bullet list
     (a list is one paragraph, so the user couldn't approve rules separately)
   - end each rule with `(evidence: N)`
   - write rules in the language the user's notes are written in
7. **Use the Edit/Write tools for `CLAUDE.md`, never Bash.** The plugin only notices
   Edit/Write, and an unnoticed rule would skip the user's approval.
8. Archive the log so the same records aren't counted again:
   `mkdir -p .agent-review/feedback-archive && mv .agent-review/feedback.jsonl ".agent-review/feedback-archive/$(date +%Y%m%d-%H%M%S).jsonl"`
9. Tell the user how many candidates you wrote, and to open `CLAUDE.md` in Obsidian:
   **Accept** = approve, **Edit** = fix the wording and approve, **Revert** = reject.

## Example

Feedback (3 records, all in `notes/회의*.md`, `heading: "## 요약"`): Claude wrote 5–7 bullet
summaries; the user cut each one down to 3 bullets and removed full sentences.

Candidate written to `CLAUDE.md`:

```
## Agent Review rules

회의 노트의 "## 요약"은 3개 이하의 짧은 bullet로만 쓴다. 완전한 문장이나 배경 설명은 넣지 않는다. (evidence: 3)
```
