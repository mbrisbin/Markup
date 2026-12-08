// Storage layout. Apart from markdown the user saves in the editor (edit.js),
// everything Markup writes lives under one data directory:
//
//   $MARKUP_HOME (default ~/.markup)/
//     config.json                      folders the user granted + settings
//     import-state.json                transcript import offsets
//     logs/<folder-id>/events.jsonl    append-only read/touch log
//     logs/<folder-id>/remaps.jsonl    surviving lines per markdown edit (remap.js)
//     snapshots/<folder-id>/           last-seen markdown text (remap.js)
//     backups/<folder-id>/             previous versions of markdown saved in the app
//     reports/<folder-id>/daily-YYYY-MM-DD.md, weekly-YYYY-Www.md
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Markup was called ai-mipmap at first; its data folder ~/.ai-mipmap is moved
// to ~/.markup the first time either the app or the hook runs.
const LEGACY_HOME = path.join(os.homedir(), '.ai-mipmap');
let moved = false;
function home() {
  if (process.env.MARKUP_HOME) return process.env.MARKUP_HOME;
  const dir = path.join(os.homedir(), '.markup');
  if (!moved) {
    moved = true;
    try { if (!fs.existsSync(dir) && fs.existsSync(LEGACY_HOME)) fs.renameSync(LEGACY_HOME, dir); } catch { /* another process moved it first */ }
  }
  return dir;
}

const DEFAULT_CONFIG = {
  folders: [],              // [{ path, addedAt }]
  importTranscripts: true,  // backfill from ~/.claude/projects (read-only)
  staleDays: 90,            // markdown older than this and still read = review candidate
  overRotationShare: 0.3,   // an agent spending >30% of its reads on one file
  overRotationMin: 5,
};

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(path.join(home(), 'config.json'), 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(home(), { recursive: true });
  const file = path.join(home(), 'config.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(cfg, null, 2));
  fs.renameSync(file + '.tmp', file);
}

// Resets are markers, not deletions: the log is kept and views can start
// counting from the latest marker ("Since reset").
function addReset(folder) {
  const cfg = loadConfig();
  const f = cfg.folders.find((x) => x.path === folder);
  if (!f) throw new Error('Folder is not granted');
  f.resets = [...(f.resets || []), new Date().toISOString()].slice(-20);
  saveConfig(cfg);
  return f.resets.at(-1);
}

function undoReset(folder) {
  const cfg = loadConfig();
  const f = cfg.folders.find((x) => x.path === folder);
  if (!f) throw new Error('Folder is not granted');
  f.resets = (f.resets || []).slice(0, -1);
  saveConfig(cfg);
  return f.resets.at(-1) || null;
}

function folderId(folder) {
  const base = path.basename(folder).replace(/[^A-Za-z0-9_-]/g, '_');
  const h = crypto.createHash('sha1').update(path.resolve(folder)).digest('hex').slice(0, 8);
  return `${base}-${h}`;
}

function isInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The granted folder that contains `p` (deepest match wins).
function folderFor(p, cfg = loadConfig()) {
  let best = null;
  for (const f of cfg.folders) {
    if (isInside(p, f.path) && (!best || f.path.length > best.length)) best = f.path;
  }
  return best;
}

function logDir(folder) { return path.join(home(), 'logs', folderId(folder)); }
function logFile(folder) { return path.join(logDir(folder), 'events.jsonl'); }
function reportDir(folder) { return path.join(home(), 'reports', folderId(folder)); }

function appendEvents(folder, events) {
  if (!events.length) return;
  fs.mkdirSync(logDir(folder), { recursive: true });
  fs.appendFileSync(logFile(folder), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

// Load events in [since, until). Dedupes on (id, path, kind) since the hook
// and the transcript importer can both see the same tool call.
function loadEvents(folder, since = 0, until = Infinity) {
  let text;
  try { text = fs.readFileSync(logFile(folder), 'utf8'); } catch { return []; }
  const seen = new Set();
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const t = Date.parse(e.ts);
    if (!(t >= since && t < until)) continue;
    if (e.id) {
      const key = `${e.id}|${e.path}|${e.kind}|${e.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(e);
  }
  return out;
}

function knownIds(folder) {
  const ids = new Set();
  for (const e of loadEvents(folder)) if (e.id) ids.add(e.id);
  return ids;
}

module.exports = {
  home, loadConfig, saveConfig, addReset, undoReset, folderId, isInside, folderFor,
  logDir, logFile, reportDir, appendEvents, loadEvents, knownIds,
};
