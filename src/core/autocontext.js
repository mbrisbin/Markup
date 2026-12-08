// Files Claude Code loads into context on its own at session start:
// CLAUDE.md / CLAUDE.local.md / .claude/CLAUDE.md from the granted folder down
// to the cwd, plus the project's auto-memory index.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isInside } = require('./store');

function lineCount(p) {
  try {
    const t = fs.readFileSync(p, 'utf8');
    return t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0;
  } catch { return null; }
}

function autoContextFiles(cwd, folder) {
  const dirs = [];
  let d = path.resolve(cwd);
  while (isInside(d, folder)) {
    dirs.unshift(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  const out = [];
  for (const dir of dirs) {
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')]) {
      const p = path.join(dir, name);
      const lines = lineCount(p);
      if (lines != null) out.push({ path: p, lines });
    }
  }
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  const mem = path.join(os.homedir(), '.claude', 'projects', slug, 'memory', 'MEMORY.md');
  const memLines = lineCount(mem);
  if (memLines != null) out.push({ path: mem, lines: Math.min(memLines, 200) });
  return out;
}

module.exports = { autoContextFiles };
