// Keeps line heat honest when a file changes, and spots comments that may
// have gone stale.
//
// Reads are logged as line ranges against the file as it was at that moment.
// When the file is edited, those ranges stop matching the text. Each change is
// recorded as a "remap": the runs of lines that survived unchanged, old line
// number → new line number. When heat is computed, every read is carried
// through the remaps that happened after it: lines that survived move to their
// new position, lines that were changed or deleted are dropped. The event log
// itself is never rewritten.
//
// For source files, each remap also lists "drift": comment blocks that stayed
// the same while the code right below them changed. They are carried forward
// the same way; while one survives intact, that comment is flagged as possibly
// stale. Editing the comment clears it, and so does dismissing the flag in
// the app ("still accurate"): a dismissal hides that comment until the code
// under it changes again.
//
//   <data dir>/logs/<folder-id>/remaps.jsonl     { ts, path, keep: [[oldStart, newStart, len]…], drift?: [[start, end]…] }
//   <data dir>/logs/<folder-id>/dismissed.jsonl   { ts, path, start, end }  stale flags marked "still accurate"
//   <data dir>/snapshots/<folder-id>/index.json   { <path>: { mtimeMs, snap } }
//   <data dir>/snapshots/<folder-id>/<sha1>.json  line hashes of the last-seen version (no file text is kept)
//
// Changes made in the app's editor are recorded exactly at save time. Changes
// made anywhere else (your IDE, an agent's Edit) are found by comparing the
// file to its last snapshot, and dated to the file's modification time.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const comments = require('./comments');

const MD = /\.(md|mdx|markdown)$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DP_CELLS = 16e6; // LCS table limit; bigger middles count as fully changed

const tracked = (file) => MD.test(file) || comments.supported(file);

function splitLines(text) {
  const l = text.split('\n');
  if (l.at(-1) === '') l.pop();
  return l;
}

// 53-bit string hash (cyrb53), so snapshots hold no source text.
function hash(s) {
  let h1 = 0xdeadbeef; let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
const lineHashes = (text) => splitLines(text).map(hash);

// Unchanged runs between two versions (texts or arrays of line hashes):
// [[oldStart, newStart, len]] (1-based).
function diffKeep(oldV, newV) {
  const a = typeof oldV === 'string' ? splitLines(oldV) : oldV;
  const b = typeof newV === 'string' ? splitLines(newV) : newV;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const keep = [];
  if (pre) keep.push([1, 1, pre]);
  const A = a.slice(pre, a.length - suf); const B = b.slice(pre, b.length - suf);
  const n = A.length; const m = B.length;
  if (n && m && (n + 1) * (m + 1) <= MAX_DP_CELLS) {
    // Longest common subsequence of the middle, walked forwards.
    const w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
      }
    }
    let i = 0; let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) {
        const last = keep.at(-1);
        const oi = pre + i + 1; const nj = pre + j + 1;
        if (last && last[0] + last[2] === oi && last[1] + last[2] === nj) last[2]++;
        else keep.push([oi, nj, 1]);
        i++; j++;
      } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) i++;
      else j++;
    }
  }
  if (suf) keep.push([a.length - suf + 1, b.length - suf + 1, suf]);
  return keep;
}

// Carry line intervals [[a, b], …] through one remap. Lines outside every
// unchanged run are dropped.
function applyKeep(intervals, keep) {
  const out = [];
  for (const [a, b] of intervals) {
    for (const [os, ns, len] of keep) {
      const lo = Math.max(a, os); const hi = Math.min(b, os + len - 1);
      if (lo <= hi) out.push([lo - os + ns, hi - os + ns]);
    }
  }
  return out;
}

// Intervals a read at time `ts` covers in the current file.
function carry(intervals, ts, remaps) {
  let cur = intervals;
  if (!remaps) return cur;
  for (const r of remaps) {
    if (r.ts <= ts) continue;
    cur = applyKeep(cur, r.keep);
    if (!cur.length) break;
  }
  return cur;
}

// Comments flagged by drift that are still unchanged now:
// [{ start, end, since (ms of the latest code change under it), times }].
// `dismissed` ([{ ts, start, end }] for this file) hides a flag when it was
// dismissed after the latest code change under that comment.
function staleComments(remaps, dismissed) {
  const byStart = new Map();
  for (const r of remaps || []) {
    for (const [s, e] of r.drift || []) {
      const now = carry([[s, e]], r.ts, remaps);
      if (now.length !== 1 || now[0][1] - now[0][0] !== e - s) continue; // comment edited or removed since
      const [a, b] = now[0];
      const cur = byStart.get(a);
      if (cur && cur.end === b) { cur.since = Math.max(cur.since, r.ts); cur.times++; } else byStart.set(a, { start: a, end: b, since: r.ts, times: 1 });
    }
  }
  const hidden = new Map();
  for (const d of dismissed || []) {
    const now = carry([[d.start, d.end]], d.ts, remaps);
    if (now.length !== 1 || now[0][1] - now[0][0] !== d.end - d.start) continue;
    const k = now[0][0] + ':' + now[0][1];
    hidden.set(k, Math.max(hidden.get(k) || 0, d.ts));
  }
  return [...byStart.values()]
    .filter((s) => !(hidden.get(s.start + ':' + s.end) >= s.since))
    .sort((x, y) => x.start - y.start);
}

