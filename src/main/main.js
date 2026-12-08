// Electron main process. All file access happens here:
//  - reads: only granted folders, plus Claude's own docs under ~/.claude
//    (memory, plugins, skills), and transcripts when import is on
//  - writes: the Markup data dir (config, logs, reports, snapshots),
//    markdown the user saves in the editor (core/edit), and the hook entry
//    appended to Claude's user settings when a folder is granted (core/hooks)
'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('../core/store');
const { analyze, lineHeat, markdownSections, docRows, relOf, MD } = require('../core/analyze');
const comments = require('../core/comments');
const { importAll } = require('../core/importer');
const { keepPath } = require('../core/normalize');
const report = require('../core/report');
const edit = require('../core/edit');
const remap = require('../core/remap');
const hooks = require('../core/hooks');

// Markup was called ai-mipmap at first. Electron creates Markup's profile
// folder before this runs, so carry the saved preferences (Local Storage)
// over from the old one, then remove what's left of it (caches only).
try {
  const legacy = path.join(app.getPath('appData'), 'ai-mipmap');
  const prefs = path.join(legacy, 'Local Storage');
  if (fs.existsSync(prefs)) {
    const dest = path.join(app.getPath('userData'), 'Local Storage');
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(prefs, dest);
  }
  if (fs.existsSync(legacy)) fs.rmSync(legacy, { recursive: true, force: true });
} catch { /* start with fresh preferences */ }

const HOOK = path.resolve(__dirname, '..', '..', 'hook', 'markup-hook.js');
const HOUR = 3600000;
let win;
let watchers = [];

function granted(folder) {
  return store.loadConfig().folders.some((f) => f.path === folder);
}
function assertGranted(folder) {
  if (!granted(folder)) throw new Error('Folder is not granted');
}

function background() {
  const cfg = store.loadConfig();
  let imported = null;
  try { if (cfg.importTranscripts) imported = importAll(); } catch (e) { console.error('import', e); }
  let reports = [];
  try { reports = report.catchUp().filter((r) => !r.skipped); } catch (e) { console.error('reports', e); }
  if (win) win.webContents.send('data-changed', { imported, reports: reports.length });
  return { imported, reports };
}

function watchLogs() {
  watchers.forEach((w) => w.close());
  watchers = [];
  for (const f of store.loadConfig().folders) {
    const dir = store.logDir(f.path);
    fs.mkdirSync(dir, { recursive: true });
    let t;
    watchers.push(fs.watch(dir, () => {
      clearTimeout(t);
      t = setTimeout(() => win && win.webContents.send('data-changed', { folder: f.path }), 500);
    }));
  }
}

