// Automatic backups and restore.
//
// A backup folder looks like this:
//   <backup>/README.txt
//   <backup>/scans/<sha256>.<ext>        every scan, stored once (scans never change)
//   <backup>/thumbs/<pageId>.jpg
//   <backup>/snapshots/2026-11-18_2104/catalogue.sqlite
//                                     /catalogue.json   (plain text copy, readable by anything)
//                                     /letters.csv
//                                     /manifest.json    (which scans this snapshot needs)
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Archive, safeName, writeAtomic, sha256File } = require('./archive');

const BACKUP_README = `WARTIME LETTERS ARCHIVE - BACKUP
================================

Made automatically by the Wartime Letters Archive program.

To get the archive back, open the program and choose
"Restore from a backup" (or, on a new computer, "Open an archive from a backup")
and point it at this folder.

snapshots\\   One folder per backup, named by date and time. Each holds
             catalogue.sqlite (the full catalogue), catalogue.json and
             letters.csv (plain copies any software can read).
scans\\       Every scan, stored once and named by a fingerprint of its
             contents. The snapshot's catalogue.json says which scan
             belongs to which letter page.

Please don't delete or rename things in here by hand.
`;

const pad = n => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function parseStamp(name) {
  const m = name.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})?/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
}

// Scans in the backup are named by their fingerprint, so the copy already there is the good one.
// A scan is only copied in if it really matches its fingerprint: a scan that has been damaged
// on disk must never replace the good copy, or the backups could no longer bring it back.
async function copyIfMissing(from, to, size, sha) {
  try {
    const st = await fsp.stat(to);
    if (size == null || st.size === size) return false;
  } catch { /* not there yet */ }
  if (sha && (await sha256File(from)) !== sha) return false;
  await fsp.mkdir(path.dirname(to), { recursive: true });
  const tmp = to + '.part';
  await fsp.copyFile(from, tmp);
  await fsp.rename(tmp, to);
  return true;
}

