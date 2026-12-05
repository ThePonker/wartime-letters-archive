// End-to-end test of the desktop program, driving the real Electron app.
import { createRequire } from 'module';
import { resolve, join } from 'path';
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync, utimesSync } from 'fs';
const require = createRequire(import.meta.url);
const { _electron: electron, chromium } = require('playwright');
const UTIF = require('utif');
const { spawnSync } = require('child_process');

const ROOT = resolve('.');
const TMP = resolve('test/jtmp'); rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true });
const SHOTS = resolve('test/jshots'); mkdirSync(SHOTS, { recursive: true });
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


// ---- Phone-sized photos, as Katy's phone would make (3000 x 4000) ----
{
  const b = await chromium.launch();
  const pg = await b.newPage({ viewport: { width: 1000, height: 1333 }, deviceScaleFactor: 3 });
  const photo = async (file, html) => { await pg.setContent(`<body style="margin:0;background:#2b2b2b;display:flex;align-items:center;justify-content:center;height:1333px"><div style="width:820px;min-height:1100px;background:#efe4c9;padding:60px;box-sizing:border-box;font:34px/1.7 'Comic Sans MS',cursive;color:#2a2a52;transform:rotate(-1deg)">${html}</div></body>`); await pg.screenshot({ path: join(FIX, file), type: 'jpeg', quality: 88 }); };
  await photo('IMG_20261202_101501.jpg', '3 Hollin Lane<br>25th Dec 1943<br><br>My dear Bert,<br>A happy Christmas, love. Tommy hung his stocking up and was up at five.');
  await photo('IMG_20261202_101522.jpg', 'Your Mum and Dad came for dinner and we drank your health.<br><br>Your loving wife<br>Edna');
  await photo('IMG_20261202_101540.jpg', '<div style="margin-top:300px;font-size:44px">Spr. A. Hughes<br>R.E.<br>C.M.F.</div>');
  await photo('IMG_20261202_101551.jpg', '<div style="margin-top:500px">From Mrs E. Hughes, 3 Hollin Lane, Leeds</div>');
  await b.close();
}
const notes = [];
const note = s => { notes.push(s); console.log('NOTE ' + s); };
const shot = async (name) => page.screenshot({ path: `${SHOTS}/${name}.png` });
const t0 = () => Date.now();

