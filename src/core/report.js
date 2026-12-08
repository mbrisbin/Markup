// Daily and weekly markdown reports, written to ~/.markup/reports/<folder>/.
'use strict';
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { analyze } = require('./analyze');
const remap = require('./remap');

const DAY = 86400000;

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function ymd(d) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
// ISO week label for the week starting Monday `d`.
function isoWeek(d) {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - dayNum);
  const y0 = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  return `${x.getUTCFullYear()}-W${String(Math.ceil(((x - y0) / DAY + 1) / 7)).padStart(2, '0')}`;
}

// The most recent *complete* period before `now`.
function period(kind, now = new Date()) {
  const today = startOfDay(now);
  if (kind === 'daily') {
    const since = new Date(today.getTime() - DAY);
    return { kind, since, until: today, label: ymd(since), file: `daily-${ymd(since)}.md` };
  }
  const dow = (today.getDay() + 6) % 7; // 0 = Monday
  const thisMonday = new Date(today.getTime() - dow * DAY);
  const since = new Date(thisMonday.getTime() - 7 * DAY);
  return { kind, since, until: thisMonday, label: isoWeek(since), file: `weekly-${isoWeek(since)}.md` };
}

const pct = (x) => `${Math.round(x * 100)}%`;
const esc = (s) => String(s).replace(/\|/g, '\\|');
function table(head, rows) {
  if (!rows.length) return '_None._\n';
  return `| ${head.join(' | ')} |\n| ${head.map(() => '---').join(' | ')} |\n` +
    rows.map((r) => `| ${r.map(esc).join(' | ')} |`).join('\n') + '\n';
}
function topAgents(agents) {
  return Object.entries(agents).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, n]) => `${a} (${n})`).join(', ');
}

function render(folder, p, a, cfg) {
  const s = a.summary;
  const md = a.markdown.filter((f) => f.span);
  const code = a.code.filter((f) => f.span);
  let out = `# Documentation read report — ${path.basename(folder)} — ${p.kind} ${p.label}\n\n`;
  out += `Folder: \`${folder}\`  \nPeriod: ${p.since.toLocaleString()} → ${p.until.toLocaleString()}\n\n`;
  out += `**${s.markdownReads}** markdown reads (${s.markdownLines.toLocaleString()} lines) and **${s.commentReads}** reads that loaded code comments ` +
    `(${s.commentLines.toLocaleString()} comment lines), across **${s.sessions}** sessions. ` +
    `All time: ${s.markdownAllTime} markdown, ${s.commentAllTime} comment reads.\n\n`;

  out += `## Markdown sections read most\n\n`;
  out += table(['Section', 'File', 'Lines', 'Hits', 'Top agents'],
    a.sections.slice(0, 20).map((x) => [`${'#'.repeat(x.level) || '·'} ${x.heading}`, x.rel, `${x.start}–${x.end}`, x.hits, topAgents(x.agents)]));
  out += `\n## Markdown files\n\n`;
  out += table(['File', 'Reads', 'All time', 'Sessions', 'Age (days)', 'Top agents'],
    md.slice(0, 20).map((f) => [f.rel, f.span, f.allTime, f.sessions, f.ageDays ?? '?', topAgents(f.agents)]));
  out += `\n## Code comments read\n\n`;
  out += table(['File', 'Reads', 'Comment lines', 'All time', 'Stale?', 'Top agents'],
    code.slice(0, 20).map((f) => [f.rel, f.span, f.lines, f.allTime, f.stale.length || '', topAgents(f.agents)]));
  out += `\n## By agent\n\n`;
  out += table(['Agent', 'Markdown', 'Comments', 'Distinct files', 'Most-read file'],
    a.agents.map((g) => [g.agent, g.markdown, g.comments, g.distinctFiles, g.top[0] ? `${g.top[0].rel} (${pct(g.top[0].share)})` : '']));
  if (a.skills.length) {
    out += `\n## Skills loaded\n\n`;
    out += table(['Skill', 'Times', 'By'], a.skills.map((k) => [k.skill, k.count, topAgents(k.agents)]));
  }
  out += `\n## By directory\n\n`;
  out += table(['Directory', 'Markdown', 'Comments'], a.dirs.slice(0, 15).map((d) => [d.dir, d.markdown, d.comments]));
  return out;
}

function writeReport(folder, kind, { now = new Date(), force = false } = {}) {
  const cfg = store.loadConfig();
  const p = period(kind, now);
  const dir = store.reportDir(folder);
  const file = path.join(dir, p.file);
  // Reports in an older format are rewritten (see refreshOld).
  if (!force && fs.existsSync(file) && current(fs.readFileSync(file, 'utf8'))) return { file, skipped: true };
  const allEvents = store.loadEvents(folder, 0, p.until.getTime());
  const events = allEvents.filter((e) => Date.parse(e.ts) >= p.since.getTime());
  const remaps = remap.prepare(folder, allEvents);
  const md = render(folder, p, analyze(events, folder, cfg, Date.now(), { remaps, allEvents }), cfg);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, md);
  return { file, skipped: false, events: events.length };
}

// The `now` that makes period() return the period a report file is named
// after (daily-YYYY-MM-DD.md, weekly-YYYY-Www.md), or null.
function nowFor(name) {
  let m = /^daily-(\d{4})-(\d{2})-(\d{2})\.md$/.exec(name);
  if (m) return { kind: 'daily', now: new Date(+m[1], +m[2] - 1, +m[3] + 1) };
  m = /^weekly-(\d{4})-W(\d{2})\.md$/.exec(name);
  if (!m) return null;
  const jan4 = new Date(+m[1], 0, 4);
  const monday1 = new Date(+m[1], 0, 4 - ((jan4.getDay() + 6) % 7));
  return { kind: 'weekly', now: new Date(monday1.getFullYear(), monday1.getMonth(), monday1.getDate() + (+m[2] - 1) * 7 + 7) };
}

const current = (text) => text.startsWith('# Documentation read report') && !text.includes('\n## Needs review');

// Rewrite reports on disk that are in an older format (code stats, or the
// old "Needs review" list) for the same period, in the current format.
function refreshOld(folder) {
  for (const { name, path: file } of listReports(folder)) {
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (current(text)) continue;
    const t = nowFor(name);
    if (t && period(t.kind, t.now).file === name) writeReport(folder, t.kind, { now: t.now, force: true });
  }
}

// Generate any missing daily/weekly report for every granted folder.
function catchUp(opts = {}) {
  const cfg = store.loadConfig();
  const done = [];
  for (const f of cfg.folders) {
    refreshOld(f.path);
    for (const kind of ['daily', 'weekly']) done.push({ folder: f.path, kind, ...writeReport(f.path, kind, opts) });
  }
  return done;
}

function listReports(folder) {
  const dir = store.reportDir(folder);
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort().reverse()
      .map((name) => ({ name, path: path.join(dir, name) }));
  } catch { return []; }
}

module.exports = { period, nowFor, writeReport, catchUp, listReports, render };
