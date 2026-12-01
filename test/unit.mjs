// Quick checks of the desktop-side safety code, run with plain Node (no window needed).
import { createRequire } from 'module';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
const require = createRequire(import.meta.url);
const od = require('../electron/onedrive.js');
const { Archive } = require('../electron/archive.js');

let failures = 0;
const check = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };
const T = mkdtempSync(join(tmpdir(), 'wla-unit-'));

// OneDrive detection
const env = { OneDrive: '/home/katy/OneDrive' };
check(od.isInOneDrive('/home/katy/OneDrive/Documents/Wartime Letters Archive', env), 'archive inside OneDrive is recognised');
check(!od.isInOneDrive('/home/katy/Documents/Wartime Letters Archive', env), 'archive outside OneDrive is not');
check(od.isInOneDrive('C:\\Users\\Katy\\OneDrive - Family\\Documents\\Archive', {}), 'OneDrive found by folder name when the setting is missing');
check(!od.isInOneDrive('/home/katy/OneDriveNotes/x', env), 'a folder merely starting with "OneDrive" is not OneDrive');

// Conflict copies
mkdirSync(join(T, 'a'));
writeFileSync(join(T, 'a', 'catalogue.sqlite'), '');
writeFileSync(join(T, 'a', 'catalogue.sqlite-wal'), '');
check(od.findConflicts(join(T, 'a')).length === 0, 'the normal catalogue files are not conflicts');
writeFileSync(join(T, 'a', 'catalogue-KATY-PC.sqlite'), '');
check(JSON.stringify(od.findConflicts(join(T, 'a'))) === '["catalogue-KATY-PC.sqlite"]', 'OneDrive conflict copy of the catalogue is spotted');

// Lock
const dir = join(T, 'lock'); mkdirSync(dir);
check(od.otherComputerLock(dir) === null, 'no lock: archive can be opened');
od.writeLock(dir);
check(od.otherComputerLock(dir) === null, 'own lock from this computer does not block');
const lk = od.readLock(dir);
check(od.otherComputerLock(dir, { self: { computer: 'OTHER-PC' } })?.computer === lk.computer, 'a fresh lock from another computer blocks');
check(od.otherComputerLock(dir, { self: { computer: 'OTHER-PC' }, now: Date.now() + od.LOCK_STALE_MS + 1000 }) === null, 'a stale lock (program closed or crashed) does not block');
od.releaseLock(dir);
check(!existsSync(join(dir, od.LOCK_FILE)), 'lock removed on closing');

// Catalogue in OneDrive: no separate -wal file
const a1 = new Archive(join(T, 'od-archive'), { oneDrive: true }).open();
a1.batch([{ store: 'letters', value: { id: 'l1', ref: 'L001' } }]);
check(!existsSync(join(T, 'od-archive', 'catalogue.sqlite-wal')), 'in OneDrive, changes go straight into catalogue.sqlite (no -wal file)');
a1.close();

// Two references that make the same folder name never overwrite each other's scans
const a = new Archive(join(T, 'names')).open();
const jpg = Buffer.from('first letter scan');
const s1 = await a.addPage({ pageId: 'pg1', letterRef: 'L 12', ext: 'jpg', bytes: jpg });
a.batch([{ store: 'pages', value: { id: 'pg1', side: 'page', ...s1 } }]);
await a.tidyLetter({ id: 'la', ref: 'L 12', pageIds: ['pg1'] });
const s2 = await a.addPage({ pageId: 'pg2', letterRef: 'L-12', ext: 'jpg', bytes: Buffer.from('second letter scan') });
a.batch([{ store: 'pages', value: { id: 'pg2', side: 'page', ...s2 } }]);
let refused = false;
try { await a.tidyLetter({ id: 'lb', ref: 'L-12', pageIds: ['pg2'] }); } catch { refused = true; }
check(refused && readFileSync(join(T, 'names', 'originals', 'L-12', 'L-12-p01.jpg'), 'utf8') === 'first letter scan', 'renaming refuses to overwrite another letter\'s scan');
a.close();

rmSync(T, { recursive: true, force: true });
console.log(failures ? `\n${failures} UNIT CHECK(S) FAILED` : '\nUNIT CHECKS PASSED');
process.exit(failures ? 1 : 0);
