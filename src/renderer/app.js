'use strict';
/* global markup */

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n ?? 0).toLocaleString();
const pct = (x) => `${Math.round(x * 100)}%`;
const DAY = 86400000;

// Saved preferences used the app's old name (ai-mipmap) as their key prefix.
for (const k of Object.keys(localStorage)) {
  if (!k.startsWith('mipmap.')) continue;
  if (k !== 'mipmap.range' && localStorage.getItem('markup.' + k.slice(7)) == null) localStorage.setItem('markup.' + k.slice(7), localStorage.getItem(k));
  localStorage.removeItem(k);
}

const ui = {
  state: null,
  folder: null,
  rangeDays: 7,
  rangeFolder: null, // folder whose saved span is loaded into rangeDays
  tab: 'overview',
  data: null,
  filter: '',
  report: null,
  mdFile: null,
  mdLine: null,
  mdMode: 'heat',
  md: null, // loaded markdown file: text, heat, sections, draft
  cmFile: null, cmLine: null, cmStale: false, // Comments tab
  act: { filters: {}, group: 'reads' },      // Activity tab
  basis: localStorage.getItem('markup.basis') === 'all' ? 'all' : 'span', // Markdown tab: count the span or all time
};
const isMd = (p) => /\.(md|mdx|markdown)$/i.test(p || '');

function lastReset() {
  const f = ui.state?.folders.find((x) => x.path === ui.folder);
  return f?.resets?.at(-1) || null;
}
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
function range() {
  if (ui.rangeDays === 'reset') return { since: Date.parse(lastReset() || 0) || 0, until: Date.now() + 60000 };
  return { since: ui.rangeDays ? Date.now() - ui.rangeDays * DAY : 0, until: Date.now() + 60000 };
}
function rangeLabel() {
  if (ui.rangeDays === 'reset') return `since the reset ${ago(lastReset())}`;
  return ui.rangeDays ? `last ${ui.rangeDays === 1 ? '24 hours' : ui.rangeDays + ' days'}` : 'all time';
}
// The time span is remembered per folder (renderer localStorage, key
// "markup.range:<folder path>"), so switching projects restores each one's span.
const rangeKey = () => `markup.range:${ui.folder}`;
function saveRange() { if (ui.folder) localStorage.setItem(rangeKey(), String(ui.rangeDays)); }
function loadSavedRange() {
  const v = ui.folder ? localStorage.getItem(rangeKey()) : null;
  ui.rangeDays = v === 'reset' ? 'reset' : v != null && !Number.isNaN(Number(v)) ? Number(v) : 7;
  ui.rangeFolder = ui.folder;
}
function setRange(v) {
  ui.rangeDays = v;
  saveRange();
  syncRangeButtons();
  loadData();
}
function syncRangeButtons() {
  document.querySelectorAll('[data-range]').forEach((x) => x.classList.toggle('on', x.dataset.range === String(ui.rangeDays)));
}

function pathCell(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? esc(rel) : `<span class="dir">${esc(rel.slice(0, i + 1))}</span>${esc(rel.slice(i + 1))}`;
}
function agentTags(agents, n = 3) {
  return Object.entries(agents || {}).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([a, c]) => `<span class="tag">${esc(a)} ${c}</span>`).join('');
}
function bar(v, max, cls = '') {
  return `<div class="bar ${cls}"><span style="width:${max ? Math.max(2, (v / max) * 100) : 0}%"></span></div>`;
}

// ---------- data ----------
async function loadState() {
  ui.state = await markup.state();
  const folders = ui.state.folders;
  if (!folders.some((f) => f.path === ui.folder)) ui.folder = folders[0]?.path || null;
  renderSidebar();
}

async function loadData() {
  if (!ui.folder) { ui.data = null; return render(); }
  $('#status').textContent = 'Loading…';
  try {
    ui.data = await markup.analyze({ folder: ui.folder, ...range() });
    $('#status').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    $('#status').textContent = e.message;
  }
  render();
}

// ---------- sidebar ----------
function renderSidebar() {
  const s = ui.state;
  // "Since reset" only makes sense for a folder that has been reset.
  const r = lastReset();
  if (ui.rangeFolder !== ui.folder) loadSavedRange();
  if (ui.rangeDays === 'reset' && !r) { ui.rangeDays = 7; saveRange(); }
  $('#sinceReset').disabled = !r;
  $('#sinceReset').title = r ? `Count from ${new Date(r).toLocaleString()}` : 'No reset yet for this folder';
  $('#resetBtn').disabled = !ui.folder;
  $('#resetInfo').innerHTML = r ? `Last reset ${esc(ago(r))} · <a href="#" id="undoReset">Undo</a>` : '';
  syncRangeButtons();
  $('#folders').innerHTML = s.folders.map((f) => `
    <li data-path="${esc(f.path)}" class="${f.path === ui.folder ? 'on' : ''}" title="${esc(f.path)}">
      <span class="name">${esc(f.path.split('/').pop() || f.path)}</span>
      <button class="x" data-remove="${esc(f.path)}" title="Revoke access">✕</button>
    </li>`).join('') || '<li class="muted small">No folders yet</li>';
  const h = $('#hookStatus');
  h.className = 'hook ' + (s.hookInstalled ? 'ok' : 'off');
  h.textContent = s.hookInstalled ? 'Live hook installed' : 'Live hook not installed — history only';
  h.onclick = () => setTab('setup');
}

$('#folders').addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    e.stopPropagation();
    if (!confirm(`Stop tracking ${rm.dataset.remove}?\nIts existing log and reports stay in the data folder.`)) return;
    await markup.removeFolder(rm.dataset.remove);
    await loadState(); return loadData();
  }
  const li = e.target.closest('li[data-path]');
  if (li && li.dataset.path !== ui.folder && confirmDiscard()) { ui.md = null; ui.mdFile = null; ui.folder = li.dataset.path; renderSidebar(); loadData(); }
});
$('#addFolder').onclick = async () => {
  const r = await markup.addFolder();
  if (!r) return;
  ui.folder = r.path; await loadState(); loadData();
  $('#status').textContent = hookMessage(r.hook);
  if (r.hook?.error) alert(`The folder was added, but the live hook couldn't be installed:\n\n${r.hook.error}`);
};
function hookMessage(h) {
  if (!h) return '';
  if (h.error) return 'Live hook not installed — see Setup';
  return h.changed ? `Live hook added to ${h.file}` : 'Live hook already installed';
}
$('#ranges').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (b) setRange(Number(b.dataset.range));
});
$('#sinceReset').onclick = () => { if (lastReset()) setRange('reset'); };
$('#resetBtn').onclick = async () => {
  if (!ui.folder) return;
  const name = ui.folder.split('/').pop();
  if (!confirm(`Reset stats for “${name}”?\n\nThis adds the current time to this folder's reset list in ${ui.state.home}/config.json and switches this folder's view to “Since reset”.\n\nNothing is deleted: the read log, reports and your files are untouched. Undo removes the timestamp again.`)) return;
  await markup.resetStats(ui.folder);
  await loadState();
  setRange('reset');
};
$('#resetInfo').addEventListener('click', async (e) => {
  if (!e.target.closest('#undoReset')) return;
  e.preventDefault();
  await markup.undoReset(ui.folder);
  await loadState();
  if (!lastReset() && ui.rangeDays === 'reset') setRange(7); else loadData();
});
$('#refresh').onclick = async () => {
  $('#status').textContent = 'Scanning transcripts…';
  const r = await markup.refresh();
  $('#status').textContent = r.imported ? `Imported ${fmt(r.imported.events)} new events` : 'Done';
  await loadState(); loadData();
};
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
function setTab(t) {
  if (ui.tab === 'markdown' && t !== 'markdown' && !confirmDiscard()) return;
  if (t !== 'markdown' && ui.md) ui.md.draft = null;
  ui.tab = t; ui.filter = '';
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
  render();
}

