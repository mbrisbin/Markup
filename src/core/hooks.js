// Installs the live hook into Claude Code's user settings
// (~/.claude/settings.json, or $CLAUDE_CONFIG_DIR/settings.json).
//
// It only adds to the file, never replaces it:
//  - every existing key, hook and matcher group is kept as it was
//  - one matcher group per event is appended for Markup, unless one is
//    already there (then only its command path is refreshed, e.g. after the
//    app moved)
//  - a file that isn't valid JSON is left alone and an error is returned
//  - the previous file is copied to <data dir>/backups/claude-settings/ first
//  - the write is atomic (temp file + rename) and keeps the file's mode
//
// The hook is installed once for all projects. It returns at once for any
// session outside a granted folder, so other projects are unaffected.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store');

const MARK = 'markup-hook.js';
const LEGACY_MARK = 'mipmap-hook.js'; // the hook's name before the rename; its entry is updated in place
const MATCHER = 'Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|Bash|Skill';
const EVENTS = { PostToolUse: MATCHER, SessionStart: null };

function settingsPath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

const command = (hookPath) => `node "${hookPath}"`;
const ours = (h) => h && typeof h.command === 'string' && (h.command.includes(MARK) || h.command.includes(LEGACY_MARK));

function group(event, hookPath) {
  const g = {};
  if (EVENTS[event]) g.matcher = EVENTS[event];
  g.hooks = [{ type: 'command', command: command(hookPath), timeout: 5 }];
  return g;
}

function read() {
  const file = settingsPath();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { file, text: null, json: {} };
    throw e;
  }
  if (!text.trim()) return { file, text, json: {} };
  let json;
  try { json = JSON.parse(text); } catch {
    throw new Error(`${file} isn't valid JSON, so Markup left it alone. Fix it, then install the hook again.`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${file} isn't a JSON object, so Markup left it alone.`);
  return { file, text, json };
}

// { installed, current, file }: installed = present for every event;
// current = and pointing at this copy of the hook.
function status(hookPath) {
  let json;
  try { json = read().json; } catch { return { installed: false, current: false, file: settingsPath(), error: true }; }
  let installed = true; let current = true;
  for (const ev of Object.keys(EVENTS)) {
    const hooks = (Array.isArray(json.hooks?.[ev]) ? json.hooks[ev] : []).flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []));
    const mine = hooks.filter(ours);
    if (!mine.length) installed = false;
    if (!mine.some((h) => h.command === command(hookPath))) current = false;
  }
  return { installed, current: installed && current, file: settingsPath() };
}

// Add the hook if it's missing. Returns { changed, file, backup }.
function install(hookPath) {
  const { file, text, json } = read();
  if (json.hooks != null && (typeof json.hooks !== 'object' || Array.isArray(json.hooks))) {
    throw new Error(`"hooks" in ${file} isn't an object, so Markup left the file alone.`);
  }
  const hooks = json.hooks || {};
  let changed = false;
  for (const ev of Object.keys(EVENTS)) {
    if (hooks[ev] != null && !Array.isArray(hooks[ev])) throw new Error(`"hooks.${ev}" in ${file} isn't a list, so Markup left the file alone.`);
    const list = hooks[ev] || [];
    const existing = list.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])).filter(ours);
    if (existing.length) {
      for (const h of existing) if (h.command !== command(hookPath)) { h.command = command(hookPath); changed = true; }
    } else {
      list.push(group(ev, hookPath));
      changed = true;
    }
    hooks[ev] = list;
  }
  if (!changed) return { changed: false, file, backup: null };
  json.hooks = hooks;

  let backup = null; let mode = 0o644;
  if (text != null) {
    mode = fs.statSync(file).mode;
    backup = path.join(store.home(), 'backups', 'claude-settings', `settings.json.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, text);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.markup-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
  return { changed: true, file, backup };
}

module.exports = { install, status, settingsPath, MATCHER };
