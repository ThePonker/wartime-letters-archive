// Safeguards for an archive kept inside OneDrive (or any synced folder).
//
// OneDrive copies files while the program is using them. To keep the catalogue safe:
//   - we notice when the archive is inside OneDrive, so the program can explain the risks once;
//   - we ask OneDrive to "Always keep on this device", so scans never become online-only;
//   - a small lock file says which computer has the archive open, so a second computer
//     doesn't open it at the same time (OneDrive takes a minute or two to sync, so this
//     protects against "left open on the other PC", not two people clicking at the same second);
//   - we look for the conflict copies OneDrive makes (catalogue-<COMPUTER>.sqlite) and warn.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const LOCK_FILE = 'archive-lock.json';
const LOCK_STALE_MS = 10 * 60 * 1000; // a lock not refreshed for 10 minutes is from a program that has closed or crashed
const LOCK_REFRESH_MS = 2 * 60 * 1000;

function oneDriveRoots(env = process.env) {
  return [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].filter(Boolean).map(p => path.resolve(p));
}

function isInOneDrive(dir, env = process.env) {
  if (!dir) return false;
  const d = path.resolve(dir).toLowerCase();
  for (const r of oneDriveRoots(env)) {
    const root = r.toLowerCase();
    if (d === root || d.startsWith(root + path.sep)) return true;
  }
  // Also catch "OneDrive" and "OneDrive - Company" folders when the environment variables are missing.
  return /[\\/]onedrive( - [^\\/]+)?([\\/]|$)/i.test(dir);
}

// Mark the folder and everything in it "Always keep on this device". Windows only; harmless if it fails.
function keepOnDevice(dir) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const run = args => new Promise(res => execFile('attrib.exe', args, { windowsHide: true, timeout: 5 * 60 * 1000 }, err => res(!err)));
  return run(['+P', '-U', dir]).then(a => run(['+P', '-U', path.join(dir, '*'), '/S', '/D']).then(b => a && b));
}

// Conflict copies OneDrive makes when two versions of a file meet, e.g. catalogue-KATY-PC.sqlite
function findConflicts(dir) {
  try {
    return fs.readdirSync(dir).filter(n => /^catalogue-.+\.sqlite(-wal|-shm|-journal)?$/i.test(n) || /^archive-lock-.+\.json$/i.test(n));
  } catch { return []; }
}

function me() {
  let user = '';
  try { user = os.userInfo().username; } catch { /* ignore */ }
  return { computer: os.hostname(), user };
}

function readLock(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')); } catch { return null; }
}

// The lock of another computer that still seems to be using the archive, or null.
function otherComputerLock(dir, { now = Date.now(), self = me() } = {}) {
  const l = readLock(dir);
  if (!l || !l.computer) return null;
  if (String(l.computer).toLowerCase() === String(self.computer).toLowerCase()) return null;
  if (!l.heartbeat || now - l.heartbeat > LOCK_STALE_MS) return null;
  return l;
}

function writeLock(dir, opened) {
  const l = { ...me(), pid: process.pid, opened: opened || Date.now(), heartbeat: Date.now(), note: 'The Wartime Letters Archive program is using this archive. This file is removed when it closes.' };
  const f = path.join(dir, LOCK_FILE);
  const tmp = f + '.tmp-' + process.pid;
  try { fs.writeFileSync(tmp, JSON.stringify(l, null, 1)); fs.renameSync(tmp, f); } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
  return l;
}

function releaseLock(dir) {
  const l = readLock(dir);
  if (l && String(l.computer).toLowerCase() === String(me().computer).toLowerCase()) {
    try { fs.rmSync(path.join(dir, LOCK_FILE), { force: true }); } catch { /* ignore */ }
  }
}

module.exports = { isInOneDrive, keepOnDevice, findConflicts, readLock, otherComputerLock, writeLock, releaseLock, LOCK_FILE, LOCK_STALE_MS, LOCK_REFRESH_MS };