function hookSnippet() {
  const cmd = `node "${HOOK}"`;
  return JSON.stringify({
    hooks: {
      PostToolUse: [{ matcher: hooks.MATCHER, hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
    },
  }, null, 2);
}

// Append the hook to Claude's user settings if it isn't there (core/hooks).
function installHook() {
  try { return hooks.install(HOOK); } catch (e) { return { error: e.message, file: hooks.settingsPath() }; }
}

function rangeArgs({ since, until }) {
  return [since || 0, until || Date.now() + 60000];
}

const handlers = {
  state: () => ({
    config: store.loadConfig(),
    home: store.home(),
    hookPath: HOOK,
    hook: hooks.status(HOOK),
    hookInstalled: hooks.status(HOOK).installed,
    folders: store.loadConfig().folders.map((f) => ({ ...f, log: store.logFile(f.path), reports: store.reportDir(f.path) })),
  }),

  addFolder: async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Grant Markup read access to a folder',
      properties: ['openDirectory'],
      message: 'Markup will only read this folder. Logs and reports are written to its own data directory.',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const cfg = store.loadConfig();
    const p = path.resolve(r.filePaths[0]);
    if (!cfg.folders.some((f) => f.path === p)) cfg.folders.push({ path: p, addedAt: new Date().toISOString() });
    store.saveConfig(cfg);
    const hook = installHook();
    watchLogs();
    setTimeout(background, 50);
    return { path: p, hook };
  },

  removeFolder: (folder) => {
    const cfg = store.loadConfig();
    cfg.folders = cfg.folders.filter((f) => f.path !== folder);
    store.saveConfig(cfg);
    watchLogs();
    return true;
  },

  resetStats: (folder) => { assertGranted(folder); return store.addReset(folder); },
  undoReset: (folder) => { assertGranted(folder); return store.undoReset(folder); },

  setSettings: (patch) => {
    const allowed = ['importTranscripts', 'staleDays', 'overRotationShare', 'overRotationMin'];
    const cfg = store.loadConfig();
    for (const k of allowed) if (k in patch) cfg[k] = patch[k];
    store.saveConfig(cfg);
    return cfg;
  },

  // The span drives most views; the whole log gives all-time markdown totals.
  analyze: ({ folder, since, until }) => {
    assertGranted(folder);
    const [s, u] = rangeArgs({ since, until });
    const allEvents = store.loadEvents(folder);
    const events = allEvents.filter((e) => { const t = Date.parse(e.ts); return t >= s && t < u; });
    const remaps = remap.prepare(folder, allEvents);
    return analyze(events, folder, store.loadConfig(), Date.now(), { remaps, allEvents });
  },

  fileDetail: ({ folder, file, since, until }) => {
    assertGranted(folder);
    if (!keepPath(file, folder)) throw new Error('File is outside the granted scope');
    const isMd = MD.test(file);
    if (!isMd && !comments.supported(file)) throw new Error('Only markdown and source files with comments are shown');
    const [s, u] = rangeArgs({ since, until });
    const allEvents = store.loadEvents(folder).filter((e) => e.path === file);
    const events = allEvents.filter((e) => { const t = Date.parse(e.ts); return t >= s && t < u; });
    remap.sync(folder, [file]);
    const rmAll = remap.loadRemaps(folder);
    const rm = rmAll.get(file);
    const span = lineHeat(events, file, rm);
    const all = lineHeat(allEvents, file, rm);
    let text = null; let mtimeMs = null;
    try {
      const st = fs.statSync(file);
      mtimeMs = st.mtimeMs;
      if (st.size <= 2 * 1024 * 1024) text = fs.readFileSync(file, 'utf8');
    } catch { /* deleted or unreadable: show ranges only */ }
    // Only reads that loaded documentation (markdown, or comment lines) count.
    const rmap = new Map([[file, rm || []]]);
    const reads = docRows(events, rmap).map((r) => r.e);
    const agents = {};
    for (const e of reads) agents[e.agent] = (agents[e.agent] || 0) + 1;
    return {
      file, text, mtimeMs,
      heat: span.counts, dropped: span.dropped,
      heatAll: all.counts, droppedAll: all.dropped,
      reads: reads.length,
      readsAll: docRows(allEvents, rmap).length,
      editable: isMd && edit.canEdit(file, folder),
      sections: isMd ? markdownSections(file) : null,
      comments: !isMd && text != null ? (({ kinds, blocks }) => ({ kinds: Array.from(kinds), blocks }))(comments.commentsFromText(text, file)) : null,
      stale: isMd ? [] : remap.staleComments(rm, rmAll.dismissed.get(file)),
      agents,
    };
  },

  // Every documentation read behind a stat, filtered (Activity view).
  // filters: { file, line: [a, b], agent, session, skill, kind, dir, day, allTime }
  activity: ({ folder, since, until, filters = {} }) => {
    assertGranted(folder);
    const [s, u] = rangeArgs({ since, until });
    const f = filters;
    const allEvents = store.loadEvents(folder);
    const remaps = remap.prepare(folder, allEvents);
    const inTime = (e) => {
      if (f.day) return (e.ts || '').slice(0, 10) === f.day;
      if (f.allTime) return true;
      const t = Date.parse(e.ts); return t >= s && t < u;
    };
    const topDir = (p) => {
      if (!store.isInside(p, folder)) return null;
      const parts = path.relative(folder, p).split(path.sep);
      return parts.length > 1 ? parts[0] + '/' : '(root)';
    };
    const evs = allEvents.filter((e) => inTime(e)
      && (!f.file || e.path === f.file) && (!f.agent || e.agent === f.agent)
      && (!f.session || e.session === f.session) && (!f.skill || e.skill === f.skill)
      && (!f.dir || (e.path && topDir(e.path) === f.dir)));
    const rows = docRows(evs, remaps).filter(({ d }) => (!f.kind || d.type === f.kind)
      && (!f.line || d.iv.some(([a, b]) => a <= f.line[1] && b >= f.line[0])));
    const sessions = new Map(); const days = new Map();
    for (const { e, d } of rows) {
      const ss = sessions.get(e.session) || { session: e.session, first: e.ts, last: e.ts, reads: 0, files: new Set(), agents: {} };
      ss.reads++; if (e.path) ss.files.add(e.path); ss.agents[e.agent] = (ss.agents[e.agent] || 0) + 1;
      if (e.ts < ss.first) ss.first = e.ts; if (e.ts > ss.last) ss.last = e.ts;
      sessions.set(e.session, ss);
      const day = (e.ts || '').slice(0, 10);
      const dd = days.get(day) || { day, markdown: 0, comment: 0, skill: 0 };
      dd[d.type]++; days.set(day, dd);
    }
    return {
      total: rows.length,
      rows: rows.slice(-1000).reverse().map(({ e, d }) => ({
        ts: e.ts, agent: e.agent, session: e.session, kind: d.type, auto: e.kind === 'auto',
        path: e.path || null, rel: e.path ? relOf(e.path, folder) : null, skill: e.skill || null,
        start: e.start || null, end: e.end || null, iv: d.iv, lines: d.lines, cleared: d.cleared,
      })),
      sessions: [...sessions.values()].map((x) => ({ ...x, files: x.files.size })).sort((a, b) => b.last.localeCompare(a.last)),
      days: [...days.values()].sort((a, b) => b.day.localeCompare(a.day)),
    };
  },

  openFile: ({ folder, file }) => {
    assertGranted(folder);
    if (!keepPath(file, folder)) throw new Error('File is outside the granted scope');
    return shell.openPath(file);
  },

  // "Still accurate": hide a stale-comment flag until the code under it changes again.
  dismissStale: ({ folder, file, start, end }) => {
    assertGranted(folder);
    if (!keepPath(file, folder)) throw new Error('File is outside the granted scope');
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) throw new Error('Bad line range');
    remap.dismiss(folder, file, start, end);
    return true;
  },

  saveMarkdown: (arg) => {
    assertGranted(arg.folder);
    return edit.saveMarkdown(arg);
  },

  reports: (folder) => { assertGranted(folder); return report.listReports(folder); },

  readReport: ({ folder, name }) => {
    assertGranted(folder);
    const p = path.join(store.reportDir(folder), path.basename(name));
    return fs.readFileSync(p, 'utf8');
  },

  generateReport: ({ folder, kind }) => {
    assertGranted(folder);
    return report.writeReport(folder, kind, { force: true });
  },

  refresh: () => background(),
  hookSnippet: () => hookSnippet(),
  installHook: () => installHook(),
  copy: (text) => { clipboard.writeText(String(text)); return true; },
  reveal: (p) => { shell.showItemInFolder(p); return true; },
};