let { app, page } = await launch();
await page.setViewportSize({ width: 1366, height: 768 }).catch(() => {});
await page.waitForSelector('text=Welcome to the Wartime Letters Archive');
await shot('j01-setup');
await page.click('#su-new');
await page.waitForSelector('text=This is where your letters will live');
await shot('j02-welcome');
await page.evaluate(() => { location.hash = '#/letters'; });
await page.waitForTimeout(800);
await shot('j03-empty-letters');
// Katy uploads 4 photos from her phone into Letter scans to add
const INBOX = join(TMP, 'OneDrive', 'Wartime Letters', 'Letter scans to add');
for (const [k, f] of ['IMG_20261202_101501.jpg','IMG_20261202_101522.jpg','IMG_20261202_101540.jpg','IMG_20261202_101551.jpg'].entries()) { writeFileSync(join(INBOX, f), readFileSync(join(FIX, f))); const t = new Date(Date.now() - 60000 + k * 5000); utimesSync(join(INBOX, f), t, t); }
let s = t0();
await page.waitForSelector('#inbox-chip button', { timeout: 20000 });
note(`new photos noticed after ${Date.now() - s} ms`);
await page.waitForTimeout(500);
await shot('j04-noticed');
await page.click('#inbox-chip button');
s = t0();
await page.waitForSelector('.ad-row >> nth=3', { timeout: 30000 });
note(`4 phone photos listed in ${Date.now() - s} ms`);
await page.waitForTimeout(800);
await shot('j05-add-window');
await page.click('#ad-env');
s = t0();
await page.click('#go');
await page.waitForSelector('.modal [data-open]', { timeout: 60000 });
note(`4 phone photos added in ${Date.now() - s} ms`);
await shot('j06-added');
await page.click('[data-open]');
s = t0();
await page.waitForFunction(() => document.querySelector('.stage img')?.naturalWidth > 0, null, { timeout: 30000 });
note(`letter opened, photo shown in ${Date.now() - s} ms`);
await page.waitForTimeout(800);
await shot('j07-letter');
// Try the AI without a key
await page.click('#ai-read');
await page.waitForTimeout(600);
await shot('j08-ai-nokey');
note('AI without key -> ' + (await page.locator('.modal h2').allTextContents()).join(' | '));
await page.keyboard.press('Escape');
// Type a transcription
await page.fill('#tr-text', '3 Hollin Lane\n25th Dec 1943\n\nMy dear Bert,\nA happy Christmas, love. Tommy hung his stocking up');
await page.waitForTimeout(1200);
await page.click('#tr-checked');
await page.waitForTimeout(600);
await shot('j09-checked');
note('after check: ' + (await page.locator('.modal h2').allTextContents()).join(' | '));
if (await page.locator('.modal').count()) { await page.fill('.modal input', 'KP').catch(() => {}); await page.click('.modal .btn.primary').catch(() => {}); await page.waitForTimeout(400); }
await shot('j10-checked2');
// Details
await page.click('[data-tab=details]');
await page.waitForTimeout(500);
await shot('j11-details');
await page.locator('#d-from .pk-input').fill('Edna Hughes');
await page.waitForTimeout(300);
await shot('j12-writer-menu');
await page.locator('#d-from .pk-input').press('Enter');
await page.locator('#d-to .pk-input').fill('Albert Hughes'); await page.locator('#d-to .pk-input').press('Enter');
await page.locator('#d-people .pk-input').fill('Tommy'); await page.waitForTimeout(200); await page.locator('#d-people .pk-input').press('Enter');
await page.locator('#d-people .pk-input').fill('Mum'); await page.waitForTimeout(300);
await shot('j13-mum');
await page.locator('#d-people .pk-input').fill('');
await page.fill('#d-date', '25 Dec 1943');
await page.press('#d-date', 'Tab');
await page.waitForTimeout(800);
await shot('j14-details-filled');
// Places
const fromBox = page.locator('#d-place input');
await fromBox.fill('Bolton');
await page.waitForTimeout(1200);
await shot('j15-place');
await page.locator('#d-place [data-geo="0"]').dispatchEvent('mousedown').catch(() => note('no geo result for Bolton'));
await page.waitForTimeout(800);
// Add a second letter by the button, choosing files
await page.evaluate(() => { location.hash = '#/letters'; });
await page.waitForTimeout(800);
await shot('j16-list');
await page.click('#add-letters');
await page.setInputFiles('#file', [join(FIX, 'Letter1-1.jpg'), join(FIX, 'Letter1-2.jpg')]);
await page.waitForSelector('.ad-row >> nth=1');
await page.click('#go');
await page.waitForSelector('.modal [data-list]');
await page.click('[data-list]');
await page.waitForTimeout(600);
await shot('j17-list2');
// A photo added to the wrong letter: move it
await page.click('.card >> nth=1'); await page.click('[data-tab=transcribe]'); await page.waitForSelector('.pg-more');
await page.click('.strip-item >> nth=1'); await page.waitForTimeout(400);
await page.click('.pg-more summary'); await page.click('#pg-moveto'); await page.waitForSelector('.modal [data-to]');
await shot('j17b-move');
await page.click('.modal [data-to] >> nth=0'); await page.waitForTimeout(1200);
const ls = await page.evaluate(() => window.desktop['db:getAll']('letters'));
note('after move: ' + ls.map(l => l.ref + '=' + l.pageIds.length).join(', ') + ' | files L001: ' + readdirSync(join(TMP, 'Documents', 'Wartime Letters', 'Archive', 'originals', 'L001')).join(','));
// The name list near the bottom of the window stays on screen
await page.evaluate(() => { location.hash = '#/letters'; }); await page.waitForTimeout(500);
await page.click('.card >> nth=0'); await page.click('[data-tab=details]'); await page.waitForTimeout(400);
await page.locator('#d-people .pk-input').scrollIntoViewIfNeeded();
await page.evaluate(() => { const i = document.querySelector('#d-people .pk-input'); const sc = i.closest('.tab-body, .panel-body, [class*=scroll]') || document.scrollingElement; i.scrollIntoView({ block: 'end' }); });
await page.locator('#d-people .pk-input').fill('Alb'); await page.waitForTimeout(300);
const box = await page.locator('#d-people .pk-menu').boundingBox();
note('name list on screen: ' + JSON.stringify(box) + ' window 768');
await shot('j17c-menu');
await page.locator('#d-people .pk-input').fill('');
// People / person
await page.evaluate(() => { location.hash = '#/people'; }); await page.waitForTimeout(800); await shot('j18-people');
await page.click('#ptable a >> nth=0'); await page.waitForTimeout(800); await shot('j19-person');
for (const v of ['places', 'timeline', 'export', 'settings', 'help']) { await page.evaluate(v => { location.hash = '#/' + v; }, v); await page.waitForTimeout(1200); await shot('j2' + v); }
// A laptop with Windows display scaling at 125% or 150% (less room on screen)
for (const z of [1.25, 1.5]) {
  await app.evaluate(({ BrowserWindow }, z) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(z), z);
  await page.waitForTimeout(500);
  for (const v of ['export', 'letters']) { await page.evaluate(v => { location.hash = '#/' + v; }, v); await page.waitForTimeout(700); await shot(`j2zoom-${z}-${v}`); }
  await page.click('.card >> nth=0'); await page.click('[data-tab=transcribe]'); await page.waitForTimeout(700); await shot(`j2zoom-${z}-letter`);
  await page.click('[data-tab=details]'); await page.waitForTimeout(500); await shot(`j2zoom-${z}-details`);
  note(`zoom ${z}: page width ${await page.evaluate(() => innerWidth)}, top bar height ${await page.evaluate(() => document.querySelector('.topbar').getBoundingClientRect().height)}, sideways scroll ${await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)}`);
}
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
// Booklet preview
await page.evaluate(() => { location.hash = '#/export'; }); await page.waitForTimeout(600);
const bk = page.locator('#booklet'); if (await bk.count()) { await bk.click(); await page.waitForTimeout(2000); await shot('j3-booklet'); }
// Close & reopen
await app.close();
({ app, page } = await launch());
await page.setViewportSize({ width: 1366, height: 768 }).catch(() => {});
await page.waitForTimeout(2500);
await shot('j4-reopen');
note('after reopen: ' + (await page.locator('main h1').allTextContents()).join(' | '));
note('backups: ' + (existsSync(BACK) ? readdirSync(BACK).join(', ') : 'none'));
note('inbox left: ' + readdirSync(INBOX).join(', '));
await app.close();
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'No page errors.');
