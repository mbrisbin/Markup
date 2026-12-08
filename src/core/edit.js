// The one place Markup writes into a granted folder: saving a markdown file
// the user edited in the viewer. Guarded so it can't touch anything else.
//  - only .md/.mdx/.markdown files that already exist inside a granted folder
//  - refuses if the file changed on disk since the editor loaded it
//  - copies the previous version to <data dir>/backups/<folder-id>/ first
//  - writes atomically (temp file + rename)
//  - records which lines changed, so reads of those lines stop counting (remap.js)
'use strict';
const fs = require('fs');
const path = require('path');
const store = require('./store');
const remap = require('./remap');

const MD = /\.(md|mdx|markdown)$/i;

function canEdit(file, folder) {
  if (!MD.test(file) || !store.isInside(file, folder)) return false;
  try {
    // Resolve symlinks so a link inside the folder can't point outside it.
    const real = fs.realpathSync(file);
    return store.isInside(real, fs.realpathSync(folder)) && fs.statSync(real).isFile();
  } catch { return false; }
}

function saveMarkdown({ folder, file, text, expectedMtimeMs }) {
  if (!store.loadConfig().folders.some((f) => f.path === folder)) throw new Error('Folder is not granted');
  if (!canEdit(file, folder)) throw new Error('Only existing markdown files inside a granted folder can be edited');
  if (typeof text !== 'string') throw new Error('Nothing to save');
  const st = fs.statSync(file);
  if (expectedMtimeMs != null && Math.abs(st.mtimeMs - expectedMtimeMs) > 1) {
    const err = new Error('The file changed on disk since you opened it. Reload it to see the latest version, then reapply your edit.');
    err.code = 'CONFLICT';
    throw err;
  }
  remap.sync(folder, [file]); // pick up any outside change first, so this diff is exact
  const before = fs.readFileSync(file, 'utf8');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(store.home(), 'backups', store.folderId(folder), `${path.relative(folder, file)}.${stamp}.bak`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(file, backup);
  const tmp = `${file}.markup-tmp`;
  fs.writeFileSync(tmp, text, { mode: st.mode });
  fs.renameSync(tmp, file);
  const mtimeMs = fs.statSync(file).mtimeMs;
  remap.noteSave(folder, file, before, text, mtimeMs);
  return { mtimeMs, backup };
}

module.exports = { saveMarkdown, canEdit };
