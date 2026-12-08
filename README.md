# Markup

**Warning**: Made by agents. Proceed with extreme caution :-)

See which docs your AI agents actually read, and catch the stale ones before they mislead the next agent.

Markup watches Claude Code (and its sub-agents, skills and plugins) and counts how often it reads:

- **Markdown**: READMEs, `CLAUDE.md`, design notes, memory files
- **Comments in code**: inline comments, block comments and docstrings

It's a local desktop app. Your projects stay read-only, apart from markdown you choose to edit in the app.

![Overview](docs/images/overview.png)

## Motivation

Inspired by some of Lauren Tan's (@poteto) work in agentic teams I wanted a way to keep a nice clean workspace when considering outdated instructions, comments, and to get some insight into what the agents are reading. Markdown, comments, docstrings, etc seem to be a way for agents to justify their actions even when unprompted to do so and this simple tool just allows for viewing into what may need to be cleaned up.

## Get started

```bash
npm install
```

```bash
npm start
```

Click **Grant a folder…** and pick a project. That's it:

- Past reads show up right away, taken from Claude Code's history.
- New reads are logged live. Markup adds a small hook to `~/.claude/settings.json` for this, without touching anything already there. A backup is saved first.

## What you can do

**Overview**: the big picture for a project. Every number is clickable and shows the reads behind it.

**Markdown**: open any markdown file to see which lines get read most, as a heat map. You can also view it formatted or edit it right there.

![Markdown tab](docs/images/markdown.jpeg)

**Comments**: see which code comments and docstrings agents read. Markup flags a comment as **possibly stale** when the code under it changed but the comment didn't. If it's still accurate, press **×** to dismiss it.

![Comments tab](docs/images/comments.jpeg)

**Agents**: see what each agent reads. An agent that spends a large share of its reads on one file gets flagged.

![Agents tab](docs/images/agents.jpeg)

**Also:**

- **Activity**: every read, filterable by file, line, agent, session or day.
- **Reports**: daily and weekly summaries, saved as markdown.
- **Reset**: start a fresh count without losing history. All-time totals are always kept.

## Good to know

- When you edit a doc, old reads of the lines you changed are cleared, so the heat reflects the current text.
- Stale-comment checks only notice changes made after Markup first sees a file.
- Everything Markup writes goes to `~/.markup`.

More detail on how it works: [docs/details.md](docs/details.md).

## Develop

```bash
npm test
```
