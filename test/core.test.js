'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'markup-test-'));
process.env.MARKUP_HOME = path.join(tmp, 'home');
const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
const doc = path.join(repo, 'docs', 'guide.md');
fs.writeFileSync(doc, '# Guide\nintro\n## Setup\na\nb\n## Deploy\nc\nd\n');
fs.writeFileSync(path.join(repo, 'app.js'), Array.from({ length: 50 }, (_, i) => `line${i + 1}`).join('\n') + '\n');

const store = require('../src/core/store');
const { fromToolCall, bashReads, keepPath } = require('../src/core/normalize');
const { analyze } = require('../src/core/analyze');
store.saveConfig({ ...store.loadConfig(), folders: [{ path: repo }] });

test('Read uses the result line range', () => {
  const [e] = fromToolCall({ tool: 'Read', input: { file_path: doc, offset: 3, limit: 3 }, result: { file: { startLine: 3, numLines: 3, totalLines: 8 } }, cwd: repo });
  assert.deepStrictEqual([e.kind, e.start, e.end, e.totalLines], ['read', 3, 5, 8]);
});

test('Bash reads: sed -n, head, tail, cat, cd, pipes, non-reads', () => {
  const app = path.join(repo, 'app.js');
  assert.deepStrictEqual(bashReads(`sed -n '10,20p' app.js`, repo).map((r) => [r.start, r.end]), [[10, 20]]);
  assert.deepStrictEqual(bashReads(`head -n 5 ${app}`, '/').map((r) => [r.start, r.end]), [[1, 5]]);
  assert.deepStrictEqual(bashReads(`tail -3 app.js | grep x`, repo).map((r) => [r.start, r.end]), [[48, 50]]);
  assert.deepStrictEqual(bashReads(`cd docs && cat guide.md`, repo).map((r) => r.path), [doc]);
  assert.deepStrictEqual(bashReads(`sed -i 's/a/b/' app.js; cat missing.txt; echo hi > app.js`, repo), []);
});

test('scope filter keeps the folder and ~/.claude docs, drops scratch and media', () => {
  assert.ok(keepPath(doc, repo));
  assert.ok(!keepPath('/tmp/x.txt', repo));
  assert.ok(!keepPath(path.join(repo, 'shot.png'), repo));
  assert.ok(!keepPath(path.join(repo, 'node_modules/a/index.js'), repo));
  assert.ok(keepPath(path.join(os.homedir(), '.claude/plugins/p/skills/s/SKILL.md'), repo));
});

test('hook logs a granted folder and ignores others', () => {
  const hook = path.join(__dirname, '..', 'hook', 'markup-hook.js');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-empty') }; // keep the real ~/.claude/CLAUDE.md out
  const run = (payload) => execFileSync('node', [hook], { input: JSON.stringify(payload), env });
  const base = { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_use_id: 't1',
    tool_input: { file_path: doc }, tool_response: { type: 'text', file: { filePath: doc, startLine: 1, numLines: 8, totalLines: 8 } } };
  run({ ...base, cwd: repo });
  run({ ...base, cwd: '/somewhere/else', tool_use_id: 't2' });
  run({ ...base, cwd: repo, tool_use_id: 't3', agent_type: 'Explore', tool_input: { file_path: doc, offset: 4, limit: 2 }, tool_response: { file: { startLine: 4, numLines: 2, totalLines: 8 } } });
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'rules\n');
  run({ hook_event_name: 'SessionStart', session_id: 's1', cwd: repo });
  const ev = store.loadEvents(repo);
  assert.deepStrictEqual(ev.map((e) => [e.id, e.agent, e.kind]), [['t1', 'main', 'read'], ['t3', 'Explore', 'read'], [`auto:s1:${path.join(repo, 'CLAUDE.md')}`, 'main', 'auto']]);
});

