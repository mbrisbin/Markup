# Markup — details

_Markup was first called ai-mipmap. On first launch it moves `~/.ai-mipmap` to `~/.markup` and updates its hook entry in your Claude settings._

Keep the documentation your AI agents rely on honest. Markup tracks how often Claude Code (and its sub-agents, skills and plugins) reads two kinds of docs:

- **markdown** — READMEs, `CLAUDE.md`, design notes, memory files;
- **comments in code** — inline comments, block comments and docstrings.

Stale docs mislead future agents. Markup shows which docs are read most, which are old but still heavily used, which comments may no longer match the code under them, and which agents over-rotate on one topic. Code itself isn't tracked as a stat — your IDE covers that.

## How it works

```
Claude Code ──PostToolUse / SessionStart──▶ hook/markup-hook.js ──append──▶ ~/.markup/logs/<folder>/events.jsonl
~/.claude/projects/*.jsonl (transcripts) ──read-only import──────────────────▲
                                                         Electron app ◀── reads logs, writes reports
```

- **Live hook** logs every tool call that loads text into context: `Read` (exact line range), shell reads (`cat`, `head`, `tail`, `sed -n 'A,Bp'`, `nl`, `bat`), `Grep`/`Glob` matches, `Edit`/`Write`, and `Skill` loads. On `SessionStart` it logs the `CLAUDE.md` files and memory index loaded automatically.
- **Transcript import** backfills history from Claude Code's own transcripts, including sub-agent transcripts. It is incremental and dedupes against the hook by tool-call id.
- Each event records the agent: `main`, or the sub-agent type (`Explore`, `Plan`, a plugin's agent, …).
- **What counts**: a markdown read counts its whole line range. A read of a source file counts only the comment and docstring lines inside the range it loaded; a read that loaded no comments, searches and edits are ignored. Comments are found by a lightweight scanner for C-style languages (JS/TS, Java, C/C++, Go, Rust, Swift, Kotlin, C#, QML, …), Python (`#` and docstrings), shell/Ruby/YAML/TOML (`#`), SQL/Lua/Haskell (`--`), HTML/XML (`<!-- -->`) and Vue/Svelte.

## Access model

- You grant folders in the app. Nothing outside a granted folder is logged, except Claude's own instruction files under `~/.claude` (memory, plugins, skills) that sessions in that folder read.
- Granted folders are read-only, with one exception: **markdown files you edit in the Markdown tab**. Saving is limited to existing `.md`/`.mdx`/`.markdown` files inside a granted folder (symlinks pointing outside are refused). Save is refused if the file changed on disk since you opened it, and the previous version is copied to `~/.markup/backups/` before it is overwritten.
- Everything else Markup writes goes to its data folder, `~/.markup` (`MARKUP_HOME` overrides it):
  - `config.json` — granted folders and thresholds
  - `logs/<folder-id>/events.jsonl` — the log
  - `logs/<folder-id>/remaps.jsonl` — which lines survived each markdown edit (see below)
  - `snapshots/<folder-id>/` — line hashes (not text) of the last-seen version of each file that was read, used to spot edits
  - `reports/<folder-id>/daily-YYYY-MM-DD.md`, `weekly-YYYY-Www.md`
- The renderer has no Node access (context isolation and sandboxing); all file access goes through checked IPC in the main process.
- Granting a folder appends the live hook to your Claude user settings (below). That is the only change it makes outside its data folder and your saved markdown.

## Setup

```bash
npm install
```

```bash
npm start
```

Then **Grant a folder…**. History from your transcripts appears straight away.

Granting a folder also installs the live hook in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`), so new reads are logged as they happen. The install only appends:
- Your existing settings, hooks and matchers are kept exactly as they were. Markup adds one `PostToolUse` group and one `SessionStart` group after them.
- If the hook is already there, nothing changes. If the app has moved, only the path in Markup's own entry is updated.
- If the file isn't valid JSON, it is left alone and the app tells you.
- The previous file is copied to `~/.markup/backups/claude-settings/` first.

The hook is installed once, for all projects. For folders you granted before this existed, use **Install hook now** in the **Setup** tab, or `node src/cli.js folders add <path>`, which installs it the same way. To see exactly what gets added, open **What gets added** in Setup:

```json
{
  "hooks": {
    "PostToolUse": [{ "matcher": "Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|Bash|Skill",
                      "hooks": [{ "type": "command", "command": "node \"/ABS/PATH/markup/hook/markup-hook.js\"", "timeout": 5 }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "node \"/ABS/PATH/markup/hook/markup-hook.js\"", "timeout": 5 }] }]
  }
}
```

The hook prints nothing, always exits 0, and returns at once when the session isn't in a granted folder. Removing a folder leaves the hook in place; it simply ignores that folder. To remove the hook, delete those two entries from the settings file.

## Reports

While the app is open, it writes any missing report on launch and every hour after that: a daily report for yesterday and a weekly report for last Monday–Sunday. To run reports without the app (from cron or launchd):

```bash
node src/cli.js report catchup
```

Each report covers markdown sections and files read most, code comments read (with a count of possibly stale comments per file), reads by agent, skills loaded and reads by directory.

## The app

Every number in the app is clickable and opens the reads behind it.

- **Overview**: markdown reads, reads that loaded comments, doc lines read, sessions and possibly stale comments, then most-read markdown and comments (span and all time) and reads by directory.
- **Markdown**: the cleanup workspace. Every markdown file ever read is listed with two counts: reads in the current span and reads all time. The **span / All time** switch above the list chooses which count sorts the list, fills the bars and drives the heat. Pick a file and view it as:
  - **Heat**: the raw source with a per-line heat bar and read count, like a diff gutter.
  - **Rendered**: the formatted markdown, block by block, with a heat bar per block.
  - **Edit**: the raw text with the heat gutter alongside. Save with ⌘S.

  A strip down the right edge shows the whole file's heat; click or drag it to jump.
- **Comments**: source files whose comments agents read. The viewer shows each comment and docstring with its read count, plus a few lines of the code under it; the rest of the code is folded. Possibly stale comments are marked. **Open in editor** opens the file in your default app to fix it there.
- **Activity**: the list behind every number — each read with time, agent, file, lines and session — filtered by whatever you clicked (file, line, agent, session, day, directory, skill). Group by reads, sessions or days, and narrow by kind.
- **Agents**: each agent's markdown and comment reads and most-read docs, with over-rotation flagged.
- **Reports**: daily and weekly reports, which you can regenerate. File names in them are clickable.
- **Reset** (under Time span): starts a fresh tally for the span. All-time counts ignore resets for the folder, for example after reading reports or switching tasks. A reset only records a timestamp; the log and reports are kept. **Since reset** shows everything from the last reset onwards, and **Undo** removes the last reset. Each folder remembers its own time span, across folder switches and relaunches.
  Reset changes exactly two things: it appends the current time to that folder's `resets` list in `~/.markup/config.json` (the last 20 are kept), and it sets that folder's remembered span to *Since reset*. Undo removes the newest timestamp again.
- Click a markdown file anywhere to open it in the Markdown tab.

## Stale comments

When a source file changes, Markup compares it with its last snapshot. A comment block that stayed exactly the same while lines of the code right under it (up to the next comment, at most 25 lines; for a docstring, also the `def` line above) changed is flagged **Stale comment?**. The flag follows the comment as lines move, and clears as soon as the comment itself is edited. It only knows about changes since it first saw the file, and it's a prompt to check, not proof the comment is wrong.

If the comment is still accurate, press **×** on its note in the Comments tab. That hides it until the code under the comment changes again, at which point it's flagged anew. Dismissals are kept in `logs/<folder>/dismissed.jsonl`, follow the comment as lines move, and aren't affected by resetting stats.

## Edits clear stale heat

A read is logged as a line range of the file as it was then. When a markdown or source file changes, Markup records which lines survived unchanged (a line diff) and carries older reads through it:
- lines that only moved keep their reads, at their new position;
- lines you changed or deleted lose the reads they had before the change;
- reads after the change count as normal.

The viewer shows how many line-reads were cleared this way. Changes saved in the app's editor are recorded at save time. Changes made anywhere else (your IDE, an agent) are found by comparing the file with its last snapshot, and dated to the file's modification time. The event log is never rewritten, and file-level read counts are unchanged; only line heat and section counts are affected.

## Limits

- Shell reads are best-effort: globs, variables and complex pipelines are skipped.
- Imported history can't show auto-loaded `CLAUDE.md` files, because transcripts don't record them as tool calls. The hook logs them from now on.
- Edits made outside the app are only noticed the next time the app looks at that file; if several happen in between, they're treated as one change at the last modification time. Edits made before the app first saw a file can't be undone this way.

## Develop

```bash
npm test
```

To render every tab offscreen and save screenshots:

```bash
MARKUP_SMOKE=/tmp/shots npm start
```
