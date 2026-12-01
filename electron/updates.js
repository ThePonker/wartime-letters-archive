// Automatic updates from GitHub Releases (github.com/ThePonker/wartime-letters-archive).
//
// When the installed program starts, and every 6 hours while it's open, it asks GitHub whether
// there is a newer release. If so, it downloads it quietly. The new version is installed when the
// program closes (after the usual save and backup), or straight away if the person clicks
// "Restart and update". The archive and backups are never touched by an update.
'use strict';

let updater = null;
let state = { status: 'off', version: null, error: null, checked: null };
let notify = () => {};

function set(patch) {
  state = { ...state, ...patch };
  notify(state);
}

function start({ enabled, onChange }) {
  notify = onChange || notify;
  if (!enabled) { set({ status: 'off' }); return; }
  try { ({ autoUpdater: updater } = require('electron-updater')); } catch { set({ status: 'off' }); return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.logger = null;
  updater.on('checking-for-update', () => set({ status: 'checking', error: null }));
  updater.on('update-available', i => set({ status: 'downloading', version: i?.version || null }));
  updater.on('update-not-available', () => set({ status: 'current', checked: Date.now() }));
  updater.on('update-downloaded', i => set({ status: 'ready', version: i?.version || state.version, checked: Date.now() }));
  updater.on('error', e => set({ status: 'error', error: String(e?.message || e).split('\n')[0].slice(0, 200), checked: Date.now() }));
  check();
  setInterval(check, 6 * 3600 * 1000);
}

function check() {
  if (!updater || state.status === 'ready' || state.status === 'downloading') return state;
  updater.checkForUpdates().catch(() => { /* reported through the 'error' event */ });
  return state;
}

// Close the program (the window still saves and backs up first), install, and start again.
function installNow() {
  if (!updater || state.status !== 'ready') return false;
  updater.quitAndInstall(true, true);
  return true;
}

const getState = () => state;

module.exports = { start, check, installNow, getState };