test('analyze counts markdown sections and flags over-rotation', () => {
  const ev = [];
  for (let i = 0; i < 6; i++) ev.push({ ts: '2026-12-01T10:00:00Z', session: 's' + i, agent: 'Explore', kind: 'read', path: doc, start: 6, end: 8 });
  ev.push({ ts: '2026-12-01T10:00:00Z', session: 'x', agent: 'Explore', kind: 'read', path: path.join(repo, 'app.js'), start: 1, end: 50 });
  const a = analyze(ev, repo);
  assert.strictEqual(a.sections[0].heading, 'Deploy');
  assert.strictEqual(a.sections[0].hits, 6);
  assert.ok(!a.sections.some((s) => s.heading === 'Setup'));
  assert.strictEqual(a.flags.overRotation[0].overRotation[0].rel, path.join('docs', 'guide.md'));
});

test('saveMarkdown: only markdown inside a granted folder, with backup and conflict check', () => {
  const { saveMarkdown } = require('../src/core/edit');
  const before = fs.statSync(doc).mtimeMs;
  const r = saveMarkdown({ folder: repo, file: doc, text: '# Guide\nnew\n', expectedMtimeMs: before });
  assert.strictEqual(fs.readFileSync(doc, 'utf8'), '# Guide\nnew\n');
  assert.match(fs.readFileSync(r.backup, 'utf8'), /## Setup/);
  assert.ok(r.backup.startsWith(process.env.MARKUP_HOME));
  assert.throws(() => saveMarkdown({ folder: repo, file: doc, text: 'x', expectedMtimeMs: before - 10000 }), /changed on disk/);
  assert.throws(() => saveMarkdown({ folder: repo, file: path.join(repo, 'app.js'), text: 'x' }), /Only existing markdown/);
  const outside = path.join(tmp, 'outside.md'); fs.writeFileSync(outside, 'x');
  assert.throws(() => saveMarkdown({ folder: repo, file: outside, text: 'y' }), /Only existing markdown/);
  fs.symlinkSync(outside, path.join(repo, 'link.md'));
  assert.throws(() => saveMarkdown({ folder: repo, file: path.join(repo, 'link.md'), text: 'y' }), /Only existing markdown/);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'x');
  assert.throws(() => saveMarkdown({ folder: '/not/granted', file: doc, text: 'y' }), /not granted/);
});

test('resets are markers: add, undo, log untouched', () => {
  const before = store.loadEvents(repo).length;
  assert.strictEqual(store.undoReset(repo), null); // nothing to undo is fine
  const a = store.addReset(repo);
  const b = store.addReset(repo);
  assert.ok(b >= a);
  assert.strictEqual(store.undoReset(repo), a);
  assert.strictEqual(store.loadConfig().folders[0].resets.length, 1);
  assert.strictEqual(store.loadEvents(repo).length, before);
  assert.throws(() => store.addReset('/not/granted'), /not granted/);
});

test('diffKeep finds unchanged runs; carry moves surviving lines and drops changed ones', () => {
  const { diffKeep, carry } = require('../src/core/remap');
  const keep = diffKeep('a\nb\nc\nd\ne\n', 'new\na\nb\nC\nd\ne\n');
  assert.deepStrictEqual(keep, [[1, 2, 2], [4, 5, 2]]);
  // a read of lines 1–5 before the edit now covers 2–3 and 5–6; old line 3 ("c") is gone
  assert.deepStrictEqual(carry([[1, 5]], 0, [{ ts: 10, keep }]), [[2, 3], [5, 6]]);
  // reads after the edit are already aligned
  assert.deepStrictEqual(carry([[1, 5]], 20, [{ ts: 10, keep }]), [[1, 5]]);
});

