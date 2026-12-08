#!/usr/bin/env node
// Headless entry points, for cron/launchd or quick checks:
//   node src/cli.js import                  backfill from Claude Code transcripts
//   node src/cli.js report daily|weekly     write the last complete period's report
//   node src/cli.js report catchup          write any missing daily/weekly reports
//   node src/cli.js folders add <path>      grant a folder and add the live hook (same as the app)
//   node src/cli.js folders list
'use strict';
const path = require('path');
const store = require('./core/store');
const { importAll } = require('./core/importer');
const report = require('./core/report');
const hooks = require('./core/hooks');

const [cmd, arg, arg2] = process.argv.slice(2);
const force = process.argv.includes('--force');

if (cmd === 'import') {
  console.log(importAll());
} else if (cmd === 'report') {
  if (arg === 'catchup') {
    if (store.loadConfig().importTranscripts) importAll();
    for (const r of report.catchUp({ force })) console.log(`${r.skipped ? 'exists ' : 'wrote  '} ${r.file}`);
  } else if (arg === 'daily' || arg === 'weekly') {
    for (const f of store.loadConfig().folders) console.log(report.writeReport(f.path, arg, { force }).file);
  } else {
    console.error('usage: report daily|weekly|catchup [--force]'); process.exit(1);
  }
} else if (cmd === 'folders') {
  const cfg = store.loadConfig();
  if (arg === 'add' && arg2) {
    const p = path.resolve(arg2);
    if (!cfg.folders.some((f) => f.path === p)) cfg.folders.push({ path: p, addedAt: new Date().toISOString() });
    store.saveConfig(cfg);
    try {
      const r = hooks.install(path.resolve(__dirname, '..', 'hook', 'markup-hook.js'));
      console.log(r.changed ? `Added the live hook to ${r.file}${r.backup ? ` (previous version: ${r.backup})` : ''}` : `Live hook already in ${r.file}`);
    } catch (e) { console.error(`Live hook not installed: ${e.message}`); }
  }
  for (const f of cfg.folders) console.log(`${f.path}  →  ${store.logFile(f.path)}`);
} else {
  console.error('usage: cli.js import | report daily|weekly|catchup | folders list|add <path>');
  process.exit(1);
}
