// End-to-end test of the desktop program, driving the real Electron app.
import { createRequire } from 'module';
import { resolve, join } from 'path';
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync, utimesSync } from 'fs';
const require = createRequire(import.meta.url);
const { _electron: electron, chromium } = require('playwright');
const UTIF = require('utif');
const { spawnSync } = require('child_process');

const ROOT = resolve('.');
const TMP = resolve('test/tmp'); rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true });
const SHOTS = resolve('test/shots'); mkdirSync(SHOTS, { recursive: true });
const FIX = join(TMP, 'fixtures'); mkdirSync(FIX);
let failures = 0;
const check = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };
const errors = [];

// ---- Make some scans with a browser ----
{
  const b = await chromium.launch();
  const pg = await b.newPage({ viewport: { width: 800, height: 1100 } });
  const scan = async (file, text, type = 'jpeg') => {
    await pg.setContent(`<body style="margin:0;background:#f3ead8;font:32px/1.6 'Comic Sans MS',cursive;padding:60px">${text.replace(/\n/g, '<br>')}</body>`);
    await pg.screenshot({ path: join(FIX, file), type });
  };
  await scan('Letter1-1.jpg', 'Aldershot<br>12th May 1943<br><br>My dearest Edna,<br>Arrived safe at camp. The NAAFI is grand.');
  await scan('Letter1-2.jpg', 'page two<br>All my love, Bert<br>No. 23');
  await scan('Letter2-1.png', 'Field Service Post Card', 'png');
  await scan('Letter3-1.jpg', 'Another letter');
  await b.close();
  // A TIFF scan (the format archives recommend), made by drawing stripes into an RGBA picture
  const w = 600, h = 800, rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; const ink = (y % 40 < 6) && x > 60 && x < 540; rgba[i] = ink ? 40 : 243; rgba[i + 1] = ink ? 30 : 234; rgba[i + 2] = ink ? 20 : 216; rgba[i + 3] = 255; }
  writeFileSync(join(FIX, 'Letter2-3.tif'), Buffer.from(UTIF.encodeImage(rgba, w, h)));
}

// Canned map search results
const GEO = join(TMP, 'geo.json');
const res = (label, lat, lng, town, country = 'United Kingdom', accuracy = 'town') => ({ label, lat, lng, address: { town, county: '', country }, accuracy, source: 'test' });
writeFileSync(GEO, JSON.stringify({
  aldershot: [res('Aldershot, Hampshire, England, United Kingdom', 51.248, -0.763, 'Aldershot')],
  bolton: [res('Bolton, Greater Manchester, England, United Kingdom', 53.578, -2.429, 'Bolton')],
  farnborough: [res('Farnborough, Hampshire, United Kingdom', 51.29, -0.75, 'Farnborough'), res('Farnborough, Kent, United Kingdom', 51.37, 0.07, 'Farnborough')],
  // A British street named after a WW1 battle must not be taken as the town of Arras
  arras: [{ ...res('Arras Road, Cardiff, Wales, United Kingdom', 51.5, -3.2, 'Cardiff'), accuracy: 'street' }],
  etaples: [res('Etaples, Pas-de-Calais, France', 50.51, 1.64, 'Etaples', 'France')],
  // Two towns of the same name: never guessed between
  fulham: [res('Fulham, London, England, United Kingdom', 51.473, -0.2, 'Fulham'), res('Fulham, Adelaide, South Australia, Australia', -34.93, 138.52, 'Fulham', 'Australia')],
  // British places with "France" in the name, which used to push the country out of the list
  france: [{ ...res('France Lane, Ashford, Kent, United Kingdom', 51.1, 0.9, 'Ashford'), accuracy: 'street' }],
  okehampton: [res('Okehampton, Devon, England, United Kingdom', 50.738, -4.003, 'Okehampton')],
  '12 high street, okehampton, devon': [{ ...res('12 High Street, Okehampton, Devon, United Kingdom', 50.739, -4.004, 'Okehampton'), accuracy: 'exact' }],
  'b coy, 2nd bn royal norfolk regt': [res('Norfolk, England, United Kingdom', 52.6, 1.0, 'Norfolk')],
}));
const aiBodies = [];
const TEST_TRASH = () => { const d = join(INBOX, 'Removed after adding'); return existsSync(d) ? readdirSync(d).length : 0; };

const ARCH = join(TMP, 'Documents', 'Wartime Letters', 'Archive');
const BACK = join(TMP, 'OneDrive', 'Wartime Letters', 'Backups'); // Documents isn't in OneDrive here, so backups go to OneDrive
const USB = join(TMP, 'USB');
mkdirSync(join(TMP, 'OneDrive'), { recursive: true });

async function launch(docs = join(TMP, 'Documents')) {
  const app = await electron.launch({ executablePath: require('electron'),
    args: [ROOT, '--no-sandbox'],
    env: { ...process.env, WLA_DOCUMENTS: docs, WLA_TEST_DIR: join(TMP, 'userdata'), WLA_GEO_MOCK: GEO, OneDrive: join(TMP, 'OneDrive'), WLA_NO_SANDBOX: '1' },
  });
  const page = await app.firstWindow();
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/arcgisonline|Failed to load resource|ERR_/.test(m.text())) errors.push('console: ' + m.text()); });
  await app.context().route('https://api.anthropic.com/**', async route => {
    const body = JSON.parse(route.request().postData() || '{}');
    aiBodies.push(JSON.stringify(body));
    const isImage = JSON.stringify(body.messages).includes('"type":"image"');
    const schema = body.output_config?.format?.schema;
    let text = 'ready';
    if (isImage) text = 'Aldershot\n12th May 1943\n\nMy dearest Edna,\nArrived safe at camp. The NAAFI is grand.\n\nAll my love, Bert\nNo. 23';
    else if (schema?.properties?.found) text = JSON.stringify({ found: true, name: 'Stalag Luft III, Sagan', lat: 51.6, lng: 15.31, confidence: 'high', explanation: 'A Luftwaffe-run POW camp near Sagan (now Żagań, Poland).' });
    else if (schema) text = JSON.stringify({ date_written: '12 May 1943', place_written_from: 'Aldershot', sender: 'Albert Hughes', recipients: ['Edna Hughes'], summary: 'Bert writes to Edna on arriving at camp.', people_mentioned: ['Mum'], places_mentioned: ['Farnborough'], themes: ['training'],
      date_earliest: '', date_latest: '', date_evidence: '', sender_address: '14472331 Spr A. Hughes, 3 Coy RE, Aldershot', recipient_address: 'Mrs E. Hughes, 14 Mill Lane, Bolton', place_sent_to: 'Bolton', letter_number: '23', replies_to: '', censorship: '', fpo_number: 'FPO 302' });
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }) });
  });
  return { app, page };
}
const mockDialog = (app, paths) => app.evaluate(({ dialog }, paths) => {
  let i = 0;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths[Math.min(i++, paths.length - 1)]] });
  dialog.showSaveDialog = async (_w, o) => ({ canceled: false, filePath: o.defaultPath });
}, paths);

