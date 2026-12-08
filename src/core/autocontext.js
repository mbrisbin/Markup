// Files Claude Code loads into context on its own at session start:
//  - the user-level CLAUDE.md in the Claude config folder (~/.claude)
//  - CLAUDE.md / CLAUDE.local.md / .claude/CLAUDE.md in the cwd and every
//    folder above it, up to the filesystem root
//  - files those pull in with @path imports (up to 5 hops, like Claude Code)
//  - the project's auto-memory index (first 200 lines)
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_IMPORT_DEPTH = 5;
const MAX_BYTES = 2 * 1024 * 1024;

function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function readText(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return fs.readFileSync(p, 'utf8');
  } catch { return null; }
}

function lineCount(t) {
  return t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0;
}

// @path imports in a memory file. Ignored inside code fences and `code spans`;
// an email address (a@b.com) is not an import because @ must start the word.
function importsOf(text, fromFile) {
  const out = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const plain = line.replace(/`[^`]*`/g, '');
    const re = /(?:^|\s)@((?:~\/|\.{0,2}\/)?[^\s`'"()<>[\]]+)/g;
    let m;
    while ((m = re.exec(plain))) {
      const raw = m[1].replace(/[.,;:!?]+$/, '');
      if (!raw) continue;
      const p = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2))
        : path.resolve(path.dirname(fromFile), raw);
      out.push(p);
    }
  }
  return out;
}

function autoContextFiles(cwd) {
  const out = [];
  const seen = new Set();

  const add = (p, depth, maxLines) => {
    if (seen.has(p)) return;
    const text = readText(p);
    if (text == null) return;
    seen.add(p);
    const lines = lineCount(text);
    out.push({ path: p, lines: maxLines ? Math.min(lines, maxLines) : lines });
    if (depth >= MAX_IMPORT_DEPTH) return;
    for (const imp of importsOf(text, p)) add(imp, depth + 1);
  };

  add(path.join(claudeDir(), 'CLAUDE.md'), 0);

  const dirs = [];
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (path.dirname(d) === d) break;
  }
  for (const dir of dirs) {
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')]) {
      add(path.join(dir, name), 0);
    }
  }

  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  add(path.join(claudeDir(), 'projects', slug, 'memory', 'MEMORY.md'), MAX_IMPORT_DEPTH, 200);
  return out;
}

module.exports = { autoContextFiles, importsOf };
