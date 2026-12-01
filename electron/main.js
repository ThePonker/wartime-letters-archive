'use strict';
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, safeStorage, Menu } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pathToFileURL } = require('url');
const { Archive } = require('./archive');
const { backup, restore, listSnapshots } = require('./backup');
const geo = require('./geocode');
const od = require('./onedrive');
const updates = require('./updates');

const TEST = process.env.WLA_TEST_DIR || null; // automated tests run against a private settings folder
if (TEST) app.setPath('userData', TEST);
if (process.env.WLA_DOCUMENTS) app.setPath('documents', process.env.WLA_DOCUMENTS);
if (process.env.WLA_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox');

protocol.registerSchemesAsPrivileged([{ scheme: 'archive', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

if (!TEST && !process.argv.includes('--self-test') && !app.requestSingleInstanceLock()) { app.quit(); }

// ---------- Settings kept outside the archive (per Windows user) ----------
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
const keyFile = () => path.join(app.getPath('userData'), 'key.bin');
let cfg = {};
function loadCfg() { try { cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { cfg = {}; } }
function saveCfg() { fs.mkdirSync(path.dirname(cfgFile()), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 1)); }

function getApiKey() {
  try {
    const buf = fs.readFileSync(keyFile());
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf);
    return buf.toString('utf8');
  } catch { return ''; }
}
function setApiKey(k) {
  if (!k) { fs.rmSync(keyFile(), { force: true }); return; }
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(k) : Buffer.from(k, 'utf8');
  fs.writeFileSync(keyFile(), data);
}

// ---------- Default folders ----------
// Everything the program makes lives together in one "Wartime Letters" folder:
//   Wartime Letters\Archive, Wartime Letters\Letter scans to add, Wartime Letters\Backups
// If Documents isn't in OneDrive but OneDrive is set up, the backups go to OneDrive instead,
// so that they still leave the computer.
function defaults() {
  const docs = app.getPath('documents');
  const home = path.join(docs, 'Wartime Letters');
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer || process.env.OneDriveCommercial;
  const hasOneDrive = !!(oneDrive && fs.existsSync(oneDrive));
  const docsInOneDrive = od.isInOneDrive(docs);
  return {
    archive: path.join(home, 'Archive'),
    backup: hasOneDrive && !docsInOneDrive ? path.join(oneDrive, 'Wartime Letters', 'Backups') : path.join(home, 'Backups'),
    backupIsCloud: hasOneDrive || docsInOneDrive,
  };
}

// ---------- The open archive ----------
let archive = null;
let win = null;
let backupRunning = null;
let lastBackupError = null;
let lockedArchive = null; // { path, computer, user, heartbeat } when the archive is open on another computer
let lockOpened = 0;

function closeArchive() {
  if (!archive) return;
  const dir = archive.dir;
  archive.close();
  od.releaseLock(dir);
  archive = null;
}

// Opens the archive unless another computer seems to have it open (force skips that check).
function openArchive(dir, { force = false } = {}) {
  const abs = path.resolve(dir);
  if (!force) {
    const other = od.otherComputerLock(abs);
    if (other) {
      lockedArchive = { path: abs, computer: other.computer, user: other.user, heartbeat: other.heartbeat };
      throw new Error(`This archive seems to be open on another computer (${other.computer}). Close the program there first.`);
    }
  }
  closeArchive();
  lockedArchive = null;
  archive = new Archive(abs, { oneDrive: od.isInOneDrive(abs) }).open();
  lockOpened = Date.now();
  od.writeLock(archive.dir, lockOpened);
  if (archive.oneDrive) od.keepOnDevice(archive.dir).catch(() => {});
  cfg.archivePath = archive.dir;
  saveCfg();
  ensureInbox();
  copyGuide();
  return archive;
}

// ---------- "Letter scans to add": where new scans wait before they are added ----------
// Next to the archive folder unless chosen otherwise. Scans added from here are moved into
// "Already added\<date>" afterwards (never deleted), so it's always clear what is still to do.
const INBOX_README = `LETTER SCANS TO ADD
===================

Save new scans here (from the scanner, or a phone scanning app saving to OneDrive).

In the Wartime Letters Archive program, click "+ Add letters" and then
"Choose from Letter scans to add". Once scans have been added to the archive,
the program moves them into the "Already added" folder, sorted by date, so
this folder only ever shows what is still waiting. Nothing is deleted.
`;
// ---------- The user guide (a PDF shipped with the program) ----------
const GUIDE_NAME = 'Wartime Letters Archive - User Guide.pdf';
const guideSource = () => (app.isPackaged ? path.join(process.resourcesPath, 'User-Guide.pdf') : path.join(__dirname, '..', 'docs', 'User-Guide.pdf'));
// Keep a copy beside the archive when it sits in its own "Wartime Letters" folder, replacing it after an update.
function copyGuide() {
  if (!archive) return null;
  const home = path.dirname(archive.dir);
  if (!/^wartime letters$/i.test(path.basename(home))) return null;
  const to = path.join(home, GUIDE_NAME);
  try {
    const src = guideSource();
    if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(src).size) fs.copyFileSync(src, to);
    return to;
  } catch { return null; }
}

function inboxPath() {
  if (cfg.scansInbox) return cfg.scansInbox;
  return archive ? path.join(path.dirname(archive.dir), 'Letter scans to add') : null;
}
function ensureInbox() {
  const p = inboxPath();
  if (!p) return null;
  try {
    fs.mkdirSync(p, { recursive: true });
    const readme = path.join(p, 'Read me.txt');
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, INBOX_README.replace(/\n/g, '\r\n'));
  } catch { /* e.g. a USB stick that isn't plugged in */ }
  return p;
}
const insideDir = (child, parent) => { const c = path.resolve(child).toLowerCase(), p = path.resolve(parent).toLowerCase(); return c.startsWith(p + path.sep); };
const SCAN_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif' };

// Keep the lock fresh while the program is open, so another computer can tell it's in use.
setInterval(() => { if (archive) od.writeLock(archive.dir, lockOpened); }, od.LOCK_REFRESH_MS);

function status() {
  return {
    archivePath: archive?.dir || null,
    backupPath: cfg.backupPath || null,
    lastBackup: cfg.lastBackup || null,
    lastBackupError,
    backupRunning: !!backupRunning,
    lastUsbBackup: cfg.lastUsbBackup || null,
    lastFileCheck: archive ? Number(archive.getInfo('lastFileCheck')) || null : null,
    fileProblems: archive ? JSON.parse(archive.getInfo('lastFileCheckProblems') || '[]') : [],
    version: app.getVersion(),
    archiveInOneDrive: !!archive?.oneDrive,
    conflicts: archive ? od.findConflicts(archive.dir) : [],
    lockedArchive,
    scansInbox: archive ? inboxPath() : null,
    update: updates.getState(),
    defaults: defaults(),
    test: !!TEST,
  };
}

function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }

