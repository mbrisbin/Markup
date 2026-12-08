// Finds comments and docstrings in source files, line by line.
//
// Each line gets a kind:
//   0 code or blank    1 comment-only line    2 code with a trailing comment
//   3 docstring / doc comment (/** */, ///, //!, Python """…""")
// Consecutive comment lines form a block. A trailing comment is its own
// one-line block. Strings are tracked so "http://…" isn't a comment.
//
// It's a lightweight scanner, not a parser: good enough to tell which lines
// of a read were comments, and to notice when code under a comment changed.
'use strict';
const fs = require('fs');
const path = require('path');

const C = { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'] };
const LANGS = [
  [/\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|java|kt|kts|scala|groovy|gradle|go|rs|swift|dart|php|zig|sol|qml|proto|v)$/i, C],
  [/\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i, C],
  [/\.(scss|less)$/i, { ...C, quotes: ['"', "'"] }],
  [/\.css$/i, { line: [], block: [['/*', '*/']], quotes: ['"', "'"] }],
  [/\.(py|pyi)$/i, { line: ['#'], block: [], quotes: ['"', "'"], triple: true, hashSpace: true }],
  [/\.(rb|sh|bash|zsh|fish|pl|pm|r|ex|exs|nim|cmake|yaml|yml|toml|tf|hcl|ps1|cfg|conf|ini)$/i, { line: ['#'], block: [], quotes: ['"', "'"], hashSpace: true }],
  [/(^|\/)(Dockerfile|Makefile|makefile|Gemfile|Rakefile|Podfile|Brewfile)$/, { line: ['#'], block: [], quotes: ['"', "'"], hashSpace: true }],
  [/\.(sql|hs|elm)$/i, { line: ['--'], block: [['{-', '-}']], quotes: ["'", '"'] }],
  [/\.lua$/i, { line: ['--'], block: [['--[[', ']]']], quotes: ["'", '"'] }],
  [/\.(html?|xml|plist|xsd|xaml|svg)$/i, { line: [], block: [['<!--', '-->']], quotes: [] }],
  [/\.(vue|svelte|astro)$/i, { line: ['//'], block: [['<!--', '-->'], ['/*', '*/']], quotes: ['"', '`'] }],
];

function langFor(file) {
  for (const [re, lang] of LANGS) if (re.test(file)) return lang;
  return null;
}
const supported = (file) => !!langFor(file);

