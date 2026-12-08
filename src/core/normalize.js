// Turns one Claude Code tool call (from a hook payload or a transcript entry)
// into zero or more Markup events:
//
//   { ts, session, agent, tool, kind, path, start?, end?, totalLines?,
//     pattern?, skill?, id, src }
//
// kind: read   - lines pulled into context (start..end, 1-based inclusive)
//       search - file matched by Grep/Glob (path seen, content not loaded)
//       edit   - lines changed
//       write  - file created/overwritten
//       skill  - a skill (often from a plugin) loaded into context
//       auto   - file loaded automatically at session start (CLAUDE.md etc.)
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_SEARCH_FILES = 50; // don't let one broad Glob swamp the tallies

function agentLabel({ agentType, isPluginPath }) {
  if (agentType) return agentType;
  return isPluginPath ? 'main (plugin file)' : 'main';
}

function abs(p, cwd) {
  if (!p) return null;
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(cwd || '/', p);
}

function fromToolCall({ tool, input = {}, result, cwd, ts, session, agentType, id, src }) {
  const base = { ts: ts || new Date().toISOString(), session, agent: agentLabel({ agentType }), tool, id, src };
  const r = result && typeof result === 'object' ? result : {};

  switch (tool) {
    case 'Read': {
      const p = abs(input.file_path || r.file?.filePath, cwd);
      if (!p) return [];
      const f = r.file || {};
      let start = f.startLine || input.offset || 1;
      let numLines = f.numLines;
      if (numLines == null) numLines = input.limit || f.totalLines || null;
      const end = numLines != null ? start + Math.max(numLines, 1) - 1 : null;
      return [{ ...base, kind: 'read', path: p, start, end, totalLines: f.totalLines ?? null }];
    }
    case 'Edit':
    case 'MultiEdit': {
      const p = abs(input.file_path || r.filePath, cwd);
      if (!p) return [];
      const hunks = Array.isArray(r.structuredPatch) ? r.structuredPatch : [];
      if (!hunks.length) return [{ ...base, kind: 'edit', path: p }];
      return hunks.map((h) => ({ ...base, kind: 'edit', path: p, start: h.newStart, end: h.newStart + Math.max(h.newLines, 1) - 1 }));
    }
    case 'Write': {
      const p = abs(input.file_path || r.filePath, cwd);
      return p ? [{ ...base, kind: 'write', path: p }] : [];
    }
    case 'NotebookEdit': {
      const p = abs(input.notebook_path, cwd);
      return p ? [{ ...base, kind: 'edit', path: p }] : [];
    }
    case 'Grep':
    case 'Glob': {
      const files = Array.isArray(r.filenames) ? r.filenames : [];
      const root = abs(input.path, cwd) || cwd;
      return files.slice(0, MAX_SEARCH_FILES).map((f) => ({
        ...base, kind: 'search', path: abs(f, root), pattern: input.pattern || null,
      }));
    }
    case 'Bash':
      return bashReads(input.command, cwd).map((r) => ({ ...base, kind: 'read', ...r }));
    case 'Skill': {
      const name = input.skill || input.name || input.command;
      return name ? [{ ...base, kind: 'skill', path: `skill:${name}`, skill: name }] : [];
    }
    default:
      return [];
  }
}

// Best-effort: file reads done through the shell (cat, head, tail, sed -n, nl,
// bat, less). Each simple command in a chain is checked on its own.
function lineCount(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return null;
    const t = fs.readFileSync(p, 'utf8');
    return t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0;
  } catch { return null; }
}

function shellWords(s) {
  const out = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function bashReads(command, cwd) {
  if (typeof command !== 'string') return [];
  const out = [];
  let dir = cwd;
  for (const seg of command.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const piped = seg.split(/\s*\|\s*/)[0]; // only the head of a pipe reads files
    const w = shellWords(piped);
    if (!w.length) continue;
    if (w[0] === 'cd' && w[1]) { dir = abs(w[1].replace(/^~/, require('os').homedir()), dir); continue; }
    const cmd = path.basename(w[0]);
    if (!['cat', 'head', 'tail', 'sed', 'nl', 'bat', 'less', 'more'].includes(cmd)) continue;
    let args = w.slice(1);
    let n = null; let range = null; const files = [];
    if (cmd === 'sed') {
      // Only `sed -n 'A,Bp' file` is a read; any other sed script is a transform.
      if (args[0] !== '-n') continue;
      const m = /^(\d+)(?:,(\d+|\$))?p$/.exec(args[1] || '');
      if (!m) continue;
      range = [Number(m[1]), m[2] === '$' ? null : Number(m[2] || m[1])];
      args = args.slice(2);
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^[<>]|^\d?>/.test(a)) break; // redirection
      if ((cmd === 'head' || cmd === 'tail') && (a === '-n' || a === '-c')) { n = Number(args[++i]); continue; }
      if ((cmd === 'head' || cmd === 'tail') && /^-n?\d+$/.test(a)) { n = Number(a.replace(/^-n?/, '')); continue; }
      if (a.startsWith('-')) continue;
      if (/[*?$`]/.test(a)) continue;
      files.push(abs(a.replace(/^~/, require('os').homedir()), dir));
    }
    for (const p of files) {
      const total = lineCount(p);
      if (total == null) continue;
      let start = 1; let end = total;
      if (range) { start = range[0]; end = Math.min(range[1] ?? total, total); }
      else if (cmd === 'head') end = Math.min(n || 10, total);
      else if (cmd === 'tail') start = Math.max(1, total - (n || 10) + 1);
      out.push({ path: p, start, end: Math.max(start, end), totalLines: total });
    }
  }
  return out;
}

// Which paths are worth tracking for a granted folder: anything inside it, plus
// Claude's own instruction/memory/plugin/skill files. Scratch output, tool-result
// dumps and images are dropped.
const MEDIA = /\.(png|jpe?g|gif|webp|bmp|ico|svg|mp4|mov|pdf|zip)$/i;
function keepPath(p, folder) {
  if (!p) return false;
  if (p.startsWith('skill:')) return true;
  if (MEDIA.test(p)) return false;
  const rel = path.relative(folder, p);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return !/(^|\/)(node_modules|\.git)\//.test(rel);
  const claude = path.join(require('os').homedir(), '.claude') + path.sep;
  if (!p.startsWith(claude)) return false;
  return !/\/(tool-results|subagents|file-history|shell-snapshots|todos|debug)\//.test(p) && !p.endsWith('.jsonl');
}

module.exports = { fromToolCall, bashReads, keepPath };