// ================= First run =================
let { app, page } = await launch();
await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
await page.waitForSelector('text=Welcome to the Wartime Letters Archive');
check((await page.textContent('#su-arch')).replace(/\\/g, '/').endsWith('Documents/Wartime Letters/Archive'), 'setup suggests Documents\\Wartime Letters\\Archive');
check((await page.textContent('#su-bk')).includes('OneDrive'), 'setup suggests a OneDrive backup folder');
await page.screenshot({ path: SHOTS + '/01-setup.png' });
await page.click('#su-new');
await page.waitForSelector('text=This is where your letters will live');
check(existsSync(join(ARCH, 'catalogue.sqlite')) && existsSync(join(ARCH, 'README.txt')), 'archive folder created with catalogue and README');
// Documents isn't in OneDrive here, so "Letter scans to add" goes in OneDrive, where a phone can reach it
const INBOX = join(TMP, 'OneDrive', 'Wartime Letters', 'Letter scans to add');
check(existsSync(join(INBOX, 'Read me.txt')), '“Letter scans to add” made in OneDrive when the archive is not, so photos can be uploaded from a phone');
check(readFileSync(join(INBOX, 'Read me.txt'), 'utf8').includes('open Wartime Letters > Letter scans to add'), 'its Read me says where to find it in the OneDrive app');
check(!existsSync(join(TMP, 'Documents', 'Wartime Letters', 'Letter scans to add')), 'no second, unreachable “Letter scans to add” next to the archive');
const GUIDE = join(TMP, 'Documents', 'Wartime Letters', 'Wartime Letters Archive - User Guide.pdf');
check(existsSync(GUIDE) && readFileSync(GUIDE).subarray(0, 4).toString() === '%PDF', 'user guide copied into the Wartime Letters folder');
await app.evaluate(({ shell }) => { globalThis.__opened = []; shell.openPath = async p => { globalThis.__opened.push(p); return ''; }; });
await page.evaluate(() => { location.hash = '#/help'; });
await page.click('#open-guide');
await page.waitForTimeout(300);
check((await app.evaluate(() => globalThis.__opened))[0]?.endsWith('User Guide.pdf'), 'Help › Open the user guide opens the PDF');
// Update arrived: the bar appears, and the Settings page explains it
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:update', { status: 'ready', version: '9.9.9' }));
await page.waitForSelector('#update-bar', { timeout: 5000 }).catch(() => {});
check((await page.textContent('#update-bar').catch(() => '')).includes('Version 9.9.9 is ready'), 'a downloaded update shows the “ready” bar with Restart and update');
await page.evaluate(() => { location.hash = '#/settings'; });
await page.waitForSelector('#s-upd');
check((await page.textContent('#s-upd')).includes('9.9.9'), 'Settings › Updates shows the update');
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:update', { status: 'current', checked: Date.now() }));
await page.waitForTimeout(200);
check(await page.locator('#update-bar').count() === 0 && (await page.textContent('#s-upd')).includes('newest version'), 'no bar when the program is up to date');
await page.evaluate(() => { location.hash = '#/letters'; });
await page.waitForSelector('#add-letters');

// ================= Adding letters, one at a time =================
await page.click('#add-letters');
await page.setInputFiles('#file', [join(FIX, 'Letter1-1.jpg'), join(FIX, 'Letter1-2.jpg')]);
await page.waitForSelector('.ad-row >> nth=1');
check(JSON.stringify(await page.locator('.ad-name').allTextContents()) === '["Side 1","Side 2"]', 'scans are listed as Side 1, Side 2');
check((await page.textContent('#go')).includes('L001') && (await page.textContent('#plan')).includes('2 sides'), 'the window says which letter it makes, and what it holds');
await page.click('#go');
await page.waitForSelector('.modal [data-next]');
check((await page.textContent('.modal')).includes('L001 added'), 'after adding: “L001 added”, with Add the next letter');
await page.click('[data-next]');
await page.setInputFiles('#file', [join(FIX, 'Letter2-1.png')]);
await page.waitForSelector('.ad-row');
await page.selectOption('#ad-kind', 'Field Service Post Card (WW1)');
await page.click('#go');
await page.waitForSelector('.modal [data-list]');
await page.click('[data-list]');
await page.waitForSelector('.card >> nth=1');
check(await page.locator('.card').count() === 2, 'two letters added, one at a time');
const l1 = readdirSync(join(ARCH, 'originals', 'L001')).sort();
check(JSON.stringify(l1) === JSON.stringify(['L001-p01.jpg', 'L001-p02.jpg']), 'scans named L001-p01.jpg, L001-p02.jpg: ' + l1.join(', '));
check(existsSync(join(ARCH, 'originals', 'L002', 'L002-p01.png')), 'PNG kept as PNG for L002');
check((await page.evaluate(() => window.desktop['db:getAll']('letters'))).find(l => l.ref === 'L002')?.type === 'Field Service Post Card (WW1)', '“What is it?” sets the letter type');
await page.waitForFunction(() => [...document.querySelectorAll('.card img')].every(i => i.complete && i.naturalWidth > 0));
check(true, 'thumbnails load from the archive folder');
await page.screenshot({ path: SHOTS + '/02-list.png' });
// The same scan again is pointed out
await page.click('#add-letters');
await page.setInputFiles('#file', [join(FIX, 'Letter1-2.jpg')]);
await page.waitForSelector('.ad-row.dup', { timeout: 5000 }).catch(() => {});
check((await page.textContent('.ad-dup').catch(() => '')).includes('L001'), 'a scan already in the archive is pointed out (L001, Side 2)');
await page.click('.modal [data-close]');