function scan(text, lang) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kinds = new Uint8Array(lines.length + 1); // 1-based
  let block = null;   // closing token while inside a block comment
  let blockDoc = false;
  let triple = null;  // closing """ / ''' while inside a Python triple-quoted string
  let tripleDoc = false;
  let tick = false;   // inside a multi-line backtick string
  lines.forEach((l, idx) => {
    let code = false; let com = false; let doc = false;
    let q = tick ? '`' : null;
    let i = 0;
    if (idx === 0 && l.startsWith('#!')) { kinds[1] = 0; return; }
    while (i < l.length) {
      if (block) {
        com = true; doc = doc || blockDoc;
        const j = l.indexOf(block, i);
        if (j < 0) { i = l.length; break; }
        i = j + block.length; block = null; continue;
      }
      if (triple) {
        if (tripleDoc) { com = true; doc = true; } else code = true;
        const j = l.indexOf(triple, i);
        if (j < 0) { i = l.length; break; }
        i = j + 3; triple = null; continue;
      }
      const ch = l[i];
      if (q) {
        code = true;
        if (ch === '\\') { i += 2; continue; }
        if (ch === q) q = null;
        i++; continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
      const rest = l.slice(i);
      const open = lang.block.find(([o]) => rest.startsWith(o));
      if (open) {
        com = true; block = open[1];
        blockDoc = open[0] === '/*' && (rest.startsWith('/**') || rest.startsWith('/*!')) && !rest.startsWith('/**/');
        doc = doc || blockDoc;
        i += open[0].length; continue;
      }
      const lt = lang.line.find((t) => rest.startsWith(t) && (!lang.hashSpace || i === 0 || /\s/.test(l[i - 1])));
      if (lt) {
        com = true;
        if (lt === '//' && (rest.startsWith('///') || rest.startsWith('//!')) && !rest.startsWith('////')) doc = true;
        break;
      }
      if (lang.triple) {
        const m = /^[rRbBuUfF]{0,2}("""|''')/.exec(rest);
        if (m) {
          // A triple-quoted string that starts a statement is a docstring.
          const isDoc = !code;
          const j = l.indexOf(m[1], i + m[0].length);
          if (isDoc) { com = true; doc = true; } else code = true;
          if (j < 0) { triple = m[1]; tripleDoc = isDoc; i = l.length; break; }
          i = j + 3; continue;
        }
      }
      if (lang.quotes.includes(ch)) { q = ch; code = true; i++; continue; }
      code = true; i++;
    }
    tick = q === '`';
    kinds[idx + 1] = com ? (doc && !code ? 3 : code ? 2 : 1) : 0;
  });
  return { kinds, lines: lines.length, blocks: blocksOf(kinds) };
}

// [{ start, end, doc, inline }]
function blocksOf(kinds) {
  const out = [];
  let cur = null;
  for (let i = 1; i < kinds.length; i++) {
    const k = kinds[i];
    if (k === 1 || k === 3) {
      if (cur && !cur.inline && cur.end === i - 1) { cur.end = i; cur.doc = cur.doc || k === 3; continue; }
      cur = { start: i, end: i, doc: k === 3, inline: false }; out.push(cur);
    } else if (k === 2) {
      cur = { start: i, end: i, doc: false, inline: true }; out.push(cur);
    } else cur = null;
  }
  return out;
}

function commentsFromText(text, file) {
  const lang = langFor(file);
  return lang ? scan(text, lang) : null;
}

const MAX_BYTES = 2 * 1024 * 1024;
const cache = new Map(); // path -> { mtimeMs, map }
// Comment map of a file as it is now, or null (unsupported, missing, too big).
function commentMap(file) {
  if (!supported(file)) return null;
  let st; try { st = fs.statSync(file); } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.map;
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  let map = null;
  try { map = commentsFromText(fs.readFileSync(file, 'utf8'), file); } catch { /* unreadable */ }
  cache.set(file, { mtimeMs: st.mtimeMs, map });
  return map;
}

// After an edit (keep = unchanged runs, see remap.js), which comment blocks in
// the new version are unchanged while the code they describe changed? Those
// comments may now be wrong. Returns [[start, end], …] in new line numbers.
const WINDOW = 25;
function driftBlocks(keep, oldLen, newLen, map) {
  if (!map) return [];
  const changed = new Uint8Array(newLen + 2).fill(1);
  changed[0] = 0;
  for (const [, ns, len] of keep) for (let i = ns; i < ns + len; i++) changed[i] = 0;
  // Deleted lines leave no new line behind; mark the line after the gap.
  let po = 1; let pn = 1;
  for (const [os, ns, len] of [...keep, [oldLen + 1, newLen + 1, 0]]) {
    if (os > po && ns === pn) changed[Math.min(ns, newLen + 1)] = 1;
    po = os + len; pn = ns + len;
  }
  const blocks = map.blocks.filter((b) => !b.inline);
  const out = [];
  blocks.forEach((b, k) => {
    for (let i = b.start; i <= b.end; i++) if (changed[i]) return; // the comment itself was edited
    const next = blocks[k + 1] ? blocks[k + 1].start - 1 : newLen;
    let lo = b.end + 1; let hi = Math.min(next, b.end + WINDOW, newLen + 1);
    // A docstring describes the def/class line just above it, too.
    if (b.doc && map.kinds[b.start] === 3 && b.start > 1 && map.kinds[b.start - 1] === 0) lo = Math.min(lo, b.start - 1);
    for (let i = lo; i <= hi; i++) {
      if (i >= b.start && i <= b.end) continue;
      if (changed[i]) { out.push([b.start, b.end]); return; }
    }
  });
  return out;
}

module.exports = { supported, commentsFromText, commentMap, driftBlocks, blocksOf };