async function runBackup(reason = 'auto', dir = cfg.backupPath) {
  if (!archive || !dir) return null;
  if (backupRunning) return backupRunning;
  send('backup:state', { running: true, reason });
  backupRunning = (async () => {
    try {
      const res = await backup(archive, dir, { onProgress: (i, n) => send('backup:progress', { i, n }) });
      if (dir === cfg.backupPath) { cfg.lastBackup = Date.now(); lastBackupError = null; } else { cfg.lastUsbBackup = Date.now(); }
      saveCfg();
      return res;
    } catch (e) {
      if (dir === cfg.backupPath) lastBackupError = e.message;
      throw e;
    } finally {
      backupRunning = null;
      send('backup:state', { running: false, status: status() });
    }
  })();
  return backupRunning;
}

// Once a day while open, plus on closing if anything changed.
setInterval(() => {
  if (archive && cfg.backupPath && (!cfg.lastBackup || Date.now() - cfg.lastBackup > 24 * 3600 * 1000)) {
    runBackup('daily').catch(() => {});
    if (archive.oneDrive) od.keepOnDevice(archive.dir).catch(() => {}); // new scans: keep them on this device too
  }
}, 10 * 60 * 1000);

async function maybeCheckFiles() {
  if (!archive) return;
  const last = Number(archive.getInfo('lastFileCheck')) || 0;
  if (Date.now() - last < 30 * 86400000) return;
  try { const problems = await archive.checkFiles(); if (problems.length) send('files:problems', problems); } catch { /* ignore */ }
}