// Scans waiting in "Letter scans to add": the program notices them, adds them to a letter, then takes them out of the folder
await page.click('.card >> nth=1');
await page.waitForSelector('#add-pages');
for (const [k, f] of ['Letter3-1.jpg', 'Letter2-3.tif'].entries()) { writeFileSync(join(INBOX, f), readFileSync(join(FIX, f))); const t = new Date(Date.now() - 60000 + k * 5000); utimesSync(join(INBOX, f), t, t); } // scanned in this order
await page.waitForSelector('#inbox-chip button', { timeout: 15000 }).catch(() => {});
check((await page.textContent('#inbox-chip').catch(() => '')).includes('2 new scans'), 'new scans in “Letter scans to add” are noticed (2 new scans)');
await page.click('#add-pages');
writeFileSync(join(INBOX, 'Arriving.jpg'), readFileSync(join(FIX, 'Letter3-1.jpg')).subarray(0, 5000)); // still downloading from OneDrive
await page.click('#from-inbox');
await page.waitForSelector('.ad-row >> nth=1');
await page.waitForTimeout(300);
check(await page.locator('.ad-row').count() === 2 && await page.locator('#ad-arriving').count() === 1, 'a photo still arriving from OneDrive is left out, with a button to add it once it has arrived');
rmSync(join(INBOX, 'Arriving.jpg'));
await page.click('#go');
await page.waitForFunction(() => document.querySelectorAll('.strip-item').length === 3, null, { timeout: 15000 }).catch(() => {});
check(await page.locator('.strip-item').count() === 3, 'scans added to an open letter appear straight away');
const l2files = readdirSync(join(ARCH, 'originals', 'L002'));
await page.waitForTimeout(600);
check(!existsSync(join(INBOX, 'Letter3-1.jpg')) && !existsSync(join(INBOX, 'Letter2-3.tif')) && !existsSync(join(INBOX, 'Already added')), 'added scans are taken out of “Letter scans to add” once their archive copies are checked');
check(TEST_TRASH() === 2, 'they go to the Recycle Bin (here: “Removed after adding”), never just deleted');
check(l2files.includes('L002-p03.tif') && readdirSync(join(ARCH, 'working')).some(f => f.endsWith('.jpg')), 'TIFF scan kept as TIFF, with a viewing copy, in the order the scans were made: ' + l2files.join(', '));
await page.waitForFunction(() => !document.querySelector('#inbox-chip button'), null, { timeout: 8000 }).catch(() => {});
check(await page.locator('#inbox-chip button').count() === 0, 'the new-scans button goes once they are added');
await page.click('.strip-item >> nth=2');
await page.waitForFunction(() => document.querySelector('.stage img')?.naturalWidth === 600, null, { timeout: 10000 }).catch(() => {});
check(await page.evaluate(() => document.querySelector('.stage img')?.naturalWidth) === 600, 'TIFF scan shows in the viewer');
await page.click('a.btn.link[href="#/letters"]');
await page.waitForSelector('.card');

