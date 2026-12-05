// Try-out: a pretend computer behind the real program's screens. Everything lives in this page's
// memory; reloading the page starts again. Nothing is sent anywhere.
(function () {
  'use strict';

  // ---------- storage the sandbox may refuse ----------
  for (const name of ['sessionStorage', 'localStorage']) {
    let ok = false;
    try { const s = window[name]; s.setItem('__t', '1'); s.removeItem('__t'); ok = true; } catch { /* refused */ }
    if (!ok) {
      const m = new Map();
      const fake = { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear(), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } };
      try { Object.defineProperty(window, name, { value: fake, configurable: true }); } catch { /* ignore */ }
    }
  }

  const MODE_KEY = 'wla-try:';
  const mode = (window.name || '').startsWith(MODE_KEY) ? window.name.slice(MODE_KEY.length) : 'examples';
  const setMode = m => { window.name = MODE_KEY + m; location.hash = ''; location.reload(); };

  const HOME = 'C:\\Users\\Katy\\Documents\\Wartime Letters';
  const ARCHIVE = HOME + '\\Archive';
  const BACKUPS = 'C:\\Users\\Katy\\OneDrive\\Wartime Letters Backups';
  const INBOX = HOME + '\\Letter scans to add';

  // ---------- the example family (all made up) ----------
  const P = {
    thomas: { id: 'p_thomas', name: 'Thomas Hughes', aka: 'Tom', relationship: "Katy's great-great-grandfather (made up)", rank: 'Private', serviceNumber: '24117', unit: 'West Yorkshire Regiment', lifeDates: '1888–1961', notes: '', addresses: [{ address: '14 Brunswick Street, Leeds', from: '1912', to: '1939' }] },
    ada: { id: 'p_ada', name: 'Ada Hughes', aka: 'née Pickles', relationship: "Thomas's wife", rank: '', serviceNumber: '', unit: '', lifeDates: '1890–1968', notes: '', addresses: [{ address: '14 Brunswick Street, Leeds', from: '1912', to: '1946' }] },
    bert: { id: 'p_bert', name: 'Albert Hughes', aka: 'Bert', relationship: 'Son of Thomas and Ada', rank: 'Sapper', serviceNumber: '1874462', unit: 'Royal Engineers', lifeDates: '1913–1990', notes: 'Evacuated from Dunkirk in 1940; served in Italy and north-west Europe.', addresses: [] },
    edna: { id: 'p_edna', name: 'Edna Hughes', aka: 'née Walker', relationship: "Bert's wife", rank: '', serviceNumber: '', unit: '', lifeDates: '1915–2001', notes: '', addresses: [{ address: '3 Hollin Lane, Leeds', from: '1938', to: '1950' }] },
    tommy: { id: 'p_tommy', name: 'Thomas Hughes', aka: 'Tommy, the nipper', relationship: 'Son of Bert and Edna', rank: '', serviceNumber: '', unit: '', lifeDates: '1939–', notes: '', addresses: [], living: true },
    mrsp: { id: 'p_mrsp', name: 'Mrs Pickles', aka: '', relationship: "Ada's mother", rank: '', serviceNumber: '', unit: '', lifeDates: '', notes: '', addresses: [] },
  };
  const PL = {
    leeds: { id: 'pl_leeds', name: 'Leeds', lat: 53.7997, lng: -1.5492, accuracy: 'town', kind: 'town', notes: '' },
    france: { id: 'pl_france', name: 'Somewhere in France', lat: null, lng: null, kind: 'postal', notes: 'What soldiers were allowed to write instead of where they were.' },
    albert: { id: 'pl_albert', name: 'Albert, Somme', lat: 50.0016, lng: 2.6528, accuracy: 'town', kind: 'town', notes: '' },
    aldershot: { id: 'pl_aldershot', name: 'Aldershot', lat: 51.2483, lng: -0.7614, accuracy: 'town', kind: 'camp', notes: '' },
    dunkirk: { id: 'pl_dunkirk', name: 'Dunkirk', lat: 51.0343, lng: 2.3768, accuracy: 'town', kind: 'town', notes: '' },
    cmf: { id: 'pl_cmf', name: 'CMF', lat: null, lng: null, kind: 'postal', notes: 'Central Mediterranean Forces: a postal address, not a place.' },
    naples: { id: 'pl_naples', name: 'Naples', lat: 40.8518, lng: 14.2681, accuracy: 'town', kind: 'town', notes: '' },
    bla: { id: 'pl_bla', name: 'BLA', lat: null, lng: null, kind: 'postal', notes: 'British Liberation Army: a postal address, not a place.' },
    hamburg: { id: 'pl_hamburg', name: 'Hamburg', lat: 53.5511, lng: 9.9937, accuracy: 'town', kind: 'town', notes: '' },
  };

  // Each letter: details, then its scans. A scan is drawn from `text` (what is written on it);
  // `tr` is the transcription already saved, `st` its progress.
  const LETTERS = [
    {
      l: { ref: 'L001', title: 'Field Service Post Card', type: 'Field Service Post Card (WW1)', date: '1916-09-03', fromId: 'p_thomas', toIds: ['p_ada'], placeId: 'pl_france', toPlaceId: 'pl_leeds', summary: 'A printed field service post card: Tom is quite well and a letter will follow.', tags: ['field service post card'], censor: '', provenance: 'Biscuit tin from Grandma Edna' },
      pages: [
        { kind: 'fspc', st: 'checked', text: 'I am quite well.\nI have received your letter dated 24th Aug.\nLetter follows at first opportunity.\n\nT. Hughes\n3/9/16' },
        { kind: 'card-back', st: 'checked', text: 'Mrs A. Hughes\n14 Brunswick Street\nLeeds\nYorks' },
      ],
    },
    {
      l: { ref: 'L002', title: 'Letter from France', type: 'Letter', date: '1916-10-14', fromId: 'p_thomas', toIds: ['p_ada'], placeId: 'pl_france', toPlaceId: 'pl_leeds', peopleIds: ['p_bert'], placeIds: ['pl_albert'], summary: 'Tom thanks Ada for a parcel of socks and cake, says the battalion is resting after a fortnight in the line, and sends love to young Bert.', tags: ['parcels', 'rest', 'family news'], censor: 'Passed by censor 1426' },
      pages: [
        { st: 'typed', text: 'Somewhere in France\n14th Oct. 1916\n\nMy dear Ada,\nJust a line to let you know I am in the pink and hope this finds you and the children the same. Thank you for the parcel, the socks are a godsend and the cake was shared out in the dug-out, there was not a crumb left.\nWe have been in the line near Albert for a fortnight and are now back resting.' },
        { st: 'typed', text: 'Tell Mother not to worry, we are well fed and the weather has been kind to us. I had a bath yesterday, the first for a month, and a change of shirt.\nGive young Bert a kiss from his Dad and tell him to mind his mother.\n\nYour loving husband\nTom\nxxxx' },
        { kind: 'envelope', st: 'checked', text: 'Mrs A. Hughes\n14 Brunswick Street\nLeeds\nEngland', stamp: 'PASSED\nCENSOR\n1426' },
      ],
    },
    {
      l: { ref: 'L003', title: 'Letter from home', type: 'Letter', date: '1917-03-02', fromId: 'p_ada', toIds: ['p_thomas'], placeId: 'pl_leeds', peopleIds: ['p_bert', 'p_mrsp'], summary: '', tags: [] },
      pages: [
        { st: 'ai', text: '14 Brunswick St\nLeeds\n2nd March 1917\n\nMy dearest Tom,\nWe were so glad to get your letter. The children ask after you every night and Bert says his prayers for his Dad. Mother has been poorly with her chest but is on the mend now.', tr: '14 Brunswick St\nLeeds\n2nd March 1917\n\nMy dearest Tom,\nWe were so glad to get your letter. The children ask after you every night and Bert says his prayers for his Dad. Mother has been [?poorly] with her chest but is on the mend now.' },
        { st: 'ai', text: 'Coal is dear and hard to get but Mrs Pickles next door shares hers. I am sending another parcel on Monday with socks and a cake.\nCome home safe to us.\n\nYour ever loving wife\nAda', tr: 'Coal is dear and hard to get but Mrs Pickles next door shares hers. I am sending another parcel on Monday with socks and a [illegible].\nCome home safe to us.\n\nYour ever loving wife\nAda' },
      ],
    },
    {
      l: { ref: 'L004', title: 'Back from Dunkirk', type: 'Letter', date: '1940-06-18', fromId: 'p_bert', toIds: ['p_edna'], placeId: 'pl_aldershot', toPlaceId: 'pl_leeds', peopleIds: ['p_tommy'], placeIds: ['pl_dunkirk'], summary: 'Bert writes from camp to say he got back from Dunkirk safely, has no leave yet, and asks after the nipper.', tags: ['dunkirk', 'leave', 'family news'], censor: '' },
      pages: [
        { st: 'checked', text: 'Aldershot\n18th June 1940\n\nDear Edna,\nI expect you have been worried sick so this is to say I am back in England safe and sound. We came off the beach at Dunkirk on a little boat and then a destroyer. I lost all my kit but nothing else.' },
        { st: 'checked', text: 'No leave yet, they say perhaps in a fortnight. How is the nipper? Is he walking yet? Give him a big hug from his Dad.\n\nAll my love\nBert\nxxx' },
        { kind: 'envelope', st: 'checked', text: 'Mrs E. Hughes\n3 Hollin Lane\nLeeds 6', stamp: 'ALDERSHOT\n18 JUN\n1940' },
      ],
    },
    {
      l: { ref: 'L005', title: 'Airgraph', type: 'Airgraph', date: '1943-02-07', fromId: 'p_bert', toIds: ['p_edna'], placeId: 'pl_cmf', toPlaceId: 'pl_leeds', peopleIds: ['p_tommy'], summary: 'A short airgraph: warm weather, and birthday wishes to the nipper.', tags: ['birthdays'], fpo: '' },
      pages: [{ kind: 'airgraph', st: 'typed', text: '1874462 Spr. A. Hughes\nR.E.  C.M.F.\n7.2.43\n\nDearest Edna,\nIt is warm here, you would not believe it is February. Many happy returns to the nipper for Thursday, I will make it up to him when I am home.\nAll my love, Bert' }],
    },
    {
      l: { ref: 'L006', title: '', type: 'Letter', date: '', summary: '', tags: [] },
      pages: [
        { st: 'none', text: '3 Hollin Lane\n25th Dec 1943\n\nMy dear Bert,\nA happy Christmas, love, wherever you are. Tommy hung his stocking up and was up at five to see if Father Christmas had been. We had a chicken from your Dad.' },
        { st: 'none', text: 'Your Mum and Dad came for dinner and we drank your health. Everyone sends their love.\nCome home soon.\n\nYour loving wife\nEdna\nxxxxx' },
      ],
    },
    {
      l: { ref: 'L007', title: 'Envelope only', type: 'Envelope only', date: '', summary: '', tags: [] },
      pages: [
        { kind: 'envelope', st: 'none', text: 'Mrs E. Hughes\n3 Hollin Lane\nLeeds 6\nEngland', stamp: 'FIELD POST\nOFFICE\n· 44 ·' },
        { kind: 'envelope-back', st: 'none', text: 'From 1874462 Spr. A. Hughes' },
      ],
    },
    {
      l: { ref: 'L008', title: 'Nearly home', type: 'Letter', date: '1945-05-04', fromId: 'p_bert', toIds: ['p_edna'], placeId: 'pl_bla', toPlaceId: 'pl_leeds', placeIds: ['pl_hamburg'], peopleIds: ['p_tommy'], summary: 'Written just before the German surrender: Bert says it can only be weeks now.', tags: ['end of the war'], censor: '' },
      pages: [
        { st: 'checked', text: 'B.L.A.\n4th May 1945\n\nDearest Edna,\nThe news is all good and it can only be weeks now. We are near Hamburg and the town is a terrible sight. I am well and keeping my head down.' },
        { st: 'checked', text: 'Tell Tommy his Dad will be home before he knows it and we will go to the seaside. Kiss him for me.\n\nAll my love always\nBert\nxxxxxx' },
      ],
    },
  ];

  const EVENTS = [
    { id: 'ev_wed1', title: 'Thomas and Ada marry', date: '1912-06-08' },
    { id: 'ev_bert', title: 'Bert is born', date: '1913-04-02' },
    { id: 'ev_wed2', title: 'Bert and Edna marry', date: '1938-09-17' },
    { id: 'ev_tommy', title: 'Tommy (the nipper) is born', date: '1939-02-11' },
  ];

  // ---------- drawing the scans ----------
  const HAND = "'Homemade Apple', 'Segoe Script', 'Brush Script MT', cursive";
  function paper(ctx, w, h, tint) {
    ctx.fillStyle = tint;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 2200; i++) { ctx.fillStyle = `rgba(110,80,40,${Math.random() * 0.05})`; ctx.fillRect(Math.random() * w, Math.random() * h, 2, 2); }
    const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.75);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(120,80,30,0.22)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  }
  function wrap(ctx, text, maxW) {
    const out = [];
    for (const para of text.split('\n')) {
      if (!para) { out.push(''); continue; }
      let line = '';
      for (const word of para.split(' ')) {
        const t = line ? line + ' ' + word : word;
        if (ctx.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t;
      }
      out.push(line);
    }
    return out;
  }
  function draw(page) {
    const kind = page.kind || 'page';
    const wide = kind === 'envelope' || kind === 'envelope-back' || kind === 'card-back' || kind === 'fspc';
    const w = wide ? 1300 : 1000, h = wide ? 820 : 1400;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    paper(ctx, w, h, kind.startsWith('envelope') ? '#e6d6b4' : kind === 'airgraph' ? '#dcdcd6' : '#efe4c9');
    ctx.fillStyle = '#2a2a52';
    if (kind === 'fspc' || kind === 'card-back') {
      ctx.fillStyle = '#3a3a3a'; ctx.font = 'bold 30px Georgia, serif'; ctx.textAlign = 'center';
      ctx.fillText(kind === 'fspc' ? 'FIELD SERVICE POST CARD' : 'FIELD SERVICE POST CARD', w / 2, 70);
      ctx.font = '19px Georgia, serif';
      if (kind === 'fspc') {
        const printed = ['NOTHING is to be written on this side except the date and signature of the sender.', 'I am quite well.', 'I have been admitted into hospital { sick } and am going on well.', 'I have received your { letter dated ___  telegram  parcel }', 'Letter follows at first opportunity.', 'I have received no letter from you { lately / for a long time }.'];
        ctx.textAlign = 'left';
        printed.forEach((t, i) => { ctx.fillText(t, 70, 140 + i * 72); });
        ctx.strokeStyle = '#2a2a52'; ctx.lineWidth = 4;
        [2, 5].forEach(i => { ctx.beginPath(); ctx.moveTo(60, 133 + i * 72); ctx.lineTo(w - 120, 133 + i * 72); ctx.stroke(); });
        ctx.fillStyle = '#2a2a52'; ctx.font = `30px ${HAND}`; ctx.fillText('24th Aug', 560, 355); ctx.fillText('T. Hughes   3/9/16', 760, 720);
      } else {
        ctx.font = '22px Georgia, serif'; ctx.fillText('The address only to be written on this side.', w / 2, 110);
        ctx.fillStyle = '#2a2a52'; ctx.font = `40px ${HAND}`; ctx.textAlign = 'left';
        page.text.split('\n').forEach((t, i) => ctx.fillText(t, 380 + i * 30, 330 + i * 80));
        ctx.strokeStyle = 'rgba(40,40,90,.7)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(170, 240, 75, 0, 7); ctx.stroke();
        ctx.font = 'bold 18px Georgia, serif'; ctx.fillStyle = 'rgba(40,40,90,.8)'; ctx.textAlign = 'center';
        ctx.fillText('FIELD POST', 170, 230); ctx.fillText('3 SP 16', 170, 258);
      }
    } else if (kind.startsWith('envelope')) {
      if (kind === 'envelope') {
        ctx.fillStyle = '#b33b2e'; ctx.fillRect(w - 210, 50, 140, 165); ctx.fillStyle = '#efe4c9'; ctx.fillRect(w - 198, 62, 116, 141);
        ctx.fillStyle = '#b33b2e'; ctx.font = 'bold 22px Georgia, serif'; ctx.textAlign = 'center'; ctx.fillText('1½d', w - 140, 140);
        if (page.stamp) {
          ctx.strokeStyle = 'rgba(30,30,60,.75)'; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(w - 330, 150, 90, 0, 7); ctx.stroke();
          ctx.fillStyle = 'rgba(30,30,60,.8)'; ctx.font = 'bold 20px Georgia, serif';
          page.stamp.split('\n').forEach((t, i) => ctx.fillText(t, w - 330, 125 + i * 28));
        }
        ctx.textAlign = 'left'; ctx.fillStyle = '#2a2a52'; ctx.font = `46px ${HAND}`;
        page.text.split('\n').forEach((t, i) => ctx.fillText(t, 330 + i * 40, 420 + i * 86));
      } else {
        ctx.strokeStyle = 'rgba(120,90,50,.5)'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(w / 2, h * 0.55); ctx.lineTo(w, 0); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, h); ctx.lineTo(w / 2, h * 0.55); ctx.lineTo(w, h); ctx.stroke();
        ctx.fillStyle = '#2a2a52'; ctx.font = `34px ${HAND}`; ctx.textAlign = 'center'; ctx.fillText(page.text, w / 2, h - 90);
      }
    } else {
      const size = kind === 'airgraph' ? 34 : 38;
      ctx.font = `${size}px ${HAND}`; ctx.fillStyle = kind === 'airgraph' ? '#222' : '#2a2a52';
      const lines = wrap(ctx, page.text, w - 180);
      let y = 140;
      for (const ln of lines) { ctx.fillText(ln, 90, y); y += size * 1.75; }
      if (kind === 'airgraph') { ctx.font = 'bold 20px Georgia, serif'; ctx.fillStyle = '#444'; ctx.fillText('AIRGRAPH · Write very plainly', 90, 60); }
    }
    return new Promise(res => c.toBlob(b => res(b), 'image/jpeg', 0.86));
  }

  // ---------- the pretend archive ----------
  const STORES = ['letters', 'pages', 'people', 'places', 'meta', 'events'];
  const db = Object.fromEntries(STORES.map(s => [s, new Map()]));
  const hist = []; // {hid, store, id, data, at, note}
  let hidN = 1;
  const files = new Map(); // archive-relative path -> blob URL
  const thumbs = new Map(); // page id -> blob URL
  const scanText = new Map(); // page id -> what is written on the scan (for the pretend AI)
  const snapshots = [];
  let status = {
    archivePath: ARCHIVE, backupPath: BACKUPS, lastBackup: Date.now() - 26 * 3600000, lastBackupError: null, backupRunning: false,
    lastUsbBackup: null, lastFileCheck: Date.now() - 5 * 86400000, fileProblems: [], version: '2.3.0', archiveInOneDrive: false, conflicts: [],
    lockedArchive: null, scansInbox: INBOX, inboxPhonePath: 'Documents › Wartime Letters › Letter scans to add', hasOneDrive: true, update: { status: 'current', version: '2.3.0', checked: Date.now() - 3600000 },
    defaults: { archivePath: ARCHIVE, backupPath: BACKUPS }, test: false,
  };
  const listeners = {};
  const emit = (ch, p) => (listeners[ch] || []).forEach(f => { try { f(p); } catch { /* ignore */ } });
  const clone = v => JSON.parse(JSON.stringify(v));
  const shaHex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  const safe = s => String(s).replace(/[^A-Za-z0-9._-]+/g, '-');
  const urlFor = (bytes, ext) => URL.createObjectURL(new Blob([bytes], { type: { png: 'image/png', webp: 'image/webp', gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp' }[ext] || 'image/jpeg' }));

  function put(store, v, note) {
    const prev = db[store].get(v.id);
    if (prev && store !== 'meta') hist.unshift({ hid: hidN++, store, id: v.id, data: clone(prev), at: Date.now(), note: note || null });
    db[store].set(v.id, clone(v));
  }

  let ready;
  async function seed() {
    const now = Date.now();
    if (mode !== 'examples') return;
    for (const p of Object.values(P)) db.people.set(p.id, { ...p, created: now });
    for (const p of Object.values(PL)) db.places.set(p.id, { ...p, created: now });
    for (const e of EVENTS) db.events.set(e.id, { ...e, created: now });
    try { await document.fonts.load(`40px ${HAND}`); } catch { /* fallback font */ }
    let n = 0;
    for (const { l, pages } of LETTERS) {
      const id = 'l_' + l.ref.toLowerCase();
      const letter = { id, ref: l.ref, title: l.title, type: l.type, date: l.date, dateText: '', dateApprox: false, postmark: '', fromId: l.fromId || null, toIds: l.toIds || [], placeId: l.placeId || null, toPlaceId: l.toPlaceId || null, censor: l.censor || '', condition: '', summary: l.summary, peopleIds: l.peopleIds || [], placeIds: l.placeIds || [], tags: l.tags || [], notes: '', provenance: l.provenance || '', fpo: l.fpo || '', pageIds: [], created: now + n++ };
      let pn = 0, en = 0;
      for (const pg of pages) {
        const pid = `pg_${l.ref.toLowerCase()}_${letter.pageIds.length + 1}`;
        const side = pg.kind === 'envelope' ? 'env-front' : pg.kind === 'envelope-back' ? 'env-back' : 'page';
        const suffix = side === 'page' ? 'p' + String(++pn).padStart(2, '0') : side;
        if (side !== 'page') en++;
        const file = `originals/${l.ref}/${l.ref}-${suffix}.jpg`;
        const blob = await draw(pg);
        const url = URL.createObjectURL(blob);
        files.set(file, url); thumbs.set(pid, url);
        scanText.set(pid, pg.text + (pg.stamp ? '\n[postmark: ' + pg.stamp.replace(/\n/g, ' ') + ']' : ''));
        const tr = pg.st === 'none' ? '' : (pg.tr || scanText.get(pid));
        const page = { id: pid, letterId: id, file, sha256: 'try' + pid, size: blob.size, side, fileName: `Scan_${String(100 + n * 10 + letter.pageIds.length).padStart(4, '0')}.jpg`, rotation: 0, transcription: tr, status: pg.st, created: now };
        if (pg.st === 'checked') { page.checkedBy = 'KP'; page.checkedAt = now - 86400000 * 3; }
        db.pages.set(pid, page);
        letter.pageIds.push(pid);
      }
      db.letters.set(id, letter);
    }
    // A little editing history, so the History tab has something to show.
    const l2 = db.letters.get('l_l002');
    hist.push({ hid: hidN++, store: 'letters', id: 'l_l002', data: { ...clone(l2), summary: 'Thanks for the parcel.', tags: ['parcels'] }, at: now - 86400000 * 2, note: null });
    snapshots.push(snapshotNow(now - 26 * 3600000));
  }
  function snapshotNow(at = Date.now()) {
    const d = new Date(at);
    const name = d.toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');
    return { name, date: at, letters: db.letters.size, pages: db.pages.size, data: Object.fromEntries(STORES.map(s => [s, clone([...db[s].values()])])), files: new Map(files), thumbs: new Map(thumbs) };
  }

  // The letter the pretend scanner leaves in "Letter scans to add".
  const INBOX_LETTER = [
    { text: 'Hollin Lane\n6th June 1944\n\nMy own Bert,\nThe wireless says our boys have landed in France and I have not been able to sit still all day. I do not know if you are there but I have a feeling you are.' },
    { text: 'Tommy has drawn you a picture of a ship, it is in with this. Mind you keep your head down and come home to us.\n\nAll my love\nEdna' },
    { kind: 'envelope', text: '1874462 Spr. A. Hughes\nR.E.\nc/o A.P.O. England', stamp: 'LEEDS\n7 JUN\n1944' },
    { kind: 'envelope-back', text: 'From Mrs E. Hughes, 3 Hollin Lane, Leeds 6' },
  ];
  // The pretend "Letter scans to add" folder: one made-up letter waiting (two sides + envelope).
  const inbox = mode === 'examples' || mode === 'empty' ? INBOX_LETTER.map((pg, k) => ({ pg, name: `Scan_${String(51 + k).padStart(4, '0')}.jpg`, path: INBOX + '\\Scan_' + String(51 + k).padStart(4, '0') + '.jpg', mtime: Date.now() - 600000 + k * 20000 })) : [];
  async function inboxFiles() {
    try { await document.fonts.load(`40px ${HAND}`); } catch { /* ignore */ }
    const out = [];
    for (const f of inbox) {
      const blob = await draw(f.pg);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      INBOX_TEXT.set(f.name, f.pg.text + (f.pg.stamp ? '\n[postmark: ' + f.pg.stamp.replace(/\n/g, ' ') + ']' : ''));
      out.push({ path: f.path, name: f.name, type: 'image/jpeg', size: bytes.length, mtime: f.mtime, bytes });
    }
    return out;
  }

  ready = seed();
  const after = fn => async (...a) => { await ready; return fn(...a); };

  const api = {
    'app:status': after(() => clone(status)),
    'app:setup': after(({ mode: m }) => {
      if (m === 'new') { for (const s of STORES) db[s].clear(); files.clear(); thumbs.clear(); }
      status.archivePath = ARCHIVE; status.lockedArchive = null;
      return clone(status);
    }),
    'app:setBackupPath': async p => { status.backupPath = p || null; return clone(status); },
    'app:chooseFolder': async () => tryNote('In the real program a folder picker opens here.') || HOME + '\\Chosen folder',
    'app:chooseFile': async () => null,
    'app:showFolder': async () => tryNote('In the real program this opens the folder in File Explorer.'),
    'app:openExternal': async url => { const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove(); },
    'app:getApiKey': async () => 'try-out',
    'app:setApiKey': async () => {},
    'app:openAnyway': async () => clone(status),
    'app:keepOnDevice': async () => true,
    'app:flushed': async () => {},
    'app:setScansInbox': async p => { status.scansInbox = p || INBOX; return clone(status); },
    'app:openGuide': async () => tryNote('In the real program this opens the user guide (a PDF).'),
    'app:checkUpdates': async () => { status.update = { status: 'current', version: '2.3.0', checked: Date.now() }; setTimeout(() => emit('app:update', status.update), 50); return status.update; },
    'app:installUpdate': async () => {},
    'db:getAll': after(store => clone([...db[store].values()])),
    'db:batch': after(ops => { for (const op of ops) { if (op.deleteId !== undefined) { const prev = db[op.store].get(op.deleteId); if (prev) hist.unshift({ hid: hidN++, store: op.store, id: op.deleteId, data: clone(prev), at: Date.now(), note: 'deleted' }); db[op.store].delete(op.deleteId); } else put(op.store, op.value, op.note); } status.changed = true; }),
    'db:history': after((store, id) => clone(hist.filter(h => h.store === store && h.id === id).slice(0, 200).map(({ hid, at, note, data }) => ({ hid, at, note, data })))),
    'db:historyEntry': after(hid => { const h = hist.find(x => x.hid === hid); return h ? clone({ store: h.store, id: h.id, data: h.data }) : null; }),
    'db:counts': after(() => Object.fromEntries(STORES.map(s => [s, db[s].size]))),
    'files:addPage': after(async ({ pageId, letterRef, ext, bytes, thumb, working }) => {
      ext = String(ext || 'jpg').toLowerCase();
      const rel = working ? `working/${safe(pageId)}.${ext}` : `originals/${safe(letterRef)}/new-${safe(pageId)}.${ext}`;
      files.set(rel, urlFor(bytes, ext));
      if (thumb) thumbs.set(pageId, urlFor(thumb, 'jpg'));
      return { file: rel, sha256: await shaHex(bytes), size: bytes.length || bytes.byteLength || 0 };
    }),
    'files:addPhoto': after((personId, bytes) => { const rel = `people/${safe(personId)}-${Date.now().toString(36)}.jpg`; files.set(rel, urlFor(bytes, 'jpg')); return { file: rel, sha256: 'try' + Date.now(), size: bytes.length }; }),
    'files:writeThumb': after((pageId, bytes) => { thumbs.set(pageId, urlFor(bytes, 'jpg')); }),
    'files:tidyLetter': after(letter => {
      const ref = safe(letter.ref);
      const pages = (letter.pageIds || []).map(id => db.pages.get(id)).filter(Boolean);
      let pn = 0, en = 0, xn = 0;
      const changed = [];
      for (const p of pages) {
        if (!p.file) continue;
        const ext = (p.file.match(/\.([a-z0-9]+)$/i) || [, 'jpg'])[1];
        const suffix = p.side === 'env-front' || p.side === 'env-back' ? p.side + (++en > 2 ? '-' + en : '') : p.side === 'enclosure' ? 'enc' + String(++xn).padStart(2, '0') : 'p' + String(++pn).padStart(2, '0');
        const want = `originals/${ref}/${ref}-${suffix}.${ext}`;
        if (want !== p.file) { const url = files.get(p.file); files.delete(p.file); files.set(want, url); p.file = want; changed.push(p); }
      }
      // Swaps can leave two pages pointing at one name: resolve by page order.
      for (const p of changed) db.pages.set(p.id, clone(p));
      return clone(changed);
    }),
    'files:trash': after(rels => { for (const r of rels || []) files.delete(r); return true; }),
    'files:check': after(() => { status.lastFileCheck = Date.now(); status.fileProblems = []; return []; }),
    'files:saveExport': async ({ name }) => { tryNote(`In the real program “${name}” is saved in the archive's Exports folder. The try-out can't save files.`); return HOME + '\\Archive\\exports\\' + name; },
    'files:saveExportTo': async ({ name }) => HOME + '\\Archive\\exports\\' + name,
    'files:savePdf': async ({ name }) => { tryNote(`In the real program the booklet is saved as “${name}”. The try-out can't save files.`); return HOME + '\\Archive\\exports\\' + name; },
    'files:chooseScans': after(async () => {
      const list = await inboxFiles();
      if (!list.length) tryNote('“Letter scans to add” is empty now. You can also click the dashed box and choose real photos from your computer: they stay in this page only.');
      return list;
    }),
    'files:inboxScans': after(() => inboxFiles()),
    'files:inboxCount': async () => inbox.length,
    'files:removeAdded': async items => {
      let removed = 0;
      for (const it of items || []) { const k = inbox.findIndex(f => f.path === it.path); if (k >= 0) { inbox.splice(k, 1); removed++; } }
      setTimeout(() => emit('files:inbox', { count: inbox.length }), 300);
      return { removed, kept: 0 };
    },
    'backup:soon': async () => true,
    'files:markAdded': async paths => (paths || []).length,
    'backup:run': after(async () => {
      status.backupRunning = true; emit('backup:state', { running: true });
      await new Promise(r => setTimeout(r, 900));
      const s = snapshotNow(); snapshots.unshift(s);
      status.backupRunning = false; status.lastBackup = Date.now(); status.lastBackupError = null;
      emit('backup:state', { status: clone(status) });
      return { name: s.name, summary: { letters: db.letters.size, pages: db.pages.size, people: db.people.size, places: db.places.size } };
    }),
    'backup:list': after(() => snapshots.map(s => ({ name: s.name, date: s.date, letters: s.letters, pages: s.pages }))),
    'backup:restore': after(({ snapshot }) => {
      const s = snapshots.find(x => x.name === snapshot);
      if (!s) throw new Error('That backup could not be found.');
      for (const st of STORES) { db[st].clear(); for (const v of s.data[st]) db[st].set(v.id, clone(v)); }
      files.clear(); for (const [k, v] of s.files) files.set(k, v);
      thumbs.clear(); for (const [k, v] of s.thumbs) thumbs.set(k, v);
      setTimeout(() => location.reload(), 2500);
      return { letters: db.letters.size, pages: db.pages.size, missing: 0, keptOldIn: null };
    }),
    'geo:search': async q => { await new Promise(r => setTimeout(r, 300)); return gazetteer(q); },
  };
  const INBOX_TEXT = new Map();

  // Wrap every call so errors behave like the real program's.
  const desktop = {};
  for (const [k, fn] of Object.entries(api)) desktop[k] = (...a) => Promise.resolve().then(() => fn(...a));
  desktop.on = (ch, fn) => { (listeners[ch] = listeners[ch] || []).push(fn); };
  desktop.pathForFile = () => '';
  window.desktop = desktop;

  // ---------- small place list for the map search ----------
  const GAZ = [
    ['Leeds, West Yorkshire, England, United Kingdom', 53.7997, -1.5492], ['Bradford, West Yorkshire, England, United Kingdom', 53.7950, -1.7594], ['York, North Yorkshire, England, United Kingdom', 53.9600, -1.0873],
    ['Aldershot, Hampshire, England, United Kingdom', 51.2483, -0.7614], ['London, England, United Kingdom', 51.5074, -0.1278], ['Dover, Kent, England, United Kingdom', 51.1279, 1.3134],
    ['Catterick Garrison, North Yorkshire, England, United Kingdom', 54.3780, -1.7240], ['Salisbury, Wiltshire, England, United Kingdom', 51.0688, -1.7945], ['Plymouth, Devon, England, United Kingdom', 50.3755, -4.1427],
    ['Dunkirk, Nord, France', 51.0343, 2.3768], ['Albert, Somme, France', 50.0016, 2.6528], ['Arras, Pas-de-Calais, France', 50.2910, 2.7775], ['Ypres (Ieper), West Flanders, Belgium', 50.8503, 2.8850],
    ['Étaples, Pas-de-Calais, France', 50.5136, 1.6397], ['Caen, Calvados, France', 49.1829, -0.3707], ['Bayeux, Calvados, France', 49.2764, -0.7024],
    ['Naples, Campania, Italy', 40.8518, 14.2681], ['Salerno, Campania, Italy', 40.6824, 14.7681], ['Anzio, Lazio, Italy', 41.4475, 12.6264], ['Cassino, Lazio, Italy', 41.4876, 13.8302],
    ['Hamburg, Germany', 53.5511, 9.9937], ['Tobruk, Libya', 32.0836, 23.9764], ['Cairo, Egypt', 30.0444, 31.2357], ['Alexandria, Egypt', 31.2001, 29.9187],
    ['Edinburgh, Scotland, United Kingdom', 55.9533, -3.1883], ['Glasgow, Scotland, United Kingdom', 55.8642, -4.2518], ['Exeter, Devon, England, United Kingdom', 50.7184, -3.5339],
  ];
  function gazetteer(q) {
    q = String(q || '').trim().toLowerCase();
    if (q.length < 2) return [];
    return GAZ.filter(([label]) => label.toLowerCase().includes(q)).slice(0, 6).map(([label, lat, lng]) => {
      const parts = label.split(', ');
      return { label, lat, lng, address: { house: '', street: '', town: parts[0], county: parts[1] || '', country: parts[parts.length - 1] }, accuracy: 'town', source: 'Try-out place list (the real program searches OpenStreetMap)' };
    });
  }

  // ---------- what the program's own code asks of the try-out ----------
  window.__TRY = {
    imageUrl(page, kind) {
      if (kind === 'thumb') return thumbs.get(page.id) || files.get(page.viewFile || page.file) || '';
      return files.get(page.viewFile || page.file) || '';
    },
    fileUrl(rel) { return files.get(rel) || ''; },
    scanText(page) {
      if (scanText.has(page.id)) return scanText.get(page.id);
      if (page.fileName && INBOX_TEXT.has(page.fileName)) return INBOX_TEXT.get(page.fileName);
      return null;
    },
    detailsFor(text) {
      const t = text.toLowerCase();
      if (t.includes('25th dec 1943')) return { date_written: '25 December 1943', place_written_from: 'Leeds', sender: 'Edna Hughes', recipients: ['Albert Hughes'], summary: "Edna's Christmas letter: Tommy was up at five to look in his stocking, and Bert's parents came for dinner and drank his health.", people_mentioned: ['Tommy', 'Thomas Hughes', 'Ada Hughes'], places_mentioned: [], themes: ['christmas', 'family news'], date_earliest: '', date_latest: '', date_evidence: '', sender_address: '3 Hollin Lane', recipient_address: '', place_sent_to: '', letter_number: '', replies_to: '', fpo_number: '', censorship: '' };
      if (t.includes('6th june 1944')) return { date_written: '6 June 1944', place_written_from: 'Leeds', sender: 'Edna Hughes', recipients: ['Albert Hughes'], summary: 'Written on D-Day: Edna has heard the landings on the wireless and guesses Bert is there. Tommy has drawn him a ship.', people_mentioned: ['Thomas Hughes (junior)'], places_mentioned: ['France'], themes: ['d-day', 'family news'], date_earliest: '', date_latest: '', date_evidence: '', sender_address: 'Hollin Lane', recipient_address: '1874462 Spr. A. Hughes, R.E., c/o A.P.O. England', place_sent_to: '', letter_number: '', replies_to: '', fpo_number: 'APO England', censorship: '' };
      if (t.includes('2nd march 1917')) return { date_written: '2 March 1917', place_written_from: 'Leeds', sender: 'Ada Hughes', recipients: ['Thomas Hughes'], summary: "Ada writes from home: the children ask after Tom every night, her mother has been ill, coal is scarce and another parcel is on its way.", people_mentioned: ['Albert Hughes', 'Mrs Pickles'], places_mentioned: [], themes: ['home front', 'parcels', 'family news'], date_earliest: '', date_latest: '', date_evidence: '', sender_address: '14 Brunswick St, Leeds', recipient_address: '', place_sent_to: '', letter_number: '', replies_to: '', fpo_number: '', censorship: '' };
      return null;
    },
    gazetteer,
  };

  function tryNote(msg) {
    const box = document.getElementById('try-note');
    if (box) { box.textContent = msg; box.hidden = false; clearTimeout(box._t); box._t = setTimeout(() => { box.hidden = true; }, 6000); }
    return null;
  }

  // ---------- the try-out bar ----------
  function bar() {
    const b = document.createElement('div');
    b.id = 'try-bar';
    b.innerHTML = `<strong>Try-out</strong><span>Wartime Letters Archive 2.3, the next version, for trying before it is released. Running in this page with ${mode === 'examples' ? 'made-up example letters' : 'an empty archive'}. Nothing is saved: reloading starts again.</span>
      <button type="button" id="try-mode">${mode === 'examples' ? 'Clear the example letters' : 'Load the example letters'}</button><button type="button" id="try-reset">Start again</button>`;
    document.body.insertBefore(b, document.body.firstChild);
    const n = document.createElement('div'); n.id = 'try-note'; n.hidden = true; n.setAttribute('role', 'status');
    document.body.appendChild(n);
    b.querySelector('#try-mode').onclick = () => setMode(mode === 'examples' ? 'empty' : 'examples');
    b.querySelector('#try-reset').onclick = () => setMode(mode);
  }
  if (document.body) bar(); else document.addEventListener('DOMContentLoaded', bar);
})();
