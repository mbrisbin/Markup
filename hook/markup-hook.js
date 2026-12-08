#!/usr/bin/env node
// Claude Code hook: logs what the agent pulled into context.
// Wire it to PostToolUse and SessionStart (see README). It reads the hook
// payload on stdin, and appends to ~/.markup/logs/<folder>/events.jsonl
// only when the session's cwd is inside a folder granted in the app.
// It never prints, never blocks and always exits 0.
'use strict';
const fs = require('fs');
const path = require('path');
const store = require('../src/core/store');
const { fromToolCall, keepPath } = require('../src/core/normalize');
const { autoContextFiles } = require('../src/core/autocontext');

function agentTypeFor(payload) {
  if (payload.agent_type) return payload.agent_type;
  // Subagent transcripts live in .../<session>/subagents/agent-<id>.jsonl
  const tp = payload.transcript_path || '';
  if (tp.includes(`${path.sep}subagents${path.sep}`)) {
    try {
      const meta = JSON.parse(fs.readFileSync(tp.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
      return meta.agentType || 'subagent';
    } catch { return 'subagent'; }
  }
  return null;
}

function handle(payload) {
  const cfg = store.loadConfig();
  const folder = store.folderFor(payload.cwd, cfg);
  if (!folder) return; // not a granted folder: log nothing

  const common = {
    ts: new Date().toISOString(),
    session: payload.session_id,
    agentType: agentTypeFor(payload),
    src: 'hook',
  };

  if (payload.hook_event_name === 'SessionStart') {
    const events = autoContextFiles(payload.cwd, folder).map((f) => ({
      ts: common.ts, session: common.session, agent: 'main', tool: 'SessionStart',
      kind: 'auto', path: f.path, start: 1, end: f.lines, totalLines: f.lines,
      id: `auto:${common.session}:${f.path}`, src: 'hook',
    }));
    store.appendEvents(folder, events);
    return;
  }

  const events = fromToolCall({
    ...common,
    tool: payload.tool_name,
    input: payload.tool_input,
    result: payload.tool_response,
    cwd: payload.cwd,
    id: payload.tool_use_id,
  }).filter((e) => keepPath(e.path, folder));
  store.appendEvents(folder, events);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  try { handle(JSON.parse(buf)); } catch { /* never break the agent */ }
  process.exit(0);
});
