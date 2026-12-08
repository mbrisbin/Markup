'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (arg) => ipcRenderer.invoke(name, arg);

contextBridge.exposeInMainWorld('markup', {
  state: call('state'),
  addFolder: call('addFolder'),
  removeFolder: call('removeFolder'),
  setSettings: call('setSettings'),
  resetStats: call('resetStats'),
  undoReset: call('undoReset'),
  analyze: call('analyze'),
  fileDetail: call('fileDetail'),
  activity: call('activity'),
  openFile: call('openFile'),
  dismissStale: call('dismissStale'),
  saveMarkdown: call('saveMarkdown'),
  reports: call('reports'),
  readReport: call('readReport'),
  generateReport: call('generateReport'),
  refresh: call('refresh'),
  hookSnippet: call('hookSnippet'),
  installHook: call('installHook'),
  copy: call('copy'),
  reveal: call('reveal'),
  onDataChanged: (fn) => ipcRenderer.on('data-changed', (_e, info) => fn(info)),
});
