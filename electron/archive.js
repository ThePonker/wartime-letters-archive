// The archive: one folder holding catalogue.sqlite plus the scans as ordinary files.
//
//   <archive>/README.txt
//   <archive>/catalogue.sqlite      letters, pages, people, places, settings, change history
//   <archive>/originals/L001/L001-p01.jpg   scans exactly as added, never altered
//   <archive>/thumbs/<pageId>.jpg   small previews (can be remade)
//   <archive>/exports/              anything the user exports
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const STORES = ['letters', 'pages', 'people', 'places', 'meta', 'events'];
const HISTORY_STORES = new Set(['letters', 'pages', 'people', 'places']);
const HISTORY_GAP_MS = 10 * 60 * 1000; // keep one earlier version per record per 10 minutes of editing

const README = `WARTIME LETTERS ARCHIVE
=======================

This folder is the whole archive. Please do not rename or move files inside it by hand.

catalogue.sqlite   The catalogue: every letter's details, transcriptions, people,
                   places and the history of changes. It is a SQLite database, a
                   standard format that free tools such as "DB Browser for SQLite"
                   can open.
originals\\         The scans, one folder per letter, named by the letter's
                   reference number (for example originals\\L001\\L001-p01.jpg).
                   p01, p02 ... are pages in reading order; env-front and env-back
                   are envelopes; enc01 ... are enclosures such as photographs.
working\\           Viewing copies of scans in formats the program can't show
                   directly (such as TIFF). The originals are untouched.
thumbs\\            Small preview pictures.
people\\            Photographs of people in the archive.
exports\\           Spreadsheets, Word documents and booklets you have exported.
archive-lock.json  Only there while the program has the archive open. It stops
                   a second computer opening the archive at the same time.

Backups are made automatically to the backup folder chosen in the program
(see Export & backup). Each backup also contains catalogue.json, a plain text
copy of the catalogue that any software can read.
`;

function safeName(s) {
  return String(s || 'X').trim().replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'X';
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  const fh = await fsp.open(tmp, 'w');
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  await fsp.rename(tmp, file);
}

class Archive {
  // oneDrive: the folder is synced by OneDrive. The catalogue then saves each change straight into
  // catalogue.sqlite (no separate -wal file), so OneDrive never uploads a half-finished pair of files.
  constructor(dir, { oneDrive = false } = {}) {
    this.dir = path.resolve(dir);
    this.oneDrive = oneDrive;
    this.dbFile = path.join(this.dir, 'catalogue.sqlite');
    this.changedSinceBackup = false;
  }

  static looksLikeArchive(dir) {
    return fs.existsSync(path.join(dir, 'catalogue.sqlite'));
  }