const remapFile = (folder) => path.join(store.logDir(folder), 'remaps.jsonl');
const dismissFile = (folder) => path.join(store.logDir(folder), 'dismissed.jsonl');
const snapDir = (folder) => path.join(store.home(), 'snapshots', store.folderId(folder));
const snapName = (file) => crypto.createHash('sha1').update(file).digest('hex') + '.json';

// Map path → remaps sorted by time (ts as ms). map.dismissed: Map path →
// dismissed stale flags [{ ts, start, end }].
function loadRemaps(folder) {
  const map = new Map();
  map.dismissed = loadDismissed(folder);
  let text;
  try { text = fs.readFileSync(remapFile(folder), 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r.ts);
    if (!r.path || !Array.isArray(r.keep) || Number.isNaN(t)) continue;
    if (!map.has(r.path)) map.set(r.path, []);
    map.get(r.path).push({ ts: t, keep: r.keep, drift: r.drift || null });
  }
  for (const list of map.values()) list.sort((x, y) => x.ts - y.ts);
  return map;
}

function loadDismissed(folder) {
  const map = new Map();
  let text;
  try { text = fs.readFileSync(dismissFile(folder), 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r.ts);
    if (!r.path || !(r.start >= 1) || !(r.end >= r.start) || Number.isNaN(t)) continue;
    if (!map.has(r.path)) map.set(r.path, []);
    map.get(r.path).push({ ts: t, start: r.start, end: r.end });
  }
  return map;
}

// Mark a stale-comment flag as "still accurate" (lines as the file is now).
function dismiss(folder, file, start, end) {
  sync(folder, [file]); // date the dismissal after any change not yet recorded
  fs.mkdirSync(store.logDir(folder), { recursive: true });
  fs.appendFileSync(dismissFile(folder), JSON.stringify({ ts: new Date().toISOString(), path: file, start, end }) + '\n');
}

function readIndex(folder) {
  try { return JSON.parse(fs.readFileSync(path.join(snapDir(folder), 'index.json'), 'utf8')); } catch { return {}; }
}
function writeIndex(folder, idx) {
  const f = path.join(snapDir(folder), 'index.json');
  fs.writeFileSync(f + '.tmp', JSON.stringify(idx));
  fs.renameSync(f + '.tmp', f);
}
function readSnapshot(folder, rec) {
  const p = path.join(snapDir(folder), rec.snap);
  try {
    if (rec.snap.endsWith('.txt')) return lineHashes(fs.readFileSync(p, 'utf8')); // older text snapshots
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}
function writeSnapshot(folder, idx, file, hashes, mtimeMs) {
  fs.mkdirSync(snapDir(folder), { recursive: true });
  const old = idx[file];
  const name = snapName(file);
  fs.writeFileSync(path.join(snapDir(folder), name), JSON.stringify(hashes));
  if (old && old.snap !== name) fs.rmSync(path.join(snapDir(folder), old.snap), { force: true });
  idx[file] = { mtimeMs, snap: name };
}

// Record a change from the old line hashes to newText at time `ts` (ms).
function recordChange(folder, file, oldHashes, newText, ts) {
  const newHashes = lineHashes(newText);
  if (oldHashes.length === newHashes.length && oldHashes.every((h, i) => h === newHashes[i])) return null;
  const keep = diffKeep(oldHashes, newHashes);
  const rec = { ts: new Date(ts).toISOString(), path: file, keep };
  if (!MD.test(file)) {
    const drift = comments.driftBlocks(keep, oldHashes.length, newHashes.length, comments.commentsFromText(newText, file));
    if (drift.length) rec.drift = drift;
  }
  fs.mkdirSync(store.logDir(folder), { recursive: true });
  fs.appendFileSync(remapFile(folder), JSON.stringify(rec) + '\n');
  return rec;
}

// Compare files to their snapshots and record any change since.
// A file seen for the first time just gets a snapshot.
function sync(folder, files) {
  let idx = null; let dirty = false; let changed = 0;
  for (const file of new Set(files)) {
    if (!tracked(file)) continue;
    let st; try { st = fs.statSync(file); } catch { continue; }
    if (!st.isFile() || st.size > MAX_BYTES) continue;
    idx = idx || readIndex(folder);
    const rec = idx[file];
    if (rec && rec.mtimeMs === st.mtimeMs && rec.snap.endsWith('.json')) continue;
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (rec) {
      const old = readSnapshot(folder, rec);
      if (old && recordChange(folder, file, old, text, st.mtimeMs)) changed++;
    }
    writeSnapshot(folder, idx, file, lineHashes(text), st.mtimeMs);
    dirty = true;
  }
  if (dirty) writeIndex(folder, idx);
  return changed;
}

// The app's own editor: record the exact change and move the snapshot along.
function noteSave(folder, file, oldText, newText, mtimeMs) {
  recordChange(folder, file, lineHashes(oldText), newText, Date.now());
  const idx = readIndex(folder);
  writeSnapshot(folder, idx, file, lineHashes(newText), mtimeMs);
  writeIndex(folder, idx);
}

// Sync the files these events read, then load all remaps.
function prepare(folder, events) {
  sync(folder, events.filter((e) => e.path && (e.kind === 'read' || e.kind === 'auto')).map((e) => e.path));
  return loadRemaps(folder);
}

module.exports = { diffKeep, applyKeep, carry, staleComments, loadRemaps, dismiss, sync, noteSave, prepare, recordChange, tracked };