function csvCell(v) { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

function lettersCsv(data) {
  const people = new Map(data.people.map(p => [p.id, p.name]));
  const places = new Map(data.places.map(p => [p.id, p.name]));
  const pages = new Map(data.pages.map(p => [p.id, p]));
  const rows = [['Reference', 'Title', 'Type', 'Date written', 'From', 'To', 'Written from', 'Sent to', 'Sender address as written', 'Recipient address as written', 'Summary', 'Where the original is kept', 'Transcription']];
  for (const l of [...data.letters].sort((a, b) => String(a.ref).localeCompare(String(b.ref), undefined, { numeric: true }))) {
    rows.push([l.ref, l.title, l.type, l.dateText || l.date, people.get(l.fromId), (l.toIds || []).map(id => people.get(id)).join('; '),
      places.get(l.placeId), places.get(l.toPlaceId), l.fromAddress, l.toAddress, l.summary, l.physicalLocation,
      (l.pageIds || []).map(id => pages.get(id)?.transcription || '').filter(Boolean).join('\n\n')]);
  }
  return '﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

async function listSnapshots(backupDir) {
  const dir = path.join(backupDir, 'snapshots');
  const names = (await fsp.readdir(dir).catch(() => [])).filter(n => parseStamp(n) && fs.existsSync(path.join(dir, n, 'catalogue.sqlite')));
  const out = [];
  for (const n of names.sort().reverse()) {
    let summary = {};
    try { summary = JSON.parse(await fsp.readFile(path.join(dir, n, 'manifest.json'), 'utf8')).summary || {}; } catch { /* old or damaged */ }
    out.push({ name: n, date: parseStamp(n).getTime(), ...summary });
  }
  return out;
}

// Keep: everything from the last 14 days; the newest of each week for 13 weeks; the newest of each year for ever.
function choosePrune(snaps, now = Date.now()) {
  const keep = new Set();
  const weeks = new Set(), years = new Set();
  for (const s of [...snaps].sort((a, b) => b.date - a.date)) {
    const age = now - s.date;
    if (age < 14 * 86400000) { keep.add(s.name); continue; }
    const wk = Math.floor(s.date / (7 * 86400000));
    if (age < 91 * 86400000 && !weeks.has(wk)) { weeks.add(wk); keep.add(s.name); continue; }
    const yr = new Date(s.date).getFullYear();
    if (!years.has(yr)) { years.add(yr); keep.add(s.name); }
  }
  return snaps.filter(s => !keep.has(s.name)).map(s => s.name);
}

async function backup(archive, backupDir, { onProgress = () => {}, label = '' } = {}) {
  if (!backupDir) throw new Error('No backup folder has been chosen.');
  if (path.resolve(backupDir).startsWith(archive.dir + path.sep) || path.resolve(backupDir) === archive.dir) throw new Error('The backup folder cannot be inside the archive folder.');
  await fsp.mkdir(path.join(backupDir, 'snapshots'), { recursive: true });
  await fsp.writeFile(path.join(backupDir, 'README.txt'), BACKUP_README.replace(/\n/g, '\r\n'));
  const data = archive.exportJson();
  const scans = [];
  let i = 0;
  for (const p of data.pages) {
    onProgress(++i, data.pages.length);
    if (!p.file || !p.sha256) continue;
    for (const [f, sha, size] of [[p.file, p.sha256, p.size], [p.viewFile, p.viewSha256, p.viewSize]]) {
      if (!f || !sha) continue;
      const src = archive.abs(f);
      if (!fs.existsSync(src)) continue;
      const name = sha + (path.extname(f) || '.jpg').toLowerCase();
      await copyIfMissing(src, path.join(backupDir, 'scans', name), size, sha);
      scans.push(name);
    }
    const th = archive.abs(archive.thumbRel(p.id));
    if (fs.existsSync(th)) await copyIfMissing(th, path.join(backupDir, 'thumbs', safeName(p.id) + '.jpg'));
  }
  for (const person of data.people) {
    if (!person.photoFile || !person.photoSha256) continue;
    const src = archive.abs(person.photoFile);
    if (!fs.existsSync(src)) continue;
    const n = person.photoSha256 + '.jpg';
    await copyIfMissing(src, path.join(backupDir, 'scans', n), person.photoSize, person.photoSha256);
    scans.push(n);
  }
  const name = stamp() + (label ? '_' + safeName(label) : '');
  const snapTmp = path.join(backupDir, 'snapshots', name + '.part');
  await fsp.rm(snapTmp, { recursive: true, force: true });
  await fsp.mkdir(snapTmp, { recursive: true });
  archive.snapshotTo(path.join(snapTmp, 'catalogue.sqlite'));
  await writeAtomic(path.join(snapTmp, 'catalogue.json'), JSON.stringify(data, null, 1));
  await writeAtomic(path.join(snapTmp, 'letters.csv'), lettersCsv(data));
  const summary = { letters: data.letters.length, pages: data.pages.length, people: data.people.length, places: data.places.length };
  await writeAtomic(path.join(snapTmp, 'manifest.json'), JSON.stringify({ made: new Date().toISOString(), summary, scans }, null, 1));
  await fsp.rename(snapTmp, path.join(backupDir, 'snapshots', name));

  // Tidy old snapshots, then any scans no remaining snapshot needs.
  const snaps = await listSnapshots(backupDir);
  for (const old of choosePrune(snaps)) await fsp.rm(path.join(backupDir, 'snapshots', old), { recursive: true, force: true });
  const needed = new Set();
  for (const s of await listSnapshots(backupDir)) {
    try { for (const n of JSON.parse(await fsp.readFile(path.join(backupDir, 'snapshots', s.name, 'manifest.json'), 'utf8')).scans || []) needed.add(n); } catch { return { name, summary }; /* be safe: skip cleaning */ }
  }
  for (const f of await fsp.readdir(path.join(backupDir, 'scans')).catch(() => [])) {
    if (!needed.has(f) && !f.endsWith('.part')) await fsp.rm(path.join(backupDir, 'scans', f), { force: true });
  }
  archive.changedSinceBackup = false;
  return { name, summary };
}

// Rebuild an archive folder from a snapshot. Works into a temporary folder first, so a failure part
// way through never leaves the archive empty. The previous contents are kept in a dated folder.
async function restore(snapshotDir, backupDir, targetDir, { onProgress = () => {} } = {}) {
  const json = JSON.parse(await fsp.readFile(path.join(snapshotDir, 'catalogue.json'), 'utf8'));
  const work = path.join(targetDir, '.restoring');
  await fsp.rm(work, { recursive: true, force: true });
  await fsp.mkdir(path.join(work, 'originals'), { recursive: true });
  await fsp.mkdir(path.join(work, 'thumbs'), { recursive: true });
  await fsp.mkdir(path.join(work, 'working'), { recursive: true });
  await fsp.copyFile(path.join(snapshotDir, 'catalogue.sqlite'), path.join(work, 'catalogue.sqlite'));
  let i = 0, missing = 0;
  for (const p of json.pages || []) {
    onProgress(++i, json.pages.length);
    if (!p.file || !p.sha256) continue;
    for (const [f, sha] of [[p.file, p.sha256], [p.viewFile, p.viewSha256]]) {
      if (!f || !sha) continue;
      const src = path.join(backupDir, 'scans', sha + path.extname(f).toLowerCase());
      if (!fs.existsSync(src)) { missing++; continue; }
      const dest = path.join(work, f);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(src, dest);
    }
    const th = path.join(backupDir, 'thumbs', safeName(p.id) + '.jpg');
    if (fs.existsSync(th)) await fsp.copyFile(th, path.join(work, 'thumbs', safeName(p.id) + '.jpg'));
  }
  await fsp.mkdir(path.join(work, 'people'), { recursive: true });
  for (const person of json.people || []) {
    if (!person.photoFile || !person.photoSha256) continue;
    const src = path.join(backupDir, 'scans', person.photoSha256 + '.jpg');
    if (fs.existsSync(src)) await fsp.copyFile(src, path.join(work, person.photoFile)); else missing++;
  }
  // Check the restored catalogue opens.
  const test = new DatabaseSync(path.join(work, 'catalogue.sqlite'));
  test.prepare('SELECT COUNT(*) AS n FROM records').get();
  test.close();
  // Swap in.
  await fsp.mkdir(targetDir, { recursive: true });
  const keep = path.join(targetDir, `.before-restore-${stamp()}`);
  const moveOut = ['catalogue.sqlite', 'catalogue.sqlite-wal', 'catalogue.sqlite-shm', 'originals', 'working', 'thumbs', 'people'];
  if (moveOut.some(n => fs.existsSync(path.join(targetDir, n)))) {
    await fsp.mkdir(keep, { recursive: true });
    for (const n of moveOut) if (fs.existsSync(path.join(targetDir, n))) await fsp.rename(path.join(targetDir, n), path.join(keep, n));
  }
  for (const n of ['catalogue.sqlite', 'originals', 'working', 'thumbs', 'people']) await fsp.rename(path.join(work, n), path.join(targetDir, n));
  await fsp.rm(work, { recursive: true, force: true });
  return { letters: (json.letters || []).length, pages: (json.pages || []).length, missing, keptOldIn: fs.existsSync(keep) ? keep : null };
}

module.exports = { backup, restore, listSnapshots, choosePrune, stamp, BACKUP_README, Archive };