test('editing markdown clears heat on changed lines, keeps it on moved lines', () => {
  const { lineHeat } = require('../src/core/analyze');
  const remap = require('../src/core/remap');
  const { saveMarkdown } = require('../src/core/edit');
  const f = path.join(repo, 'docs', 'heat.md');
  fs.writeFileSync(f, '# T\none\ntwo\nthree\n');
  remap.sync(repo, [f]); // first sight: snapshot only
  const ev = [{ ts: new Date(Date.now() - 60000).toISOString(), kind: 'read', path: f, start: 1, end: 4, agent: 'main' }];
  saveMarkdown({ folder: repo, file: f, text: '# T\nintro\none\nTWO\nthree\n' });
  const { counts, dropped } = lineHeat(ev, f, remap.loadRemaps(repo).get(f));
  assert.deepStrictEqual([1, 2, 3, 4, 5].map((i) => counts[i] || 0), [1, 0, 1, 0, 1]);
  assert.strictEqual(dropped, 1);
  // a change made outside the app is picked up from the snapshot
  fs.writeFileSync(f, '# T\nintro\none\nTWO\n');
  const later = new Date(Date.now() + 5000); fs.utimesSync(f, later, later);
  remap.sync(repo, [f]);
  const h2 = lineHeat(ev, f, remap.loadRemaps(repo).get(f));
  assert.deepStrictEqual([1, 2, 3, 4].map((i) => h2.counts[i] || 0), [1, 0, 1, 0]);
  assert.strictEqual(h2.dropped, 2);
});

test('analyze lists markdown with span and all-time counts', () => {
  const old = { ts: '2020-01-01T00:00:00Z', session: 'o', agent: 'main', kind: 'read', path: doc, start: 1, end: 2 };
  const now = { ...old, ts: new Date().toISOString(), session: 'n' };
  const a = analyze([now], repo, store.loadConfig(), Date.now(), { allEvents: [old, old, now] });
  const m = a.markdown.find((x) => x.path === doc);
  assert.deepStrictEqual([m.span, m.allTime], [1, 3]);
  assert.strictEqual(a.summary.markdownAllTime, 3);
});

