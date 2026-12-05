'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(name, ...args) {
  const r = await ipcRenderer.invoke(name, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const channels = ['app:status', 'app:setup', 'app:setBackupPath', 'app:chooseFolder', 'app:chooseFile', 'app:showFolder', 'app:openExternal', 'app:getApiKey', 'app:setApiKey', 'app:openAnyway', 'app:keepOnDevice', 'app:flushed', 'app:setScansInbox', 'app:openGuide', 'app:checkUpdates', 'app:installUpdate',
  'db:getAll', 'db:batch', 'db:history', 'db:historyEntry', 'db:counts',
  'files:addPage', 'files:addPhoto', 'files:writeThumb', 'files:tidyLetter', 'files:trash', 'files:check', 'files:saveExport', 'files:saveExportTo', 'files:savePdf', 'files:chooseScans', 'files:markAdded', 'files:inboxScans', 'files:inboxCount', 'files:removeAdded', 'backup:soon',
  'backup:run', 'backup:list', 'backup:restore', 'geo:search'];

const api = {};
for (const c of channels) api[c] = (...a) => call(c, ...a);
api.on = (channel, fn) => {
  if (!['backup:state', 'backup:progress', 'files:problems', 'files:progress', 'app:flush', 'app:update', 'files:inbox'].includes(channel)) return;
  ipcRenderer.on(channel, (_e, payload) => fn(payload));
};

// Where a chosen or dropped file is on disk (so scans from "Letter scans to add" can be filed away afterwards).
api.pathForFile = f => { try { return webUtils.getPathForFile(f) || ''; } catch { return ''; } };

contextBridge.exposeInMainWorld('desktop', api);
