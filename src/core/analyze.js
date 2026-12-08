// Turns raw events into documentation stats. Only two things count:
//  - markdown files read into context (whole read range)
//  - comments and docstrings in source files (only the comment lines inside
//    a read range; a read that loaded no comment lines doesn't count)
// Code itself, searches and edits are ignored here; your IDE covers code.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isInside, loadConfig } = require('./store');
const { carry, staleComments } = require('./remap');
const { commentMap } = require('./comments');

const MD = /\.(md|mdx|markdown)$/i;
const CONTEXT_KINDS = new Set(['read', 'auto']); // events that put text into context
const MAX_PARSE_BYTES = 2 * 1024 * 1024;

const sectionCache = new Map(); // path -> { mtimeMs, sections }

// Markdown headings → sections [{ heading, level, start, end }] (1-based, inclusive).
function markdownSections(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = sectionCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.sections;
  if (st.size > MAX_PARSE_BYTES) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const sections = [];
  let inFence = false;
  let cur = { heading: '(top of file)', level: 0, start: 1 };
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (m) {
      if (i > 0) sections.push({ ...cur, end: i });
      cur = { heading: m[2], level: m[1].length, start: i + 1 };
    }
  });
  sections.push({ ...cur, end: lines.length });
  const out = sections.filter((s) => s.end >= s.start && !(s.level === 0 && s.end === 0));
  sectionCache.set(file, { mtimeMs: st.mtimeMs, sections: out });
  return out;
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}
function rangeOf(e) {
  const start = e.start || 1;
  const end = e.end || e.totalLines || start;
  return [start, Math.max(start, end)];
}
function relOf(p, folder) {
  return isInside(p, folder) ? path.relative(folder, p) : p.replace(os.homedir(), '~');
}
const ivLen = (iv) => iv.reduce((s, [a, b]) => s + b - a + 1, 0);

// The comment lines inside intervals, as intervals.
function commentIntervals(iv, kinds) {
  const out = [];
  for (const [a, b] of iv) {
    let s = 0;
    for (let i = a; i <= b + 1; i++) {
      const c = i <= b && i < kinds.length && kinds[i] > 0;
      if (c && !s) s = i;
      if (!c && s) { out.push([s, i - 1]); s = 0; }
    }
  }
  return out;
}

// What a single event contributes, or null if it isn't documentation:
//   { type: 'markdown' | 'comment' | 'skill', iv (current line intervals), lines, cleared }
// `lines` is markdown lines read, or comment lines read. Reads are carried
// through later edits (remap.js); `cleared` counts markdown lines read that
// were changed since.
function makeCtx(remaps) { return { remaps: remaps || new Map(), memo: new WeakMap() }; }
function docOf(e, ctx) {
  if (ctx.memo.has(e)) return ctx.memo.get(e);
  let d = null;
  if (e.kind === 'skill' && e.skill) d = { type: 'skill', iv: [], lines: 0, cleared: 0 };
  else if (e.path && CONTEXT_KINDS.has(e.kind)) {
    const [a, b] = rangeOf(e);
    const iv = carry([[a, b]], Date.parse(e.ts), ctx.remaps.get(e.path));
    if (MD.test(e.path)) {
      d = { type: 'markdown', iv, lines: b - a + 1, cleared: b - a + 1 - ivLen(iv) };
    } else {
      const cm = commentMap(e.path);
      if (cm) {
        const civ = commentIntervals(iv, cm.kinds);
        const n = ivLen(civ);
        if (n) d = { type: 'comment', iv: civ, lines: n, cleared: 0 };
      }
    }
  }
  ctx.memo.set(e, d);
  return d;
}

// Documentation events with their contribution, for the Activity view.
function docRows(events, remaps) {
  const ctx = makeCtx(remaps);
  const out = [];
  for (const e of events) { const d = docOf(e, ctx); if (d) out.push({ e, d }); }
  return out;
}