test('hook install appends to Claude settings without disturbing them', () => {
  const hooks = require('../src/core/hooks');
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const file = hooks.settingsPath();
  const theirs = {
    model: 'opus', permissions: { allow: ['Bash(ls:*)'] },
    hooks: {
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo theirs' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
    },
  };
  fs.writeFileSync(file, JSON.stringify(theirs));
  const hookPath = '/app/hook/markup-hook.js';
  assert.strictEqual(hooks.status(hookPath).installed, false);
  const r = hooks.install(hookPath);
  assert.ok(r.changed && fs.readFileSync(r.backup, 'utf8') === JSON.stringify(theirs));
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual([after.model, after.permissions, after.hooks.Stop], [theirs.model, theirs.permissions, theirs.hooks.Stop]);
  assert.deepStrictEqual(after.hooks.PostToolUse[0], theirs.hooks.PostToolUse[0]); // theirs kept, first
  assert.match(after.hooks.PostToolUse[1].hooks[0].command, /markup-hook\.js/);
  assert.strictEqual(after.hooks.SessionStart.length, 1);
  assert.ok(hooks.status(hookPath).current);
  // idempotent
  assert.strictEqual(hooks.install(hookPath).changed, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PostToolUse.length, 2);
  // a moved app updates its own entry instead of adding another
  assert.ok(hooks.install('/moved/hook/markup-hook.js').changed);
  const moved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(moved.hooks.PostToolUse.length, 2);
  assert.match(moved.hooks.SessionStart[0].hooks[0].command, /\/moved\//);
  // invalid JSON is left untouched
  fs.writeFileSync(file, '{ "model": "opus", }');
  assert.throws(() => hooks.install(hookPath), /isn't valid JSON/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ "model": "opus", }');
  // no settings file yet: created
  fs.rmSync(file);
  assert.ok(hooks.install(hookPath).changed && hooks.status(hookPath).current);
  delete process.env.CLAUDE_CONFIG_DIR;
});

test('comment scanner: line, block, doc, trailing, strings, Python docstrings', () => {
  const { commentsFromText } = require('../src/core/comments');
  const js = commentsFromText('/**\n * Adds.\n */\nfunction add(a, b) { return a + b; } // sum\nconst u = "http://x";\n// note\n', 'a.ts');
  assert.deepStrictEqual([...js.kinds].slice(1), [3, 3, 3, 2, 0, 1]);
  const py = commentsFromText('#!/usr/bin/env python\nimport os  # os\ndef f():\n    """Doc."""\n    x = """not doc"""\n    return "#x"\n', 'a.py');
  assert.deepStrictEqual([...py.kinds].slice(1), [0, 2, 0, 3, 0, 0]);
  assert.strictEqual(commentsFromText('x', 'a.json'), null);
});

test('only markdown and comment lines count; code-only reads are ignored', () => {
  const src = path.join(repo, 'lib.js');
  fs.writeFileSync(src, '// Header comment\n// more\nconst a = 1;\nconst b = 2; // why b\nconst c = 3;\n');
  const t = new Date().toISOString();
  const ev = [
    { ts: t, session: 's', agent: 'main', kind: 'read', path: src, start: 1, end: 5 },
    { ts: t, session: 's', agent: 'main', kind: 'read', path: src, start: 5, end: 5 },        // code only: ignored
    { ts: t, session: 's', agent: 'main', kind: 'read', path: path.join(repo, 'app.js'), start: 1, end: 50 }, // no comments: ignored
    { ts: t, session: 's', agent: 'main', kind: 'search', path: doc },                         // searches don't count
  ];
  const a = analyze(ev, repo);
  assert.deepStrictEqual([a.summary.commentReads, a.summary.commentLines, a.summary.markdownReads], [1, 3, 0]);
  assert.deepStrictEqual(a.code.map((f) => f.rel), ['lib.js']);
  const { lineHeat } = require('../src/core/analyze');
  const h = lineHeat(ev, src);
  assert.deepStrictEqual([1, 2, 3, 4, 5].map((i) => h.counts[i] || 0), [1, 1, 0, 1, 0]);
});

test('a comment whose code changed underneath is flagged stale until the comment is edited', () => {
  const remap = require('../src/core/remap');
  const src = path.join(repo, 'calc.py');
  const touch = (text, sec) => { fs.writeFileSync(src, text); const d = new Date(Date.now() + sec * 1000); fs.utimesSync(src, d, d); remap.sync(repo, [src]); };
  touch('# Returns the sum of a and b.\ndef calc(a, b):\n    return a + b\n', 10);
  touch('# Returns the sum of a and b.\ndef calc(a, b):\n    return a * b\n', 20);
  let stale = remap.staleComments(remap.loadRemaps(repo).get(src));
  assert.deepStrictEqual(stale.map((s) => [s.start, s.end]), [[1, 1]]);
  // lines added above move the flag along
  touch('import math\n\n# Returns the sum of a and b.\ndef calc(a, b):\n    return a * b\n', 30);
  stale = remap.staleComments(remap.loadRemaps(repo).get(src));
  assert.deepStrictEqual(stale.map((s) => [s.start, s.end]), [[3, 3]]);
  const a = analyze([{ ts: new Date().toISOString(), session: 'z', agent: 'main', kind: 'read', path: src, start: 1, end: 5 }], repo, store.loadConfig(), Date.now(), { remaps: remap.loadRemaps(repo) });
  assert.strictEqual(a.flags.staleComments[0].start, 3);
  // fixing the comment clears it
  touch('import math\n\n# Returns the product of a and b.\ndef calc(a, b):\n    return a * b\n', 40);
  assert.deepStrictEqual(remap.staleComments(remap.loadRemaps(repo).get(src)), []);
});

test('a dismissed stale flag stays hidden until the code under the comment changes again', () => {
  const remap = require('../src/core/remap');
  const src = path.join(repo, 'dismiss.py');
  const touch = (text, sec) => { fs.writeFileSync(src, text); const d = new Date(Date.now() + sec * 1000); fs.utimesSync(src, d, d); remap.sync(repo, [src]); };
  const flagged = () => { const m = remap.loadRemaps(repo); return remap.staleComments(m.get(src), m.dismissed.get(src)).map((s) => [s.start, s.end]); };
  touch('# Adds one.\ndef inc(x):\n    return x + 1\n', -100);
  touch('# Adds one.\ndef inc(x):\n    return 1 + x\n', -50);
  assert.deepStrictEqual(flagged(), [[1, 1]]);
  remap.dismiss(repo, src, 1, 1);
  assert.deepStrictEqual(flagged(), []);
  // the dismissal follows the comment when lines are added above it
  touch('import os\n\n# Adds one.\ndef inc(x):\n    return 1 + x\n', 10);
  assert.deepStrictEqual(flagged(), []);
  // the code under it changes again: flagged again
  touch('import os\n\n# Adds one.\ndef inc(x):\n    return x + 2\n', 20);
  assert.deepStrictEqual(flagged(), [[3, 3]]);
});

test('report file names map back to their period (for rewriting old reports)', () => {
  const { period, nowFor } = require('../src/core/report');
  for (let d = new Date(2024, 0, 1); d < new Date(2029, 0, 1); d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    for (const kind of ['daily', 'weekly']) {
      const p = period(kind, d);
      const t = nowFor(p.file);
      assert.ok(t, p.file);
      assert.strictEqual(period(t.kind, t.now).file, p.file);
    }
  }
  assert.strictEqual(nowFor('notes.md'), null);
});

test('session start picks up the user CLAUDE.md, folders above the project and @imports', () => {
  const { autoContextFiles } = require('../src/core/autocontext');
  const root = path.join(tmp, 'auto');
  const proj = path.join(root, 'work', 'proj');
  const cfg = path.join(root, 'config');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  const mem = path.join(cfg, 'projects', proj.replace(/[^A-Za-z0-9]/g, '-'), 'memory', 'MEMORY.md');
  fs.mkdirSync(path.dirname(mem), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'CLAUDE.md'), 'user rules\n');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'above the project\n');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), [
    'See @docs/style.md and @docs/style.md again.',
    'Mail me@example.com, ignore `@docs/code.md`.',
    '```', '@docs/fenced.md', '```', '@./missing.md', '',
  ].join('\n'));
  fs.writeFileSync(path.join(proj, 'docs', 'style.md'), 'style\n@../docs/deep.md\n');
  fs.writeFileSync(path.join(proj, 'docs', 'deep.md'), 'deep\n@style.md\n'); // a loop back is followed once
  for (const f of ['code.md', 'fenced.md']) fs.writeFileSync(path.join(proj, 'docs', f), 'x\n');
  fs.writeFileSync(mem, 'mem\n');
  process.env.CLAUDE_CONFIG_DIR = cfg;
  try {
    const got = autoContextFiles(proj).map((f) => f.path);
    assert.deepStrictEqual(got, [
      path.join(cfg, 'CLAUDE.md'),
      path.join(root, 'CLAUDE.md'),
      path.join(proj, 'CLAUDE.md'),
      path.join(proj, 'docs', 'style.md'),
      path.join(proj, 'docs', 'deep.md'),
      mem,
    ]);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

test('hook install updates an entry left by the old hook name in place', () => {
  const hooks = require('../src/core/hooks');
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-legacy');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const file = hooks.settingsPath();
  const old = 'node "/old/place/hook/mipmap-hook.js"';
  fs.writeFileSync(file, JSON.stringify({ hooks: {
    PostToolUse: [{ matcher: hooks.MATCHER, hooks: [{ type: 'command', command: old, timeout: 5 }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: old, timeout: 5 }] }],
  } }));
  assert.strictEqual(hooks.status('/app/hook/markup-hook.js').current, false);
  assert.ok(hooks.install('/app/hook/markup-hook.js').changed);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(after.hooks.PostToolUse.length, 1);
  assert.strictEqual(after.hooks.PostToolUse[0].hooks[0].command, 'node "/app/hook/markup-hook.js"');
  assert.strictEqual(hooks.status('/app/hook/markup-hook.js').current, true);
});