for (const [name, fn] of Object.entries(handlers)) {
  ipcMain.handle(name, async (_e, arg) => fn(arg));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    title: 'Markup',
    backgroundColor: '#0f1115',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// MARKUP_SMOKE=<dir>: render each tab, save screenshots there, then quit.
async function smoke(dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  fs.mkdirSync(dir, { recursive: true });
  await wait(1500);
  const shots = ['overview', 'markdown', 'comments', 'activity', 'agents', 'reports', 'setup'];
  for (const t of shots) {
    await win.webContents.executeJavaScript(`document.querySelector('[data-tab="${t}"]').click()`);
    await wait(t === 'markdown' || t === 'comments' ? 1500 : 900);
    fs.writeFileSync(path.join(dir, `${t}.png`), (await win.webContents.capturePage()).toPNG());
  }
  const js = (c) => win.webContents.executeJavaScript(c);
  const snap = async (name, ms = 900) => { await wait(ms); fs.writeFileSync(path.join(dir, name), (await win.webContents.capturePage()).toPNG()); };
  await js(`document.querySelector('[data-tab="markdown"]').click()`);
  await wait(1200);
  await js(`document.querySelector('#mdMode [data-mode="rendered"]')?.click()`);
  await snap('md-rendered.png', 1200);
  await js(`document.querySelector('#mdMode [data-mode="edit"]')?.click()`);
  await snap('md-edit.png');
  await js(`document.querySelector('#mdMode [data-mode="heat"]')?.click()`);
  await js(`(async () => { await markup.resetStats(document.querySelector('#folders li.on').dataset.path); document.querySelector('[data-tab="overview"]').click(); await loadState(); setRange('reset'); })()`);
  await snap('reset.png', 1200);
  await js(`(async () => { await markup.undoReset(document.querySelector('#folders li.on').dataset.path); await loadState(); setRange(7); })()`);
  const perFolder = await js(`(async () => {
    // The list is re-rendered on every switch, so look items up fresh each time.
    const paths = [...document.querySelectorAll('#folders li[data-path]')].map((li) => li.dataset.path);
    if (paths.length < 2) return 'skipped: needs 2 folders';
    const pick = async (i) => {
      document.querySelector('#folders li[data-path="' + CSS.escape(paths[i]) + '"]').click();
      await new Promise((r) => setTimeout(r, 400));
    };
    await pick(0); setRange(30);
    await pick(1); setRange(0);
    await pick(0); const a = ui.rangeDays;
    await pick(1); const b = ui.rangeDays;
    await pick(0); setRange(7);
    return a === 30 && b === 0 ? 'ok' : 'FAILED ' + a + ' ' + b;
  })()`);
  console.log('[smoke] per-folder span:', perFolder);
  await js(`document.querySelector('[data-tab="markdown"]').click()`);
  await wait(900);
  await js(`document.querySelector('#mdBasis [data-basis="all"]')?.click()`);
  await snap('md-alltime.png', 1200);
  await js(`document.querySelector('#mdBasis [data-basis="span"]')?.click()`);
  // Every stat should lead somewhere: click a tile and a gutter count.
  await js(`document.querySelector('[data-tab="overview"]').click()`);
  await wait(700);
  await js(`document.querySelectorAll('.tile.click')[3].click()`);
  await snap('click-sessions.png', 1200);
  const where = await js(`ui.tab + ' ' + ui.act.group`);
  console.log('[smoke] sessions tile →', where);
  await js(`document.querySelector('[data-tab="comments"]').click()`);
  await wait(1500);
  await js(`document.querySelector('#cmScroll .hc.link')?.click()`);
  await snap('click-comment-line.png', 1200);
  console.log('[smoke] comment line →', await js(`ui.tab + ' ' + JSON.stringify(ui.act.filters)`));
  // Dismiss a stale-comment flag with its ×, if there is one.
  await js(`document.querySelector('[data-tab="overview"]').click()`);
  await snap('stale-overview.png', 1200);
  const staleFile = await js(`ui.data.flags.staleComments[0]?.path || null`);
  if (staleFile) {
    await js(`openDoc(${JSON.stringify(staleFile)}, ui.data.flags.staleComments[0].start)`);
    await snap('stale-before.png', 1500);
    const before = await js(`document.querySelectorAll('.stale-note').length`);
    await js(`document.querySelector('.stale-note .dismiss').click()`);
    await wait(1800);
    await snap('stale-after.png', 300);
    console.log('[smoke] stale notes before/after ×:', before, await js(`document.querySelectorAll('.stale-note').length`), '· still on', await js(`ui.tab`));
  } else console.log('[smoke] stale ×: skipped, nothing flagged');
  app.quit();
}

app.whenReady().then(() => {
  createWindow();
  if (process.env.MARKUP_SMOKE) {
    win.webContents.on('console-message', (_e, _l, msg) => console.log('[renderer]', msg));
    win.webContents.once('did-finish-load', () => smoke(process.env.MARKUP_SMOKE).catch((e) => { console.error(e); app.exit(1); }));
    return;
  }
  // If the hook in Claude's settings points at an older copy or name of the
  // hook script, update that entry's path in place.
  const hs = hooks.status(HOOK);
  if (hs.installed && !hs.current) installHook();
  watchLogs();
  setTimeout(background, 300);
  setInterval(background, HOUR);
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