// ================= Transcribe, AI, marks, reading view =================
await page.click('.card >> nth=0');
await page.waitForSelector('#tr-text');
await page.waitForFunction(() => document.querySelector('.stage img')?.naturalWidth > 0);
check(true, 'scan shows in the viewer');
const letterUrl = page.url();
const go = async hash => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(250); };
await go('#/settings');
await page.fill('#s-key', 'sk-ant-test'); await page.press('#s-key', 'Tab');
await page.click('#s-test');
await page.waitForSelector('text=The key works');
check(true, 'API key saves and tests');
check(!readFileSync(join(TMP, 'userdata', 'key.bin')).toString('utf8').includes('PLAIN') , 'key stored in the user settings folder, not the archive');
await go(letterUrl.replace(/^.*#/, '#'));
await page.waitForSelector('#tr-text');
await page.click('#ai-read');
await page.waitForFunction(() => document.querySelector('#tr-text')?.value.includes('NAAFI'));
check(true, 'AI reading fills the page');
await page.fill('#tr-text', 'Aldershot\nMy dearest Edna,\nThe NAAFI is grand and the Sgt is fair. [private]SECRET-FAMILY-ROW[/private]');
await page.locator('#tr-text').evaluate(t => t.setSelectionRange(t.value.indexOf('grand'), t.value.indexOf('grand') + 5));
await page.click('[data-wrap="[crossed out: |]"]');
await page.waitForTimeout(700);
check((await page.inputValue('#tr-text')).includes('[crossed out: grand]'), 'crossed-out mark wraps the selection');
await page.click('#tr-reading');
await page.waitForSelector('#tr-readview abbr');
check(await page.locator('#tr-readview abbr[title*="Navy, Army"]').count() === 1, 'reading view explains NAAFI from the glossary');
check(await page.locator('#tr-readview del').count() === 1, 'reading view strikes through crossed-out text');
await page.screenshot({ path: SHOTS + '/03-reading.png' });
await page.click('#tr-reading');
await page.click('#tr-checked');
await page.waitForSelector('#pv');
await page.fill('#pv', 'KP'); await page.press('#pv', 'Enter');
await page.waitForTimeout(500);
const pg1 = (await page.evaluate(() => window.desktop['db:getAll']('pages'))).find(p => (p.transcription || '').includes('NAAFI is'));
check(pg1?.status === 'checked' && pg1.checkedBy === 'KP' && pg1.checkedAt > 0, 'marking a page as checked records the initials and date');

// Envelope side renames the file
await page.click('.strip-item >> nth=1');
await page.selectOption('#pg-side', 'env-front');
await page.waitForTimeout(500);
check(existsSync(join(ARCH, 'originals', 'L001', 'L001-env-front.jpg')), 'marking a scan as envelope renames it L001-env-front.jpg');

// ================= Details, place lookup, suggestions =================
await page.click('[data-tab=details]');
await page.waitForSelector('#d-ref');
await page.click('#ai-suggest');
await page.waitForSelector('#apply');
check(await page.locator('[data-v=fromAddress]').count() === 1 && await page.locator('[data-v=toPlace]').count() === 1, 'AI suggests sender address and sent-to place');
check(!(await page.isChecked('[data-k=from]')) && await page.locator('.sugg .badge.new').count() >= 3, 'names not yet in the archive start unticked and marked new');
check(aiBodies.every(b => !b.includes('SECRET-FAMILY-ROW')), 'private passages are never sent to the AI');
await page.screenshot({ path: SHOTS + '/11-suggestions.png' });
await page.check('[data-k=from]'); await page.check('[data-k=place]'); await page.check('[data-k=toPlace]');
for (const c of await page.locator('[data-n=to]').all()) await c.check();
await page.click('#apply');
await page.waitForTimeout(500);
check((await page.inputValue('#d-fromaddr')).includes('14472331'), 'sender address as written filled');
check((await page.inputValue('#d-lnum')) === '23', 'letter number filled');
check((await page.inputValue('#d-fpo')) === 'FPO 302', 'Field Post Office number filled from the suggestions');
await page.fill('#d-prov', 'Gran’s tin of letters');
await page.fill('#d-notes', 'NOTE-ASK-AUNT-MAY');
await page.waitForTimeout(600);
await page.screenshot({ path: SHOTS + '/04-details.png', fullPage: true });
// Place lookup as you type: replace "Aldershot" (created unmapped by suggestions) via the place box
const fromBox = page.locator('#d-place input');
await fromBox.fill('Aldershot');
await page.waitForSelector('#d-place [data-geo="0"]');
await page.locator('#d-place [data-geo="0"]').dispatchEvent('mousedown');
await page.waitForSelector('#d-place .ok');
check(true, 'picking a map match puts the place on the map in one click');
const toBox = page.locator('#d-toplace input');
await toBox.fill('Bolton');
await page.waitForSelector('#d-toplace [data-geo="0"]');
await page.locator('#d-toplace [data-geo="0"]').dispatchEvent('mousedown');
await page.waitForSelector('#d-toplace .ok');
check(true, 'sent-to place mapped too');
// Typing a place and moving on, as people do
const placesNow = () => page.evaluate(() => window.desktop['db:getAll']('places'));
const toAddrBefore = await page.inputValue('#d-toaddr');
await toBox.fill('Fulhan'); await toBox.press('Tab');
await page.waitForSelector('#d-toplace .pf-choose');
check(true, 'a place typed with no map match says “Not on the map: choose where”');
await toBox.fill('Fulham'); await toBox.press('Tab');
await page.waitForSelector('#d-toplace .pf-choose');
await page.waitForTimeout(1200);
let pls = await placesNow();
check(!pls.some(p => p.name === 'Fulhan'), 'a misspelt place, once corrected, is removed from the list (Fulhan)');
check(pls.find(p => p.name === 'Fulham')?.lat == null, 'with two towns of that name (London and Adelaide) it asks, rather than guessing');
await page.locator('#d-toplace').scrollIntoViewIfNeeded(); await page.screenshot({ path: SHOTS + '/04b-choose-where.png' });
await page.click('#d-toplace .pf-choose');
await page.waitForSelector('#d-toplace [data-geo="0"]');
await page.locator('#d-toplace [data-geo="0"]').dispatchEvent('mousedown');
await page.waitForSelector('#d-toplace .ok');
check((await placesNow()).find(p => p.name === 'Fulham')?.lat > 51, '“choose where” lets her pick Fulham, London');
await toBox.fill('France'); await toBox.press('Tab');
for (let i = 0; i < 40 && !(await placesNow()).some(p => p.name === 'France' && p.lat != null); i++) await page.waitForTimeout(250);
pls = await placesNow();
check(pls.find(p => p.name === 'France')?.accuracy === 'country' && Math.abs(pls.find(p => p.name === 'France').lat - 46.6) < 1, '“France” goes on the map as the country, not a British lane');
check(pls.some(p => p.name === 'Fulham'), 'a place with a map position chosen by hand is kept when swapped out');
// The town offered from an ordinary address
await toBox.fill(''); await toBox.press('Tab');
await page.waitForFunction(() => !document.querySelector('#d-toplace .ok'), null, { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(800);
await page.fill('#d-toaddr', '12 High Street\nOkehampton, Devon');
await page.locator('#d-toaddr').dispatchEvent('change');
await page.waitForSelector('#d-town-to .town-offer', { timeout: 8000 });
check((await page.textContent('#d-town-to')).includes('Okehampton'), 'an ordinary address offers its town for “Sent to”');
await page.screenshot({ path: SHOTS + '/04c-town-offer.png' });
await page.click('#d-town-to [data-use]');
await page.waitForFunction(() => document.querySelector('#d-toplace input')?.value === 'Okehampton' && document.querySelector('#d-toplace .ok'), null, { timeout: 10000 }).catch(() => {});
check((await page.inputValue('#d-toplace input')) === 'Okehampton', 'one click fills “Sent to” with the town, on the map');
pls = await placesNow();
check(!pls.some(p => p.name === 'France'), 'a country placed only from the built-in list is removed once no letter uses it');
await page.fill('#d-toaddr', toAddrBefore); await page.locator('#d-toaddr').dispatchEvent('change');
await page.locator('#d-toplace input').fill('Bolton'); await page.locator('#d-toplace input').press('Tab');
await page.waitForFunction(() => document.querySelector('#d-toplace input')?.value === 'Bolton' && document.querySelector('#d-toplace .ok'), null, { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(800);
// Type-specific fields
await page.selectOption('#d-type', 'Field Service Post Card (WW1)');
await page.waitForSelector('[data-fspc="0"]');
await page.check('[data-fspc="0"]');
check(await page.locator('[data-fspc]').count() === 12, 'Field Service Post Card shows its printed lines as tick boxes');
await page.selectOption('#d-type', 'Letter');
await page.fill('#d-cnum', '1234');
await page.fill('#d-physical', 'Box 1, Folder 3');
await page.waitForTimeout(600);
// Rename reference renames files
await page.fill('#d-ref', 'A1');
await page.press('#d-ref', 'Tab');
await page.waitForTimeout(800);
check(existsSync(join(ARCH, 'originals', 'A1', 'A1-p01.jpg')) && !existsSync(join(ARCH, 'originals', 'L001')), 'changing the reference renames folder and files');
await page.fill('#d-ref', 'L001'); await page.press('#d-ref', 'Tab'); await page.waitForTimeout(800);
await page.fill('#d-ref', 'L002!'); await page.press('#d-ref', 'Tab'); await page.waitForTimeout(500);
check((await page.inputValue('#d-ref')) === 'L001' && existsSync(join(ARCH, 'originals', 'L002', 'L002-p01.png')), 'a reference that would share another letter\'s folder is refused');

// History
await page.click('#d-hist');
await page.waitForSelector('.modal h2');
check(await page.locator('.hist details').count() >= 1, 'letter history lists earlier versions');
await page.keyboard.press('Escape');

// ================= Second letter as a reply, numbering gaps =================
await go('#/letters');
await page.click('.card >> nth=1');
await page.click('[data-tab=details]');
await page.locator('#d-from .pk-input').fill('Albert Hughes');
await page.waitForSelector('#d-from .pk-item.hi');
await page.locator('#d-from .pk-input').press('Enter');
await page.locator('#d-to .pk-input').fill('Edna Hughes'); await page.locator('#d-to .pk-input').press('Enter');
await page.waitForTimeout(300);
check((await page.textContent('#d-from .chip')).includes('Albert Hughes') && (await page.textContent('#d-to')).includes('Edna Hughes'), 'writer and recipient chosen from the list as you type');
await page.fill('#d-lnum', '26');
await page.fill('#d-date', '20 June 1943');
await page.waitForTimeout(300);
await page.click('#d-replies');
await page.waitForSelector('.modal #rp-all [data-id]');
const opts = await page.locator('.modal #rp-all [data-id]').allTextContents();
check(opts.some(o => o.includes('L001')), 'reply picker offers other letters');
await page.fill('#rp-q', 'L001');
await page.click('.modal #rp-all [data-id] >> nth=0');
await page.waitForTimeout(700);
check((await page.textContent('#d-replies')).includes('L001'), 'the chosen reply shows on the button');

// Person page: gaps, research links, addresses
await go('#/people');
await page.click('text=Albert Hughes');
await page.waitForSelector('#p-name');
check((await page.textContent('main')).includes('Missing from the collection: 24–25'), 'numbered letters show the gap 24–25');
check(await page.locator('[data-rl]').count() >= 5, 'research links listed');
await page.click('#addr-add');
await page.locator('.addr-row input[data-f=address]').fill('Royal Engineers depot, Aldershot');
await page.locator('.addr-row input[data-f=from]').fill('1943');
await page.fill('#todo-add input', 'Order service record'); await page.click('#todo-add button');
await page.waitForTimeout(600);
check(await page.locator('.todo li').count() === 1, 'research to-do added');
await page.screenshot({ path: SHOTS + '/05-person.png', fullPage: true });
await page.click('a[href^="#/conversation"]');
await page.waitForSelector('.convo-item');
check(await page.locator('.convo-item').count() === 2 && (await page.textContent('.convo')).includes('answers L001'), 'conversation view shows both letters and the reply link');
await page.screenshot({ path: SHOTS + '/06-conversation.png' });
await go('#/people');
await page.click('#add-person');
await page.fill('#pv', 'Bertie'); await page.click('.modal .btn.primary');
await page.waitForSelector('#todo-add');
await page.fill('#todo-add input', 'Ask Aunt May about Bertie'); await page.click('#todo-add button');
await page.waitForTimeout(600);
await page.locator('details.danger-zone summary').click();
await page.selectOption('#merge-into', { label: 'Albert Hughes' });
await page.click('#merge'); await page.click('.modal [data-yes]');
await page.waitForSelector('#p-name');
await page.waitForTimeout(400);
check((await page.inputValue('#p-name')) === 'Albert Hughes' && await page.locator('.todo li').count() === 2 && await page.locator('.addr-row').count() === 1, 'merging people keeps the to-do list and addresses');
const albertId = page.url().split('#/person/')[1];

// ================= People: never the same person twice, never two people mixed up =================
const peopleNow = async () => (await page.evaluate(() => window.desktop['db:getAll']('people'))).length;
let nPeople = await peopleNow();
await go('#/people');
await page.click('#add-person');
await page.fill('#pv', 'Albert Hughes'); await page.click('.modal .btn.primary');
await page.waitForSelector('#p-name');
check(page.url().endsWith(albertId) && await peopleNow() === nPeople, 'adding a name already listed opens that person instead of adding them twice');
// "Did you mean": a nickname of someone listed
await go('#/letters'); await page.click('.card >> nth=0'); await page.click('[data-tab=details]');
await page.locator('#d-people .pk-input').fill('Bert Hughes');
await page.waitForSelector('#d-people .pk-menu:not([hidden])');
check((await page.textContent('#d-people .pk-menu')).includes('Did you mean') && (await page.textContent('#d-people .pk-menu')).includes('Albert Hughes') && await page.locator('#d-people .pk-item.hi').count() === 0, '“Bert Hughes” offers “Did you mean Albert Hughes?”, and Enter doesn’t guess');
// A family word is never added as a person
await page.locator('#d-people .pk-input').fill('Mother');
await page.waitForTimeout(200);
check((await page.textContent('#d-people .pk-menu')).includes('means different people') && await page.locator('#d-people .pk-add').count() === 0, '“Mother” asks who is meant and can’t be added as a person');
// Someone else with the same name, added on purpose
await page.locator('#d-people .pk-input').fill('Albert Hughes');
await page.waitForSelector('#d-people .pk-add');
check((await page.textContent('#d-people .pk-add')).includes('someone else with this name'), 'a second person with the same name can be added, on purpose');
await page.locator('#d-people .pk-add').dispatchEvent('mousedown');
await page.waitForTimeout(500);
check(await peopleNow() === nPeople + 1, 'the namesake is a separate person');
// A misspelt person added and then taken out again is removed from the list
await page.locator('#d-people .pk-input').fill('Wilfrd Smyth');
await page.waitForSelector('#d-people .pk-add');
await page.locator('#d-people .pk-add').dispatchEvent('mousedown');
await page.waitForTimeout(800);
const hasWilfrd = async () => (await page.evaluate(() => window.desktop['db:getAll']('people'))).some(p => p.name === 'Wilfrd Smyth');
const wasAdded = await hasWilfrd();
await page.locator('#d-people .chip:has-text("Wilfrd Smyth") button').click();
for (let i = 0; i < 20 && await hasWilfrd(); i++) await page.waitForTimeout(250);
check(wasAdded && !(await hasWilfrd()) && await peopleNow() === nPeople + 1, 'a mistyped person, once taken out of the letter, is removed from the list');
await page.locator('#d-to .pk-input').fill('Albert Hughes');
await page.waitForTimeout(200);
check((await page.textContent('#d-to .pk-menu')).includes('2 people are called') && await page.locator('#d-to .pk-item.hi').count() === 0, 'with two people of that name, the list asks which, showing their details');
await page.locator('#d-to .pk-input').fill('');
await page.click('[data-tab=details]'); // closes the menu
await go('#/people');
await page.waitForSelector('.dups');
check((await page.textContent('.dups')).includes('same name'), 'People lists the possible duplicate pair');
await page.click('[data-diff="0"]');
await page.waitForTimeout(400);
check(await page.locator('.dups').count() === 0, '“Different people” stops the pair being shown again');
// The info buttons
await page.click('.page-head + p .info-btn');
await page.waitForSelector('.info-pop');
check((await page.textContent('.info-pop')).includes('listed once'), 'the little i explains what a section is for');
await page.click('.info-pop button');
// People in no letters can be tidied away
await page.click('#add-person');
await page.fill('#pv', 'Zebedee Typo'); await page.click('.modal .btn.primary');
await page.waitForSelector('#p-name');
await go('#/people');
check((await page.textContent('.unused')).includes('Zebedee Typo'), 'someone in no letters is listed under “In no letters”');
await page.click('#tidy-people'); await page.click('.modal [data-yes]');
await page.waitForTimeout(500);
check(!(await page.evaluate(() => window.desktop['db:getAll']('people'))).some(p => p.name === 'Zebedee Typo'), 'the tidy-up removes people with nothing but a name');
// A living person's own details stay out of exports
await page.click('#ptable a:text-is("Edna Hughes")');
await page.waitForSelector('#p-living');
await page.fill('#p-lifeDates', '1919–'); await page.check('#p-living');
await page.click('#addr-add');
await page.locator('.addr-row input[data-f=address]').fill('LIVING-ADDRESS 3 Hollin Lane');
await page.waitForTimeout(700);

// Previous / next follow the filtered list; AI drafts for many letters show the cost first
await go('#/letters');
await page.selectOption('#f-status', 'none');
await page.waitForTimeout(300);
const shown = await page.locator('.card').count();
await page.click('.card >> nth=0');
await page.waitForSelector('.letter-head');
check(shown < 2 || (await page.textContent('.head-actions')).includes(`1 of ${shown} in your list`), 'previous/next follow the filtered Letters list');
await go('#/letters');
await page.selectOption('#f-status', '');
await page.click('#batch-ai');
await page.waitForSelector('.modal h2');
const batchText = await page.textContent('.modal');
check(/AI drafts for \d+ scan/.test(batchText) && /Cost: roughly \d+p to \d+p/.test(batchText), 'AI drafts for many letters shows how many scans and the rough cost before starting');
await page.click('#ba-go');
await page.waitForSelector('#ba-stop');
await page.click('.modal [data-close]'); // Hide
const chipSeen = await page.waitForSelector('#ai-chip button', { timeout: 3000 }).then(() => true).catch(() => false);
if (chipSeen) await page.evaluate(() => { document.querySelector('#ai-chip button')?.click(); document.querySelector('#ba-stop')?.click(); });
await page.waitForFunction(() => !document.querySelector('#ai-chip button'), null, { timeout: 120000 });
check(chipSeen, 'hidden AI drafting shows a chip at the top that brings back the Stop button');
check((await page.textContent('#toasts')).includes('AI draft'), 'AI drafting reports how many drafts are ready when it finishes or is stopped');
await page.locator('.modal-backdrop').evaluateAll(els => els.forEach(e => e.remove()));
const toastBox = await page.locator('#toasts').boundingBox();
check(toastBox && toastBox.x > 600, 'messages appear at the bottom right, away from the scan');

// A scan added to the wrong letter: move it to a new letter, then back; the emptied letter is offered for deletion
{
  const before = (await page.evaluate(() => window.desktop['db:getAll']('letters'))).length;
  const src = (await page.evaluate(() => window.desktop['db:getAll']('letters'))).find(l => l.pageIds.length >= 2);
  await go('#/letter/' + src.id);
  await page.click('[data-tab=transcribe]');
  await page.click('.strip-item >> nth=-1'); await page.waitForTimeout(300);
  await page.click('.pg-more summary'); await page.click('#pg-moveto'); await page.click('.modal [data-new]');
  await page.waitForFunction(n => window.desktop['db:getAll']('letters').then(ls => ls.length === n), before + 1);
  const made = (await page.evaluate(() => window.desktop['db:getAll']('letters'))).find(l => l.pageIds.length === 1 && l.id !== src.id && !l.fromId);
  check(!!made, 'Move to another letter › Make it a new letter takes the scan into a new letter');
  await go('#/letter/' + made.id); await page.click('[data-tab=transcribe]');
  await page.click('.pg-more summary'); await page.click('#pg-moveto'); await page.fill('#mv-q', src.ref); await page.click(`.modal [data-to="${src.id}"]`);
  await page.waitForSelector('.confirm-msg');
  check((await page.textContent('.confirm-msg')).includes('has no scans left'), 'moving the last scan out of a letter asks whether to delete the empty letter');
  await page.click('[data-yes]'); await page.waitForTimeout(800);
  const after = await page.evaluate(() => window.desktop['db:getAll']('letters'));
  check(after.length === before && after.find(l => l.id === src.id).pageIds.length === src.pageIds.length, 'the scan is back in its letter and the empty letter is gone');
}

// ================= Folders on the Letters page =================
{
  const lettersNow = () => page.evaluate(() => window.desktop['db:getAll']('letters'));
  const ls0 = await lettersNow();
  const albert = ls0.find(l => l.fromId)?.fromId;
  const his = ls0.filter(l => l.fromId === albert);
  await go('#/letters');
  await page.click('#f-clear'); await page.waitForTimeout(300);
  check(await page.locator('.card-wrap .tick input').count() === ls0.length && await page.locator('#tickbar:not([hidden])').count() === 0, 'every letter has a tick box, and no bar until something is ticked');
  await page.selectOption('#f-person', albert); await page.waitForTimeout(300);
  await page.check('#tick-all');
  await page.waitForSelector('#tickbar:not([hidden])');
  check((await page.textContent('#tickbar')).includes(`${(await page.locator('.card').count())} letter`), '“Tick all shown” ticks every letter in the list, and the bar says how many');
  await page.click('#tb-folder');
  await page.waitForSelector('#nf-name');
  const hisName = await page.evaluate(id => window.desktop['db:getAll']('people').then(ps => ps.find(p => p.id === id).name), albert);
  const ticked1 = await page.locator('.card-wrap .tick input:checked').count();
  check(ticked1 === (await page.locator('.card').count()), 'tick all ticked every card shown');
  const allHis = (await page.evaluate(() => [...document.querySelectorAll('.card-wrap .tick input:checked')].length));
  const sugg = await page.inputValue('#nf-name');
  await page.click('#nf-go');
  await page.waitForSelector('.folder-tile');
  let ls = await lettersNow();
  const inFolder = ls.filter(l => l.folderId);
  check(inFolder.length === allHis && inFolder.every(l => l.folderId === inFolder[0].folderId), 'Put in a folder… makes the folder and puts the ticked letters in it');
  await page.screenshot({ path: SHOTS + '/16-folders.png' });
  // The new-folder name is suggested from the writer only when every ticked letter is his
  const mentionsOnly = ls.filter(l => l.fromId !== albert && ((l.toIds || []).includes(albert) || (l.peopleIds || []).includes(albert))).length;
  check(mentionsOnly ? sugg === '' : sugg === hisName, 'the new folder’s name is suggested from the serviceman when all the ticked letters are his');
  const fid = inFolder[0].folderId;
  // The front page: folders, and the letters not in one
  await page.click('#f-clear'); await page.waitForTimeout(300);
  const loose = ls.filter(l => !l.folderId).length;
  check(await page.locator('.card').count() === loose && await page.locator('.folder-tile').count() === 3, 'the Letters page shows the folder tiles and only the letters not in a folder');
  // Open the folder: only its letters; previous/next stay inside it
  await page.click(`.folder-tile[data-folder="${fid}"]`); await page.waitForTimeout(300);
  check(await page.locator('.card').count() === inFolder.length && (await page.textContent('.folder-head')).includes('📁'), 'opening a folder shows only its letters');
  if (inFolder.length > 1 && inFolder.length < ls0.length) {
    await page.click('.card >> nth=0'); await page.waitForSelector('.letter-head');
    check((await page.textContent('.head-actions')).includes(`1 of ${inFolder.length} in your list`), 'previous/next step through the folder’s letters only');
    await go('#/letters'); await page.waitForTimeout(300);
  }
  // Taking a letter out, then the nudge to put it back
  await page.locator('.card-wrap .tick input').first().check();
  await page.click('#tb-out'); await page.waitForTimeout(600);
  ls = await lettersNow();
  check(ls.filter(l => l.folderId === fid).length === inFolder.length - 1, '“Take out of its folder” takes it out (the letter is kept)');
  const isHis = ls.filter(l => l.folderId === fid).every(l => l.fromId === albert) && ls.filter(l => l.folderId === fid).length > 0;
  if (isHis) {
    await page.waitForSelector('.folder-nudge', { timeout: 3000 }).catch(() => {});
    check((await page.textContent('.folder-nudge').catch(() => '')).includes('1 more letter from'), 'a folder of one man’s letters offers his letter that isn’t in it');
    await page.click('#fd-addmissing'); await page.waitForTimeout(600);
    check((await lettersNow()).filter(l => l.folderId === fid).length === inFolder.length, '“Add it” puts it in the folder');
  }
  // One folder only: putting a letter in another folder moves it
  await page.locator('.card-wrap .tick input').first().check();
  await page.click('#tb-folder'); await page.waitForSelector('#nf-name');
  await page.fill('#nf-name', 'Second folder');
  check((await page.textContent('#nf-move')).includes('will move'), 'the window says a letter already in a folder will move');
  await page.click('#nf-go'); await page.waitForTimeout(700);
  ls = await lettersNow();
  check(ls.filter(l => l.folderId === fid).length === inFolder.length - 1 && ls.filter(l => l.folderId && l.folderId !== fid).length === 1, 'a letter is in one folder at most: it moved to the new one');
  // Deleting a folder keeps its letters
  const sid = ls.find(l => l.folderId && l.folderId !== fid).folderId;
  await page.click(`.folder-tile[data-folder="${sid}"]`); await page.waitForTimeout(300);
  await page.click('#fd-delete'); await page.click('[data-yes]'); await page.waitForTimeout(700);
  ls = await lettersNow();
  check(ls.length === ls0.length && !ls.some(l => l.folderId === sid) && await page.locator('.folder-tile').count() === 3, 'deleting a folder keeps its letters (back to “Not in any folder”)');
  // A letter's own Details page can change its folder
  await page.click(`.folder-tile[data-folder="_none"]`); await page.waitForTimeout(300);
  await page.click('.card >> nth=0'); await page.click('[data-tab=details]');
  await page.waitForSelector('#d-folder');
  await page.selectOption('#d-folder', fid); await page.waitForTimeout(600);
  check((await lettersNow()).filter(l => l.folderId === fid).length === inFolder.length, 'a letter’s Details can put it in a folder');
  // Tidy up so the rest of the checks see every letter
  await go('#/letters'); await page.click(`.folder-tile[data-folder="${fid}"]`); await page.waitForTimeout(300);
  await page.click('#fd-delete'); await page.click('[data-yes]'); await page.waitForTimeout(700);
  check(!(await lettersNow()).some(l => l.folderId), 'with every folder deleted, all letters are back on the Letters page');
  await page.click('#f-clear'); await page.waitForTimeout(300);
}

// ================= Places and map =================
await go('#/places');
await page.waitForSelector('main[data-journeys]', { state: 'attached' });
check(Number(await page.getAttribute('main', 'data-journeys')) >= 1, 'map draws the journey line from Aldershot to Bolton');
await page.screenshot({ path: SHOTS + '/07-map.png' });
await page.click('#add-place');
await page.fill('#pv', 'Stalag Luft III'); await page.click('.modal .btn.primary');
await page.waitForSelector('#geo-ai');
await page.click('#geo-ai');
await page.waitForSelector('text=Approximate', { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(800);
check((await page.textContent('main')).includes('AI suggestion'), 'AI places a wartime camp as approximate');
for (const name of ['c/o GPO London', 'Arras', 'Etaples']) {
  await go('#/places');
  await page.click('#add-place');
  await page.fill('#pv', name); await page.click('.modal .btn.primary');
  await page.waitForSelector('#pl-name');
}
check((await page.textContent('main')).includes('Etaples') && (await page.evaluate(() => window.desktop['db:getAll']('places'))).find(p => p.name === 'c/o GPO London')?.kind === 'postal', 'a "c/o GPO" address is recognised as postal');
await go('#/places');
await page.waitForSelector('#find-all');
check((await page.textContent('#find-all')).includes('(2 not'), 'postal addresses are left out of Find all places');
await page.click('#find-all');
await page.waitForSelector('text=placed automatically', { timeout: 30000 });
const places = await page.evaluate(() => window.desktop['db:getAll']('places'));
check(places.find(p => p.name === 'Arras')?.lat == null, 'a street match (Arras Road, Cardiff) is not placed automatically');
check(places.find(p => p.name === 'Etaples')?.lat != null && await page.locator('.fa-item').count() >= 2, 'a clear town match is placed, and every result is listed to check');
await page.screenshot({ path: SHOTS + '/12-findall.png' });
await page.keyboard.press('Escape');

// ================= Timeline =================
await go('#/timeline');
await page.waitForSelector('.tl-hist');
check((await page.textContent('main')).includes('Battle of Britain') || (await page.textContent('main')).includes('El Alamein'), 'timeline shows major events');
await page.click('#tl-add');
await page.fill('#ev-t', 'Bert home on leave'); await page.fill('#ev-d', 'July 1943'); await page.click('.modal .btn.primary');
await page.waitForSelector('.tl-family');
check(true, 'family event added to the timeline');
await page.screenshot({ path: SHOTS + '/08-timeline.png' });

// ================= Exports =================
await go('#/export');
await page.waitForSelector('#docx-all');
await mockDialog(app, []);
await page.click('#csv-letters');
await page.waitForTimeout(800);
await page.click('#docx-all');
await page.waitForTimeout(2500);
const exp = readdirSync(join(ARCH, 'exports'));
check(exp.some(f => f.endsWith('.csv')) && exp.some(f => f.endsWith('.docx')), 'CSV and Word exports saved: ' + exp.join(', '));
const csv = readFileSync(join(ARCH, 'exports', exp.find(f => f.endsWith('.csv'))), 'utf8');
check(csv.includes('Gran’s tin of letters') && !csv.includes('NOTE-ASK-AUNT-MAY') && !csv.includes('SECRET-FAMILY-ROW'), 'spreadsheet has “where it came from”, but no notes or private passages');
await page.click('#csv-people');
await page.waitForTimeout(800);
const pcsvName = readdirSync(join(ARCH, 'exports')).find(f => f.startsWith('people-'));
const pcsv = pcsvName ? readFileSync(join(ARCH, 'exports', pcsvName), 'utf8') : '';
check(pcsv.includes('Edna Hughes') && pcsv.includes('living') && !pcsv.includes('LIVING-ADDRESS') && !pcsv.includes('1919'), 'a living person’s dates and addresses are left out of the people spreadsheet');
await page.click('#booklet');
await page.waitForSelector('#do-pdf:not([disabled])', { timeout: 30000 });
check((await page.textContent('main')).includes('left out') && await page.locator('.b-letter >> nth=0').locator('.b-page.noscan').count() >= 1, 'booklet leaves out the scan of a page with a private passage');
check(!(await page.textContent('.booklet')).includes('SECRET-FAMILY-ROW') && !(await page.textContent('.booklet')).includes('NOTE-ASK-AUNT-MAY'), 'booklet text has no private passage or notes');
await page.screenshot({ path: SHOTS + '/13-booklet.png' });
await page.click('#do-pdf');
for (let i = 0; i < 60 && !readdirSync(join(ARCH, 'exports')).some(f => f.endsWith('.pdf')); i++) await page.waitForTimeout(500);
await page.waitForTimeout(500);
const pdfName = readdirSync(join(ARCH, 'exports')).find(f => f.endsWith('.pdf'));
check(!!pdfName && readFileSync(join(ARCH, 'exports', pdfName)).subarray(0, 4).toString() === '%PDF', 'booklet saved directly as a PDF: ' + pdfName);
await go('#/export');
await page.waitForSelector('#bk-now');

// ================= Backups =================
await page.click('#bk-now');
await page.waitForSelector('text=Backup finished', { timeout: 30000 });
const snaps1 = readdirSync(join(BACK, 'snapshots'));
check(snaps1.length === 1 && existsSync(join(BACK, 'snapshots', snaps1[0], 'catalogue.json')), 'backup snapshot with catalogue.json made in the OneDrive folder');
check(readdirSync(join(BACK, 'scans')).length >= 3, 'scans copied to the backup');
// make a change, then restore
await go('#/letters');
await page.click('.card >> nth=0');
await page.click('[data-tab=transcribe]').catch(() => {});
await page.click('.strip-item >> nth=0');
await page.fill('#tr-text', 'OOPS everything deleted');
await page.waitForTimeout(800);
await go('#/export');
await page.waitForSelector('[data-snap]');
await page.click('[data-snap]');
await page.click('.modal [data-yes]');
await page.waitForSelector('text=Restored', { timeout: 30000 });
await page.click('.card >> nth=0');
await page.waitForSelector('#tr-text');
await page.click('[data-tab=transcribe]').catch(() => {});
await page.click('.strip-item >> nth=0');
check(!(await page.inputValue('#tr-text')).includes('OOPS'), 'restore brings back the earlier transcription');
check(readdirSync(ARCH).some(n => n.startsWith('.before-restore')), 'state before restore kept in the archive folder');

// USB backup
await mockDialog(app, [USB]);
await go('#/export');
mkdirSync(USB, { recursive: true });
await page.click('#bk-usb');
await page.waitForSelector('text=USB backup finished', { timeout: 30000 });
check(existsSync(join(USB, 'Wartime Letters Backups', 'snapshots')), 'USB backup made');

// Health check: damage a file
const someScan = join(ARCH, 'originals', 'L002', 'L002-p01.png');
writeFileSync(someScan, Buffer.concat([readFileSync(someScan), Buffer.from('x')]));
await page.click('#chk-now');
await page.waitForSelector('text=need attention');
check((await page.textContent('main')).includes('L002-p01.png'), 'file check spots a changed scan');
await page.screenshot({ path: SHOTS + '/09-backup.png', fullPage: true });

// Close straight after typing: the last words are saved, then a backup is made
await go('#/letters');
await page.click('.card >> nth=1');
await page.waitForSelector('#tr-text');
await page.click('.strip-item >> nth=0');
await page.fill('#tr-text', 'LAST WORDS BEFORE CLOSING');
check(existsSync(join(ARCH, 'archive-lock.json')), 'lock file present while the archive is open');
await app.close();
check(readdirSync(join(BACK, 'snapshots')).length >= 2, 'closing the program makes a backup');
check(!existsSync(join(ARCH, 'archive-lock.json')), 'lock file removed on closing');

// Another computer has it open (fresh lock), and OneDrive has made a conflict copy
writeFileSync(join(ARCH, 'archive-lock.json'), JSON.stringify({ computer: 'KATYS-OLD-LAPTOP', user: 'katy', heartbeat: Date.now() }));
writeFileSync(join(ARCH, 'catalogue-KATYS-OLD-LAPTOP.sqlite'), '');
({ app, page } = await launch());
await page.waitForSelector('text=This archive is open on another computer');
check((await page.textContent('main')).includes('KATYS-OLD-LAPTOP'), 'archive locked by another computer is not opened, and says which computer');
await page.screenshot({ path: SHOTS + '/14-locked.png' });
await page.click('#lk-anyway'); await page.click('.modal [data-yes]');
await page.waitForSelector('.card', { timeout: 15000 });
check((await page.textContent('main')).includes('duplicate copy of the catalogue'), 'OneDrive conflict copy is warned about');
const pagesNow = await page.evaluate(() => window.desktop['db:getAll']('pages'));
check(pagesNow.some(p => (p.transcription || '').includes('LAST WORDS BEFORE CLOSING')), 'typing right before closing was saved');
await app.close();
rmSync(join(ARCH, 'catalogue-KATYS-OLD-LAPTOP.sqlite'));

// ================= Restore onto a new computer =================
// (Her Documents folder is inside OneDrive on this computer.)
const ARCH2 = join(TMP, 'OneDrive', 'Documents2', 'Wartime Letters', 'Archive');
rmSync(join(TMP, 'userdata'), { recursive: true, force: true });
({ app, page } = await launch(join(TMP, 'OneDrive', 'Documents2')));
await page.waitForSelector('#su-restore');
check((await page.textContent('#su-bk')).replace(/\\/g, '/').endsWith('Documents2/Wartime Letters/Backups'), 'Documents in OneDrive: everything suggested inside one Wartime Letters folder');
await mockDialog(app, [BACK]);
await page.click('#su-restore');
await page.click('.modal [data-yes]');
await page.waitForSelector('.card', { timeout: 30000 });
check(await page.locator('.card').count() === 2 && existsSync(join(ARCH2, 'originals', 'L001', 'L001-p01.jpg')), 'new computer: archive restored from the backup folder');
const restoredPng = readFileSync(join(ARCH2, 'originals', 'L002', 'L002-p01.png'));
check(restoredPng.subarray(-1).toString() !== 'x', 'a scan damaged on disk did not replace its good copy in the backups');
await page.waitForSelector('text=Your archive is in OneDrive', { timeout: 5000 }).catch(() => {});
check(await page.locator('#od-ok').count() === 1, 'archive in OneDrive: the precautions are explained once');
await page.screenshot({ path: SHOTS + '/15-onedrive.png' });
await page.click('#od-ok');
await page.click('.card >> nth=0');
await page.waitForSelector('#tr-text');
await page.fill('#tr-text', 'changed in OneDrive'); await page.waitForTimeout(800);
check(!existsSync(join(ARCH2, 'catalogue.sqlite-wal')), 'archive in OneDrive: changes saved straight into catalogue.sqlite');
await app.close();
({ app, page } = await launch(join(TMP, 'OneDrive', 'Documents2')));
await page.waitForSelector('.card');
await page.waitForTimeout(500);
check(await page.locator('#od-ok').count() === 0, 'the OneDrive note is not shown again');
await app.close();

// ================= Self-test refuses a folder with other files in it =================
const ST = join(TMP, 'selftest-busy'); mkdirSync(ST, { recursive: true });
writeFileSync(join(ST, 'precious.txt'), 'do not delete');
const stEnv = { ...process.env, WLA_QUIET: '1', WLA_GEO_MOCK: GEO, WLA_DOCUMENTS: join(TMP, 'Documents-st') };
const r1 = spawnSync(require('electron'), [ROOT, '--no-sandbox', '--self-test', ST], { env: stEnv, timeout: 60000 });
check(r1.status === 2 && existsSync(join(ST, 'precious.txt')), 'self-test refuses a folder that has other files in it');
const ST2 = join(TMP, 'selftest-empty');
spawnSync(require('electron'), [ROOT, '--no-sandbox', '--self-test', ST2], { env: stEnv, timeout: 60000 });
const stOut = existsSync(join(ST2, 'self-test.json')) ? JSON.parse(readFileSync(join(ST2, 'self-test.json'), 'utf8')) : { steps: [] };
check(stOut.steps.filter(s => !/encrypted key/.test(s.name)).every(s => s.ok) && stOut.steps.length >= 6, 'self-test runs in an empty folder (storage, naming, history, backup, restore, file check)');

console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'No page errors.');
if (errors.length) failures++;
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