// ---------- views ----------
function render() {
  const v = $('#view');
  v.classList.toggle('full', (ui.tab === 'markdown' || ui.tab === 'comments') && !!ui.folder);
  if (ui.tab === 'setup') return renderSetup(v);
  if (!ui.folder) {
    v.innerHTML = `<div class="empty"><h1>Grant a folder to start</h1>
      <p>Markup tracks how often agents read your markdown and the comments in your code.<br>It only writes markdown you edit and save here — logs and reports go to <code>${esc(ui.state?.home)}</code>.</p>
      <button class="primary" id="emptyAdd">Grant a folder…</button></div>`;
    $('#emptyAdd').onclick = () => $('#addFolder').click();
    return;
  }
  if (ui.tab === 'reports') return renderReports(v);
  if (ui.tab === 'activity') return renderActivity(v);
  if (!ui.data) { v.innerHTML = '<div class="empty">Loading…</div>'; return; }
  ({ overview: renderOverview, markdown: renderMarkdown, comments: renderComments, agents: renderAgents })[ui.tab](v);
}

// Click targets. Every stat links somewhere:
//   act({...filters})       → Activity, showing the reads behind the number
//   actAdd({...})           → Activity, narrowing the current filters
//   fileAt(path, line)      → the file in the Markdown or Comments viewer
//   go(tab, {basis, stale}) → a tab
const attr = (o) => esc(JSON.stringify(o));
const act = (filters = {}, group = 'reads') => `data-act="${attr(filters)}" data-group="${group}"`;
const actAdd = (filters, group) => `data-act-add="${attr(filters)}"${group ? ` data-group="${group}"` : ''}`;
const fileAt = (p, line) => `data-file="${esc(p)}"${line ? ` data-line="${line}"` : ''}`;
const go = (tab, o = {}) => `data-go="${tab}" data-opts="${attr(o)}"`;
const linesLabel = (a, b) => (a === b ? `line ${a}` : `lines ${a}–${b}`);
// The × on a stale-comment flag: "this comment is still accurate".
const dismissBtn = (file, start, end) => `<button class="dismiss" data-dismiss="${attr({ file, start, end })}" title="Still accurate — hide this flag until the code under the comment changes again" aria-label="Dismiss: comment is still accurate">×</button>`;
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? '' : 's'}`;

function docTable(rows, kind) {
  const max = Math.max(1, ...rows.map((f) => f.span));
  return `<table><thead><tr><th>File</th><th class="num">Span</th><th class="barcell"></th><th class="num">All time</th>${kind === 'comment' ? '<th class="num">Stale</th>' : ''}</tr></thead><tbody>${rows.map((f) => `
    <tr class="click" ${fileAt(f.path)}>
      <td class="path">${pathCell(f.rel)}</td>
      <td class="num link" ${act({ file: f.path })}>${f.span}</td><td class="barcell">${bar(f.span, max, kind === 'comment' ? 'cmt' : 'hot')}</td>
      <td class="num link muted" ${act({ file: f.path, allTime: true })}>${fmt(f.allTime)}</td>
      ${kind === 'comment' ? `<td class="num">${f.stale.length ? `<span class="tag warn">${f.stale.length}</span>` : ''}</td>` : ''}
    </tr>`).join('') || `<tr><td class="muted">None read in this span.</td></tr>`}</tbody></table>`;
}

function renderOverview(v) {
  const d = ui.data; const s = d.summary;
  const maxDir = Math.max(1, ...d.dirs.map((x) => x.count));
  const tile = (at, value, label) => `<div class="tile click" ${at}><div class="v">${value}</div><div class="k">${label}</div></div>`;
  v.innerHTML = `
    <h1>${esc(ui.folder.split('/').pop())}</h1>
    <p class="lede">How often agents read your markdown and the comments in your code, ${rangeLabel()}. Click any number to see the reads behind it.</p>
    <div class="tiles">
      ${tile(go('markdown', { basis: 'span' }), fmt(s.markdownReads), 'markdown reads')}
      ${tile(go('comments', { basis: 'span' }), fmt(s.commentReads), 'reads that loaded comments')}
      ${tile(act({}), fmt(s.markdownLines + s.commentLines), 'doc lines read')}
      ${tile(act({}, 'sessions'), fmt(s.sessions), 'sessions')}
      ${tile(go('comments', { stale: true }), fmt(s.staleComments), 'possibly stale comments')}
    </div>
    <div class="grid2">
      <div>
        <div class="card"><h3>Most-read markdown <a class="more" ${go('markdown', { basis: 'span' })}>All ${d.markdown.length} →</a></h3>${docTable(d.markdown.filter((f) => f.span).slice(0, 10), 'markdown')}</div>
        <div class="card"><h3>Most-read comments <a class="more" ${go('comments', { basis: 'span' })}>All ${d.code.length} →</a></h3>${docTable(d.code.filter((f) => f.span).slice(0, 10), 'comment')}
          <p class="muted small">Source files whose comments or docstrings were loaded. Counts are reads that included at least one comment line.</p></div>
      </div>
      <div>
        <div class="card"><h3>By directory</h3>
          <table><tbody>${d.dirs.slice(0, 10).map((x) => `<tr class="click" ${act({ dir: x.dir })} title="${x.markdown} markdown, ${x.comments} comment reads"><td class="path">${esc(x.dir)}</td><td class="num">${x.count}</td><td class="barcell">${bar(x.count, maxDir)}</td></tr>`).join('') || '<tr><td class="muted">—</td></tr>'}</tbody></table>
        </div>
      </div>
    </div>`;
}

// Markdown tab: file list | the file (Heat / Rendered / Edit) | whole-file
// overview strip. Heat is reads per line, over the chosen time span or all
// time (ui.basis). Lines changed since a read no longer count it (remap.js).
let mdDrag = null; // overview-strip drag target
window.addEventListener('mousemove', (e) => { if (mdDrag) mdDrag(e); });
window.addEventListener('mouseup', () => { mdDrag = null; });

const heatT = (c, max) => (c ? Math.sqrt(c / max) : 0);
const hotA = (t, lo = 0.25) => `rgba(var(--hot),${(lo + (1 - lo) * t).toFixed(3)})`;
const ipcMessage = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function mdDirty() { return ui.md && ui.md.draft != null && ui.md.draft !== ui.md.text; }
function confirmDiscard() { return !mdDirty() || confirm('Discard your unsaved edits to this file?'); }
window.addEventListener('beforeunload', (e) => { if (mdDirty()) e.returnValue = false; });

function renderMarkdown(v) {
  const d = ui.data;
  const key = ui.basis === 'all' ? 'allTime' : 'span';
  const all = [...d.markdown].sort((a, b) => b[key] - a[key] || b.allTime - a.allTime);
  if (!ui.mdFile) ui.mdFile = all[0]?.path || null;
  const maxR = Math.max(1, ...all.map((f) => f[key]));
  const inSpan = all.filter((f) => f.span).length;
  const stale = ui.state.config.staleDays;
  v.innerHTML = `
    <div class="mdx">
      <div class="mdx-list">
        <div class="head">
          <h1>Markdown</h1>
          <p class="muted small">${inSpan} of ${all.length} file${all.length === 1 ? '' : 's'} read ${rangeLabel()}</p>
          <div class="seg basis" id="mdBasis" title="What the counts, bars and heat show">
            <button data-basis="span" class="${ui.basis === 'span' ? 'on' : ''}">${esc(spanShort())}</button>
            <button data-basis="all" class="${ui.basis === 'all' ? 'on' : ''}">All time</button>
          </div>
          <input id="mdFilter" placeholder="Filter files…" value="${esc(ui.filter)}" />
        </div>
        <ul>${all.map((f) => `
          <li data-md="${esc(f.path)}" data-rel="${esc(f.rel.toLowerCase())}" class="${f.path === ui.mdFile ? 'on' : ''}${f.span ? '' : ' cold'}">
            <div class="nm">${pathCell(f.rel)}</div>
            <div class="meta"><span><b>${f.span}</b> in span · <b>${fmt(f.allTime)}</b> all time</span>
              ${f.ageDays == null ? '<span class="tag warn">deleted</span>' : f.ageDays >= stale ? `<span class="tag warn">${f.ageDays}d old</span>` : `<span>${f.ageDays}d old</span>`}</div>
            ${bar(f[key], maxR, 'hot')}
          </li>`).join('') || '<li class="muted">No markdown has been read yet.</li>'}
        </ul>
      </div>
      <div class="mdx-view" id="mdxView"></div>
    </div>`;
  const list = $('.mdx-list ul');
  const applyFilter = () => {
    const q = ui.filter.toLowerCase();
    list.querySelectorAll('li[data-md]').forEach((li) => { li.hidden = !!q && !li.dataset.rel.includes(q); });
  };
  $('#mdFilter').oninput = (e) => { ui.filter = e.target.value; applyFilter(); };
  $('#mdBasis').onclick = (e) => {
    const b = e.target.closest('button'); if (!b || b.dataset.basis === ui.basis) return;
    if (ui.mdMode === 'edit' && !confirmDiscard()) return;
    ui.basis = b.dataset.basis; localStorage.setItem('markup.basis', ui.basis);
    if (ui.md) ui.md.draft = null;
    renderMarkdown(v);
  };
  list.onclick = (e) => {
    const li = e.target.closest('li[data-md]'); if (!li || li.dataset.md === ui.mdFile) return;
    if (!confirmDiscard()) return;
    ui.mdFile = li.dataset.md;
    list.querySelectorAll('li').forEach((x) => x.classList.toggle('on', x === li));
    loadMdViewer();
  };

  applyFilter();
  list.querySelector('li.on')?.scrollIntoView({ block: 'nearest' });
  loadMdViewer();
}

async function loadMdViewer() {
  const box = $('#mdxView'); if (!box) return;
  const file = ui.mdFile;
  if (!file) { box.innerHTML = '<div class="empty">Nothing to show.</div>'; return; }
  box.innerHTML = '<div class="empty">Loading…</div>';
  let d;
  try { d = await markup.fileDetail({ folder: ui.folder, file, ...range() }); } catch (err) {
    box.innerHTML = `<div class="empty">${esc(ipcMessage(err))}</div>`; return;
  }
  if (ui.mdFile !== file || !$('#mdxView')) return; // user moved on
  const keepDraft = ui.md && ui.md.file === file && mdDirty() ? ui.md.draft : null;
  ui.md = mdState(d, keepDraft);
  renderMdViewer();
}

// Viewer state for one file, with heat picked by the span/all-time basis.
function mdState(d, draft = null) {
  const text = d.text ?? '';
  const lines = text.split('\n'); if (lines.at(-1) === '') lines.pop();
  const all = ui.basis === 'all';
  const heat = all ? d.heatAll : d.heat;
  const max = Math.max(1, ...heat.filter(Boolean));
  const sections = (d.sections || []).map((s) => {
    let peak = 0; for (let i = s.start; i <= s.end; i++) peak = Math.max(peak, heat[i] || 0);
    return { ...s, peak };
  });
  return { ...d, heat, max, lines, sections, draft, dropped: all ? d.droppedAll : d.dropped };
}
function spanShort() {
  if (ui.rangeDays === 'reset') return 'Since reset';
  return ui.rangeDays ? (ui.rangeDays === 1 ? 'Last 24h' : `Last ${ui.rangeDays}d`) : 'Span: all';
}

function renderMdViewer() {
  const box = $('#mdxView'); const m = ui.md; if (!box || !m) return;
  const f = ui.data.markdown.find((x) => x.path === m.file);
  const rel = f?.rel || m.file.replace(ui.folder + '/', '');
  const basisLabel = ui.basis === 'all' ? 'all time' : rangeLabel();
  const n = m.lines.length;
  const readLines = m.heat.filter(Boolean).length;
  const secs = m.sections.filter((s) => s.level > 0 || s.end > s.start);
  const mode = ui.mdMode || 'heat';

  box.innerHTML = `
    <div class="mdx-head">
      <div class="title">
        <div class="path">${pathCell(rel)}</div>
        <div class="muted small"><a class="link" ${act({ file: m.file })}>${plural(m.reads, 'read')} ${esc(rangeLabel())}</a> · <a class="link" ${act({ file: m.file, allTime: true })}>${fmt(m.readsAll)} all time</a> · heat: ${readLines} of ${n} lines read ${esc(basisLabel)}${f?.sessions ? ` · <a class="link" ${act({ file: m.file }, 'sessions')}>${plural(f.sessions, 'session')}</a>` : ''}
          ${Object.entries(m.agents).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, c]) => `<span class="tag click" ${act({ file: m.file, agent: a })}>${esc(a)} ${c}</span>`).join('')}</div>
        ${m.dropped ? `<div class="muted small"><a class="link" ${act({ file: m.file, ...(ui.basis === 'all' ? { allTime: true } : {}) })} title="These reads hit lines that were changed or deleted after they were read, so they no longer count toward the heat.">${plural(m.dropped, 'line-read')} cleared by later edits</a></div>` : ''}
      </div>
      <div class="tools">
        <div class="seg" id="mdMode">${['heat', 'rendered', 'edit'].map((k) => `<button data-mode="${k}" class="${k === mode ? 'on' : ''}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>
        ${secs.length > 1 ? `<select id="mdJump" title="Jump to section"><option value="">Jump to section…</option>${secs.map((s) => `<option value="${s.start}">${'  '.repeat(Math.max(0, s.level - 1))}${esc(s.heading)}${s.peak ? ` — ${s.peak}×` : ''}</option>`).join('')}</select>` : ''}
        <span class="legend" title="Reads per line">0 <span class="grad"></span> ${readLines ? m.max : 0}</span>
        <button class="ghost small" id="mdReveal">Show in Finder</button>
      </div>
    </div>
    ${m.text == null ? '<div class="empty">This file can\'t be shown (deleted, unreadable or over 2 MB).</div>' : `<div class="mdx-body" id="mdBody"></div>`}`;
  $('#mdReveal').onclick = () => markup.reveal(m.file);
  $('#mdMode').onclick = (e) => {
    const b = e.target.closest('button'); if (!b || b.dataset.mode === mode) return;
    ui.mdMode = b.dataset.mode; renderMdViewer();
  };
  if (m.text == null) return;
  if (mode === 'edit') return renderMdEdit();
  const body = $('#mdBody');
  body.innerHTML = `<div class="mdx-scroll" id="mdScroll"></div>
    <div class="mdx-map" title="Whole file — click or drag to jump"><canvas></canvas><div class="vp"></div></div>`;
  const scroll = $('#mdScroll');
  const goLine = mode === 'heat' ? renderMdHeat(scroll) : renderMdRendered(scroll);
  attachMap(body.querySelector('.mdx-map'), scroll);
  const jumpSel = $('#mdJump'); if (jumpSel) jumpSel.onchange = () => { if (jumpSel.value) goLine(Number(jumpSel.value), true); };
  const target = ui.mdLine || m.heat.findIndex(Boolean); ui.mdLine = null;
  if (target > 1) goLine(target);
}

function renderMdHeat(scroll) {
  const m = ui.md;
  let fence = false;
  scroll.innerHTML = `<div class="mdsrc">${m.lines.slice(0, 10000).map((t, k) => {
    const i = k + 1; const c = m.heat[i] || 0; const h = heatT(c, m.max);
    let cls = '';
    if (/^\s*(```|~~~)/.test(t)) { cls = 'fence'; fence = !fence; } else if (fence) cls = 'code';
    else { const mm = /^(#{1,6})\s/.exec(t); if (mm) cls = 'h' + mm[1].length; }
    return `<div class="ml ${cls}" id="M${i}"${c ? ` style="background:rgba(var(--hot),${(0.03 + 0.1 * h).toFixed(3)})"` : ''} title="${c ? `${c} read${c === 1 ? '' : 's'}` : 'not read'}"><span class="hb"${c ? ` style="background:${hotA(h)}"` : ''}></span><span class="hc${c ? ' link' : ''}"${c ? ` ${act({ file: m.file, line: [i, i], ...(ui.basis === 'all' ? { allTime: true } : {}) })}` : ''}>${c || ''}</span><span class="hn">${i}</span><span class="ht">${esc(t) || ' '}</span></div>`;
  }).join('')}</div>`;
  return (i, smooth) => { const el = document.getElementById('M' + i); if (el) scroll.scrollTo({ top: el.offsetTop - 40, behavior: smooth ? 'smooth' : 'auto' }); };
}

// Rendered markdown, one block per top-level token, each with the peak heat of its lines.
function renderMdRendered(scroll) {
  const m = ui.md;
  const tokens = window.marked.lexer(m.text);
  let line = 1; const blocks = [];
  for (const tok of tokens) {
    const nl = (tok.raw.match(/\n/g) || []).length;
    const start = line; const end = Math.max(start, line + nl - (tok.raw.endsWith('\n') ? 1 : 0));
    line += nl;
    if (tok.type === 'space') continue;
    let peak = 0; for (let i = start; i <= end; i++) peak = Math.max(peak, m.heat[i] || 0);
    const arr = [tok]; arr.links = tokens.links;
    const html = window.DOMPurify.sanitize(window.marked.parser(arr), { FORBID_TAGS: ['style', 'form', 'input', 'iframe'] });
    blocks.push(`<div class="rb" data-start="${start}" title="Lines ${start}–${end} · ${peak ? `${peak} read${peak === 1 ? '' : 's'} (peak)` : 'not read'}">
      <span class="hb"${peak ? ` style="background:${hotA(heatT(peak, m.max))}"` : ''}></span><span class="hc${peak ? ' link' : ''}"${peak ? ` ${act({ file: m.file, line: [start, end], ...(ui.basis === 'all' ? { allTime: true } : {}) })}` : ''}>${peak || ''}</span>
      <div class="rb-body">${html}</div></div>`);
  }
  scroll.innerHTML = `<div class="mdr">${blocks.join('')}</div>`;
  // Links in docs must not navigate the app.
  scroll.addEventListener('click', (e) => { if (e.target.closest('.rb-body a')) e.preventDefault(); });
  return (i, smooth) => {
    const els = [...scroll.querySelectorAll('.rb')];
    const el = els.reverse().find((b) => Number(b.dataset.start) <= i);
    if (el) scroll.scrollTo({ top: el.offsetTop - 20, behavior: smooth ? 'smooth' : 'auto' });
  };
}

function attachMap(map, scroll) {
  const m = ui.md; const canvas = map.querySelector('canvas'); const vp = map.querySelector('.vp');
  const n = Math.max(1, m.lines.length);
  const hot = getComputedStyle(document.documentElement).getPropertyValue('--hot').trim();
  const syncVp = () => {
    const H = map.clientHeight; const total = scroll.scrollHeight || 1;
    vp.style.top = `${(scroll.scrollTop / total) * H}px`;
    vp.style.height = `${Math.max(6, (scroll.clientHeight / total) * H)}px`;
  };
  const draw = () => {
    const H = map.clientHeight; const W = map.clientWidth; const dpr = window.devicePixelRatio || 1;
    if (!H) return;
    canvas.width = W * dpr; canvas.height = H * dpr;
    const g = canvas.getContext('2d'); g.scale(dpr, dpr);
    const rowH = H / n;
    for (let i = 1; i <= n; i++) {
      const c = m.heat[i]; if (!c) continue;
      g.fillStyle = `rgba(${hot},${(0.25 + 0.75 * heatT(c, m.max)).toFixed(3)})`;
      g.fillRect(2, Math.floor((i - 1) * rowH), W - 4, Math.max(1, Math.ceil(rowH)));
    }
    g.fillStyle = 'rgba(139,146,163,.6)';
    for (const s of m.sections) if (s.level && s.level <= 2) g.fillRect(0, Math.floor((s.start - 1) * rowH), 4, 1);
    syncVp();
  };
  const toY = (e) => {
    const r = map.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    scroll.scrollTop = frac * scroll.scrollHeight - scroll.clientHeight / 2;
  };
  map.onmousedown = (e) => { mdDrag = toY; toY(e); };
  scroll.addEventListener('scroll', syncVp);
  new ResizeObserver(draw).observe(map);
  draw();
}

// Raw editor with the heat gutter alongside (no soft wrap, so rows line up).
function renderMdEdit() {
  const m = ui.md; const body = $('#mdBody');
  if (!m.editable) {
    body.innerHTML = `<div class="empty">Only markdown files inside a granted folder can be edited here.<br><span class="small">This file is outside <code>${esc(ui.folder)}</code>.</span></div>`;
    return;
  }
  const value = m.draft ?? m.text;
  body.innerHTML = `
    <div class="ed">
      <div class="ed-bar">
        <button class="primary" id="edSave" disabled>Save</button>
        <button class="ghost" id="edRevert" disabled>Revert</button>
        <span class="muted small" id="edStatus">Edits are written to the file. The previous version is backed up first.</span>
      </div>
      <div class="ed-main">
        <div class="ed-gutter" id="edGutter"></div>
        <textarea id="edText" spellcheck="false" wrap="off"></textarea>
      </div>
    </div>`;
  const ta = $('#edText'); const gut = $('#edGutter');
  ta.value = value;
  const paintGutter = () => {
    const count = ta.value.split('\n').length;
    let html = '';
    for (let i = 1; i <= count; i++) {
      const c = m.heat[i] || 0;
      html += `<div${c ? ` style="--b:${hotA(heatT(c, m.max))}" class="hit" title="${c} read${c === 1 ? '' : 's'}"` : ''}><span>${c || ''}</span>${i}</div>`;
    }
    gut.innerHTML = html + '<div class="pad"></div>';
    gut.scrollTop = ta.scrollTop;
  };
  const status = (t, cls = 'muted') => { const s = $('#edStatus'); s.className = `small ${cls}`; s.textContent = t; };
  const sync = () => {
    m.draft = ta.value;
    const dirty = mdDirty();
    $('#edSave').disabled = !dirty; $('#edRevert').disabled = !dirty;
    if (dirty) status('Unsaved changes', 'warn-text');
  };
  let lastCount = value.split('\n').length;
  ta.oninput = () => { const c = ta.value.split('\n').length; if (c !== lastCount) { lastCount = c; paintGutter(); } sync(); };
  ta.onscroll = () => { gut.scrollTop = ta.scrollTop; };
  ta.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(); }
    if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); ta.oninput(); }
  };
  $('#edRevert').onclick = () => { if (!confirm('Discard your unsaved edits?')) return; ta.value = m.text; m.draft = null; lastCount = m.lines.length; paintGutter(); sync(); status('Reverted'); };
  async function save() {
    if (!mdDirty()) return;
    $('#edSave').disabled = true; status('Saving…');
    try {
      const r = await markup.saveMarkdown({ folder: ui.folder, file: m.file, text: ta.value, expectedMtimeMs: m.mtimeMs });
      m.text = ta.value; m.draft = null; m.mtimeMs = r.mtimeMs;
      m.lines = m.text.split('\n'); if (m.lines.at(-1) === '') m.lines.pop();
      // Heat moves with surviving lines; changed lines lose their reads.
      try {
        const fresh = mdState(await markup.fileDetail({ folder: ui.folder, file: m.file, ...range() }));
        if (ui.md === m && !mdDirty()) { Object.assign(m, fresh, { draft: null }); paintGutter(); }
      } catch { /* keep the old gutter */ }
      sync();
      status(`Saved ${new Date().toLocaleTimeString()} · backup: ${r.backup.split('/').pop()}`, 'ok-text');
    } catch (err) {
      $('#edSave').disabled = false;
      status(ipcMessage(err), 'warn-text');
    }
  }
  $('#edSave').onclick = save;
  paintGutter(); sync();
  if (!mdDirty()) status('Edits are written to the file. The previous version is backed up first.');
  ta.setSelectionRange(0, 0);
  ta.focus({ preventScroll: true });
  ta.scrollTop = 0;
}

// Comments tab: source files whose comments agents read | the file's comments
// with heat, a few lines of the code under each, and stale flags.
function renderComments(v) {
  const d = ui.data;
  const key = ui.basis === 'all' ? 'allTime' : 'span';
  let all = [...d.code].sort((a, b) => (ui.cmStale ? b.stale.length - a.stale.length : 0) || b[key] - a[key] || b.allTime - a.allTime);
  if (ui.cmStale) all = all.filter((f) => f.stale.length);
  if (!ui.cmFile || !all.some((f) => f.path === ui.cmFile)) ui.cmFile = all[0]?.path || null;
  const maxR = Math.max(1, ...all.map((f) => f[key]));
  const staleN = d.code.reduce((s, f) => s + f.stale.length, 0);
  v.innerHTML = `
    <div class="mdx">
      <div class="mdx-list">
        <div class="head">
          <h1>Comments</h1>
          <p class="muted small">${d.code.filter((f) => f.span).length} of ${d.code.length} source files had comments read ${rangeLabel()}</p>
          <div class="seg basis" id="cmBasis">
            <button data-basis="span" class="${ui.basis === 'span' ? 'on' : ''}">${esc(spanShort())}</button>
            <button data-basis="all" class="${ui.basis === 'all' ? 'on' : ''}">All time</button>
          </div>
          <label class="small check"><input type="checkbox" id="cmStale" ${ui.cmStale ? 'checked' : ''}/> Only files with possibly stale comments (${staleN})</label>
          <input id="cmFilter" placeholder="Filter files…" value="${esc(ui.filter)}" />
        </div>
        <ul>${all.map((f) => `
          <li data-cm="${esc(f.path)}" data-rel="${esc(f.rel.toLowerCase())}" class="${f.path === ui.cmFile ? 'on' : ''}${f.span ? '' : ' cold'}">
            <div class="nm">${pathCell(f.rel)}</div>
            <div class="meta"><span><b>${f.span}</b> in span · <b>${fmt(f.allTime)}</b> all time</span>
              ${f.stale.length ? `<span class="tag warn">${f.stale.length} stale?</span>` : `<span>${plural(f.blocks, 'comment')}</span>`}</div>
            ${bar(f[key], maxR, 'cmt')}
          </li>`).join('') || `<li class="muted">${ui.cmStale ? 'No possibly stale comments found yet.' : 'No comments have been read yet.'}</li>`}
        </ul>
      </div>
      <div class="mdx-view" id="cmView"></div>
    </div>`;
  const list = $('.mdx-list ul');
  const applyFilter = () => {
    const q = ui.filter.toLowerCase();
    list.querySelectorAll('li[data-cm]').forEach((li) => { li.hidden = !!q && !li.dataset.rel.includes(q); });
  };
  $('#cmFilter').oninput = (e) => { ui.filter = e.target.value; applyFilter(); };
  $('#cmStale').onchange = (e) => { ui.cmStale = e.target.checked; ui.cmFile = null; renderComments(v); };
  $('#cmBasis').onclick = (e) => {
    const b = e.target.closest('button'); if (!b || b.dataset.basis === ui.basis) return;
    ui.basis = b.dataset.basis; localStorage.setItem('markup.basis', ui.basis); renderComments(v);
  };
  list.onclick = (e) => {
    const li = e.target.closest('li[data-cm]'); if (!li || li.dataset.cm === ui.cmFile) return;
    ui.cmFile = li.dataset.cm;
    list.querySelectorAll('li').forEach((x) => x.classList.toggle('on', x === li));
    loadCmViewer();
  };
  applyFilter();
  list.querySelector('li.on')?.scrollIntoView({ block: 'nearest' });
  loadCmViewer();
}

async function loadCmViewer() {
  const box = $('#cmView'); if (!box) return;
  const file = ui.cmFile;
  if (!file) { box.innerHTML = '<div class="empty">Nothing to show.</div>'; return; }
  box.innerHTML = '<div class="empty">Loading…</div>';
  let d;
  try { d = await markup.fileDetail({ folder: ui.folder, file, ...range() }); } catch (err) {
    box.innerHTML = `<div class="empty">${esc(ipcMessage(err))}</div>`; return;
  }
  if (ui.cmFile !== file || !$('#cmView')) return;
  renderCmViewer(box, d);
}

function renderCmViewer(box, d) {
  const all = ui.basis === 'all';
  const heat = all ? d.heatAll : d.heat;
  const max = Math.max(1, ...heat.filter(Boolean));
  const f = ui.data.code.find((x) => x.path === d.file);
  const rel = f?.rel || d.file.replace(ui.folder + '/', '');
  const blocks = d.comments?.blocks || [];
  const kinds = d.comments?.kinds || [];
  const lines = (d.text ?? '').split('\n'); if (lines.at(-1) === '') lines.pop();
  const staleAt = new Map(d.stale.map((s) => [s.start, s]));
  const readBlocks = blocks.filter((b) => { for (let i = b.start; i <= b.end; i++) if (heat[i]) return true; return false; }).length;
  box.innerHTML = `
    <div class="mdx-head">
      <div class="title">
        <div class="path">${pathCell(rel)}</div>
        <div class="muted small">
          <a class="link" ${act({ file: d.file })}>${plural(d.reads, 'read')} ${esc(rangeLabel())}</a> ·
          <a class="link" ${act({ file: d.file, allTime: true })}>${fmt(d.readsAll)} all time</a> ·
          ${readBlocks} of ${plural(blocks.length, 'comment')} read ${all ? 'all time' : 'in span'}
          ${d.stale.length ? ` · <a class="link warn-text" id="cmFirstStale">${d.stale.length} possibly stale</a>` : ''}
          ${Object.entries(d.agents).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, c]) => `<span class="tag click" ${act({ file: d.file, agent: a })}>${esc(a)} ${c}</span>`).join('')}
        </div>
      </div>
      <div class="tools">
        <span class="legend" title="Reads per comment line">0 <span class="grad cmt"></span> ${max}</span>
        <button class="ghost small" id="cmOpen">Open in editor</button>
        <button class="ghost small" id="cmReveal">Show in Finder</button>
      </div>
    </div>
    ${d.text == null ? '<div class="empty">This file can\'t be shown (deleted, unreadable or over 2 MB).</div>' : '<div class="mdx-body"><div class="mdx-scroll" id="cmScroll"></div></div>'}`;
  $('#cmOpen').onclick = () => markup.openFile({ folder: ui.folder, file: d.file });
  $('#cmReveal').onclick = () => markup.reveal(d.file);
  if (d.text == null) return;
  // Show comment lines, plus a few lines of the code under each comment; fold the rest.
  const CTX = 4; const show = new Uint8Array(lines.length + 2);
  for (const b of blocks) {
    for (let i = b.start; i <= b.end; i++) show[i] = 1;
    if (!b.inline) for (let i = b.end + 1; i <= Math.min(lines.length, b.end + CTX); i++) show[i] = show[i] || 2;
  }
  const row = (i) => {
    const c = heat[i] || 0; const k = kinds[i] || 0; const h = heatT(c, max);
    const cls = k ? (k === 3 ? 'cm doc' : 'cm') : 'code';
    return `<div class="ml ${cls}" id="C${i}"${c ? ` style="background:rgba(var(--cmt),${(0.03 + 0.1 * h).toFixed(3)})"` : ''}>
      <span class="hb"${c ? ` style="background:rgba(var(--cmt),${(0.25 + 0.75 * h).toFixed(3)})"` : ''}></span>
      <span class="hc${c ? ' link' : ''}"${c ? ` ${act({ file: d.file, line: [i, i] })} title="${plural(c, 'read')} — see them"` : ''}>${c || ''}</span>
      <span class="hn">${i}</span><span class="ht">${esc(lines[i - 1]) || ' '}</span></div>`;
  };
  const parts = []; let i = 1;
  while (i <= lines.length) {
    if (show[i]) {
      const st = staleAt.get(i);
      if (st) parts.push(`<div class="stale-note" id="S${i}">⚠ Possibly stale: the code under this comment changed ${esc(ago(new Date(st.since).toISOString()))}${st.times > 1 ? ` (${st.times} times)` : ''} and the comment wasn't updated. Check it still describes the code: edit it in your editor if not, or press × if it's still accurate.${dismissBtn(d.file, st.start, st.end)}</div>`);
      parts.push(row(i)); i++;
    } else {
      const s0 = i; while (i <= lines.length && !show[i]) i++;
      parts.push(`<div class="gap" data-from="${s0}" data-to="${i - 1}">⋯ ${plural(i - s0, 'line')} of code</div>`);
    }
  }
  const scroll = $('#cmScroll');
  scroll.innerHTML = blocks.length ? `<div class="mdsrc">${parts.join('')}</div>` : '<div class="empty">No comments in this file now.</div>';
  scroll.querySelectorAll('.gap').forEach((g) => {
    g.onclick = () => {
      const a = Number(g.dataset.from); const b = Number(g.dataset.to);
      const html = []; for (let k = a; k <= b; k++) html.push(row(k));
      g.outerHTML = html.join('');
    };
  });
  const jump = (n) => { const el = document.getElementById('S' + n) || document.getElementById('C' + n); if (el) scroll.scrollTo({ top: el.offsetTop - 40 }); };
  const fs = $('#cmFirstStale'); if (fs) fs.onclick = () => jump(d.stale[0].start);
  const target = ui.cmLine || (heat.findIndex(Boolean) > 0 ? heat.findIndex(Boolean) : 0); ui.cmLine = null;
  if (target > 1) jump(target);
}

// Activity: the documentation reads behind any number, filtered.
const FILTER_LABEL = {
  file: (v) => `file: ${relName(v)}`, line: (v) => linesLabel(v[0], v[1]), agent: (v) => `agent: ${v}`,
  session: (v) => `session: ${String(v).slice(0, 8)}`, skill: (v) => `skill: ${v}`,
  kind: (v) => ({ markdown: 'markdown only', comment: 'comments only', skill: 'skills only' }[v] || v),
  dir: (v) => `dir: ${v}`, day: (v) => `day: ${v}`, allTime: () => 'all time',
};
function relName(p) {
  const f = ui.data && [...ui.data.markdown, ...ui.data.code].find((x) => x.path === p);
  return f ? f.rel : p.replace(ui.folder + '/', '');
}
function showActivity(filters, group = 'reads') {
  ui.act = { filters, group };
  if (ui.tab === 'activity') render(); else setTab('activity', true);
}

async function renderActivity(v) {
  const { filters, group } = ui.act;
  v.innerHTML = '<div class="empty">Loading…</div>';
  let r;
  try { r = await markup.activity({ folder: ui.folder, ...range(), filters }); } catch (err) {
    v.innerHTML = `<div class="empty">${esc(ipcMessage(err))}</div>`; return;
  }
  if (ui.tab !== 'activity') return;
  const when = filters.day ? `on ${filters.day}` : filters.allTime ? 'all time' : rangeLabel();
  const chips = Object.entries(filters).filter(([, val]) => val != null && val !== false)
    .map(([k, val]) => `<span class="chip on">${esc(FILTER_LABEL[k] ? FILTER_LABEL[k](val) : `${k}: ${val}`)} <button data-unfilter="${k}" title="Remove filter">✕</button></span>`).join('');
  const kindSeg = [['', 'All'], ['markdown', 'Markdown'], ['comment', 'Comments'], ['skill', 'Skills']]
    .map(([k, l]) => `<button data-kind="${k}" class="${(filters.kind || '') === k ? 'on' : ''}">${l}</button>`).join('');
  const groupSeg = [['reads', `Reads ${fmt(r.total)}`], ['sessions', `Sessions ${fmt(r.sessions.length)}`], ['days', `Days ${fmt(r.days.length)}`]]
    .map(([k, l]) => `<button data-g="${k}" class="${group === k ? 'on' : ''}">${l}</button>`).join('');
  let body = '';
  if (group === 'sessions') {
    body = `<table><thead><tr><th>Session</th><th>Started</th><th>Last read</th><th class="num">Reads</th><th class="num">Files</th><th>Agents</th></tr></thead><tbody>${r.sessions.map((s) => `
      <tr class="click" ${actAdd({ session: s.session }, 'reads')}><td class="mono">${esc(s.session.slice(0, 8))}</td><td>${esc(new Date(s.first).toLocaleString())}</td><td>${esc(new Date(s.last).toLocaleString())}</td>
      <td class="num">${s.reads}</td><td class="num">${s.files}</td><td>${agentTags(s.agents, 4)}</td></tr>`).join('') || '<tr><td class="muted">No sessions.</td></tr>'}</tbody></table>`;
  } else if (group === 'days') {
    const mx = Math.max(1, ...r.days.map((x) => x.markdown + x.comment));
    body = `<table><thead><tr><th>Day</th><th class="num">Markdown</th><th class="num">Comments</th><th class="num">Skills</th><th class="barcell"></th></tr></thead><tbody>${r.days.map((x) => `
      <tr class="click" ${actAdd({ day: x.day }, 'reads')}><td>${x.day}</td><td class="num">${x.markdown}</td><td class="num">${x.comment}</td><td class="num">${x.skill || ''}</td><td class="barcell">${bar(x.markdown + x.comment, mx)}</td></tr>`).join('') || '<tr><td class="muted">No days.</td></tr>'}</tbody></table>`;
  } else {
    body = `<table class="acts"><thead><tr><th>When</th><th>Agent</th><th>What</th><th>Lines</th><th>Session</th></tr></thead><tbody>${r.rows.map((x) => {
      const first = x.iv[0]?.[0] || x.start;
      const what = x.kind === 'skill'
        ? `<span class="tag">skill</span> <span class="link" ${actAdd({ skill: x.skill })}>${esc(x.skill)}</span>`
        : `<span class="tag ${x.kind === 'comment' ? 'cmt' : 'hot'}">${x.kind === 'comment' ? 'comments' : x.auto ? 'auto-loaded' : 'markdown'}</span> <span class="path">${pathCell(x.rel)}</span>`;
      const lines = x.kind === 'skill' ? '' : x.kind === 'comment'
        ? `${plural(x.lines, 'comment line')} <span class="muted">in ${x.start ? linesLabel(x.start, x.end || x.start) : 'the file'}</span>`
        : `${x.start ? linesLabel(x.start, x.end || x.start) : 'whole file'}${x.cleared ? ` <span class="muted" title="Lines since changed or deleted no longer count">· ${x.cleared} cleared by edits</span>` : ''}`;
      return `<tr class="click" ${x.path ? fileAt(x.path, first) : actAdd({ skill: x.skill })}>
        <td class="nowrap">${esc(new Date(x.ts).toLocaleString())}</td>
        <td><span class="tag click" ${actAdd({ agent: x.agent })}>${esc(x.agent)}</span></td>
        <td>${what}</td><td class="small">${lines}</td>
        <td class="mono link" ${actAdd({ session: x.session })}>${esc(String(x.session).slice(0, 8))}</td></tr>`;
    }).join('') || '<tr><td class="muted" colspan="5">No documentation reads match.</td></tr>'}</tbody></table>
    ${r.total > r.rows.length ? `<p class="muted small">Showing the latest ${fmt(r.rows.length)} of ${fmt(r.total)}.</p>` : ''}`;
  }
  v.innerHTML = `
    <h1>Activity</h1>
    <p class="lede">Every read of markdown and code comments, ${esc(when)}. Click a row to open the file at that spot; click an agent or session to narrow down.</p>
    <div class="actbar">${chips}${chips ? '<button class="ghost small" id="actClear">Clear filters</button>' : ''}</div>
    <div class="actbar"><div class="seg" id="actGroup">${groupSeg}</div><div class="seg" id="actKind">${kindSeg}</div></div>
    <div class="card">${body}</div>`;
  v.querySelectorAll('[data-unfilter]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); const f = { ...filters }; delete f[b.dataset.unfilter]; if (b.dataset.unfilter === 'file') delete f.line; showActivity(f, group); };
  });
  const clr = $('#actClear'); if (clr) clr.onclick = () => showActivity({}, group);
  $('#actGroup').onclick = (e) => { const b = e.target.closest('button'); if (b) showActivity(filters, b.dataset.g); };
  $('#actKind').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const f = { ...filters }; if (b.dataset.kind) f.kind = b.dataset.kind; else delete f.kind;
    showActivity(f, group);
  };
}

function renderAgents(v) {
  const d = ui.data;
  const share = ui.state.config.overRotationShare;
  v.innerHTML = `
    <h1>Agents, sub-agents and plugins</h1>
    <p class="lede">Which docs each agent reads, ${rangeLabel()}. An agent is flagged when ≥${pct(share)} of its doc reads go to one file — a sign it is over-rotating on that topic.</p>
    <div class="agents">${d.agents.map((a) => `
      <div class="card agent ${a.overRotation.length ? 'flagged' : ''}">
        <h3><span class="link" ${act({ agent: a.agent })}>${esc(a.agent)}</span>
          <span class="muted small"><a class="link" ${act({ agent: a.agent, kind: 'markdown' })}>${fmt(a.markdown)} markdown</a> · <a class="link" ${act({ agent: a.agent, kind: 'comment' })}>${fmt(a.comments)} comment</a> reads · ${plural(a.distinctFiles, 'file')}</span></h3>
        <div class="top">${a.top.map((t) => `
          <div class="p click" ${fileAt(t.path)} title="${esc(t.rel)}"><span class="tag ${t.type === 'comment' ? 'cmt' : 'hot'}">${t.type === 'comment' ? 'cmt' : 'md'}</span> ${esc(t.rel)}</div>
          <div class="num small link ${t.share >= share ? 'tag warn' : 'muted'}" ${act({ agent: a.agent, file: t.path })}>${pct(t.share)}</div>
          <div style="grid-column:1/3">${bar(t.share, 1, t.share >= share ? 'hot' : '')}</div>`).join('')}
        </div>
      </div>`).join('') || '<p class="muted">No documentation reads in this span.</p>'}
    </div>
    ${d.skills.length ? `<div class="card" style="margin-top:16px"><h3>Skills loaded</h3><table><thead><tr><th>Skill</th><th class="num">Times</th><th>By</th></tr></thead><tbody>
      ${d.skills.map((k) => `<tr class="click" ${act({ skill: k.skill })}><td class="mono">${esc(k.skill)}</td><td class="num">${k.count}</td><td class="opt">${agentTags(k.agents)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

// Minimal markdown → HTML for our own generated reports (headings, tables, lists, code, bold).
function mdToHtml(md) {
  const known = new Map(ui.data ? [...ui.data.markdown, ...ui.data.code].map((f) => [esc(f.rel), f.path]) : []);
  const codeSpan = (_, t) => { const base = t.replace(/:\d+$/, ''); const p = known.get(base);
    return p ? `<code class="link" ${fileAt(p, Number((t.match(/:(\d+)$/) || [])[1]) || null)}>${t}</code>` : `<code>${t}</code>`; };
  const cell = (s) => { const p = known.get(s.trim()); return p ? `<span class="link" ${fileAt(p)}>${s}</span>` : s; };
  const inline = (s) => cell(esc(s)).replace(/`([^`]+)`/g, codeSpan).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/_([^_]+)_/g, '<i>$1</i>');
  const out = []; const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,3} /.test(l)) { const n = l.match(/^#+/)[0].length; out.push(`<h${n}>${inline(l.slice(n + 1))}</h${n}>`); }
    else if (l.startsWith('|')) {
      const rows = []; while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]); i--;
      const cells = (r) => r.slice(1, -1).split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, '|')));
      out.push(`<table><thead><tr>${cells(rows[0]).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (l.startsWith('- ')) {
      const items = []; while (i < lines.length && lines[i].startsWith('- ')) items.push(lines[i++].slice(2)); i--;
      out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`);
    } else if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  return out.join('\n');
}

async function renderReports(v) {
  const list = await markup.reports(ui.folder);
  if (!ui.report || !list.some((r) => r.name === ui.report)) ui.report = list[0]?.name || null;
  const body = ui.report ? await markup.readReport({ folder: ui.folder, name: ui.report }) : null;
  v.innerHTML = `
    <h1>Reports</h1>
    <p class="lede">A daily report covers yesterday; a weekly report covers last Monday–Sunday. Missing ones are written automatically while the app runs (checked hourly), or by <code>npm run report:daily</code> from cron.</p>
    <div class="filter"><button class="ghost" data-gen="daily">Regenerate daily</button><button class="ghost" data-gen="weekly">Regenerate weekly</button>
      ${ui.report ? `<button class="ghost" id="reveal">Show in Finder</button>` : ''}</div>
    <div class="reports">
      <div class="card"><ul>${list.map((r) => `<li data-report="${esc(r.name)}" class="${r.name === ui.report ? 'on' : ''}">${esc(r.name.replace(/\.md$/, ''))}</li>`).join('') || '<li class="muted">No reports yet</li>'}</ul></div>
      <div class="card md">${body ? mdToHtml(body) : '<p class="muted">Nothing to show yet.</p>'}</div>
    </div>`;
  v.querySelectorAll('[data-report]').forEach((li) => { li.onclick = () => { ui.report = li.dataset.report; renderReports(v); }; });
  v.querySelectorAll('[data-gen]').forEach((b) => {
    b.onclick = async () => { const r = await markup.generateReport({ folder: ui.folder, kind: b.dataset.gen }); ui.report = r.file.split('/').pop(); renderReports(v); };
  });
  const rv = $('#reveal'); if (rv) rv.onclick = () => markup.reveal(list.find((r) => r.name === ui.report).path);
}

async function renderSetup(v) {
  const s = ui.state; const snippet = await markup.hookSnippet(); const c = s.config;
  v.innerHTML = `
    <h1>Setup</h1>
    <p class="lede">Markup gets data two ways: a live Claude Code hook that logs every read as it happens, and a read-only scan of Claude Code's transcripts for history.</p>
    <div class="card"><h3>1 · Live hook ${s.hook.current ? '<span class="tag">installed</span>' : s.hook.installed ? '<span class="tag warn">points at another copy</span>' : '<span class="tag warn">not installed</span>'}</h3>
      <p>Granting a folder adds the hook to <code>${esc(s.hook.file)}</code> automatically. It is appended: your other settings and hooks are kept as they are, and the previous file is backed up to <code>${esc(s.home)}/backups/claude-settings/</code>. It fires after every tool call and at session start, logs only when the session runs inside a granted folder, and never blocks the agent.</p>
      ${s.hook.current ? '' : `<button class="primary" id="installHook">Install hook now</button> `}<span class="small" id="hookMsg"></span>
      <details><summary class="muted small">What gets added</summary><pre class="snippet">${esc(snippet)}</pre>
        <button class="ghost" id="copyHook">Copy</button> <span class="muted small" id="copied"></span></details>
    </div>
    <div class="card"><h3>2 · Settings</h3>
      <div class="kv">
        <label for="imp">Import from transcripts</label><div><input type="checkbox" id="imp" ${c.importTranscripts ? 'checked' : ''}/> <span class="muted small">reads ~/.claude/projects (read-only)</span></div>
        <label for="stale">“Stale” after (days)</label><input type="number" id="stale" min="1" value="${c.staleDays}" />
        <label for="share">Over-rotation share (%)</label><input type="number" id="share" min="5" max="100" value="${Math.round(c.overRotationShare * 100)}" />
        <label for="min">…with at least (reads)</label><input type="number" id="min" min="1" value="${c.overRotationMin}" />
      </div>
    </div>
    <div class="card"><h3>3 · Where things live</h3>
      <div class="kv">
        <span class="muted">Data folder</span><code>${esc(s.home)}</code>
        <span class="muted">Hook script</span><code>${esc(s.hookPath)}</code>
        ${s.folders.map((f) => `<span class="muted">${esc(f.path.split('/').pop())} log</span><code>${esc(f.log)}</code>`).join('')}
      </div>
    </div>`;
  $('#copyHook').onclick = async () => { await markup.copy(snippet); $('#copied').textContent = 'Copied'; };
  const ih = $('#installHook');
  if (ih) ih.onclick = async () => {
    const r = await markup.installHook();
    if (r.error) { $('#hookMsg').className = 'small warn-text'; $('#hookMsg').textContent = r.error; return; }
    await loadState(); renderSetup(v);
    $('#hookMsg').className = 'small ok-text'; $('#hookMsg').textContent = hookMessage(r);
  };
  const save = async () => {
    ui.state.config = await markup.setSettings({
      importTranscripts: $('#imp').checked,
      staleDays: Number($('#stale').value) || 90,
      overRotationShare: (Number($('#share').value) || 30) / 100,
      overRotationMin: Number($('#min').value) || 5,
    });
    loadData();
  };
  ['#imp', '#stale', '#share', '#min'].forEach((sel) => { $(sel).onchange = save; });
}

// ---------- navigation from any stat ----------
function openDoc(file, line) {
  if (isMd(file)) {
    if (file !== ui.mdFile && !confirmDiscard()) return;
    ui.mdFile = file; ui.mdLine = line;
    if (ui.tab === 'markdown') renderMarkdown($('#view')); else setTab('markdown');
  } else {
    ui.cmFile = file; ui.cmLine = line; ui.cmStale = false;
    if (ui.tab === 'comments') renderComments($('#view')); else setTab('comments');
  }
}
document.body.addEventListener('click', async (e) => {
  const x = e.target.closest('[data-dismiss]');
  if (x) {
    e.preventDefault(); e.stopPropagation();
    const { file, start, end } = JSON.parse(x.dataset.dismiss);
    x.disabled = true;
    try { await markup.dismissStale({ folder: ui.folder, file, start, end }); } catch (err) { x.disabled = false; $('#status').textContent = err.message; return; }
    if (ui.tab === 'comments' && ui.cmFile === file) ui.cmLine = start; // stay at that comment
    await loadData();
    return;
  }
  const el = e.target.closest('[data-act],[data-act-add],[data-file],[data-go]');
  if (!el || e.target.closest('.mdx-list') || e.target.closest('[data-unfilter]')) return;
  e.preventDefault();
  if (el.dataset.act) return showActivity(JSON.parse(el.dataset.act), el.dataset.group || 'reads');
  if (el.dataset.actAdd) {
    const base = ui.tab === 'activity' ? ui.act.filters : {};
    return showActivity({ ...base, ...JSON.parse(el.dataset.actAdd) }, el.dataset.group || (ui.tab === 'activity' ? ui.act.group : 'reads'));
  }
  if (el.dataset.file) return openDoc(el.dataset.file, Number(el.dataset.line) || null);
  if (el.dataset.go) {
    const o = JSON.parse(el.dataset.opts || '{}');
    if (o.basis) { ui.basis = o.basis; localStorage.setItem('markup.basis', ui.basis); }
    if (el.dataset.go === 'comments') { ui.cmStale = !!o.stale; ui.cmFile = null; }
    setTab(el.dataset.go);
  }
});

// ---------- boot ----------
markup.onDataChanged(async () => {
  await loadState();
  if (ui.tab === 'markdown' && ui.mdMode === 'edit') return; // don't redraw under the editor
  loadData();
});
loadState().then(loadData);