  open() {
    fs.mkdirSync(path.join(this.dir, 'originals'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'thumbs'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'working'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'people'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'exports'), { recursive: true });
    if (!fs.existsSync(path.join(this.dir, 'README.txt'))) fs.writeFileSync(path.join(this.dir, 'README.txt'), README.replace(/\n/g, '\r\n'));
    const db = new DatabaseSync(this.dbFile);
    db.exec(`
      PRAGMA journal_mode = ${this.oneDrive ? 'DELETE' : 'WAL'};
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS records (store TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER, PRIMARY KEY (store, id));
      CREATE TABLE IF NOT EXISTS history (hid INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, id TEXT NOT NULL, data TEXT, at INTEGER NOT NULL, note TEXT);
      CREATE INDEX IF NOT EXISTS history_rec ON history (store, id, at);
      CREATE TABLE IF NOT EXISTS info (key TEXT PRIMARY KEY, value TEXT);
      INSERT OR IGNORE INTO info (key, value) VALUES ('format', 'wartime-letters-archive/2'), ('created', strftime('%Y-%m-%dT%H:%M:%SZ','now'));
      -- Readable views for anyone opening the file in other software
      CREATE VIEW IF NOT EXISTS letters_view AS SELECT id, json_extract(data,'$.ref') AS ref, json_extract(data,'$.title') AS title, json_extract(data,'$.type') AS type,
        json_extract(data,'$.dateText') AS date_written, json_extract(data,'$.date') AS date_sortable, json_extract(data,'$.summary') AS summary,
        json_extract(data,'$.fromAddress') AS sender_address_as_written, json_extract(data,'$.toAddress') AS recipient_address_as_written, json_extract(data,'$.fpo') AS fpo_apo,
        json_extract(data,'$.physicalLocation') AS original_kept_in, json_extract(data,'$.provenance') AS came_from, json_extract(data,'$.notes') AS notes
        FROM records WHERE store='letters';
      CREATE VIEW IF NOT EXISTS pages_view AS SELECT id, json_extract(data,'$.letterId') AS letter_id, json_extract(data,'$.file') AS file, json_extract(data,'$.side') AS side,
        json_extract(data,'$.status') AS status, json_extract(data,'$.transcription') AS transcription, json_extract(data,'$.checkedBy') AS checked_by,
        json_extract(data,'$.sha256') AS sha256 FROM records WHERE store='pages';
      CREATE VIEW IF NOT EXISTS people_view AS SELECT id, json_extract(data,'$.name') AS name, json_extract(data,'$.relationship') AS relationship, json_extract(data,'$.rank') AS rank,
        json_extract(data,'$.serviceNumber') AS service_number, json_extract(data,'$.unit') AS unit, json_extract(data,'$.lifeDates') AS life_dates FROM records WHERE store='people';
      CREATE VIEW IF NOT EXISTS places_view AS SELECT id, json_extract(data,'$.name') AS name, json_extract(data,'$.kind') AS type, json_extract(data,'$.lat') AS lat, json_extract(data,'$.lng') AS lng,
        json_extract(data,'$.accuracy') AS accuracy FROM records WHERE store='places';
    `);
    this.db = db;
    this.q = {
      all: db.prepare('SELECT data FROM records WHERE store = ?'),
      get: db.prepare('SELECT data, updated FROM records WHERE store = ? AND id = ?'),
      put: db.prepare('INSERT INTO records (store, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(store, id) DO UPDATE SET data = excluded.data, updated = excluded.updated'),
      del: db.prepare('DELETE FROM records WHERE store = ? AND id = ?'),
      lastHist: db.prepare('SELECT at FROM history WHERE store = ? AND id = ? ORDER BY at DESC LIMIT 1'),
      addHist: db.prepare('INSERT INTO history (store, id, data, at, note) VALUES (?, ?, ?, ?, ?)'),
      listHist: db.prepare('SELECT hid, data, at, note FROM history WHERE store = ? AND id = ? ORDER BY at DESC LIMIT 200'),
      getHist: db.prepare('SELECT store, id, data FROM history WHERE hid = ?'),
      count: db.prepare('SELECT store, COUNT(*) AS n FROM records GROUP BY store'),
      info: db.prepare('SELECT value FROM info WHERE key = ?'),
      pageBySha: db.prepare("SELECT data FROM records WHERE store = 'pages' AND json_extract(data,'$.sha256') = ? LIMIT 1"),
      setInfo: db.prepare('INSERT INTO info (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    };
    return this;
  }

  close() {
    if (this.db) { try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ } this.db.close(); this.db = null; }
  }

  getInfo(key) { return this.q.info.get(key)?.value ?? null; }
  setInfo(key, value) { this.q.setInfo.run(key, value == null ? null : String(value)); }

  counts() {
    const out = {};
    for (const r of this.q.count.all()) out[r.store] = r.n;
    return out;
  }

  getAll(store) {
    if (!STORES.includes(store)) throw new Error('Unknown store ' + store);
    return this.q.all.all(store).map(r => JSON.parse(r.data));
  }

  // Keep an earlier version before overwriting, at most one per record per 10 minutes, so a whole
  // editing session can be undone without filling the database with every keystroke.
  _remember(store, id, note) {
    if (!HISTORY_STORES.has(store)) return;
    const prev = this.q.get.get(store, id);
    if (!prev) return;
    const last = this.q.lastHist.get(store, id);
    const now = Date.now();
    if (note || !last || now - last.at > HISTORY_GAP_MS) this.q.addHist.run(store, id, prev.data, now, note || null);
  }

  batch(ops) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const op of ops) {
        if (!STORES.includes(op.store)) throw new Error('Unknown store ' + op.store);
        if (op.deleteId !== undefined) {
          this._remember(op.store, op.deleteId, 'deleted');
          this.q.del.run(op.store, op.deleteId);
        } else {
          const v = op.value;
          if (!v || !v.id) throw new Error('Record without id');
          this._remember(op.store, v.id, op.note);
          this.q.put.run(op.store, v.id, JSON.stringify(v), v.updated || Date.now());
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.changedSinceBackup = true;
  }

  history(store, id) {
    return this.q.listHist.all(store, id).map(r => ({ hid: r.hid, at: r.at, note: r.note, data: r.data ? JSON.parse(r.data) : null }));
  }

  historyEntry(hid) {
    const r = this.q.getHist.get(hid);
    return r ? { store: r.store, id: r.id, data: JSON.parse(r.data) } : null;
  }

  // ---------- Files ----------
  abs(rel) {
    const p = path.resolve(this.dir, rel);
    if (!p.startsWith(this.dir + path.sep)) throw new Error('Path outside the archive');
    return p;
  }

  thumbRel(pageId) { return `thumbs/${safeName(pageId)}.jpg`; }

  // Save a newly added scan. It goes in under a temporary name and is renamed by tidyLetter.
  async addPage({ pageId, letterRef, ext, bytes, thumb, working = false }) {
    ext = String(ext || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const rel = working ? `working/${safeName(pageId)}.${ext}` : `originals/${safeName(letterRef)}/new-${safeName(pageId)}.${ext}`;
    const buf = Buffer.from(bytes);
    await writeAtomic(this.abs(rel), buf);
    if (thumb) await writeAtomic(this.abs(this.thumbRel(pageId)), Buffer.from(thumb));
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return { file: rel, sha256, size: buf.length };
  }

  async addPhoto(personId, bytes) {
    const rel = `people/${safeName(personId)}-${Date.now().toString(36)}.jpg`;
    const buf = Buffer.from(bytes);
    await writeAtomic(this.abs(rel), buf);
    return { file: rel, sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
  }

  async writeThumb(pageId, bytes) {
    await writeAtomic(this.abs(this.thumbRel(pageId)), Buffer.from(bytes));
  }

  // The page whose original scan is exactly this file (by its fingerprint), if any.
  pageWithSha(sha) {
    const row = sha && this.q.pageBySha.get(sha);
    return row ? JSON.parse(row.data) : null;
  }

  // Give every scan of a letter its proper name: <REF>/<REF>-p01.jpg, -env-front, -env-back, -enc01.
  // Returns the pages whose file changed (already saved in the catalogue).
  async tidyLetter(letter) {
    const ref = safeName(letter.ref);
    const pages = (letter.pageIds || []).map(id => this.q.get.get('pages', id)).filter(Boolean).map(r => JSON.parse(r.data));
    const counters = { page: 0, envelope: 0, enclosure: 0, picture: 0 };
    const envTotal = pages.filter(p => p.side === 'env-front' || p.side === 'env-back').length;
    const plan = [];
    for (const p of pages) {
      if (!p.file) continue;
      const ext = path.extname(p.file).slice(1).toLowerCase() || 'jpg';
      let suffix;
      if (p.side === 'env-front' || p.side === 'env-back') {
        counters.envelope++;
        suffix = envTotal > 2 ? `${p.side}${String(Math.ceil(counters.envelope / 2)).padStart(2, '0')}` : p.side;
        if (plan.some(x => x.suffix === suffix)) suffix += '-' + counters.envelope;
      } else if (p.side === 'enclosure') suffix = 'enc' + String(++counters.enclosure).padStart(2, '0');
      else if (p.side === 'picture') suffix = 'pic' + String(++counters.picture).padStart(2, '0');
      else suffix = 'p' + String(++counters.page).padStart(2, '0');
      const want = `originals/${ref}/${ref}-${suffix}.${ext}`;
      if (want !== p.file) plan.push({ p, from: p.file, to: want, suffix });
      else plan.push({ p, from: p.file, to: want, suffix, same: true });
    }
    const moves = plan.filter(x => !x.same);
    if (!moves.length) return [];
    // Never overwrite a file that isn't one of this letter's own (e.g. two references that
    // make the same folder name, such as "L 12" and "L-12").
    const own = new Set(plan.map(x => x.from));
    for (const m of moves) {
      if (!own.has(m.to) && fs.existsSync(this.abs(m.to))) throw new Error(`The file name ${m.to} is already used by another letter. Choose a different reference number.`);
    }
    // Two steps, so that swapping p01 and p02 never overwrites a file.
    for (const m of moves) {
      m.tmp = `${m.to}.moving-${safeName(m.p.id)}`;
      await fsp.mkdir(path.dirname(this.abs(m.tmp)), { recursive: true });
      if (fs.existsSync(this.abs(m.from))) await fsp.rename(this.abs(m.from), this.abs(m.tmp));
    }
    for (const m of moves) {
      if (fs.existsSync(this.abs(m.tmp))) await fsp.rename(this.abs(m.tmp), this.abs(m.to));
      m.p.file = m.to;
    }
    this.batch(moves.map(m => ({ store: 'pages', value: m.p })));
    await this.removeEmptyFolders();
    return moves.map(m => m.p);
  }

  async removeEmptyFolders() {
    const root = path.join(this.dir, 'originals');
    for (const name of await fsp.readdir(root).catch(() => [])) {
      const d = path.join(root, name);
      try { if ((await fsp.stat(d)).isDirectory() && !(await fsp.readdir(d)).length) await fsp.rmdir(d); } catch { /* ignore */ }
    }
  }

  // ---------- Health check ----------
  async checkFiles(onProgress = () => {}) {
    const pages = this.getAll('pages');
    const problems = [];
    let i = 0;
    for (const p of pages) {
      onProgress(++i, pages.length);
      if (!p.file) continue;
      const f = this.abs(p.file);
      if (!fs.existsSync(f)) { problems.push({ pageId: p.id, letterId: p.letterId, file: p.file, problem: 'missing' }); continue; }
      if (p.sha256) {
        const h = await sha256File(f);
        if (h !== p.sha256) problems.push({ pageId: p.id, letterId: p.letterId, file: p.file, problem: 'changed' });
      }
    }
    this.setInfo('lastFileCheck', Date.now());
    this.setInfo('lastFileCheckProblems', JSON.stringify(problems));
    return problems;
  }

  // A consistent copy of the database, safe to take while the program is running.
  snapshotTo(file) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }

  exportJson() {
    const out = { app: 'Wartime Letters Archive', format: 'wartime-letters-archive/2', exported: new Date().toISOString() };
    for (const s of STORES) out[s] = this.getAll(s).map(r => {
      if (s === 'meta' && r.id === 'settings') { const { apiKey, ...rest } = r; return rest; }
      return r;
    });
    return out;
  }
}

module.exports = { Archive, STORES, safeName, sha256File, writeAtomic, README };