// ---------- archive:// serves files from the archive folder ----------
function registerProtocol() {
  protocol.handle('archive', async req => {
    try {
      if (!archive) return new Response('No archive', { status: 404 });
      const u = new URL(req.url);
      const rel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
      const file = archive.abs(rel);
      const res = await net.fetch(pathToFileURL(file).toString());
      const headers = new Headers(res.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Cache-Control', 'no-cache');
      return new Response(res.body, { status: res.status, headers });
    } catch (e) {
      return new Response(String(e.message), { status: 400 });
    }
  });
}

// ---------- IPC ----------
function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
}
const need = () => { if (!archive) throw new Error('No archive is open.'); return archive; };

handle('app:status', () => status());
handle('app:setup', async ({ mode, archivePath, backupPath, force }) => {
  // mode: 'new' | 'open'
  if (mode === 'open' && !Archive.looksLikeArchive(archivePath)) throw new Error('That folder does not contain an archive (no catalogue.sqlite).');
  if (mode === 'new' && fs.existsSync(archivePath) && fs.readdirSync(archivePath).some(n => !n.startsWith('.')) && !Archive.looksLikeArchive(archivePath)) {
    throw new Error('That folder already has other files in it. Please choose an empty folder or a new one.');
  }
  openArchive(archivePath, { force });
  if (backupPath) { cfg.backupPath = path.resolve(backupPath); saveCfg(); }
  return status();
});
// The archive was locked by another computer and the user has chosen to open it anyway.
handle('app:openAnyway', () => {
  if (!lockedArchive) return status();
  openArchive(lockedArchive.path, { force: true });
  return status();
});
handle('app:keepOnDevice', async () => { const a = need(); return a.oneDrive ? od.keepOnDevice(a.dir) : false; });
// The window has saved everything it was holding; closing can continue.
let flushWaiter = null;
handle('app:flushed', () => { if (flushWaiter) { flushWaiter(); flushWaiter = null; } });
handle('app:setBackupPath', p => { cfg.backupPath = p ? path.resolve(p) : null; saveCfg(); return status(); });
handle('app:chooseFolder', async ({ title, defaultPath } = {}) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath, properties: ['openDirectory', 'createDirectory', 'promptToCreate'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('app:chooseFile', async ({ title, filters } = {}) => {
  const r = await dialog.showOpenDialog(win, { title, filters, properties: ['openFile'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('app:showFolder', which => shell.openPath(which === 'backup' ? cfg.backupPath : which === 'inbox' ? ensureInbox() : need().dir));
handle('app:checkUpdates', () => updates.check());
handle('app:installUpdate', () => updates.installNow());
handle('app:openGuide', async () => {
  const f = copyGuide() || guideSource();
  const err = await shell.openPath(f);
  if (err) throw new Error(err);
  return f;
});
handle('app:setScansInbox', p => { cfg.scansInbox = p ? path.resolve(p) : null; saveCfg(); ensureInbox(); return status(); });
// Choose scans, starting in "Letter scans to add". Returns the files' contents and where they were.
handle('files:chooseScans', async () => {
  need();
  const inbox = ensureInbox();
  const r = await dialog.showOpenDialog(win, { title: 'Choose the scans to add', defaultPath: inbox ? inbox + path.sep : undefined, properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Scans and photos', extensions: Object.keys(SCAN_TYPES) }] });
  if (r.canceled) return [];
  return Promise.all(r.filePaths.map(async p => ({ path: p, name: path.basename(p), type: SCAN_TYPES[path.extname(p).slice(1).toLowerCase()] || '', bytes: await fsp.readFile(p) })));
});
// After scans have been added: move the ones that came from "Letter scans to add" into
// "Already added\<date>". Files from anywhere else are left where they are.
handle('files:markAdded', async paths => {
  const inbox = inboxPath();
  if (!inbox) return 0;
  const doneRoot = path.join(inbox, 'Already added');
  const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const doneDir = path.join(doneRoot, day);
  let moved = 0;
  for (const p of paths || []) {
    if (!p || !insideDir(p, inbox) || insideDir(p, doneRoot) || !fs.existsSync(p)) continue;
    await fsp.mkdir(doneDir, { recursive: true });
    const ext = path.extname(p), base = path.basename(p, ext);
    let target = path.join(doneDir, base + ext);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(doneDir, `${base} (${n})${ext}`);
    try { await fsp.rename(p, target); moved++; } catch { /* in use: leave it */ }
  }
  return moved;
});
handle('app:openExternal', url => { if (/^https?:\/\//.test(url)) return shell.openExternal(url); throw new Error('Only web links can be opened.'); });
handle('app:getApiKey', () => getApiKey());
handle('app:setApiKey', k => setApiKey(String(k || '').trim()));

handle('db:getAll', store => need().getAll(store));
handle('db:batch', ops => need().batch(ops));
handle('db:history', (store, id) => need().history(store, id));
handle('db:historyEntry', hid => need().historyEntry(hid));
handle('db:counts', () => need().counts());

handle('files:addPage', args => need().addPage(args));
handle('files:addPhoto', (personId, bytes) => need().addPhoto(personId, bytes));
handle('files:writeThumb', (pageId, bytes) => need().writeThumb(pageId, bytes));
handle('files:tidyLetter', letter => need().tidyLetter(letter));
handle('files:trash', async rels => {
  const a = need();
  for (const rel of rels || []) {
    const f = a.abs(rel);
    if (!fs.existsSync(f)) continue;
    if (TEST) { await fsp.mkdir(path.join(a.dir, '.trash'), { recursive: true }); await fsp.rename(f, path.join(a.dir, '.trash', path.basename(f) + '-' + Date.now())); }
    else await shell.trashItem(f);
  }
  await a.removeEmptyFolders();
});
handle('files:check', async () => need().checkFiles((i, n) => send('files:progress', { i, n })));
handle('files:saveExport', async ({ name, bytes, text }) => {
  const a = need();
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(a.dir, 'exports', name) });
  if (r.canceled) return null;
  await fsp.writeFile(r.filePath, text != null ? text : Buffer.from(bytes));
  return r.filePath;
});
// The booklet as a PDF, made directly from the window (no print dialog).
handle('files:savePdf', async ({ name }) => {
  const a = need();
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(a.dir, 'exports', name), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (r.canceled) return null;
  const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'custom', top: 0.55, bottom: 0.55, left: 0.55, right: 0.55 } });
  await fsp.writeFile(r.filePath, pdf);
  return r.filePath;
});
handle('files:saveExportTo', async ({ name, bytes, text }) => { // tests and quick saves: straight into exports\
  const f = path.join(need().dir, 'exports', name.replace(/[\\/:*?"<>|]/g, '-'));
  await fsp.writeFile(f, text != null ? text : Buffer.from(bytes));
  return f;
});

handle('backup:run', async (dir) => runBackup('manual', dir || cfg.backupPath));
handle('backup:list', async dir => listSnapshots(dir || cfg.backupPath));
handle('backup:restore', async ({ backupDir, snapshot, targetDir }) => {
  const from = backupDir || cfg.backupPath;
  const snapDir = path.join(from, 'snapshots', snapshot);
  if (!fs.existsSync(snapDir)) throw new Error('That backup could not be found.');
  const target = targetDir || archive?.dir;
  if (!target) throw new Error('Choose where to put the archive.');
  // Restoring over the open archive: back it up first, then close it so its files can be moved.
  if (archive && path.resolve(target) === archive.dir) {
    if (cfg.backupPath) await runBackup('before-restore').catch(() => {});
    closeArchive();
  }
  try {
    const res = await restore(snapDir, from, target, { onProgress: (i, n) => send('backup:progress', { i, n }) });
    openArchive(target, { force: true });
    // The restored catalogue remembers the old file check; check the restored scans afresh.
    archive.setInfo('lastFileCheckProblems', '[]');
    const restored = archive;
    restored.checkFiles().then(p => { if (archive === restored) send('files:problems', p); }).catch(() => {});
    if (!cfg.backupPath) { cfg.backupPath = from; saveCfg(); }
    return res;
  } catch (e) {
    if (!archive && fs.existsSync(path.join(target, 'catalogue.sqlite'))) openArchive(target, { force: true });
    throw e;
  }
});
handle('geo:search', (q, opts) => geo.search(q, opts));

// ---------- Window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600, show: false,
    title: 'Wartime Letters Archive',
    backgroundColor: '#f6f1e7',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) { shell.openExternal(url); return { action: 'deny' }; }
    if (url.startsWith('archive://')) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, title: 'Scan' } };
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  // On closing: let the window save anything still being typed, back up if anything changed,
  // release the lock, then close.
  let quitting = false;
  win.on('close', async e => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    await new Promise(res => { flushWaiter = res; send('app:flush'); setTimeout(res, 4000); });
    if (archive && cfg.backupPath && archive.changedSinceBackup) {
      send('backup:state', { running: true, reason: 'closing' });
      try { await runBackup('closing'); } catch { /* the next start will try again */ }
    }
    closeArchive();
    win.destroy();
  });
}

function buildMenu() {
  const template = [
    { label: 'File', submenu: [
      { label: 'Show archive folder', click: () => archive && shell.openPath(archive.dir) },
      { label: 'Show backup folder', click: () => cfg.backupPath && shell.openPath(cfg.backupPath) },
      { label: 'Show “Letter scans to add” folder', click: () => { const p = ensureInbox(); if (p) shell.openPath(p); } },
      { label: 'Open the user guide', click: () => shell.openPath(copyGuide() || guideSource()) },
      { type: 'separator' },
      { role: 'quit', label: 'Exit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' }, ...(process.env.WLA_DEVTOOLS ? [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] : [])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// `Wartime Letters Archive.exe --self-test <folder>`: checks storage, file naming, backup and restore on this
// computer without touching the real archive or settings, writes self-test.json there and exits.
async function selfTest(dir) {
  const out = { started: new Date().toISOString(), version: app.getVersion(), platform: process.platform, steps: [] };
  const step = (name, ok, info = '') => out.steps.push({ name, ok, info: String(info) });
  const tell = async (type, message, detail) => { if (!TEST && !process.env.WLA_QUIET) await dialog.showMessageBox({ type, title: 'Wartime Letters Archive self-test', message, detail }).catch(() => {}); };
  // Only ever clear a folder that is empty or holds nothing but an earlier self-test.
  const leftovers = new Set(['archive', 'backups', 'self-test.json']);
  const existing = await fsp.readdir(dir).catch(() => []);
  if (existing.some(n => !leftovers.has(n))) {
    const msg = `The self-test was not run, because the folder ${dir} already has other files in it. Choose a new, empty folder (for example C:\\WLA-test), or give no folder at all.`;
    process.stderr.write(msg + '\n');
    await tell('warning', 'Self-test not run', msg);
    app.exit(2);
    return;
  }
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    const a = new Archive(path.join(dir, 'archive')).open();
    step('open archive and SQLite catalogue', true);
    const jpg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
    const saved = await a.addPage({ pageId: 'pg_t1', letterRef: 'L001', ext: 'jpg', bytes: jpg, thumb: jpg });
    a.batch([{ store: 'pages', value: { id: 'pg_t1', letterId: 'l_t', side: 'page', ...saved, transcription: 'Dear Edna' } }, { store: 'letters', value: { id: 'l_t', ref: 'L001', pageIds: ['pg_t1'] } }]);
    await a.tidyLetter({ id: 'l_t', ref: 'L001', pageIds: ['pg_t1'] });
    step('save a scan and name it L001-p01.jpg', fs.existsSync(path.join(dir, 'archive', 'originals', 'L001', 'L001-p01.jpg')));
    a.batch([{ store: 'pages', value: { ...a.getAll('pages')[0], transcription: 'Dear Edna, changed' }, note: 'test' }]);
    step('history kept', a.history('pages', 'pg_t1').length >= 1);
    const b = await backup(a, path.join(dir, 'backups'));
    step('backup', !!b.name, b.name);
    a.batch([{ store: 'pages', value: { ...a.getAll('pages')[0], transcription: 'OOPS' } }]);
    a.close();
    const r = await restore(path.join(dir, 'backups', 'snapshots', b.name), path.join(dir, 'backups'), path.join(dir, 'archive'));
    const a2 = new Archive(path.join(dir, 'archive')).open();
    step('restore', a2.getAll('pages')[0].transcription === 'Dear Edna, changed' && r.missing === 0);
    step('file check', (await a2.checkFiles()).length === 0);
    a2.close();
    step('encrypted key storage available', safeStorage.isEncryptionAvailable());
    const g = await geo.search('Aldershot').catch(e => { step('map search', false, e.message); return null; });
    if (g) step('map search', g.length > 0, g[0]?.label);
  } catch (e) { step('unexpected error', false, e.stack); }
  out.ok = out.steps.every(s => s.ok);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'self-test.json'), JSON.stringify(out, null, 1));
  await tell(out.ok ? 'info' : 'error', out.ok ? 'Self-test passed' : 'Self-test found a problem',
    out.steps.map(s => `${s.ok ? '✓' : '✗'} ${s.name}${!s.ok && s.info ? ': ' + s.info.split('\n')[0] : ''}`).join('\n') + `\n\nFull results: ${path.join(dir, 'self-test.json')}`);
  app.exit(out.ok ? 0 : 1);
}

app.whenReady().then(async () => {
  const st = process.argv.indexOf('--self-test');
  if (st > 0) return selfTest(process.argv[st + 1] || path.join(app.getPath('temp'), 'wla-self-test'));
  loadCfg();
  registerProtocol();
  buildMenu();
  if (cfg.archivePath && Archive.looksLikeArchive(cfg.archivePath)) {
    try { openArchive(cfg.archivePath); } catch (e) { if (!lockedArchive) console.error(e); archive = null; }
  }
  createWindow();
  // A backup when a new version first opens the archive, in case anything goes wrong.
  if (archive && cfg.backupPath && cfg.lastVersion !== app.getVersion()) {
    runBackup('new-version').then(() => { cfg.lastVersion = app.getVersion(); saveCfg(); }).catch(() => {});
  } else if (!cfg.lastVersion) { cfg.lastVersion = app.getVersion(); saveCfg(); }
  setTimeout(() => maybeCheckFiles(), 60 * 1000);
  // Updates from GitHub: only in the installed program on Windows (not in tests or the self-test).
  updates.start({ enabled: app.isPackaged && !TEST && process.platform === 'win32', onChange: s => send('app:update', s) });
});

app.on('window-all-closed', () => { closeArchive(); app.quit(); });