// opts.remaps: Map path → remaps (remap.js). opts.allEvents: the whole log,
// for all-time totals beside the span.
function analyze(events, folder, cfg = loadConfig(), now = Date.now(), opts = {}) {
  const ctx = makeCtx(opts.remaps);
  const files = new Map();
  const agents = new Map();
  const skills = new Map();
  const dirs = new Map();
  const days = new Map();
  const sessions = new Set();
  const rereadKey = new Map();

  const fileRec = (p, type) => {
    if (!files.has(p)) {
      files.set(p, {
        path: p, rel: relOf(p, folder), type, inFolder: isInside(p, folder),
        reads: 0, autos: 0, lines: 0, sessions: new Set(), agents: {}, lastRead: null, rereads: 0, ivs: [],
      });
    }
    return files.get(p);
  };

  for (const e of events) {
    const d = docOf(e, ctx);
    if (!d) continue;
    sessions.add(e.session);
    const day = (e.ts || '').slice(0, 10);
    const dayRec = days.get(day) || { day, markdown: 0, comments: 0, skills: 0 };
    days.set(day, dayRec);
    if (d.type === 'skill') {
      const s = skills.get(e.skill) || { skill: e.skill, count: 0, agents: {} };
      s.count++; s.agents[e.agent] = (s.agents[e.agent] || 0) + 1;
      skills.set(e.skill, s);
      dayRec.skills++;
      continue;
    }
    const f = fileRec(e.path, d.type);
    if (e.kind === 'read') f.reads++; else f.autos++;
    f.lines += d.lines;
    f.sessions.add(e.session);
    f.agents[e.agent] = (f.agents[e.agent] || 0) + 1;
    f.ivs.push({ iv: d.iv, agent: e.agent });
    if (!f.lastRead || e.ts > f.lastRead) f.lastRead = e.ts;
    if (d.type === 'markdown') dayRec.markdown++; else dayRec.comments++;

    const [a, b] = rangeOf(e);
    const rk = `${e.session}|${e.agent}|${e.path}|${a}|${b}`;
    const c = (rereadKey.get(rk) || 0) + 1;
    rereadKey.set(rk, c);
    if (c > 1) f.rereads++;

    const ag = agents.get(e.agent) || { agent: e.agent, reads: 0, markdown: 0, comments: 0, files: {} };
    ag.reads++; ag[d.type === 'markdown' ? 'markdown' : 'comments']++;
    ag.files[e.path] = (ag.files[e.path] || 0) + 1;
    agents.set(e.agent, ag);

    if (f.inFolder) {
      const top = path.relative(folder, e.path).split(path.sep);
      const dir = top.length > 1 ? top[0] + '/' : '(root)';
      const r = dirs.get(dir) || { dir, count: 0, markdown: 0, comments: 0 };
      r.count++; r[d.type === 'markdown' ? 'markdown' : 'comments']++;
      dirs.set(dir, r);
    }
  }

  // All-time counts per file.
  const all = new Map();
  for (const e of opts.allEvents || events) {
    const d = docOf(e, ctx);
    if (!d || d.type === 'skill') continue;
    const r = all.get(e.path) || { type: d.type, reads: 0, lastRead: null };
    r.reads++; if (!r.lastRead || e.ts > r.lastRead) r.lastRead = e.ts;
    all.set(e.path, r);
  }

  // Markdown sections: count each read once per section it overlaps.
  const sections = [];
  for (const f of files.values()) {
    if (f.type !== 'markdown') continue;
    const secs = (f.inFolder || f.path.includes(`${path.sep}.claude${path.sep}`)) ? markdownSections(f.path) : null;
    if (!secs) continue;
    for (const s of secs) {
      let hits = 0; const ag = {};
      for (const r of f.ivs) {
        if (r.iv.some(([a, b]) => a <= s.end && b >= s.start)) { hits++; ag[r.agent] = (ag[r.agent] || 0) + 1; }
      }
      if (hits) sections.push({ path: f.path, rel: f.rel, heading: s.heading, level: s.level, start: s.start, end: s.end, hits, agents: ag });
    }
  }
  sections.sort((a, b) => b.hits - a.hits);

  // Per-file lists: everything read in the span or ever.
  const list = (type) => [...all.entries()].filter(([, r]) => r.type === type).map(([p, r]) => {
    const f = files.get(p);
    const mtime = mtimeOf(p);
    const out = {
      path: p, rel: f ? f.rel : relOf(p, folder),
      span: f ? f.reads + f.autos : 0, autos: f ? f.autos : 0, lines: f ? f.lines : 0,
      sessions: f ? f.sessions.size : 0, agents: f ? f.agents : {}, rereads: f ? f.rereads : 0,
      allTime: r.reads, lastRead: r.lastRead, mtime, ageDays: mtime ? Math.floor((now - mtime) / 86400000) : null,
    };
    if (type === 'comment') {
      const cm = commentMap(p);
      out.blocks = cm ? cm.blocks.length : 0;
      out.stale = staleComments(ctx.remaps.get(p), ctx.remaps.dismissed?.get(p)).map((s) => ({
        ...s, reads: f ? f.ivs.filter((x) => x.iv.some(([a, b]) => a <= s.end && b >= s.start)).length : 0,
      }));
    }
    return out;
  }).sort((x, y) => y.span - x.span || y.allTime - x.allTime);
  const markdown = list('markdown');
  const code = list('comment');

  const byPath = new Map([...markdown, ...code].map((f) => [f.path, f]));
  const agentList = [...agents.values()].map((a) => {
    const top = Object.entries(a.files).sort((x, y) => y[1] - x[1]).slice(0, 5)
      .map(([p, n]) => ({ path: p, rel: byPath.get(p)?.rel || relOf(p, folder), type: files.get(p).type, count: n, share: n / a.reads }));
    const flagged = top.filter((t) => t.count >= cfg.overRotationMin && t.share >= cfg.overRotationShare);
    return { agent: a.agent, reads: a.reads, markdown: a.markdown, comments: a.comments, distinctFiles: Object.keys(a.files).length, top, overRotation: flagged };
  }).sort((a, b) => b.reads - a.reads);

  const staleHot = markdown.filter((f) => f.span >= 3 && f.ageDays != null && f.ageDays >= cfg.staleDays);
  const staleCmt = code.flatMap((f) => f.stale.map((s) => ({ path: f.path, rel: f.rel, ...s })))
    .sort((a, b) => b.reads - a.reads || b.since - a.since);
  const rereads = [...markdown, ...code].filter((f) => f.rereads >= 2).sort((a, b) => b.rereads - a.rereads);

  const fileVals = [...files.values()];
  return {
    summary: {
      markdownReads: fileVals.filter((f) => f.type === 'markdown').reduce((s, f) => s + f.reads + f.autos, 0),
      commentReads: fileVals.filter((f) => f.type === 'comment').reduce((s, f) => s + f.reads + f.autos, 0),
      markdownLines: fileVals.filter((f) => f.type === 'markdown').reduce((s, f) => s + f.lines, 0),
      commentLines: fileVals.filter((f) => f.type === 'comment').reduce((s, f) => s + f.lines, 0),
      sessions: sessions.size,
      files: fileVals.length,
      markdownAllTime: markdown.reduce((s, f) => s + f.allTime, 0),
      commentAllTime: code.reduce((s, f) => s + f.allTime, 0),
      staleComments: staleCmt.length,
      skills: [...skills.values()].reduce((s, k) => s + k.count, 0),
    },
    markdown,
    code,
    sections,
    agents: agentList,
    skills: [...skills.values()].sort((a, b) => b.count - a.count),
    dirs: [...dirs.values()].sort((a, b) => b.count - a.count),
    timeline: [...days.values()].filter((d) => d.day).sort((a, b) => a.day.localeCompare(b.day)),
    flags: { staleHot, staleComments: staleCmt, rereads, overRotation: agentList.filter((a) => a.overRotation.length) },
  };
}

// Per-line read counts for one file, for the heat views. For source files only
// comment lines count. `dropped` = markdown line-reads cleared by later edits.
function lineHeat(events, file, remaps) {
  const ctx = makeCtx(new Map([[file, remaps || []]]));
  const counts = []; let dropped = 0;
  for (const e of events) {
    if (e.path !== file) continue;
    const d = docOf(e, ctx);
    if (!d) continue;
    for (const [x, y] of d.iv) for (let i = x; i <= y; i++) counts[i] = (counts[i] || 0) + 1;
    dropped += d.cleared;
  }
  return { counts, dropped };
}

module.exports = { analyze, lineHeat, markdownSections, docRows, relOf, MD };
