// Backfills the log from Claude Code's own transcripts (~/.claude/projects),
// read-only. Covers sessions from before the hook was installed, and subagent
// transcripts. Incremental: remembers how far into each transcript it read.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./store');
const { fromToolCall, keepPath } = require('./normalize');

function transcriptsRoot() {
  return process.env.MARKUP_TRANSCRIPTS || path.join(os.homedir(), '.claude', 'projects');
}

function listTranscripts(root) {
  const out = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push({ file: path.join(dir, ent.name), agentType: null });
      if (ent.isDirectory()) {
        const sub = path.join(dir, ent.name, 'subagents');
        let subs = [];
        try { subs = fs.readdirSync(sub); } catch { continue; }
        for (const s of subs) {
          if (!s.endsWith('.jsonl')) continue;
          let agentType = 'subagent';
          try { agentType = JSON.parse(fs.readFileSync(path.join(sub, s.replace(/\.jsonl$/, '.meta.json')), 'utf8')).agentType || agentType; } catch {}
          out.push({ file: path.join(sub, s), agentType });
        }
      }
    }
  }
  return out;
}

// Parse the new part of one transcript. Returns events grouped by granted folder.
function parseTranscript(file, agentType, fromByte, cfg) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  if (size <= fromByte) { fs.closeSync(fd); return { byFolder: {}, size }; }
  const buf = Buffer.alloc(size - fromByte);
  fs.readSync(fd, buf, 0, buf.length, fromByte);
  fs.closeSync(fd);
  const text = buf.toString('utf8');
  // Only consume complete lines; a live session may be mid-write.
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return { byFolder: {}, size: fromByte };
  const consumed = Buffer.byteLength(text.slice(0, lastNl + 1));

  const pending = new Map(); // tool_use_id -> { tool, input, ts, cwd, session }
  const byFolder = {};
  for (const line of text.slice(0, lastNl).split('\n')) {
    if (!line.includes('tool_')) continue; // cheap prefilter
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const content = d.message && Array.isArray(d.message.content) ? d.message.content : [];
    for (const c of content) {
      if (c.type === 'tool_use') {
        pending.set(c.id, { tool: c.name, input: c.input, ts: d.timestamp, cwd: d.cwd, session: d.sessionId });
      } else if (c.type === 'tool_result' && pending.has(c.tool_use_id)) {
        const call = pending.get(c.tool_use_id);
        pending.delete(c.tool_use_id);
        if (c.is_error) continue;
        const folder = store.folderFor(call.cwd, cfg);
        if (!folder) continue;
        const events = fromToolCall({
          ...call, result: d.toolUseResult, agentType, id: c.tool_use_id, src: 'transcript',
        }).filter((e) => keepPath(e.path, folder));
        (byFolder[folder] ||= []).push(...events);
      }
    }
  }
  return { byFolder, size: fromByte + consumed };
}

function stateFile() { return path.join(store.home(), 'import-state.json'); }

function importAll({ onProgress } = {}) {
  const cfg = store.loadConfig();
  if (!cfg.folders.length) return { files: 0, events: 0 };
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch {}
  // A newly granted folder needs a full re-scan.
  const folderKey = cfg.folders.map((f) => f.path).sort().join('|');
  if (state.folderKey !== folderKey) state = { folderKey, offsets: {} };

  const ids = {};
  for (const f of cfg.folders) ids[f.path] = store.knownIds(f.path);

  const files = listTranscripts(transcriptsRoot());
  let added = 0;
  files.forEach(({ file, agentType }, i) => {
    const from = state.offsets[file] || 0;
    let res;
    try { res = parseTranscript(file, agentType, from, cfg); } catch { return; }
    state.offsets[file] = res.size;
    for (const [folder, events] of Object.entries(res.byFolder)) {
      // Skip tool calls the hook (or an earlier import) already logged. One call
      // can yield several events (Glob matches, Edit hunks), so check by id first.
      const seen = ids[folder];
      const novel = events.filter((e) => !seen.has(e.id));
      novel.forEach((e) => seen.add(e.id));
      store.appendEvents(folder, novel);
      added += novel.length;
    }
    if (onProgress) onProgress(i + 1, files.length);
  });
  fs.mkdirSync(store.home(), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(state));
  return { files: files.length, events: added };
}

module.exports = { importAll, parseTranscript, listTranscripts };
