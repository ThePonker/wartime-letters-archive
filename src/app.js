import * as db from './db.js';
import { uid, esc, debounce, parseDate, formatDate, renderImage, blobToDataUrl, toCsv, todayStamp, naturalCompare } from './util.js';
import { transcribePage, suggestDetails, testKey, locatePlace, explainTerm, MODELS, DEFAULT_MODEL } from './ai.js';
import { GLOSSARY, HISTORY_EVENTS, LETTER_TYPES, FSPC_LINES, PLACE_KINDS, ACCURACY, RESEARCH_LINKS } from './reference.js';
import { lettersToDocx } from './word.js';
import { HELP } from './help.mjs';
import { matchPeople, possibleDuplicates, pairKey, isFamilyWord, normName } from './names.mjs';
import L from 'leaflet';
import UTIF from 'utif';
import { feature as topoFeature } from 'topojson-client';
import worldTopo from 'world-atlas/countries-50m.json';

const APP_VERSION = '2.3.2';
const D = window.desktop;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const S = {
  letters: new Map(),
  pages: new Map(),
  people: new Map(),
  places: new Map(),
  events: new Map(), // family events for the timeline
  settings: { id: 'settings', apiKey: '', model: DEFAULT_MODEL, extraInstructions: '', glossary: [], showHistory: true },
  status: {},
};
const busy = new Set(); // page ids currently being read by AI

const STATUS = {
  none: { label: 'Not started', short: 'Not started' },
  typed: { label: 'Typed, not yet checked', short: 'Typed' },
  ai: { label: 'AI draft, needs checking', short: 'AI draft' },
  checked: { label: 'Checked against the original', short: 'Checked' },
};
const SIDES = [['page', 'A side of the letter'], ['env-front', 'Envelope front'], ['env-back', 'Envelope back'], ['picture', 'Picture side (postcard or card)'], ['enclosure', 'Something enclosed (photo, cutting…)']];

async function loadAll() {
  for (const m of Object.values(MAPS)) m.clear();
  const [letters, pages, people, places, meta, events] = await Promise.all(db.STORES.map(s => db.getAll(s)));
  for (const l of letters) S.letters.set(l.id, l);
  for (const p of pages) S.pages.set(p.id, p);
  for (const p of people) S.people.set(p.id, p);
  for (const p of places) S.places.set(p.id, p);
  for (const e of events) S.events.set(e.id, e);
  const settings = meta.find(m => m.id === 'settings');
  S.settings = { id: 'settings', apiKey: '', model: DEFAULT_MODEL, extraInstructions: '', glossary: [], showHistory: true, ...(settings || {}) };
  S.settings.apiKey = await D['app:getApiKey']();
  snapLinks();
}

const MAPS = { letters: S.letters, pages: S.pages, people: S.people, places: S.places, events: S.events };

function setSaving(state) {
  const el = document.getElementById('save-state');
  if (!el) return;
  el.textContent = state === 'saving' ? 'Saving…' : state === 'error' ? 'Not saved!' : '✓ Saved';
  el.className = 'save-state ' + state;
}

// Saves still on their way to the catalogue, so closing the program can wait for them.
const inflight = new Set();
function track(p) { inflight.add(p); p.then(() => inflight.delete(p), () => inflight.delete(p)); return p; }

async function save(store, obj) {
  const note = obj._note;
  delete obj._note;
  obj.updated = Date.now();
  if (MAPS[store]) MAPS[store].set(obj.id, obj);
  setSaving('saving');
  try {
    await track(db.batch([{ store, value: obj, note }]));
    setSaving('saved');
  } catch (e) {
    setSaving('error');
    toast('Could not save: ' + e.message, 'error');
    throw e;
  }
  if (store === 'letters') await dropLeftovers([obj]);
}

async function saveMany(ops) {
  for (const op of ops) {
    if (op.value) { op.value.updated = Date.now(); MAPS[op.store]?.set(op.value.id, op.value); }
    else MAPS[op.store]?.delete(op.deleteId);
  }
  setSaving('saving');
  try { await track(db.batch(ops)); setSaving('saved'); } catch (e) { setSaving('error'); toast('Could not save: ' + e.message, 'error'); throw e; }
  for (const op of ops) if (op.store === 'letters' && op.deleteId) LINKS.delete(op.deleteId);
  const letters = ops.filter(op => op.store === 'letters' && op.value).map(op => op.value);
  if (letters.length) await dropLeftovers(letters);
}

// ---------- Leftovers: a mistyped name that was then corrected ----------
// Each letter's people and places as they were last saved. When a person or place is swapped out
// of a letter and is now in no letter at all, and nothing but its name was ever recorded for it
// (a typo such as "Fulhan" corrected to "Fulham"), it is removed, so it isn't offered again.
// Anything with details of its own is kept, and listed under "In no letters" instead.
// Deleting a whole letter never removes anything.
const LINKS = new Map();
const linksOf = l => ({
  people: new Set([l.fromId, ...(l.toIds || []), ...(l.peopleIds || [])].filter(Boolean)),
  places: new Set([l.placeId, l.toPlaceId, ...(l.placeIds || [])].filter(Boolean)),
});
function snapLinks() { LINKS.clear(); for (const l of S.letters.values()) LINKS.set(l.id, linksOf(l)); }
const personInUse = id => [...S.letters.values()].some(l => linksOf(l).people.has(id)) || [...S.people.values()].some(p => (p.addresses || []).some(a => a.personId === id));
const placeInUse = id => [...S.letters.values()].some(l => linksOf(l).places.has(id)) || [...S.people.values()].some(p => (p.addresses || []).some(a => a.placeId === id));
// A place with nothing of its own: no notes or other names, not marked by hand, and either not on
// the map or put there only by a map search (which can be done again in a moment).
const onlyAPlaceName = pl => !pl.byHand && !String(pl.notes || '').trim() && !String(pl.aka || '').trim() && !pl.kind && pl.accuracy !== 'unmappable'
  && (pl.lat == null || /OpenStreetMap|Built-in list/.test(pl.geoSource || ''));
// People and places made since the program opened: a typo corrected straight away may never have
// been saved in a letter, so these are checked on every letter save too.
const FRESH = { people: new Set(), places: new Set() };
async function dropLeftovers(letters) {
  const gone = { people: new Set(FRESH.people), places: new Set(FRESH.places) };
  for (const l of letters) {
    const before = LINKS.get(l.id), now = linksOf(l);
    LINKS.set(l.id, now);
    if (!before) continue;
    for (const k of ['people', 'places']) for (const id of before[k]) if (!now[k].has(id)) gone[k].add(id);
  }
  const ops = [], names = [];
  for (const id of gone.people) {
    const p = S.people.get(id);
    if (p && onlyAName(p) && !p.living && !personInUse(id)) { ops.push({ store: 'people', deleteId: id }); names.push(p.name); }
  }
  for (const id of gone.places) {
    const pl = S.places.get(id);
    if (pl && onlyAPlaceName(pl) && !placeInUse(id)) { ops.push({ store: 'places', deleteId: id }); names.push(pl.name); }
  }
  if (!ops.length) return;
  for (const op of ops) FRESH[op.store].delete(op.deleteId);
  await saveMany(ops);
  toast(`No longer in any letter, so removed from the list: ${names.map(n => `“${n}”`).join(', ')}.`, 'info', 5000);
}

// The API key is kept by Windows, encrypted, outside the archive; everything else is in the catalogue.
async function saveSettings() {
  const { apiKey, ...rest } = S.settings;
  await D['app:setApiKey'](apiKey || '');
  await track(db.put('meta', { ...rest, updated: Date.now() }));
}

async function refreshStatus() { S.status = await D['app:status'](); return S.status; }

// ---------------------------------------------------------------------------
// Helpers over the data
// ---------------------------------------------------------------------------
const pagesOf = l => (l.pageIds || []).map(id => S.pages.get(id)).filter(Boolean);
const personName = id => S.people.get(id)?.name || '';
const placeName = id => S.places.get(id)?.name || '';
const sortedLetters = () => [...S.letters.values()].sort((a, b) => naturalCompare(a.ref, b.ref));

function letterTitle(l) {
  if (l.title) return l.title;
  const from = personName(l.fromId), to = (l.toIds || []).map(personName).filter(Boolean).join(' & ');
  if (from || to) return `${from || 'Unknown'} to ${to || 'unknown'}`;
  return 'Untitled letter';
}

function letterText(l) {
  return pagesOf(l).map(p => p.transcription || '').filter(Boolean).join('\n\n');
}

function letterProgress(l) {
  const ps = pagesOf(l);
  const checked = ps.filter(p => p.status === 'checked').length;
  const started = ps.filter(p => (p.transcription || '').trim()).length;
  const ai = ps.filter(p => p.status === 'ai').length;
  let key = 'none';
  if (ps.length && checked === ps.length) key = 'checked';
  else if (ai) key = 'ai';
  else if (started) key = 'typed';
  return { total: ps.length, checked, started, key };
}

function nextRef() {
  let max = 0;
  for (const l of S.letters.values()) {
    const m = String(l.ref || '').match(/(\d+)/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'L' + String(max + 1).padStart(3, '0');
}

function findByName(map, name) {
  const n = name.trim().toLowerCase();
  for (const v of map.values()) {
    if (v.name.trim().toLowerCase() === n) return v;
    if ((v.aka || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).includes(n)) return v;
  }
  return null;
}

// Returns the id for a person/place name, creating a new record when needed.
async function resolveName(kind, name) {
  name = (name || '').trim();
  if (!name) return null;
  const map = kind === 'person' ? S.people : S.places;
  const found = findByName(map, name);
  if (found) return found.id;
  const rec = kind === 'person'
    ? { id: uid('p_'), name, aka: '', relationship: '', rank: '', serviceNumber: '', unit: '', lifeDates: '', notes: '', created: Date.now() }
    : { id: uid('pl_'), name, lat: null, lng: null, notes: '', created: Date.now(), ...(POSTAL_RE.test(name) ? { kind: 'postal' } : {}) };
  await save(kind === 'person' ? 'people' : 'places', rec);
  FRESH[kind === 'person' ? 'people' : 'places'].add(rec.id);
  return rec.id;
}

const freshPerson = p => { FRESH.people.add(p.id); return p; };
// ---------- People: telling them apart, and never adding the same person twice ----------
const newPerson = name => freshPerson({ id: uid('p_'), name, aka: '', relationship: '', rank: '', serviceNumber: '', unit: '', lifeDates: '', notes: '', created: Date.now() });
const personDetails = p => [p.relationship, p.lifeDates, [p.rank, p.unit].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
const hasNamesake = p => [...S.people.values()].some(q => q.id !== p.id && normName(q.name) === normName(p.name));
// The name to show, with something to tell namesakes apart ("Thomas Hughes (1888–1961)").
function personLabel(id) {
  const p = S.people.get(id);
  if (!p) return '';
  if (!hasNamesake(p)) return p.name;
  const hint = p.lifeDates || p.relationship || [p.rank, p.unit].filter(Boolean).join(', ') || p.aka;
  return hint ? `${p.name} (${hint})` : p.name;
}
function personCount(id) {
  let n = 0;
  for (const l of S.letters.values()) if (l.fromId === id || (l.toIds || []).includes(id) || (l.peopleIds || []).includes(id)) n++;
  return n;
}
const lettersWord = n => `${n} letter${n === 1 ? '' : 's'}`;
function personOption(p, n) {
  return `<strong>${esc(p.name)}</strong>${p.aka ? ` <span class="muted">(${esc(p.aka)})</span>` : ''}${p.living ? ' <span class="badge">living</span>' : ''}
    <span class="muted small pk-sub">${esc(personDetails(p) || 'no details yet')} · ${lettersWord(personCount(p.id))}</span>`;
}

// Choosing a person by typing. Shows who already matches (including "did you mean" for
// nicknames, initials and slips), warns about family words like "Mother", and only adds a new
// person when asked to. Stores people by their id, so namesakes are never mixed up.
function personPicker(container, { ids = [], single = false, placeholder = 'Type a name…', allowNew = true, onChange }) {
  let list = ids.filter(id => S.people.has(id));
  const draw = () => {
    const showInput = !single || !list.length;
    container.innerHTML = `<div class="chips picker">${list.map((id, i) => `<span class="chip"><a href="#/person/${id}" title="Open their page">${esc(personLabel(id))}</a><button type="button" aria-label="Remove ${esc(personName(id))}" data-i="${i}">×</button></span>`).join('')}
      ${showInput ? `<span class="pk-wrap"><input type="text" class="pk-input" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" autocomplete="off" role="combobox" aria-expanded="false"><span class="pk-menu" hidden role="listbox"></span></span>` : ''}</div>`;
    container.querySelectorAll('.chip button').forEach(b => b.addEventListener('click', () => { list.splice(Number(b.dataset.i), 1); onChange([...list]); draw(); container.querySelector('.pk-input')?.focus(); }));
    const input = container.querySelector('.pk-input');
    if (!input) return;
    const menu = container.querySelector('.pk-menu');
    let items = [], hi = -1;
    const mark = () => menu.querySelectorAll('.pk-item').forEach(b => { const on = Number(b.dataset.n) === hi; b.classList.toggle('hi', on); if (on) b.scrollIntoView({ block: 'nearest' }); });
    // The list floats over the page, below the box (or above it, near the bottom of the window),
    // so a scrolling panel or a dialog never cuts it off.
    const place = () => floatBelow(menu, input);
    const render = () => {
      const q = input.value.trim();
      items = []; hi = -1;
      if (!q) { menu.hidden = true; input.setAttribute('aria-expanded', 'false'); return; }
      const all = [...S.people.values()].filter(p => !list.includes(p.id));
      const { exact, near } = matchPeople(all, q);
      const lq = q.toLowerCase(), nq = normName(q);
      const shown = new Set([...exact, ...near]);
      const family = isFamilyWord(q);
      // A family word ("Mother") matches no name, so offer the people most often in the letters.
      const others = family ? all.filter(p => !shown.has(p)).sort((a, b) => personCount(b.id) - personCount(a.id) || naturalCompare(a.name, b.name)).slice(0, 10)
        : all.filter(p => !shown.has(p) && [p.name, p.aka || ''].some(x => x.toLowerCase().includes(lq) || (nq && normName(x).includes(nq)))).sort((a, b) => naturalCompare(a.name, b.name)).slice(0, 8);
      const row = p => { items.push({ id: p.id }); return `<button type="button" class="pk-item" data-n="${items.length - 1}" role="option">${personOption(p)}</button>`; };
      let html = '';
      if (family) html += `<span class="pk-note">“${esc(q)}” means different people in different letters. Choose who it is in this letter, or add them by their real name.</span>`;
      if (exact.length > 1) html += `<span class="pk-note">${exact.length} people are called “${esc(q)}”. Choose the right one.</span>`;
      html += exact.map(row).join('');
      if (near.length) html += '<span class="pk-head">Did you mean…</span>' + near.map(row).join('');
      if (others.length) html += (family ? '<span class="pk-head">People in the letters</span>' : exact.length || near.length ? '<span class="pk-head">Others</span>' : '') + others.map(row).join('');
      if (allowNew && !family) {
        items.push({ add: q });
        html += `<button type="button" class="pk-item pk-add" data-n="${items.length - 1}" role="option">＋ Add “${esc(q)}” as a new person${exact.length ? ' (someone else with this name)' : ''}${!q.includes(' ') ? '<span class="muted small pk-sub">A full name is best, e.g. “Tommy Hughes”, to tell people apart later. A nickname can go in “Also known as”.</span>' : ''}</button>`;
      }
      menu.innerHTML = html || '<span class="pk-note">No one in the archive by that name.</span>';
      menu.hidden = false; input.setAttribute('aria-expanded', 'true');
      menu._pos = place; place();
      // Enter picks the obvious choice only: a single exact match, or "add new" when nothing is close.
      if (exact.length === 1) hi = 0;
      else if (!exact.length && !near.length && !others.length && allowNew && !family) hi = items.length - 1;
      else if (!family && !exact.length && !near.length && others.length === 1) hi = 0;
      mark();
    };
    const pick = async n => {
      const it = items[n];
      if (!it) return;
      let id = it.id;
      if (it.add) { const rec = newPerson(it.add); await save('people', rec); id = rec.id; }
      list = single ? [id] : [...list, id];
      onChange([...list]); draw();
      container.querySelector('.pk-input')?.focus();
    };
    input.addEventListener('input', render);
    input.addEventListener('focus', () => { if (input.value.trim()) render(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (menu.hidden) render(); hi = Math.min(items.length - 1, hi + 1); mark(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); hi = Math.max(0, hi - 1); mark(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (hi >= 0) pick(hi); else if (input.value.trim()) { render(); toast('Choose who you mean from the list.', 'info', 3000); } }
      else if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); menu.hidden = true; }
      else if (e.key === 'Backspace' && !input.value && list.length && !single) { list.pop(); onChange([...list]); draw(); container.querySelector('.pk-input')?.focus(); }
    });
    menu.addEventListener('mousedown', e => { e.preventDefault(); const b = e.target.closest('.pk-item'); if (b) pick(Number(b.dataset.n)); });
    input.addEventListener('blur', () => setTimeout(() => { menu.hidden = true; input.setAttribute('aria-expanded', 'false'); }, 150));
  };
  draw();
}

// Float a suggestion list below its box (or above it, near the bottom of the window).
function floatBelow(menu, input) {
  const box = input.closest('.picker, .field') || input;
  const r = box.getBoundingClientRect(), ri = input.getBoundingClientRect();
  if (!ri.width) { menu.hidden = true; return; }
  const below = window.innerHeight - ri.bottom - 10, above = ri.top - 10;
  const up = below < 240 && above > below;
  Object.assign(menu.style, { position: 'fixed', left: Math.max(6, r.left) + 'px', minWidth: Math.min(Math.max(r.width, 300), window.innerWidth - 12) + 'px', width: 'max-content', maxWidth: 'min(520px, 94vw)', right: 'auto',
    top: up ? '' : (ri.bottom + 4) + 'px', bottom: up ? (window.innerHeight - ri.top + 4) + 'px' : '', maxHeight: Math.min(360, up ? above : below) + 'px' });
  // Keep it inside the window on the right
  const w = menu.getBoundingClientRect().width;
  if (w && Math.max(6, r.left) + w > window.innerWidth - 6) menu.style.left = Math.max(6, window.innerWidth - 6 - w) + 'px';
}
const movePickerMenus = () => document.querySelectorAll('.pk-menu:not([hidden]), .pf-list:not([hidden])').forEach(m => m._pos?.());
document.addEventListener('scroll', movePickerMenus, true);
window.addEventListener('resize', movePickerMenus);

// Turn a name (from the AI, or typed in a box) into a person, asking when it isn't clear:
// several people with that name, a similar name already listed, or a family word like "Mother".
// Resolves to a person id, or null if the user leaves it out.
async function choosePerson(name, { context = '' } = {}) {
  name = String(name || '').trim();
  if (!name) return null;
  const { exact, near } = matchPeople([...S.people.values()], name);
  const family = isFamilyWord(name);
  if (exact.length === 1 && !family) return exact[0].id;
  if (!exact.length && !near.length && !family) { const rec = newPerson(name); await save('people', rec); return rec.id; }
  return new Promise(resolve => {
    const opts = [...exact, ...near];
    const where = context ? ` in ${context}` : '';
    const heading = family ? `Who is “${name}”${where}?` : exact.length > 1 ? `Which ${name}?` : `Is “${name}” someone already in the archive?`;
    const intro = family ? `Letters call family members “${name}”, and it means different people in different letters. Choose who it is${where}, or add them by their real name.`
      : exact.length > 1 ? `${exact.length} people in the archive are called ${name}. Choose the right one${where}.`
      : 'These people have a similar name (a nickname, an initial or a different spelling). If it is one of them, choose them; otherwise add a new person.';
    const m = modal(`<h2>${esc(heading)}</h2><p class="muted">${esc(intro)}</p>
      ${opts.length ? `<div class="pick-list">${opts.map(p => `<button type="button" class="pick-person" data-id="${p.id}">${personOption(p)}</button>`).join('')}</div>` : ''}
      <div class="field"><span class="label">${opts.length ? 'Or someone else already in the archive' : 'Someone already in the archive'}</span><div id="cp-other"></div></div>
      <form class="row cp-new" id="cp-new"><label>Or add a new person<input id="cp-name" value="${esc(family ? '' : name)}" placeholder="Their full name, e.g. Mary Hughes"></label><button class="btn">Add</button></form>
      <div class="modal-actions"><button type="button" class="btn" data-skip>Leave this name out</button></div>`);
    let done = false;
    const finish = v => { if (done) return; done = true; m.close(); resolve(v); };
    m.el.querySelectorAll('.pick-person').forEach(b => b.addEventListener('click', () => finish(b.dataset.id)));
    personPicker(m.el.querySelector('#cp-other'), { ids: [], single: true, allowNew: false, placeholder: 'Type a name…', onChange: ids => ids[0] && finish(ids[0]) });
    m.el.querySelector('#cp-new').onsubmit = async e => {
      e.preventDefault();
      const n = m.el.querySelector('#cp-name').value.trim();
      if (!n) return;
      if (isFamilyWord(n)) { toast('Please use their real name, e.g. “Mary Hughes”, so they can be told apart from others.', 'error', 6000); return; }
      const rec = newPerson(n); await save('people', rec); finish(rec.id);
    };
    m.el.querySelector('[data-skip]').onclick = () => finish(null);
    const watch = new MutationObserver(() => { if (!document.body.contains(m.el)) { watch.disconnect(); if (!done) { done = true; resolve(null); } } });
    watch.observe(document.body, { childList: true });
  });
}

// Move every letter from one person to another and combine what is known about them.
async function mergePeople(from, into) {
  const swap = x => (x === from.id ? into.id : x);
  const ops = [];
  for (const l of S.letters.values()) {
    const before = JSON.stringify([l.fromId, l.toIds, l.peopleIds]);
    l.fromId = swap(l.fromId);
    l.toIds = [...new Set((l.toIds || []).map(swap))];
    l.peopleIds = [...new Set((l.peopleIds || []).map(swap))].filter(x => x !== l.fromId);
    if (JSON.stringify([l.fromId, l.toIds, l.peopleIds]) !== before) ops.push({ store: 'letters', value: l });
  }
  const akas = [...(into.aka || '').split(','), ...(from.name !== into.name ? [from.name] : []), ...(from.aka || '').split(',')].map(s => s.trim()).filter(Boolean);
  into.aka = [...new Set(akas)].join(', ');
  for (const k of ['relationship', 'rank', 'serviceNumber', 'unit', 'lifeDates']) if (!into[k] && from[k]) into[k] = from[k];
  if (from.living) into.living = true;
  if (from.notes) into.notes = [into.notes, from.notes].filter(Boolean).join('\n\n');
  if ((from.addresses || []).length) into.addresses = [...(into.addresses || []), ...from.addresses];
  if ((from.todo || []).length) into.todo = [...(into.todo || []), ...from.todo];
  if (from.photoFile && !into.photoFile) { into.photoFile = from.photoFile; into.photoSha256 = from.photoSha256; into.photoSize = from.photoSize; }
  ops.push({ store: 'people', value: into }, { store: 'people', deleteId: from.id });
  await saveMany(ops);
}

// A person with only a name: nothing would be lost by removing them.
const onlyAName = p => !['aka', 'relationship', 'rank', 'serviceNumber', 'unit', 'lifeDates', 'notes'].some(k => String(p[k] || '').trim()) && !(p.addresses || []).length && !(p.todo || []).length && !p.photoFile;

// Living people: their own details stay out of everything shared (exports, booklets, Word).
const isLiving = id => !!S.people.get(id)?.living;
const LIVING_ADDR = '[address left out: a living person]';
const shareFromAddress = l => (isLiving(l.fromId) && l.fromAddress ? LIVING_ADDR : l.fromAddress);
const shareToAddress = l => ((l.toIds || []).some(isLiving) && l.toAddress ? LIVING_ADDR : l.toAddress);

function lettersForPerson(id) {
  const wrote = [], received = [], mentioned = [];
  for (const l of sortedLetters()) {
    if (l.fromId === id) wrote.push(l);
    if ((l.toIds || []).includes(id)) received.push(l);
    if ((l.peopleIds || []).includes(id)) mentioned.push(l);
  }
  return { wrote, received, mentioned };
}

function lettersForPlace(id) {
  return sortedLetters().filter(l => l.placeId === id || l.toPlaceId === id || (l.placeIds || []).includes(id));
}

function allTags() {
  const set = new Set();
  for (const l of S.letters.values()) for (const t of l.tags || []) set.add(t);
  return [...set].sort(naturalCompare);
}

// Scans are ordinary files in the archive folder, served to the window as archive://local/<path>.
function imageUrl(page, kind = 'image') {
  if (kind === 'thumb') return `archive://local/thumbs/${encodeURIComponent(page.id.replace(/[^A-Za-z0-9-]+/g, '-'))}.jpg?v=${page.thumbV || 0}`;
  const f = page.viewFile || page.file;
  if (!f) return '';
  return 'archive://local/' + f.split('/').map(encodeURIComponent).join('/') + '?v=' + (page.sha256 || '').slice(0, 8);
}

async function imageBlob(page) {
  const res = await fetch(imageUrl(page));
  if (!res.ok) throw new Error(`The scan ${page.file} could not be read from the archive folder.`);
  return res.blob();
}


// Make sure a letter's scans carry its reference and page order in their file names.
async function tidyFiles(l) {
  try {
    const changed = await D['files:tidyLetter'](l);
    for (const p of changed) { const cur = S.pages.get(p.id); if (cur) cur.file = p.file; }
  } catch (e) { toast('Could not rename the scan files: ' + e.message, 'error', 8000); }
}

// ---------------------------------------------------------------------------
// Small UI pieces
// ---------------------------------------------------------------------------
function toast(msg, kind = 'info', ms = 4000) {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  el.title = 'Click to close';
  el.onclick = () => el.remove();
  box.appendChild(el);
  setTimeout(() => el.classList.add('show'), 10);
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, ms);
}

function modal(html, { wide = false, onClose = null } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(wrap);
  let open = true;
  const close = () => { if (!open) return; open = false; wrap.remove(); document.removeEventListener('keydown', onKey); onClose?.(); };
  // Escape closes only the window on top, not every window open behind it
  function onKey(e) { if (e.key === 'Escape' && [...document.querySelectorAll('.modal-backdrop')].pop() === wrap) close(); }
  wrap.addEventListener('click', e => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', onKey);
  return { el: wrap.querySelector('.modal'), close };
}

// The little "i" beside a box: click for a short explanation.
const infoBtn = key => (HELP[key] ? `<button type="button" class="info-btn" tabindex="-1" data-info="${key}" aria-label="What is “${esc(HELP[key][0])}”?">i</button>` : '');
function showInfo(btn) {
  document.querySelector('.info-pop')?.remove();
  const [title, text] = HELP[btn.dataset.info] || [];
  if (!title) return;
  const pop = document.createElement('div');
  pop.className = 'info-pop';
  pop.setAttribute('role', 'dialog');
  pop.innerHTML = `<strong>${esc(title)}</strong><p>${esc(text)}</p><button type="button" class="btn small">OK</button>`;
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left - 12)) + 'px';
  pop.style.top = (r.bottom + h + 12 < window.innerHeight ? r.bottom + 6 : Math.max(8, r.top - h - 6)) + 'px';
  const close = () => { pop.remove(); document.removeEventListener('mousedown', away, true); document.removeEventListener('keydown', esc1, true); };
  const away = e => { if (!pop.contains(e.target) && !e.target.closest('.info-btn')) close(); };
  const esc1 = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); } };
  pop.querySelector('button').onclick = () => { close(); btn.focus(); };
  document.addEventListener('mousedown', away, true);
  document.addEventListener('keydown', esc1, true);
  pop.querySelector('button').focus();
}
document.addEventListener('click', e => {
  const b = e.target.closest('.info-btn');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  if (document.querySelector('.info-pop')) { document.querySelector('.info-pop').remove(); }
  showInfo(b);
}, true);

function confirmBox(message, { ok = 'Yes', cancel = 'Cancel', danger = false } = {}) {
  return new Promise(resolve => {
    const m = modal(`<p class="confirm-msg">${esc(message)}</p>
      <div class="modal-actions"><button class="btn" data-no>${esc(cancel)}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-yes>${esc(ok)}</button></div>`, { onClose: () => resolve(false) });
    m.el.querySelector('[data-yes]').onclick = () => { resolve(true); m.close(); };
    m.el.querySelector('[data-no]').onclick = () => { resolve(false); m.close(); };
  });
}

// ---------- Glossary, reading view ----------
function glossaryEntries() {
  const own = (S.settings.glossary || []).filter(g => g.term && g.meaning).map(g => [g.term, g.meaning]);
  const map = new Map();
  for (const [t, m] of [...GLOSSARY, ...own]) map.set(t.toLowerCase(), [t, m]);
  return map;
}

let glossaryRe = null, glossaryKey = '';
function glossaryRegex() {
  const key = JSON.stringify(S.settings.glossary || []);
  if (glossaryRe && key === glossaryKey) return glossaryRe;
  const terms = [...glossaryEntries().values()].map(([t]) => t).sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  glossaryKey = key;
  glossaryRe = new RegExp(`(^|[^A-Za-z0-9])(${terms.join('|')})(?=$|[^A-Za-z0-9])`, 'g');
  return glossaryRe;
}

// The folder name a reference becomes (must match safeName in electron/archive.js).
const folderName = s => String(s || 'X').trim().replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'X';
const hasPrivate = t => /\[private\]/i.test(t || '');

// Remove private passages (used for every export and the booklet).
function publicText(t) { return String(t || '').replace(/\[private\][\s\S]*?(\[\/private\]|$)/gi, '[passage left out]'); }

// A tidy reading version: marks turned into plain typography, glossary terms explained on hover.
function readingHtml(text) {
  if (!text.trim()) return '<p class="muted">Nothing typed on this page yet.</p>';
  const entries = glossaryEntries();
  let h = esc(text);
  h = h.replace(/\[crossed out: ([^\]]*)\]/g, '<del>$1</del>')
    .replace(/\[inserted: ([^\]]*)\]/g, '<ins>$1</ins>')
    .replace(/(^|\s)_([^_\n]+)_/g, '$1<u>$2</u>')
    .replace(/\[margin: ([^\]]*)\]/g, '<span class="margin-note">$1</span>')
    .replace(/\[private\]([\s\S]*?)(\[\/private\]|$)/g, '<span class="private" title="Private: left out of exports">$1</span>')
    .replace(/\[(illegible|censored|\?)\]/g, (m, w) => `<span class="mark">${w === '?' ? '?' : w}</span>`);
  // Explain glossary terms, but not inside the tags just added.
  h = h.split(/(<[^>]+>)/).map(part => part.startsWith('<') ? part : part.replace(glossaryRegex(), (m, pre, term) => {
    const e = entries.get(term.toLowerCase());
    return e ? `${pre}<abbr title="${esc(e[1])}">${term}</abbr>` : m;
  })).join('');
  return h.split(/\n{2,}/).map(par => `<p>${par.replace(/\n/g, '<br>')}</p>`).join('');
}

async function explainSelection() {
  const sel = String(window.getSelection() || '').trim();
  if (!sel) { toast('Select a word or phrase in the reading view first.'); return; }
  const known = glossaryEntries().get(sel.toLowerCase());
  if (known) { showExplain(sel, known[1], false); return; }
  if (!S.settings.apiKey) { needKey(); return; }
  toast('Asking the AI…', 'info', 2000);
  try { showExplain(sel, await explainTerm(S.settings, sel, ''), true); } catch (e) { toast(e.message, 'error', 8000); }
}

function showExplain(term, meaning, offerSave) {
  const m = modal(`<h2>${esc(term)}</h2><p>${esc(meaning)}</p>
    <div class="modal-actions"><button class="btn" data-close>Close</button>${offerSave ? '<button class="btn primary" id="g-save">Add to the glossary</button>' : ''}</div>`);
  m.el.querySelector('#g-save')?.addEventListener('click', async () => {
    S.settings.glossary = [...(S.settings.glossary || []), { term, meaning }];
    await saveSettings(); m.close(); toast('Added to the glossary.', 'success');
  });
}

// ---------- History of a record ----------
async function showHistory(store, rec, render, onRestore) {
  const list = await db.history(store, rec.id);
  const m = modal(`<h2>Earlier versions</h2>
    ${list.length ? `<p class="muted">The program keeps an earlier version every time something is changed (one per ten minutes of editing). Restoring a version keeps the current one in this list too.</p>
    <div class="hist">${list.map(h => `<details><summary>${new Date(h.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}${h.note ? ` <span class="muted">· ${esc(h.note)}</span>` : ''}</summary>
      ${h.data ? render(h.data) : '<p class="muted">(empty)</p>'}<button class="btn small" data-hid="${h.hid}">Restore this version</button></details>`).join('')}</div>`
    : '<p class="muted">No earlier versions yet. They appear here once you make changes.</p>'}
    <div class="modal-actions"><button class="btn" data-close>Close</button></div>`, { wide: true });
  m.el.querySelectorAll('[data-hid]').forEach(b => b.onclick = async () => {
    const h = list.find(x => String(x.hid) === b.dataset.hid);
    if (!h?.data) return;
    const restored = { ...h.data, _note: 'Before restoring an earlier version' };
    await save(store, restored);
    m.close();
    toast('Earlier version restored.', 'success');
    onRestore(MAPS[store].get(rec.id));
  });
}

function statusBadge(key, text) {
  return `<span class="badge st-${key}">${esc(text || STATUS[key].short)}</span>`;
}

function letterLink(l) {
  return `<a href="#/letter/${l.id}" class="letter-link"><span class="ref">${esc(l.ref)}</span> ${esc(letterTitle(l))}${l.date ? ` <span class="muted">· ${esc(formatDate(l.date, l.dateApprox))}</span>` : ''}</a>`;
}

function letterList(list, empty = 'None yet.') {
  if (!list.length) return `<p class="muted">${empty}</p>`;
  return `<ul class="plain-list">${list.map(l => `<li>${letterLink(l)}</li>`).join('')}</ul>`;
}

// Chip input for several names (people, places or tags).
// container gets: chips + an input with suggestions. onChange(names[]) is called with the full list.
function chipInput(container, { values, suggestions, placeholder, onChange }) {
  let list = [...values];
  const listId = 'dl-' + Math.random().toString(36).slice(2);
  const draw = () => {
    container.innerHTML = `<div class="chips">${list.map((v, i) => `<span class="chip">${esc(v)}<button type="button" aria-label="Remove ${esc(v)}" data-i="${i}">×</button></span>`).join('')}
      <input type="text" list="${listId}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}"></div>
      <datalist id="${listId}">${suggestions().filter(s => !list.includes(s)).map(s => `<option value="${esc(s)}">`).join('')}</datalist>`;
    const input = container.querySelector('input');
    const add = () => {
      const parts = input.value.split(/[;\n]/).map(s => s.trim()).filter(Boolean);
      let changed = false;
      for (const v of parts) if (!list.some(x => x.toLowerCase() === v.toLowerCase())) { list.push(v); changed = true; }
      input.value = '';
      if (changed) { onChange(list); draw(); container.querySelector('input').focus(); }
    };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ';') { e.preventDefault(); add(); }
      if (e.key === 'Backspace' && !input.value && list.length) { list.pop(); onChange(list); draw(); container.querySelector('input').focus(); }
    });
    input.addEventListener('change', add);
    input.addEventListener('blur', () => { if (input.value.trim()) add(); });
    container.querySelectorAll('.chip button').forEach(b => b.addEventListener('click', () => {
      list.splice(Number(b.dataset.i), 1);
      onChange(list);
      draw();
    }));
  };
  draw();
}

// ---------------------------------------------------------------------------
// Layout and routing
// ---------------------------------------------------------------------------
const NAV = [
  ['letters', 'Letters'],
  ['people', 'People'],
  ['places', 'Places & map'],
  ['timeline', 'Timeline'],
  ['export', 'Export & backup'],
  ['settings', 'Settings'],
  ['help', 'Help'],
];

function shell() {
  document.getElementById('app').innerHTML = `
    <header class="topbar no-print">
      <a href="#/letters" class="brand"><span class="brand-mark">✉</span> Wartime Letters Archive</a>
      <nav>${NAV.map(([k, t]) => `<a href="#/${k}" data-nav="${k}">${t}</a>`).join('')}</nav>
      <span class="tb-right"><span id="ai-chip"></span><span id="inbox-chip"></span><span id="bk-chip"></span>
      <span id="save-state" class="save-state saved" title="Everything is saved as you go">✓ Saved</span></span>
    </header>
    <main id="main"></main>
    <div id="toasts" class="no-print"></div>`;
  // Let the letter page fit the window below the top bar, however tall the bar is
  const bar = document.querySelector('.topbar');
  if (bar && window.ResizeObserver) new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', bar.offsetHeight + 'px')).observe(bar);
}

let cleanup = null;
let currentView = null;

function route() {
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  const hash = location.hash.replace(/^#\/?/, '') || 'letters';
  const [path, query = ''] = hash.split('?');
  const [view, id] = path.split('/');
  const params = new URLSearchParams(query);
  if (!S.status.archivePath && S.status.lockedArchive && view !== 'setup') { currentView = 'locked'; viewLocked(document.getElementById('main')); return; }
  if (!S.status.archivePath && view !== 'setup') { location.hash = '#/setup'; return; }
  currentView = view;
  document.querySelectorAll('[data-nav]').forEach(a => {
    const k = a.dataset.nav;
    a.classList.toggle('active', k === view || (k === 'letters' && view === 'letter') || (k === 'people' && (view === 'person' || view === 'conversation')) || (k === 'places' && view === 'place') || (k === 'export' && view === 'print'));
  });
  const main = document.getElementById('main');
  main.className = 'view-' + view;
  const views = { setup: viewSetup, conversation: viewConversation, letters: viewLetters, letter: viewLetter, people: viewPeople, person: viewPerson, places: viewPlaces, place: viewPlace, timeline: viewTimeline, export: viewExport, print: viewPrint, settings: viewSettings, help: viewHelp };
  (views[view] || viewLetters)(main, id, params);
  drawBackupChip();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Letters list (home)
// ---------------------------------------------------------------------------
const listState = { q: '', person: '', place: '', year: '', tag: '', status: '', sort: 'ref', folder: '' };
try { Object.assign(listState, JSON.parse(sessionStorage.getItem('listState') || '{}')); } catch { /* ignore */ }

// ---------- Folders ----------
// Folders Katy makes to group letters, usually one per serviceman. Each letter is in one folder at
// most (letter.folderId); the folders themselves ({ id, name }) are kept with the settings, in the
// catalogue, so they are backed up with everything else. Deleting a folder never deletes letters.
// listState.folder: '' = the folders, with the letters not yet in one; '_all' = every letter;
// '_none' = only letters not in a folder; otherwise a folder's id.
const allFolders = () => (S.settings.folders || []).slice().sort((a, b) => naturalCompare(a.name, b.name));
const folderById = id => (S.settings.folders || []).find(f => f.id === id) || null;
const folderOf = l => (l.folderId && folderById(l.folderId)) || null;
const folderLetters = id => [...S.letters.values()].filter(l => (id === '_none' ? !folderOf(l) : l.folderId === id));
async function saveFolders(list) { S.settings.folders = list; await saveSettings(); }
// The serviceman a folder is for: the one writer of all its letters that have a writer.
function folderWriter(id) {
  const ws = new Set(folderLetters(id).map(l => l.fromId).filter(Boolean));
  return ws.size === 1 ? [...ws][0] : null;
}
// His letters that aren't in any folder yet (and weren't turned down for this one).
function folderMissing(id) {
  const w = folderWriter(id);
  return w ? [...S.letters.values()].filter(l => l.fromId === w && !folderOf(l) && l.notForFolder !== id) : [];
}
const anyFilter = () => !!(listState.q.trim() || listState.person || listState.place || listState.year || listState.tag || listState.status);
// Letters ticked on the Letters page
const ticked = new Set();

function whenText(t) {
  if (!t) return 'never';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function backupBanner() {
  const st = S.status;
  const out = [];
  if (st.fileProblems?.length) out.push(`<div class="banner error no-print"><strong>${st.fileProblems.length} scan file${st.fileProblems.length === 1 ? ' is' : 's are'} missing or damaged</strong> in the archive folder. <a href="#/export">See which, and how to get them back from a backup</a>.</div>`);
  if (st.conflicts?.length) out.push(`<div class="banner error no-print"><strong>OneDrive has made a duplicate copy of the catalogue</strong> (${st.conflicts.map(esc).join(', ')}). This usually means the archive was changed on two computers. Your letters are still in <code>catalogue.sqlite</code>, which is the one the program uses. Please don't delete anything; check that recent changes are there, and ask for help if any are missing.</div>`);
  if (!S.letters.size) return out.join('');
  if (!st.backupPath) out.push(`<div class="banner warn no-print">No backup folder is set, so nothing is being backed up. <a href="#/export">Choose a backup folder</a>.</div>`);
  else if (st.lastBackupError) out.push(`<div class="banner warn no-print">The last backup did not work: ${esc(st.lastBackupError)} <a href="#/export">Check the backup settings</a>.</div>`);
  else if (!st.lastBackup) out.push(`<div class="banner info no-print">No backup has been made yet. One is made a few minutes after a letter is added, and every day after that. <a href="#/export">Back up now</a>.</div>`);
  else if (Date.now() - st.lastBackup > 3 * 86400000) out.push(`<div class="banner warn no-print">The last backup was ${whenText(st.lastBackup)}. <a href="#/export">Back up now</a>.</div>`);
  return out.join('');
}

function backupChip() {
  const st = S.status;
  if (st.backupRunning) return '<span class="bk-chip running">Backing up…</span>';
  if (!st.backupPath) return '<a href="#/export" class="bk-chip warn">No backup folder</a>';
  const stale = (st.lastBackup && Date.now() - st.lastBackup > 3 * 86400000) || st.lastBackupError;
  return `<a href="#/export" class="bk-chip ${stale ? 'warn' : ''}" title="Backups go to ${esc(st.backupPath)}">${st.lastBackup ? `Backed up ${whenText(st.lastBackup)}` : 'Not backed up yet'}</a>`;
}
// New scans waiting in "Letter scans to add".
function inboxNote() {
  const n = S.inboxCount || 0;
  if (!n) return '';
  return `<div class="banner info inbox-banner no-print"><span><strong>${n} new scan${n === 1 ? '' : 's'}</strong> waiting in “Letter scans to add”.</span>
    <button type="button" class="btn primary small" data-inbox-add>Add ${n === 1 ? 'it' : 'them'} as a letter</button></div>`;
}
function drawInboxChip() {
  const el = document.getElementById('inbox-chip');
  if (!el) return;
  const n = S.inboxCount || 0;
  el.innerHTML = n ? `<button type="button" class="bk-chip inbox" data-inbox-add title="Scans waiting in “Letter scans to add”">${n} new scan${n === 1 ? '' : 's'}</button>` : '';
}
document.addEventListener('click', e => { const x = e.target.closest('a[data-ext]'); if (x) { e.preventDefault(); D['app:openExternal'](x.dataset.ext); } });
document.addEventListener('click', e => { if (e.target.closest('[data-inbox-add]')) { e.preventDefault(); openImport(null, { fromInbox: true }); } });
function drawBackupChip() { const el = document.getElementById('bk-chip'); if (el) el.innerHTML = backupChip(); }

function snippet(text, q) {
  if (!q) return '';
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return '';
  const start = Math.max(0, i - 60), end = Math.min(text.length, i + q.length + 80);
  const before = esc(text.slice(start, i)), hit = esc(text.slice(i, i + q.length)), after = esc(text.slice(i + q.length, end));
  return `<p class="snippet">${start > 0 ? '…' : ''}${before}<mark>${hit}</mark>${after}${end < text.length ? '…' : ''}</p>`;
}

function filterLetters() {
  const q = listState.q.trim().toLowerCase();
  const fv = listState.folder, home = !fv && (S.settings.folders || []).length && !anyFilter();
  let out = [...S.letters.values()].filter(l => {
    if (home && folderOf(l)) return false; // the front page shows folders, and the letters not in one
    if (fv && fv !== '_all' && (fv === '_none' ? folderOf(l) : l.folderId !== fv)) return false;
    if (listState.person && !(l.fromId === listState.person || (l.toIds || []).includes(listState.person) || (l.peopleIds || []).includes(listState.person))) return false;
    if (listState.place && !(l.placeId === listState.place || l.toPlaceId === listState.place || (l.placeIds || []).includes(listState.place))) return false;
    if (listState.year && !(l.date || '').startsWith(listState.year)) return false;
    if (listState.tag && !(l.tags || []).includes(listState.tag)) return false;
    if (listState.status && letterProgress(l).key !== listState.status) return false;
    if (q) {
      const hay = [l.ref, l.title, l.summary, l.notes, l.censor, l.condition, l.type, l.provenance, l.physicalLocation, l.fpo, personName(l.fromId), placeName(l.placeId), placeName(l.toPlaceId),
        ...(l.toIds || []).map(personName), ...(l.peopleIds || []).map(personName), ...(l.placeIds || []).map(placeName), ...(l.tags || []), letterText(l), formatDate(l.date)]
        .join(' \n ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const by = {
    ref: (a, b) => naturalCompare(a.ref, b.ref),
    date: (a, b) => (a.date || '9999').localeCompare(b.date || '9999') || naturalCompare(a.ref, b.ref),
    updated: (a, b) => (b.updated || 0) - (a.updated || 0),
  }[listState.sort] || ((a, b) => naturalCompare(a.ref, b.ref));
  return out.sort(by);
}

// "Put in a folder…" for the ticked letters: a new folder (its name suggested from the writer, when
// they're all from one man) or one already made. A letter is in one folder at most, so any already
// in another folder move, and the window says so first.
function putInFolder(letters, done) {
  const fs = allFolders();
  const writers = new Set(letters.map(l => l.fromId).filter(Boolean));
  const suggest = writers.size === 1 && letters.every(l => l.fromId) ? personName([...writers][0]) : '';
  const m = modal(`<h2>Put ${letters.length} letter${letters.length === 1 ? '' : 's'} in a folder ${infoBtn('folders')}</h2>
    ${fs.length ? `<p class="muted small">Choose a folder:</p><div class="pf-choices">${fs.map(f => `<button type="button" class="btn" data-to="${f.id}">📁 ${esc(f.name)} <span class="muted small">${folderLetters(f.id).length}</span></button>`).join('')}</div>
      <p class="muted small">or make a new one:</p>` : ''}
    <form id="nf"><label>New folder <input id="nf-name" value="${esc(suggest)}" placeholder="e.g. Albert Hughes" autocomplete="off"></label>
      <p class="small" id="nf-move"></p>
      <div class="modal-actions"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" id="nf-go">Make the folder and put them in</button></div></form>`);
  const moving = to => letters.filter(l => folderOf(l) && l.folderId !== to);
  const note = to => {
    const mv = moving(to);
    if (!mv.length) return '';
    const from = [...new Set(mv.map(l => folderOf(l).name))];
    return `${mv.length === letters.length && mv.length > 1 ? 'All of these are' : mv.length === 1 ? `${esc(mv[0].ref)} is` : `${mv.length} of these are`} in ${from.map(n => `“${esc(n)}”`).join(', ')}, and will move (a letter is in one folder only).`;
  };
  m.el.querySelector('#nf-move').innerHTML = note('_new');
  const finish = async (folder, isNew) => {
    const mv = moving(folder.id).length;
    for (const l of letters) { l.folderId = folder.id; delete l.notForFolder; }
    await saveMany(letters.map(l => ({ store: 'letters', value: l })));
    m.close();
    toast(`${letters.length} letter${letters.length === 1 ? '' : 's'} ${isNew ? 'put in the new folder' : 'put in'} “${folder.name}”${mv ? ` (${mv} moved from another folder)` : ''}.`, 'success', 5000);
    done?.();
  };
  m.el.querySelectorAll('[data-to]').forEach(b => {
    b.onmouseenter = () => { m.el.querySelector('#nf-move').innerHTML = note(b.dataset.to); };
    b.onclick = async () => {
      const f = folderById(b.dataset.to);
      const mv = moving(f.id);
      if (mv.length && !await confirmBox(`${mv.length === 1 ? `${mv[0].ref} is` : `${mv.length} of these letters are`} already in another folder. Move ${mv.length === 1 ? 'it' : 'them'} to “${f.name}”?`, { ok: 'Move' })) return;
      finish(f, false);
    };
  });
  m.el.querySelector('#nf').onsubmit = async e => {
    e.preventDefault();
    const name = m.el.querySelector('#nf-name').value.trim();
    if (!name) { m.el.querySelector('#nf-name').focus(); return; }
    const same = allFolders().find(f => f.name.toLowerCase() === name.toLowerCase());
    if (same) return finish(same, false);
    const f = { id: uid('fd_'), name, created: Date.now() };
    await saveFolders([...(S.settings.folders || []), f]);
    finish(f, true);
  };
  setTimeout(() => { const i = m.el.querySelector('#nf-name'); i.focus(); i.select(); }, 50);
}

function viewLetters(main) {
  const years = [...new Set([...S.letters.values()].map(l => (l.date || '').slice(0, 4)).filter(Boolean))].sort();
  const people = [...S.people.values()].sort((a, b) => naturalCompare(a.name, b.name));
  const places = [...S.places.values()].sort((a, b) => naturalCompare(a.name, b.name));
  const tags = allTags();
  const opt = (v, t, sel) => `<option value="${esc(v)}" ${sel === v ? 'selected' : ''}>${esc(t)}</option>`;

  main.innerHTML = `
    ${backupBanner()}
    ${inboxNote()}
    <div class="page-head">
      <h1>Letters <span class="count">${S.letters.size}</span></h1>
      <span class="row">${S.letters.size ? '<button class="btn" id="batch-ai" title="AI drafts for every scan not started yet, in the letters shown">✨ AI drafts…</button>' : ''}<button class="btn primary big" id="add-letters">+ Add a letter</button></span>
    </div>
    ${S.letters.size ? `
    <div class="filters">
      <input type="search" id="f-q" placeholder="Search words in letters, names, places…" value="${esc(listState.q)}" aria-label="Search">
      <select id="f-person" aria-label="Person"><option value="">Anyone</option>${people.map(p => opt(p.id, personLabel(p.id), listState.person)).join('')}</select>
      <select id="f-place" aria-label="Place"><option value="">Any place</option>${places.map(p => opt(p.id, p.name, listState.place)).join('')}</select>
      <select id="f-year" aria-label="Year"><option value="">Any year</option>${years.map(y => opt(y, y, listState.year)).join('')}</select>
      <select id="f-tag" aria-label="Tag"><option value="">Any tag</option>${tags.map(t => opt(t, t, listState.tag)).join('')}</select>
      <select id="f-status" aria-label="Progress"><option value="">Any progress</option>${Object.entries(STATUS).map(([k, v]) => opt(k, v.short, listState.status)).join('')}</select>
      <select id="f-sort" aria-label="Sort">${opt('ref', 'Sort by number', listState.sort)}${opt('date', 'Sort by date', listState.sort)}${opt('updated', 'Recently changed', listState.sort)}</select>
      <button class="btn link" id="f-clear">Clear</button>
    </div>
    <div id="folders"></div>
    <div id="results"></div>
    <div id="tickbar" class="tickbar no-print" hidden></div>` : `
    <div class="empty">
      <h2>Welcome</h2>
      <p>This is where your letters will live. To get started:</p>
      <ol>
        <li>Photograph one letter: every side, then the envelope front and back. Put the photos in <em>Letter scans to add</em> (from a phone, with the OneDrive app). The program notices them.</li>
        <li>Click <strong>Add them as a letter</strong> (or <strong>+ Add a letter</strong>), say what each photo shows, and add it. Then the next letter.</li>
        <li>Transcribe them whenever you like: type what each side says, or let the AI make a first draft for you to check.</li>
      </ol>
      <p>Everything is kept in your archive folder on this computer, and backed up automatically to your backup folder.</p>
    </div>`}`;

  main.querySelector('#add-letters').onclick = () => openImport();
  main.querySelector('#batch-ai')?.addEventListener('click', () => openBatchAi(filterLetters()));
  if (!S.letters.size) return;

  const results = main.querySelector('#results'), foldersEl = main.querySelector('#folders'), bar = main.querySelector('#tickbar');
  if (listState.folder && !['_all', '_none'].includes(listState.folder) && !folderById(listState.folder)) listState.folder = '';
  const card = l => {
    const ps = pagesOf(l), pr = letterProgress(l);
    const first = ps[0], f = folderOf(l);
    return `<div class="card-wrap${ticked.has(l.id) ? ' is-ticked' : ''}"><label class="tick" title="Tick to put in a folder"><input type="checkbox" data-tick="${l.id}" ${ticked.has(l.id) ? 'checked' : ''} aria-label="Tick ${esc(l.ref)}"></label>
      <a class="card" href="#/letter/${l.id}">
      <div class="thumb">${first ? `<img src="${imageUrl(first, 'thumb')}" alt="" loading="lazy" style="transform:rotate(${first.rotation || 0}deg)">` : '<span class="muted">No scan</span>'}</div>
      <div class="card-body">
        <div class="card-top"><span class="ref">${esc(l.ref)}</span>${statusBadge(pr.key, pr.total ? `${pr.checked}/${pr.total} checked` : 'No pages')}</div>
        <h3>${esc(letterTitle(l))}</h3>
        <p class="meta">${[formatDate(l.date, l.dateApprox), placeName(l.placeId)].filter(Boolean).map(esc).join(' · ') || '<span class="muted">No date or place yet</span>'}</p>
        ${f && listState.folder !== f.id ? `<p class="in-folder">📁 ${esc(f.name)}</p>` : ''}
        ${snippet(letterText(l), listState.q.trim()) || (l.summary ? `<p class="summary">${esc(l.summary.slice(0, 160))}${l.summary.length > 160 ? '…' : ''}</p>` : '')}
      </div></a></div>`;
  };
  const tile = (key, name, letters, extra = '') => {
    const pr = letters.map(letterProgress);
    const checked = pr.filter(p => p.key === 'checked').length;
    return `<button type="button" class="folder-tile${listState.folder === key ? ' on' : ''}" data-folder="${esc(key)}">
      <span class="ft-name">${key === '_all' ? '🗂' : key === '_none' ? '📄' : '📁'} ${esc(name)}</span>
      <span class="ft-n">${letters.length} letter${letters.length === 1 ? '' : 's'}${letters.length && key !== '_none' ? ` · ${checked} checked` : ''}</span>${extra}</button>`;
  };
  const drawFolders = () => {
    const fs = allFolders();
    if (!fs.length) { foldersEl.innerHTML = ''; return; }
    const inside = folderById(listState.folder);
    const missing = inside ? folderMissing(inside.id) : [];
    const w = inside && folderWriter(inside.id);
    foldersEl.innerHTML = `<div class="folder-tiles">
        ${fs.map(f => { const n = folderMissing(f.id).length; return tile(f.id, f.name, folderLetters(f.id), n ? `<span class="ft-new">${n} more of his not in it</span>` : ''); }).join('')}
        ${tile('_none', 'Not in any folder', folderLetters('_none'))}
        ${tile('_all', 'All letters', [...S.letters.values()])}
      </div>
      ${inside ? `<div class="folder-head"><button type="button" class="btn link" data-folder="">‹ All folders</button>
        <h2>📁 ${esc(inside.name)}</h2>
        <button type="button" class="btn small" id="fd-rename">Rename</button>
        <button type="button" class="btn small danger-outline" id="fd-delete">Delete folder</button> ${infoBtn('folders')}</div>
        ${missing.length ? `<div class="banner info folder-nudge"><span>${missing.length === 1 ? `1 more letter from <strong>${esc(personName(w))}</strong> isn't in this folder` : `${missing.length} more letters from <strong>${esc(personName(w))}</strong> aren't in this folder`} (${missing.map(l => esc(l.ref)).join(', ')}).</span>
          <span><button type="button" class="btn primary small" id="fd-addmissing">Add ${missing.length === 1 ? 'it' : 'them'}</button>
          <button type="button" class="btn link small" id="fd-notthese">${missing.length === 1 ? 'Not this one' : 'Not these'}</button></span></div>` : ''}`
      : !listState.folder && !anyFilter() ? `<p class="muted small">Open a folder to see its letters. Below are the letters not in a folder yet.</p>` : ''}`;
    foldersEl.querySelectorAll('[data-folder]').forEach(b => b.onclick = () => { listState.folder = b.dataset.folder; ticked.clear(); drawFolders(); draw(); });
    foldersEl.querySelector('#fd-rename')?.addEventListener('click', async () => {
      const name = (await promptBox('Rename the folder', inside.name, 'e.g. Albert Hughes'))?.trim();
      if (!name || name === inside.name) return;
      if (allFolders().some(f => f.id !== inside.id && f.name.toLowerCase() === name.toLowerCase())) { toast(`There is already a folder called “${name}”.`, 'error'); return; }
      await saveFolders((S.settings.folders || []).map(f => (f.id === inside.id ? { ...f, name } : f)));
      drawFolders(); draw();
    });
    foldersEl.querySelector('#fd-delete')?.addEventListener('click', async () => {
      const ls = folderLetters(inside.id);
      if (!await confirmBox(`Delete the folder “${inside.name}”? ${ls.length ? `Its ${ls.length} letter${ls.length === 1 ? '' : 's'} won't be deleted: ${ls.length === 1 ? 'it goes' : 'they go'} back to “Not in any folder”.` : 'It is empty.'}`, { ok: 'Delete folder', danger: true })) return;
      for (const l of ls) delete l.folderId;
      if (ls.length) await saveMany(ls.map(l => ({ store: 'letters', value: l })));
      await saveFolders((S.settings.folders || []).filter(f => f.id !== inside.id));
      toast(`Folder “${inside.name}” deleted. Its letters are kept.`, 'success');
      listState.folder = ''; drawFolders(); draw();
    });
    foldersEl.querySelector('#fd-addmissing')?.addEventListener('click', async () => {
      for (const l of missing) l.folderId = inside.id;
      await saveMany(missing.map(l => ({ store: 'letters', value: l })));
      toast(`${missing.length} letter${missing.length === 1 ? '' : 's'} added to “${inside.name}”.`, 'success');
      drawFolders(); draw();
    });
    foldersEl.querySelector('#fd-notthese')?.addEventListener('click', async () => {
      for (const l of missing) l.notForFolder = inside.id;
      await saveMany(missing.map(l => ({ store: 'letters', value: l })));
      drawFolders();
    });
  };
  const drawBar = () => {
    const ids = [...ticked].filter(id => S.letters.has(id));
    bar.hidden = !ids.length;
    if (!ids.length) { bar.innerHTML = ''; return; }
    const inFolder = ids.filter(id => folderOf(S.letters.get(id))).length;
    bar.innerHTML = `<strong>${ids.length} letter${ids.length === 1 ? '' : 's'} ticked</strong>
      <button type="button" class="btn primary" id="tb-folder">Put in a folder…</button>
      ${inFolder ? `<button type="button" class="btn" id="tb-out">Take out of ${inFolder === 1 && ids.length === 1 ? 'its' : 'their'} folder</button>` : ''}
      <button type="button" class="btn link" id="tb-clear">Clear ticks</button>`;
    bar.querySelector('#tb-clear').onclick = () => { ticked.clear(); draw(); };
    bar.querySelector('#tb-folder').onclick = () => putInFolder(ids.map(id => S.letters.get(id)), () => { ticked.clear(); drawFolders(); draw(); });
    bar.querySelector('#tb-out')?.addEventListener('click', async () => {
      const ls = ids.map(id => S.letters.get(id)).filter(folderOf);
      for (const l of ls) delete l.folderId;
      await saveMany(ls.map(l => ({ store: 'letters', value: l })));
      toast(`${ls.length} letter${ls.length === 1 ? '' : 's'} taken out of ${ls.length === 1 ? 'its folder' : 'their folders'}. ${ls.length === 1 ? 'It is' : 'They are'} under “Not in any folder”.`, 'success');
      ticked.clear(); drawFolders(); draw();
    });
  };
  const draw = () => {
    sessionStorage.setItem('listState', JSON.stringify(listState));
    const list = filterLetters();
    for (const id of [...ticked]) if (!list.some(l => l.id === id)) ticked.delete(id);
    drawBar();
    const home = !listState.folder && allFolders().length && !anyFilter();
    if (!list.length) {
      results.innerHTML = home ? '' : `<p class="muted">${listState.folder && !anyFilter() ? 'No letters here yet. Tick letters elsewhere and choose <strong>Put in a folder…</strong>.' : 'No letters match. Try clearing the filters.'}</p>`;
      return;
    }
    const all = list.length && list.every(l => ticked.has(l.id));
    results.innerHTML = `<div class="list-head"><label class="tick-all"><input type="checkbox" id="tick-all" ${all ? 'checked' : ''}> Tick all ${list.length} shown</label>
      <span class="muted small">${home ? `${list.length} letter${list.length === 1 ? '' : 's'} not in a folder` : list.length === S.letters.size ? `${list.length} letters` : `Showing ${list.length} of ${S.letters.size} letters`}${anyFilter() && !listState.folder && allFolders().length ? ', from every folder' : ''}</span></div>
      <div class="cards">${list.map(card).join('')}</div>`;
    results.querySelector('#tick-all').onchange = e => { for (const l of list) e.target.checked ? ticked.add(l.id) : ticked.delete(l.id); draw(); };
    results.querySelectorAll('[data-tick]').forEach(cb => cb.onchange = () => {
      cb.checked ? ticked.add(cb.dataset.tick) : ticked.delete(cb.dataset.tick);
      cb.closest('.card-wrap').classList.toggle('is-ticked', cb.checked);
      results.querySelector('#tick-all').checked = list.every(l => ticked.has(l.id));
      drawBar();
    });
  };
  drawFolders();
  const bind = (id, key, ev = 'change') => main.querySelector(id).addEventListener(ev, e => { listState[key] = e.target.value; drawFolders(); draw(); });
  bind('#f-q', 'q', 'input');
  bind('#f-person', 'person'); bind('#f-place', 'place'); bind('#f-year', 'year'); bind('#f-tag', 'tag'); bind('#f-status', 'status'); bind('#f-sort', 'sort');
  main.querySelector('#f-clear').onclick = () => { Object.assign(listState, { q: '', person: '', place: '', year: '', tag: '', status: '' }); viewLetters(main); };
  draw();
}

// ---------------------------------------------------------------------------
// Importing scans
// ---------------------------------------------------------------------------
// How to photograph or scan a letter, shown when adding letters and in Help.
const scanTips = () => `
  <h4 class="tips-head">With a phone (the usual way)</h4>
  <ul class="scan-tips">
    <li><strong>Light:</strong> daylight near a window, but not in direct sun. <strong>No flash.</strong> Two lamps, one each side, also work. Turn the page if a shadow falls across it.</li>
    <li><strong>Straight above:</strong> hold the phone directly over the page and level with it, so the page doesn't look wider at one end. A phone stand, or the phone resting on a pile of books, makes this easy and keeps every photo the same.</li>
    <li><strong>Main camera, 1×:</strong> not the wide-angle lens, and don't zoom. Tap the page to focus before taking the photo.</li>
    <li><strong>Plain dark background</strong> (a cloth or a sheet of card), with a little of it showing all round the page. <strong>Don't crop</strong>: writing in the margins and along the edges matters.</li>
    <li><strong>Ordinary photos, not a “scan” mode:</strong> document-scan modes crop tightly, turn pages black and white and save PDFs. The program needs ordinary photos (JPEG).</li>
    <li><strong>Check each photo</strong> before moving on: zoom in to see the writing is sharp.</li>
    <li><strong>Straight to the program:</strong> ${S.status?.inboxPhonePath ? `in the OneDrive app on the phone, open <em>${esc(S.status.inboxPhonePath)}</em> and upload the photos there. They reach this computer within a minute or so, and the program notices them.` : `“Letter scans to add” isn't in OneDrive on this computer, so photos can't be sent to it from a phone. Copy them across with a cable, or choose a folder in OneDrive for it in Settings.`}</li>
    <li>On some Samsung phones, check <em>Camera › Settings › Picture formats</em> and leave “High efficiency pictures” off, so photos save as JPEG.</li>
  </ul>
  <h4 class="tips-head">With a scanner (best for very faint, fragile or special letters)</h4>
  <ul class="scan-tips">
    <li>400 dpi, in <strong>colour</strong>, even for pencil or faded ink. Save as <strong>TIFF</strong> if the scanner offers it, otherwise the best-quality JPEG.</li>
  </ul>
  <h4 class="tips-head">Either way</h4>
  <ul class="scan-tips">
    <li><strong>One letter at a time:</strong> every side in order, then the envelope front and back, and anything enclosed (photos, cuttings). Save them in <strong>“Letter scans to add”</strong>; the program notices them and offers to add them as a letter.</li>
    <li><strong>No need to rename files.</strong> You say what each picture shows when you add the letter, and the program names them after the letter's number.</li>
    <li>Don't flatten folds by force, or remove pins and stamps. Put the originals back in their order afterwards.</li>
  </ul>`;

const ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/bmp,image/tiff,.jpg,.jpeg,.png,.webp,.tif,.tiff,.heic,.heif';

async function sha256Hex(blob) {
  const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const fileSize = n => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const isHeic = f => /heic|heif/i.test(f.type) || /\.hei[cf]$/i.test(f.name);
// A first guess at what a scan shows, from its file name (most scanners give plain numbers).
const guessSide = name => (/env|envelope|cover/i.test(name) ? (/back|rear|reverse|verso/i.test(name) ? 'env-back' : 'env-front') : /enclos|photo|cutting/i.test(name) ? 'enclosure' : 'page');

// Adding a letter: one letter at a time. Each scan is labelled (side, envelope, picture,
// enclosure) and put in order; scans already in the archive are pointed out; scans from
// "Letter scans to add" are taken out of that folder once their archive copies are checked.
function openImport(targetLetter = null, { fromInbox = false } = {}) {
  const inbox = S.status.scansInbox;
  document.querySelectorAll('#toasts .toast').forEach(t => t.remove()); // e.g. "4 new scans…", now being dealt with
  let scans = []; // { file, path, side, sha, url }
  let arriving = 0; // photos in "Letter scans to add" still downloading from OneDrive
  let kind = 'Letter';
  const m = modal(`
    <h2>${targetLetter ? `Add scans to ${esc(targetLetter.ref)}` : 'Add a letter'} ${infoBtn('addLetter')}</h2>
    <p class="muted small">${targetLetter ? 'More sides, an envelope or something enclosed, for this letter.' : 'One letter at a time: every side, the envelope and anything that came with it.'}</p>
    <div class="ad-pick">
      <label class="dropzone" id="drop">
        <input type="file" id="file" accept="${ACCEPT}" multiple hidden>
        <strong>Click to choose ${targetLetter ? 'photos or scans' : 'this letter’s photos or scans'}</strong><br><span class="muted">or drag them here. Any file names; TIFF, JPEG and PNG all work.</span>
      </label>
      ${inbox ? `<div class="ad-inbox"><button type="button" class="btn primary" id="from-inbox">Use the scans waiting in “Letter scans to add”</button>
        <button type="button" class="btn link" id="choose-inbox">Choose which ones…</button><span class="muted small" id="inbox-n"></span></div>` : ''}
    </div>
    <div id="ad-list"></div>
    <details class="sub"><summary>How to photograph or scan a letter well</summary>${scanTips()}</details>
    <p id="plan" class="muted"></p>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go" disabled>Add</button></div>`, { wide: true });
  const el = m.el;
  const input = el.querySelector('#file');
  const ref = targetLetter ? targetLetter.ref : nextRef();
  const known = new Map();
  for (const p of S.pages.values()) if (p.sha256) known.set(p.sha256, p);
  const scanName = (list, i) => {
    const s0 = list[i];
    if (s0.side === 'page') return `Side ${list.slice(0, i + 1).filter(x => x.side === 'page').length + (targetLetter ? pagesOf(targetLetter).filter(p => (p.side || 'page') === 'page').length : 0)}`;
    return SIDES.find(x => x[0] === s0.side)[1].replace(/ \(.*\)$/, '');
  };
  const dupOf = (sc, i) => {
    const page = sc.sha && known.get(sc.sha);
    if (page) { const l = S.letters.get(page.letterId); return `This scan is already in the archive: ${l ? `${esc(l.ref)}, ${esc(sideLabel(page, 0))}` : 'in another letter'}.`; }
    const twin = scans.findIndex((x, j) => j < i && x.sha && x.sha === sc.sha);
    return twin >= 0 ? `This is the same file as ${esc(scans[twin].file.name)} above.` : '';
  };
  const summary = () => {
    const c = k => scans.filter(x => x.side === k).length;
    const parts = [];
    if (c('page')) parts.push(`${c('page')} side${c('page') === 1 ? '' : 's'}`);
    if (c('env-front') || c('env-back')) parts.push('envelope');
    if (c('picture')) parts.push('picture side');
    if (c('enclosure')) parts.push(`${c('enclosure')} enclosed`);
    return parts.join(' + ');
  };
  const draw = () => {
    const box = el.querySelector('#ad-list');
    const bad = scans.filter(x => isHeic(x.file));
    box.innerHTML = !scans.length ? '' : `
      <div class="ad-head">
        ${targetLetter ? '' : `<label class="ad-kind">What is it? <select id="ad-kind">${LETTER_TYPES.map(t => `<option ${t === kind ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`}
        <span class="muted small">Say what each one shows, and put them in order with the arrows. Click a picture to see it larger. ${infoBtn('scanLabels')}</span>
      </div>
      ${!targetLetter && scans.length > 4 ? '<p class="small ad-hint">Photographed more than one letter? Leave out (✕) the pictures of the other letters: they stay in “Letter scans to add”, ready for the next one.</p>' : ''}
      <ol class="ad-scans">${scans.map((sc, i) => { const dup = dupOf(sc, i); return `<li class="ad-row ${dup ? 'dup' : ''}" data-i="${i}">
        ${sc.url ? `<button type="button" class="ad-thumb" data-big="${i}" title="Show it larger"><img src="${sc.url}" alt="${esc(sc.file.name)}"></button>` : `<span class="ad-thumb"><span class="muted small">${esc((sc.file.name.split('.').pop() || '').toUpperCase())}</span></span>`}
        <strong class="ad-name">${esc(scanName(scans, i))}</strong>
        <select data-side="${i}" aria-label="What ${esc(sc.file.name)} shows">${SIDES.map(([k, t]) => `<option value="${k}" ${k === sc.side ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <span class="ad-file muted small">${esc(sc.file.name)} · ${fileSize(sc.file.size)}</span>
        <span class="ad-btns"><button type="button" class="btn small" data-up="${i}" aria-label="Move up" ${i ? '' : 'disabled'}>↑</button><button type="button" class="btn small" data-down="${i}" aria-label="Move down" ${i < scans.length - 1 ? '' : 'disabled'}>↓</button><button type="button" class="btn small" data-drop="${i}" aria-label="Leave this scan out">✕</button></span>
        ${dup ? `<span class="ad-dup">${dup} <button type="button" class="btn small" data-drop="${i}">Leave it out</button></span>` : ''}
      </li>`; }).join('')}</ol>
      <div class="row wrap">${scans.length >= 3 && !scans.some(x => x.side.startsWith('env')) ? '<button type="button" class="btn small" id="ad-env">The last two are the envelope (front, back)</button>' : ''}
        <label class="btn small"><input type="file" id="file2" accept="${ACCEPT}" multiple hidden>+ Add another scan</label>
        ${arriving && inbox ? `<button type="button" class="btn small primary" id="ad-arriving">Add the ${arriving} photo${arriving === 1 ? '' : 's'} still arriving</button><span class="muted small">They were still downloading from OneDrive.</span>` : ''}</div>`;
    el.querySelector('#plan').innerHTML = bad.length
      ? `<span class="error">${bad.length} photo(s) are in the HEIC (“high efficiency”) format, which can't be opened here. Leave them out (✕) and take them again as ordinary photos: on a Samsung phone, open the Camera, tap the cog › Advanced picture options and switch off “High efficiency pictures”. (On an iPhone: Settings › Camera › Formats › Most Compatible.)</span>`
      : !scans.length ? '' : targetLetter ? `${scans.length} scan${scans.length === 1 ? '' : 's'} will be added to ${esc(ref)} and named after it.`
      : `This makes <strong>${esc(ref)}</strong>: ${esc(summary())}. The scans are named after it${scans.some(x => x.path) ? ', and moved out of “Letter scans to add” once they are safely in the archive' : ''}.`;
    el.querySelector('.ad-pick').hidden = scans.length > 0; // "+ Add another scan" takes over
    const go = el.querySelector('#go');
    go.disabled = !scans.length || bad.length > 0;
    go.textContent = targetLetter ? 'Add to ' + ref : 'Add ' + ref;
    box.querySelector('#ad-kind')?.addEventListener('change', e => { kind = e.target.value; });
    box.querySelectorAll('[data-side]').forEach(sel => sel.addEventListener('change', () => { scans[Number(sel.dataset.side)].side = sel.value; draw(); }));
    const move = (i, d) => { const j = i + d; if (j < 0 || j >= scans.length) return; [scans[i], scans[j]] = [scans[j], scans[i]]; draw(); };
    box.querySelectorAll('[data-up]').forEach(b => b.onclick = () => move(Number(b.dataset.up), -1));
    box.querySelectorAll('[data-down]').forEach(b => b.onclick = () => move(Number(b.dataset.down), 1));
    box.querySelectorAll('[data-drop]').forEach(b => b.onclick = () => { const [gone] = scans.splice(Number(b.dataset.drop), 1); if (gone?.url) URL.revokeObjectURL(gone.url); draw(); });
    box.querySelectorAll('[data-big]').forEach(b => b.onclick = () => {
      const k = Number(b.dataset.big), sc = scans[k];
      const big = document.createElement('div');
      big.className = 'ad-big';
      big.innerHTML = `<figure><img src="${sc.url}" alt="${esc(sc.file.name)}"><figcaption>${esc(scanName(scans, k))} · ${esc(sc.file.name)} <button type="button" class="btn small">Close</button></figcaption></figure>`;
      const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
      const close = () => { big.remove(); document.removeEventListener('keydown', onKey, true); };
      big.addEventListener('click', close);
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(big);
    });
    box.querySelector('#ad-env')?.addEventListener('click', () => { scans[scans.length - 2].side = 'env-front'; scans[scans.length - 1].side = 'env-back'; draw(); });
    box.querySelector('#file2')?.addEventListener('change', e => addFiles([...e.target.files]));
    box.querySelector('#ad-arriving')?.addEventListener('click', () => useInbox());
  };
  // files: File objects (with .path for scans from disk). Order: as scanned (oldest first).
  const addFiles = async (list, paths = new Map()) => {
    const ok = [...list].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|tiff?|hei[cf]|bmp|gif)$/i.test(f.name));
    ok.sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0) || naturalCompare(a.name, b.name));
    for (const f of ok) {
      const path = paths.get(f) || D.pathForFile?.(f) || '';
      if (path && scans.some(x => x.path === path)) continue;
      const showable = /^image\/(jpeg|png|webp|gif)$/.test(f.type);
      scans.push({ file: f, path, side: guessSide(f.name), sha: '', url: showable ? URL.createObjectURL(f) : '' });
    }
    draw();
    for (const sc of scans) if (!sc.sha) { sc.sha = await sha256Hex(sc.file).catch(() => ''); }
    draw();
  };
  const fromDisk = got => { const paths = new Map(); const files = got.map(g => { const f = new File([g.bytes], g.name, { type: g.type, lastModified: g.mtime || 0 }); paths.set(f, g.path); return f; }); return addFiles(files, paths); };
  input.addEventListener('change', () => addFiles([...input.files]));
  const useInbox = async () => {
    try {
      const res = await D['files:inboxScans']();
      const have = new Set(scans.map(x => x.path).filter(Boolean));
      const got = (Array.isArray(res) ? res : res.files).filter(g => !have.has(g.path));
      arriving = Array.isArray(res) ? 0 : res.arriving;
      if (!got.length) {
        if (arriving) { toast(`${arriving} photo${arriving === 1 ? ' is' : 's are'} still arriving from OneDrive. Try again in a moment.`, 'info', 7000); if (scans.length) draw(); }
        else toast('“Letter scans to add” is empty. Save the scans there first, or click the box above to choose them from anywhere.', 'info', 6000);
        return;
      }
      await fromDisk(got);
    } catch (e) { toast('Could not open the scans: ' + e.message, 'error', 8000); }
  };
  el.querySelector('#from-inbox')?.addEventListener('click', useInbox);
  el.querySelector('#choose-inbox')?.addEventListener('click', async () => {
    try { await fromDisk(await D['files:chooseScans']()); } catch (e) { toast('Could not open the scans: ' + e.message, 'error', 8000); }
  });
  if (inbox) D['files:inboxCount']().then(n => { const x = el.querySelector('#inbox-n'); if (x) x.textContent = n ? `${n} waiting` : 'none waiting'; }).catch(() => {});
  const drop = el.querySelector('#drop');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); addFiles([...e.dataTransfer.files]); });
  if (fromInbox) useInbox();

  el.querySelector('#go').onclick = async () => {
    const go = el.querySelector('#go');
    const dups = scans.filter((sc, i) => dupOf(sc, i));
    if (dups.length && !await confirmBox(`${dups.length === 1 ? 'One scan is' : `${dups.length} scans are`} already in the archive. Add ${dups.length === 1 ? 'it' : 'them'} again anyway?`, { ok: 'Add anyway' })) return;
    go.disabled = true;
    const letter = targetLetter || newLetter();
    if (!targetLetter) letter.type = kind;
    const ops = [], moved = [];
    let done = 0;
    try {
      for (const sc of scans) {
        go.textContent = `Saving ${++done} of ${scans.length}…`;
        const page = await makePage(sc.file, letter, sc.side);
        letter.pageIds = [...(letter.pageIds || []), page.id];
        ops.push({ store: 'pages', value: page });
        if (sc.path) moved.push({ path: sc.path, sha256: page.sha256 });
      }
      ops.push({ store: 'letters', value: letter });
      await saveMany(ops);
      await tidyFiles(letter);
    } catch (e) {
      toast('Adding failed: ' + e.message, 'error', 9000);
      if (!targetLetter && !(letter.pageIds || []).length) S.letters.delete(letter.id);
      go.disabled = false; go.textContent = 'Try again';
      return;
    }
    let out = { removed: 0, kept: 0 };
    if (moved.length) out = await D['files:removeAdded'](moved).catch(() => ({ removed: 0, kept: moved.length }));
    if (typeof out.waiting === 'number') { S.inboxCount = out.waiting; drawInboxChip(); }
    D['backup:soon']?.().catch(() => {});
    scans.forEach(x => x.url && URL.revokeObjectURL(x.url));
    m.close();
    const inboxLine = out.removed ? `${out.removed === moved.length ? 'Its scans have' : `${out.removed} of its scans have`} been moved out of “Letter scans to add” (they're in the Recycle Bin, just in case).` : '';
    const keptLine = out.kept ? `${out.kept} scan${out.kept === 1 ? ' was' : 's were'} left in “Letter scans to add” because ${out.kept === 1 ? 'it' : 'they'} couldn't be checked against the archive copy.` : '';
    if (targetLetter) {
      toast(`Scans added to ${letter.ref}.`, 'success');
      if (inboxLine) toast(inboxLine, 'info', 6000);
      const want = `#/letter/${letter.id}`;
      if (location.hash.split('?')[0] === want) route(); else location.hash = want;
      return;
    }
    const d = modal(`<h2 class="ok">✓ ${esc(letter.ref)} added</h2>
      <p>${esc(letter.type || 'Letter')} with ${esc(summary() || 'no scans')}. ${esc(inboxLine)}</p>
      ${keptLine ? `<p class="small warn">${esc(keptLine)}</p>` : ''}
      <p class="muted small">It's in the Letters list as “Not started”: transcribe it now or later. A backup of the new scans is made in a few minutes.</p>
      <div class="modal-actions"><button class="btn" data-list>Back to the list</button><button class="btn" data-open>Open it now</button><button class="btn primary" data-next>Add the next letter</button></div>`);
    d.el.querySelector('[data-list]').onclick = () => { d.close(); if (location.hash.startsWith('#/letters')) route(); else location.hash = '#/letters'; };
    d.el.querySelector('[data-open]').onclick = () => { d.close(); location.hash = `#/letter/${letter.id}`; };
    d.el.querySelector('[data-next]').onclick = () => { d.close(); if (currentView === 'letters') route(); openImport(null, { fromInbox: (S.inboxCount || 0) > 0 }); };
    if (currentView === 'letters') route();
  };
}

function newLetter() {
  const l = {
    id: uid('l_'), ref: nextRef(), title: '', type: 'Letter', date: '', dateText: '', dateApprox: false, postmark: '',
    fromId: null, toIds: [], placeId: null, toPlaceId: null, censor: '', condition: '', summary: '',
    peopleIds: [], placeIds: [], tags: [], notes: '', pageIds: [], created: Date.now(),
  };
  S.letters.set(l.id, l);
  return l;
}

// A JPEG viewing copy of a scan the window can't show itself. TIFF is read with a built-in decoder
// (the largest image in the file is used: some TIFFs also hold a small preview).
async function viewingCopy(file) {
  if (/tiff?$/i.test(file.type) || /\.tiff?$/i.test(file.name)) {
    const buf = await file.arrayBuffer();
    let ifds;
    try { ifds = UTIF.decode(buf); } catch { ifds = []; }
    const size = d => (d.t256?.[0] || 0) * (d.t257?.[0] || 0);
    const best = ifds.filter(d => size(d) > 0).sort((a, b) => size(b) - size(a))[0];
    if (!best) throw new Error(`${file.name} could not be read as a TIFF picture.`);
    UTIF.decodeImage(buf, best);
    const rgba = UTIF.toRGBA8(best);
    const canvas = document.createElement('canvas');
    canvas.width = best.width; canvas.height = best.height;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), best.width, best.height), 0, 0);
    const jpg = await new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error(`${file.name} is too large to show.`))), 'image/jpeg', 0.95));
    canvas.width = canvas.height = 0;
    return Math.max(best.width, best.height) > 8000 ? renderImage(jpg, { maxSide: 8000, quality: 0.95 }) : jpg;
  }
  return renderImage(file, { maxSide: 8000, quality: 0.95 });
}

// Copy a scan into the archive folder exactly as it is. Formats the program can't show (TIFF, BMP)
// also get a high-quality JPEG viewing copy in the working folder; the original is never changed.
async function makePage(file, letter, side = null) {
  const id = uid('pg_');
  const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || 'jpg').toLowerCase().replace('jpeg', 'jpg');
  const showable = /^image\/(jpeg|png|webp|gif)$/.test(file.type);
  const shown = showable ? file : await viewingCopy(file);
  const thumb = await renderImage(shown, { maxSide: 480, quality: 0.8 });
  const saved = await D['files:addPage']({ pageId: id, letterRef: letter.ref, ext, bytes: new Uint8Array(await file.arrayBuffer()), thumb: new Uint8Array(await thumb.arrayBuffer()) });
  const page = { id, letterId: letter.id, ...saved, side: side || guessSide(file.name), fileName: file.name, rotation: 0, transcription: '', status: 'none', created: Date.now() };
  if (!showable) {
    const view = await D['files:addPage']({ pageId: id, letterRef: letter.ref, ext: 'jpg', bytes: new Uint8Array(await shown.arrayBuffer()), working: true });
    page.viewFile = view.file; page.viewSha256 = view.sha256; page.viewSize = view.size;
  }
  return page;
}

// ---------------------------------------------------------------------------
// One letter: page viewer + transcription + details
// ---------------------------------------------------------------------------
function viewLetter(main, id, params) {
  const l = S.letters.get(id);
  if (!l) { main.innerHTML = '<p>That letter could not be found. <a href="#/letters">Back to all letters</a></p>'; return; }
  const ps = pagesOf(l);
  let pageIdx = Math.min(Math.max(0, Number(params.get('page') || 1) - 1), Math.max(0, ps.length - 1));
  let tab = sessionStorage.getItem('letterTab') || 'transcribe';
  // Previous / next follow the Letters list as it was last shown (filters and sorting).
  const filtered = filterLetters();
  const useList = filtered.some(x => x.id === l.id) && (filtered.length < S.letters.size || listState.sort !== 'ref');
  const order = useList ? filtered : sortedLetters();
  const pos = order.findIndex(x => x.id === l.id);
  const prev = order[pos - 1], next = order[pos + 1];
  const listNote = useList && filtered.length < S.letters.size ? `<span class="muted small" title="Previous and next follow the filtered Letters list">${pos + 1} of ${order.length} in your list</span>` : '';

  main.innerHTML = `
    <div class="letter-head">
      <a href="#/letters" class="btn link">‹ All letters</a>
      <h1><span class="ref">${esc(l.ref)}</span> <span id="lt-title">${esc(letterTitle(l))}</span></h1>
      <div class="head-actions">
        ${listNote}
        ${prev ? `<a class="btn" href="#/letter/${prev.id}" title="Previous letter">‹ ${esc(prev.ref)}</a>` : ''}
        ${next ? `<a class="btn" href="#/letter/${next.id}" title="Next letter">${esc(next.ref)} ›</a>` : ''}
        <button class="btn danger-outline" id="del-letter">Delete letter</button>
      </div>
    </div>
    <div class="workspace">
      <section class="viewer-col">
        <div class="pages-strip" id="strip"></div>
        <div class="viewer" id="viewer"></div>
      </section>
      <section class="side-col">
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="transcribe">Transcription</button>
          <button role="tab" data-tab="details">Letter details</button>
        </div>
        <div id="tab-body"></div>
      </section>
    </div>`;

  main.querySelector('#del-letter').onclick = async () => {
    const all = pagesOf(l); // pages as they are now, including any added since the letter was opened
    if (!await confirmBox(`Delete ${l.ref} and its ${all.length} page(s)? This can't be undone (unless you have a backup).`, { ok: 'Delete letter', danger: true })) return;
    const ops = all.map(p => ({ store: 'pages', deleteId: p.id }));
    ops.push({ store: 'letters', deleteId: l.id });
    cleanup = null;
    await saveMany(ops);
    await D['files:trash'](all.flatMap(p => [p.file, p.viewFile, `thumbs/${p.id.replace(/[^A-Za-z0-9-]+/g, '-')}.jpg`]).filter(Boolean)).catch(() => {});
    toast(`${l.ref} deleted.`);
    location.hash = '#/letters';
  };

  const viewer = createViewer(main.querySelector('#viewer'));
  cleanup = () => viewer.destroy();

  const drawStrip = () => {
    const pages = pagesOf(l);
    main.querySelector('#strip').innerHTML = pages.map((p, i) => `
      <button class="strip-item ${i === pageIdx ? 'active' : ''}" data-i="${i}" title="${esc(sideLabel(p, i))}: ${esc(STATUS[p.status || 'none'].label)}">
        <img src="${imageUrl(p, 'thumb')}" alt="${esc(sideLabel(p, i))}" style="transform:rotate(${p.rotation || 0}deg)">
        <span class="strip-num">${esc(sideLabel(p, i).replace(/^Side /, '').replace('Envelope front', 'Env').replace('Envelope back', 'Env b').replace('Picture side', 'Pic').replace('Enclosure', 'Enc'))}</span><span class="dot st-${p.status || 'none'}"></span>
      </button>`).join('') + `<button class="strip-add" id="add-pages" title="Add more scans to this letter">+<br><span>Add scans</span></button>`;
    main.querySelectorAll('.strip-item').forEach(b => b.onclick = () => selectPage(Number(b.dataset.i)));
    main.querySelector('#add-pages').onclick = () => openImport(l);
  };

  const selectPage = i => {
    pageIdx = i;
    history.replaceState(null, '', `#/letter/${l.id}?page=${i + 1}`);
    drawStrip();
    const p = pagesOf(l)[i];
    viewer.show(p);
    if (tab === 'transcribe') drawTab();
  };

  const drawTab = () => {
    main.querySelectorAll('[data-tab]').forEach(b => { b.classList.toggle('active', b.dataset.tab === tab); b.setAttribute('aria-selected', b.dataset.tab === tab); });
    const body = main.querySelector('#tab-body');
    if (tab === 'transcribe') drawTranscribe(body, l, pagesOf(l)[pageIdx], pageIdx, { onChange: drawStrip, onRotate: p => viewer.show(p, true), selectPage });
    else drawDetails(body, l, () => { main.querySelector('#lt-title').textContent = letterTitle(l); });
  };
  main.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { tab = b.dataset.tab; sessionStorage.setItem('letterTab', tab); drawTab(); });

  drawStrip();
  viewer.show(pagesOf(l)[pageIdx]);
  drawTab();
}

// Zoomable, draggable image viewer
function createViewer(el) {
  el.innerHTML = `
    <div class="viewer-tools">
      <button class="btn small" data-act="out" title="Zoom out">−</button>
      <button class="btn small" data-act="fit" title="Fit to window">Fit</button>
      <button class="btn small" data-act="in" title="Zoom in">+</button>
      <button class="btn small" data-act="width" title="Fit width">Width</button>
      <span class="sep"></span>
      <button class="btn small" data-act="rotl" title="Rotate left">⟲</button>
      <button class="btn small" data-act="rotr" title="Rotate right">⟳</button>
      <span class="sep"></span>
      <button class="btn small" data-act="contrast" title="Boost contrast to help read faint writing">Contrast</button>
      <button class="btn small" data-act="open" title="Open full size in a new tab">Full size</button>
    </div>
    <div class="stage" tabindex="0" aria-label="Page image. Drag to move, scroll to zoom."><img alt="Letter page" draggable="false"><p class="muted stage-empty">No pages yet. Click “Add pages”.</p></div>`;
  const stage = el.querySelector('.stage'), img = stage.querySelector('img');
  let page = null, scale = 1, x = 0, y = 0, base = 1, contrast = false;
  const apply = () => {
    img.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale * base}) rotate(${page?.rotation || 0}deg)`;
    img.style.filter = contrast ? 'grayscale(1) contrast(1.8) brightness(1.05)' : '';
  };
  const fit = (mode = 'fit') => {
    if (!img.naturalWidth) return;
    const r = ((page?.rotation || 0) % 180 + 180) % 180;
    const iw = r ? img.naturalHeight : img.naturalWidth, ih = r ? img.naturalWidth : img.naturalHeight;
    const cw = stage.clientWidth - 16, ch = stage.clientHeight - 16;
    base = mode === 'width' ? cw / iw : Math.min(cw / iw, ch / ih);
    scale = 1; x = 0;
    y = mode === 'width' ? Math.max(0, (ih * base - ch) / 2) : 0;
    apply();
  };
  img.onload = () => fit();
  const zoom = (f, cx = 0, cy = 0) => {
    const ns = Math.min(12, Math.max(0.3, scale * f));
    const k = ns / scale;
    x = cx - (cx - x) * k; y = cy - (cy - y) * k;
    scale = ns; apply();
  };
  const onWheel = e => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2);
  };
  stage.addEventListener('wheel', onWheel, { passive: false });
  let drag = null;
  stage.addEventListener('pointerdown', e => { drag = { sx: e.clientX, sy: e.clientY, x, y }; stage.setPointerCapture(e.pointerId); stage.classList.add('dragging'); });
  stage.addEventListener('pointermove', e => { if (!drag) return; x = drag.x + e.clientX - drag.sx; y = drag.y + e.clientY - drag.sy; apply(); });
  const end = () => { drag = null; stage.classList.remove('dragging'); };
  stage.addEventListener('pointerup', end); stage.addEventListener('pointercancel', end);
  stage.addEventListener('dblclick', e => { const rect = stage.getBoundingClientRect(); zoom(2, e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2); });
  stage.addEventListener('keydown', e => {
    const step = 60;
    if (e.key === '+' || e.key === '=') zoom(1.2); else if (e.key === '-') zoom(1 / 1.2);
    else if (e.key === 'ArrowUp') { y += step; apply(); } else if (e.key === 'ArrowDown') { y -= step; apply(); }
    else if (e.key === 'ArrowLeft') { x += step; apply(); } else if (e.key === 'ArrowRight') { x -= step; apply(); }
    else return;
    e.preventDefault();
  });
  const rotate = async d => {
    if (!page) return;
    page.rotation = (((page.rotation || 0) + d) % 360 + 360) % 360;
    fit();
    await save('pages', page);
    document.querySelectorAll(`.strip-item.active img`).forEach(i => { i.style.transform = `rotate(${page.rotation}deg)`; });
  };
  el.querySelector('.viewer-tools').addEventListener('click', e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'in') zoom(1.25); else if (act === 'out') zoom(0.8); else if (act === 'fit') fit(); else if (act === 'width') fit('width');
    else if (act === 'rotl') rotate(-90); else if (act === 'rotr') rotate(90);
    else if (act === 'contrast') { contrast = !contrast; e.target.classList.toggle('on', contrast); apply(); }
    else if (act === 'open' && page) window.open(imageUrl(page), '_blank');
  });
  const onResize = debounce(() => fit(), 150);
  window.addEventListener('resize', onResize);
  return {
    show(p, keepZoom = false) {
      page = p || null;
      stage.classList.toggle('empty', !page);
      if (!page) { img.removeAttribute('src'); return; }
      const src = imageUrl(page);
      if (img.getAttribute('src') === src && keepZoom) { fit(); return; }
      img.src = src;
    },
    destroy() { window.removeEventListener('resize', onResize); },
  };
}

// Ask the AI for a first draft of one scan.
async function aiReadPage(l, p) {
  busy.add(p.id);
  try {
    const knownNames = [...S.people.values()].map(x => x.name).concat([...S.places.values()].map(x => x.name));
    const ctx = [l.fromId && `written by ${personName(l.fromId)}`, l.toIds?.length && `to ${l.toIds.map(personName).join(' and ')}`, l.date && `dated ${formatDate(l.date, l.dateApprox)}`].filter(Boolean).join(', ');
    const typeHint = l.type && l.type !== 'Letter' ? `This item is a ${l.type}.` : '';
    const sideHint = p.side && p.side !== 'page' ? `This scan is the ${sideLabel(p, 0).toLowerCase()}.` : '';
    const text = await transcribePage(S.settings, p, { knownNames, letterContext: [ctx, typeHint, sideHint].filter(Boolean).join(' '), imageBlob: await imageBlob(p) });
    p.transcription = text;
    p.status = 'ai';
    delete p.checkedBy; delete p.checkedAt;
    p._note = 'Before AI reading';
    p.aiModel = S.settings.model || DEFAULT_MODEL;
    await save('pages', p);
    return true;
  } finally {
    busy.delete(p.id);
  }
}

// What AI reading costs, roughly, per page (from the model list's own wording).
function aiCostPerPage() {
  const label = (MODELS.find(x => x.id === (S.settings.model || DEFAULT_MODEL)) || MODELS[0]).label;
  const m = label.match(/(\d+)\s*-\s*(\d+)p/);
  return m ? [Number(m[1]), Number(m[2])] : [2, 4];
}
const pounds = p => (p >= 100 ? `£${(p / 100).toFixed(2)}` : `${Math.round(p)}p`);

// AI drafts for every scan not started yet, in the letters the list is showing.
function openBatchAi(letters) {
  if (!S.settings.apiKey) { needKey(); return; }
  if (batchAi) { showBatchAi(); return; }
  const todo = [];
  for (const l of letters) for (const p of pagesOf(l)) if ((p.status || 'none') === 'none' && !(p.transcription || '').trim()) todo.push({ l, p });
  if (!todo.length) { toast('Every scan in these letters has been started already.', 'info', 4000); return; }
  const [lo, hi] = aiCostPerPage();
  const nLetters = new Set(todo.map(x => x.l.id)).size;
  const m = modal(`<h2>AI drafts for ${todo.length} scan${todo.length === 1 ? '' : 's'} ${infoBtn('batchAi')}</h2>
    <p>The AI will read every scan not started yet in ${nLetters === letters.length ? 'the letters shown' : `${nLetters} of the letters shown`} (${nLetters} letter${nLetters === 1 ? '' : 's'}).</p>
    <p><strong>Cost: roughly ${pounds(lo * todo.length)} to ${pounds(hi * todo.length)}</strong> from your Anthropic account, at ${lo}–${hi}p a scan with the model chosen in Settings. Envelopes usually cost less.</p>
    <p class="muted small">It takes about half a minute a scan, and you can keep working meanwhile. Every draft is marked “AI draft” until you check it against the scan. You can stop at any time; drafts already made are kept.</p>
    <div id="ba-progress"></div>
    <div class="modal-actions"><button class="btn" data-close id="ba-close">Cancel</button><button class="btn primary" id="ba-go">Start</button></div>`);
  m.el.querySelector('#ba-go').onclick = () => { m.close(); runBatchAi(todo); };
}

// The batch keeps running whether or not its window is open. A chip in the top bar shows how
// far it has got and brings the window (with its Stop button) back.
let batchAi = null;
function runBatchAi(todo) {
  const b = batchAi = { total: todo.length, done: 0, stop: false, failed: '', now: '', finished: false, view: null };
  drawAiChip(); showBatchAi();
  (async () => {
    for (const { l, p } of todo) {
      if (b.stop) break;
      if ((p.transcription || '').trim() || busy.has(p.id)) { b.done++; continue; }
      b.now = `${l.ref}, ${sideLabel(p, pagesOf(l).indexOf(p))}`; b.view?.();
      try { await aiReadPage(l, p); b.done++; } catch (e) { b.failed = e.message; break; }
      drawAiChip(); b.view?.();
    }
    b.finished = true; batchAi = null; drawAiChip(); b.view?.();
    toast(`${b.done} AI draft${b.done === 1 ? '' : 's'} ready to check.${b.failed ? ' Stopped: ' + b.failed : ''}`, b.failed ? 'error' : 'success', 7000);
    if (currentView === 'letters') route();
  })();
}
function showBatchAi() {
  const b = batchAi; if (!b) return;
  const m = modal(`<h2>AI drafts</h2><div id="ba-progress"></div>
    <div class="modal-actions"><button class="btn" data-close id="ba-close">Hide</button><button class="btn" id="ba-stop">Stop</button></div>`);
  const prog = m.el.querySelector('#ba-progress'), stopBtn = m.el.querySelector('#ba-stop'), close = m.el.querySelector('#ba-close');
  const draw = () => {
    if (!document.body.contains(m.el)) { if (b.view === draw) b.view = null; return; }
    if (b.finished) {
      prog.innerHTML = `<p>${b.done} of ${b.total} drafted.${b.failed ? ` <span class="error">Stopped: ${esc(b.failed)}</span>` : b.stop ? ' Stopped.' : ''}</p>`;
      stopBtn.remove(); close.textContent = 'Close'; return;
    }
    prog.innerHTML = `<div class="progress"><div style="width:${Math.round((b.done / b.total) * 100)}%"></div></div>
      <p class="small">${b.stop ? 'Stopping after this scan…' : `Reading ${esc(b.now)} (${b.done + 1} of ${b.total})…`}</p>
      <p class="muted small">You can hide this and keep working. The “AI drafting” button at the top brings it back.</p>`;
    stopBtn.disabled = b.stop;
  };
  stopBtn.onclick = () => { b.stop = true; drawAiChip(); draw(); };
  b.view = draw; draw();
}
function drawAiChip() {
  const el = document.getElementById('ai-chip'); if (!el) return;
  const b = batchAi;
  if (!b) { el.innerHTML = ''; return; }
  const text = `AI drafting ${Math.min(b.done + 1, b.total)} of ${b.total}${b.stop ? ' · stopping' : ' · Stop…'}`;
  const btn = el.querySelector('button');
  if (btn) { if (btn.textContent !== text) btn.textContent = text; return; } // update in place, so a click isn't lost
  el.innerHTML = `<button type="button" class="bk-chip inbox" data-ai-batch title="Show the AI drafting, or stop it">${esc(text)}</button>`;
}
document.addEventListener('click', e => { document.querySelectorAll('details.pg-more[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; }); });
document.addEventListener('click', e => { if (e.target.closest('[data-ai-batch]')) { e.preventDefault(); showBatchAi(); } });

// After the last scan has been moved out of a letter (or removed), ask whether to delete the
// empty letter rather than leave an "Untitled letter" in the list. Never done without asking,
// as details may have been typed in. Gaps in the numbering are fine: numbers are never reused.
async function offerDeleteEmpty(l) {
  if (!S.letters.has(l.id) || pagesOf(l).length) return false;
  const typed = ['title', 'date', 'fromId', 'summary', 'notes', 'placeFrom', 'placeTo'].some(k => l[k]) || (l.toIds || []).length || (l.peopleIds || []).length;
  const ok = await confirmBox(`${l.ref} has no scans left.${typed ? ' It still has some details typed in, which would go too.' : ''} Delete ${l.ref}?`, { ok: `Delete ${l.ref}`, cancel: 'Keep it', danger: typed });
  if (!ok) return false;
  await saveMany([{ store: 'letters', deleteId: l.id }]);
  toast(`${l.ref} deleted.`);
  return true;
}

function drawTranscribe(body, l, page, idx, { onChange, selectPage }) {
  const pages = pagesOf(l);
  if (!page) { body.innerHTML = '<p class="muted pad">Add the scans of this letter using “Add pages” on the left.</p>'; return; }
  const st = page.status || 'none';
  const reading = busy.has(page.id);
  body.innerHTML = `
    <div class="tr-head">
      <strong title="File in the archive folder: ${esc((page.file || '').split('/').pop())}">${esc(sideLabel(page, idx))}</strong> <span class="muted small">scan ${idx + 1} of ${pages.length}</span>
      <select id="pg-side" class="small-select" aria-label="What this scan shows">${SIDES.map(([k, t]) => `<option value="${k}" ${k === (page.side || 'page') ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <span class="spacer"></span>
      <button class="btn small" id="pg-hist" title="Earlier versions of this transcription">History</button>${infoBtn('history')}
      <details class="pg-more"><summary class="btn small" title="Move or remove this scan">This scan ▾</summary>
        <div class="pg-menu">
          <button class="btn small" id="pg-up" ${idx === 0 ? 'disabled' : ''}>↑ Move it earlier</button>
          <button class="btn small" id="pg-down" ${idx === pages.length - 1 ? 'disabled' : ''}>↓ Move it later</button>
          <button class="btn small" id="pg-moveto" title="This scan belongs to a different letter">Move to another letter…</button>
          <button class="btn small danger-outline" id="pg-del">Remove this scan</button>
        </div></details>
    </div>
    <div class="tr-actions">
      <button class="btn primary" id="ai-read" ${reading ? 'disabled' : ''}>${reading ? 'Reading…' : (page.transcription || '').trim() ? 'Read again with AI' : 'Read this scan with AI'}</button>
      ${pages.length > 1 ? `<button class="btn" id="ai-read-all">Read all unread scans</button>` : ''}
      <span class="spacer"></span>
      <button class="btn small ${S.readingView ? 'on' : ''}" id="tr-reading" title="Show a tidy version with the marks removed and wartime terms explained">Reading view</button>${infoBtn('readingView')}
    </div>
    <div class="marks" role="toolbar" aria-label="Transcription marks">
      <span class="muted small">Marks ${infoBtn('marks')}</span>
      <button class="btn small" data-ins="[illegible]" title="A word that can't be read">[illegible]</button>
      <button class="btn small" data-ins=" [?]" title="The word before is uncertain">[?]</button>
      <button class="btn small" data-wrap="[crossed out: |]" title="Crossed-out words. Select them first, or type inside">crossed out</button>
      <button class="btn small" data-wrap="[inserted: |]" title="Words added above the line">inserted</button>
      <button class="btn small" data-wrap="_|_" title="Underlined words">underline</button>
      <button class="btn small" data-ins="[censored]" title="Words cut out or blacked out by the censor">[censored]</button>
      <button class="btn small" data-wrap="[margin: |]" title="Writing in the margin">margin</button>
      <button class="btn small" data-wrap="[private]|[/private]" title="A passage to leave out of exports and booklets">private</button>
    </div>
    ${st === 'ai' ? '<div class="banner info">This is an AI draft. Please compare it with the scan line by line, correct anything wrong, then mark it as checked.</div>' : ''}
    <textarea id="tr-text" class="transcription" spellcheck="false" ${S.readingView ? 'hidden' : ''} placeholder="Type what this scan says here, keeping the original spelling and line breaks.&#10;&#10;Or click “Read this scan with AI” to get a first draft to correct.">${esc(page.transcription || '')}</textarea>
    ${S.readingView ? `<div class="reading" id="tr-readview">${readingHtml(page.transcription || '')}</div>
      <p class="muted small">Dotted words are explained when you point at them. Select any other word and press <button class="btn small" id="tr-explain">Explain selected words</button> to ask the AI.</p>` : ''}
    <div class="tr-foot">
      <label>Progress:
        <select id="tr-status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === st ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
      </label>
      <span class="muted small" id="tr-count"></span>
      ${checkedText(page) ? `<span class="muted small" id="tr-checkedby">${esc(checkedText(page))}</span>` : ''}
      <span class="spacer"></span>
      ${st !== 'checked' ? '<button class="btn success" id="tr-checked">✓ Mark as checked</button>' : ''}
      ${idx < pages.length - 1 ? '<button class="btn" id="tr-next">Next side ›</button>' : ''}
    </div>`;

  const ta = body.querySelector('#tr-text');
  const count = () => { const w = ta.value.trim().split(/\s+/).filter(Boolean).length; body.querySelector('#tr-count').textContent = `${w} word${w === 1 ? '' : 's'}`; };
  count();
  const persist = debounce(async () => {
    page.transcription = ta.value;
    if ((page.status || 'none') === 'none' && ta.value.trim()) {
      page.status = 'typed';
      body.querySelector('#tr-status').value = 'typed';
      onChange();
    }
    await save('pages', page);
  }, 500);
  ta.addEventListener('input', () => { count(); setSaving('saving'); persist(); });
  ta.addEventListener('blur', () => persist.flush());
  const prevCleanup = cleanup;
  cleanup = () => { persist.flush(); if (prevCleanup) prevCleanup(); };

  body.querySelectorAll('[data-ins]').forEach(b => b.onclick = () => {
    const ins = b.dataset.ins;
    const s = ta.selectionStart, e = ta.selectionEnd;
    ta.setRangeText(ins, s, e, 'end');
    ta.focus();
    ta.dispatchEvent(new Event('input'));
  });
  body.querySelectorAll('[data-wrap]').forEach(b => b.onclick = () => {
    const [before, after] = b.dataset.wrap.split('|');
    const s = ta.selectionStart, e = ta.selectionEnd;
    const sel = ta.value.slice(s, e);
    ta.setRangeText(before + sel + after, s, e, 'end');
    if (!sel) ta.setSelectionRange(s + before.length, s + before.length);
    ta.focus();
    ta.dispatchEvent(new Event('input'));
  });
  body.querySelector('#tr-reading').onclick = () => { persist.flush(); S.readingView = !S.readingView; drawTranscribe(body, l, page, idx, { onChange, selectPage }); };
  body.querySelector('#tr-explain')?.addEventListener('click', () => explainSelection());
  body.querySelector('#pg-side').onchange = async e => { page.side = e.target.value; await save('pages', page); await tidyFiles(l); drawTranscribe(body, l, page, idx, { onChange, selectPage }); };
  body.querySelector('#pg-hist').onclick = () => { persist.flush(); showHistory('pages', page, v => `<pre class="hist-pre">${esc(v.transcription || '(empty)')}</pre>`, restored => { Object.assign(page, restored); drawTranscribe(body, l, page, idx, { onChange, selectPage }); onChange(); }); };

  body.querySelector('#tr-status').onchange = async e => {
    persist.flush();
    if (e.target.value === 'checked') {
      const who = await myInitials();
      if (who === null) { e.target.value = page.status || 'none'; return; }
      page.checkedBy = who; page.checkedAt = Date.now();
    } else { delete page.checkedBy; delete page.checkedAt; }
    page.status = e.target.value; await save('pages', page); onChange(); drawTranscribe(body, l, page, idx, { onChange, selectPage });
  };
  body.querySelector('#tr-checked')?.addEventListener('click', async () => {
    persist.flush();
    if (!ta.value.trim() && !await confirmBox('This page has no transcription. Mark it as checked anyway (for example, a blank page)?')) return;
    const who = await myInitials();
    if (who === null) return;
    page.status = 'checked'; page.checkedBy = who; page.checkedAt = Date.now();
    await save('pages', page);
    onChange();
    toast(`${sideLabel(page, idx)} marked as checked.`, 'success', 2000);
    if (idx < pages.length - 1) selectPage(idx + 1); else drawTranscribe(body, l, page, idx, { onChange, selectPage });
  });
  body.querySelector('#tr-next')?.addEventListener('click', () => { persist.flush(); selectPage(idx + 1); });

  const move = async d => {
    persist.flush();
    const ids = [...l.pageIds];
    const i = ids.indexOf(page.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    l.pageIds = ids;
    await save('letters', l);
    await tidyFiles(l);
    selectPage(idx + d);
  };
  body.querySelector('#pg-up').onclick = () => move(-1);
  body.querySelector('#pg-down').onclick = () => move(1);
  body.querySelector('#pg-moveto').onclick = () => {
    persist.flush?.();
    const others = sortedLetters().filter(x => x.id !== l.id);
    const row = x => `<button type="button" class="pick-person" data-to="${x.id}"><span class="ref">${esc(x.ref)}</span> <strong>${esc(letterTitle(x))}</strong>
      <span class="muted small pk-sub">${esc([formatDate(x.date, x.dateApprox) || 'no date yet', `${pagesOf(x).length} scan${pagesOf(x).length === 1 ? '' : 's'}`].join(' · '))}</span></button>`;
    const m = modal(`<h2>Move ${esc(sideLabel(page, idx).toLowerCase())} to another letter</h2>
      <p class="muted">For a photo or scan that was added to the wrong letter. Its transcription goes with it, and the files are renamed to match.</p>
      <input type="search" id="mv-q" placeholder="Search: a reference, a name or a date" aria-label="Search letters">
      <div class="pick-list" id="mv-list"></div>
      <div class="modal-actions"><button class="btn" data-new>Make it a new letter</button><button class="btn" data-close>Cancel</button></div>`, { wide: true });
    const draw = () => {
      const q = m.el.querySelector('#mv-q').value.trim().toLowerCase();
      const hits = others.filter(x => !q || [x.ref, letterTitle(x), formatDate(x.date, x.dateApprox), personName(x.fromId)].join(' ').toLowerCase().includes(q)).slice(0, 60);
      m.el.querySelector('#mv-list').innerHTML = hits.length ? hits.map(row).join('') : '<p class="muted small">No letters match.</p>';
    };
    draw();
    m.el.querySelector('#mv-q').addEventListener('input', draw);
    const moveTo = async target => {
      m.close();
      l.pageIds = l.pageIds.filter(x => x !== page.id);
      target.pageIds = [...(target.pageIds || []), page.id];
      page.letterId = target.id;
      await saveMany([{ store: 'pages', value: page }, { store: 'letters', value: l }, { store: 'letters', value: target }]);
      await tidyFiles(target); // first, so the scan leaves this letter's folder before the rest are renumbered
      await tidyFiles(l);
      toast(`Moved to ${target.ref}.`, 'success', 5000);
      if (pagesOf(l).length) { route(); return; }
      await offerDeleteEmpty(l);
      location.hash = `#/letter/${target.id}`;
    };
    m.el.addEventListener('click', e => { const b = e.target.closest('[data-to]'); if (b) moveTo(S.letters.get(b.dataset.to)); });
    m.el.querySelector('[data-new]').onclick = async () => { const t = newLetter(); await save('letters', t); moveTo(t); };
    setTimeout(() => m.el.querySelector('#mv-q').focus(), 30);
  };
  body.querySelector('#pg-del').onclick = async () => {
    if (!await confirmBox(`Remove ${sideLabel(page, idx).toLowerCase()} (scan ${idx + 1}) and its transcription from this letter?`, { ok: 'Remove scan', danger: true })) return;
    persist.cancel?.();
    l.pageIds = l.pageIds.filter(x => x !== page.id);
    await saveMany([{ store: 'pages', deleteId: page.id }, { store: 'letters', value: l }]);
    await D['files:trash']([page.file, page.viewFile].filter(Boolean)).catch(() => {});
    await tidyFiles(l);
    if (!pagesOf(l).length && await offerDeleteEmpty(l)) { location.hash = '#/letters'; return; }
    selectPage(Math.max(0, idx - 1));
  };

  const readPage = p => aiReadPage(l, p);
  const redrawIfCurrent = p => { if (currentView === 'letter' && document.getElementById('tr-text') && pagesOf(l)[idx]?.id === p.id) drawTranscribe(body, l, p, idx, { onChange, selectPage }); };

  body.querySelector('#ai-read').onclick = async () => {
    persist.flush();
    if ((page.transcription || '').trim() && !await confirmBox('Replace the current text on this page with a new AI reading? Your typed text will be lost.', { ok: 'Replace it' })) return;
    if (!S.settings.apiKey) { needKey(); return; }
    const btn = body.querySelector('#ai-read');
    btn.disabled = true; btn.textContent = 'Reading… (usually under a minute)';
    try {
      await readPage(page);
      onChange();
      toast('Draft ready. Please check it against the scan.', 'success');
    } catch (e) {
      toast(e.message, 'error', 9000);
    }
    redrawIfCurrent(page);
  };

  body.querySelector('#ai-read-all')?.addEventListener('click', async () => {
    persist.flush();
    if (!S.settings.apiKey) { needKey(); return; }
    const todo = pagesOf(l).filter(p => !(p.transcription || '').trim() && !busy.has(p.id));
    if (!todo.length) { toast('Every page already has some text.'); return; }
    const btn = body.querySelector('#ai-read-all');
    btn.disabled = true;
    let n = 0;
    for (const p of todo) {
      btn.textContent = `Reading page ${++n} of ${todo.length}…`;
      try { await readPage(p); onChange(); } catch (e) { toast(e.message, 'error', 9000); break; }
    }
    btn.textContent = 'Read all unread scans'; btn.disabled = false;
    toast('Finished reading. Please check each page against its scan.', 'success');
    redrawIfCurrent(pagesOf(l)[idx]);
  });
}

// Initials for "checked by", asked for once and kept in Settings. Returns null if cancelled.
async function myInitials() {
  if (S.settings.initials) return S.settings.initials;
  const v = await promptBox('Your initials, to record who checked each page (you can change them in Settings)', '', 'e.g. KP');
  if (!v) return null;
  S.settings.initials = v.slice(0, 8);
  await saveSettings();
  return S.settings.initials;
}
const checkedText = p => p.status === 'checked' && p.checkedBy ? `Checked by ${p.checkedBy}${p.checkedAt ? ' on ' + new Date(p.checkedAt).toLocaleDateString('en-GB', { dateStyle: 'medium' }) : ''}` : '';

function needKey() {
  const m = modal(`<h2>AI reading needs an API key</h2>
    <p>To let the AI read pages, add a Claude API key in Settings. It costs a few pence per page, paid to Anthropic. Settings › AI reading explains how to get a key, step by step (about five minutes).</p>
    <p>You can still type every letter yourself without a key.</p>
    <div class="modal-actions"><button class="btn" data-close>Not now</button><a class="btn primary" href="#/settings" data-close>Go to Settings</a></div>`);
  return m;
}

function drawDetails(body, l, onTitle) {
  const placeNames = () => [...S.places.values()].map(p => p.name).sort(naturalCompare);
  const repliesHere = [...S.letters.values()].filter(x => x.repliesTo === l.id).sort((a, b) => naturalCompare(a.ref, b.ref));
  const type = l.type || 'Letter';
  const v = k => esc(l[k] || '');
  const txt = (id, label, k, ph = '', extra = '') => `<label>${label}<input id="${id}" data-k="${k}" value="${v(k)}" placeholder="${esc(ph)}" ${extra}></label>`;
  body.innerHTML = `
    <div class="details">
      <div class="ai-box">
        <button class="btn" id="ai-suggest">✨ Suggest details from the transcription</button>
        <button class="btn small" id="d-hist">History</button>
        <span class="muted small">The AI reads the typed text and proposes the fields below for you to accept.</span>
      </div>
      <div class="grid2">
        <label>Reference number ${infoBtn('ref')}<input id="d-ref" value="${esc(l.ref)}"></label>
        <label>Type ${infoBtn('type')}<select id="d-type">${LETTER_TYPES.map(t => `<option ${t === type ? 'selected' : ''}>${t}</option>`).join('')}${LETTER_TYPES.includes(type) ? '' : `<option selected>${esc(type)}</option>`}</select></label>
      </div>
      ${txt('d-title', `Short title <span class="muted">(optional, e.g. “First letter from camp”)</span> ${infoBtn('title')}`, 'title')}
      ${allFolders().length ? `<label>Folder ${infoBtn('folders')}<select id="d-folder"><option value="">Not in a folder</option>${allFolders().map(f => `<option value="${f.id}" ${l.folderId === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select></label>` : ''}
      ${typeFields(l)}

      <h3 class="d-sec">When</h3>
      <div class="grid2">
        <label>Date written ${infoBtn('date')}<input id="d-date" value="${esc(l.dateText || formatDate(l.date, l.dateApprox))}" placeholder="e.g. 12 May 1943, May 1943, c. 1943"><span class="hint" id="d-date-hint"></span></label>
        ${txt('d-postmark', `Postmark ${infoBtn('postmark')}`, 'postmark', 'date and place or number on the postmark')}
      </div>
      <details class="sub" ${l.dateEarliest || l.dateLatest || l.dateEvidence ? 'open' : ''}><summary>Undated? Record a date range and the evidence ${infoBtn('dateRange')}</summary>
        <div class="grid2">
          <label>Earliest possible date<input id="d-early" value="${esc(l.dateEarliestText || formatDate(l.dateEarliest))}" placeholder="e.g. June 1944"></label>
          <label>Latest possible date<input id="d-late" value="${esc(l.dateLatestText || formatDate(l.dateLatest))}" placeholder="e.g. August 1944"></label>
        </div>
        ${txt('d-evidence', 'How do we know?', 'dateEvidence', 'e.g. mentions D-Day; letter number 23 falls between L014 and L016; postmark')}
      </details>

      <h3 class="d-sec">From</h3>
      <div class="grid2">
        <div class="field"><span class="label">Writer ${infoBtn('writer')}</span><div id="d-from"></div></div>
        <div class="field"><span class="label">Written from (place) ${infoBtn('placeFrom')}</span><div id="d-place"></div></div>
      </div>
      <label>Sender's address as written <span class="muted">(copy it exactly: service number, rank, unit, FPO, ship or camp)</span> ${infoBtn('fromAddress')}<textarea id="d-fromaddr" data-k="fromAddress" rows="2" placeholder="e.g. 14472331 Pte J. Smith, B Coy, 2nd Bn Royal Norfolk Regt, c/o APO">${v('fromAddress')}</textarea></label>
      <div id="d-addr-hint-from"></div><div id="d-town-from"></div>
      <div class="grid2">
        ${txt('d-lnum', `Writer's own letter number ${infoBtn('letterNumber')}`, 'letterNumber', 'e.g. 23, if the writer numbered their letters')}
        ${txt('d-fpo', `Field Post Office or APO number ${infoBtn('fpo')}`, 'fpo', 'e.g. FPO 302')}
      </div>

      <h3 class="d-sec">To</h3>
      <div class="grid2">
        <div class="field"><span class="label">Recipients ${infoBtn('recipients')}</span><div id="d-to"></div></div>
        <div class="field"><span class="label">Sent to (place) ${infoBtn('placeTo')}</span><div id="d-toplace"></div></div>
      </div>
      <label>Recipient's address as written ${infoBtn('toAddress')}<textarea id="d-toaddr" data-k="toAddress" rows="2" placeholder="e.g. Mrs E. Hughes, 14 Mill Lane, Bolton, Lancs">${v('toAddress')}</textarea></label>
      <div id="d-addr-hint-to"></div><div id="d-town-to"></div>
      <div class="field"><span class="label">This replies to ${infoBtn('repliesTo')}</span><div class="row"><button type="button" class="btn" id="d-replies">${l.repliesTo && S.letters.get(l.repliesTo) ? `↩ ${esc(S.letters.get(l.repliesTo).ref)} · ${esc(letterTitle(S.letters.get(l.repliesTo)))}` : 'Not a reply, or not known · Choose…'}</button>${l.repliesTo ? '<button type="button" class="btn small" id="d-replies-clear">Clear</button>' : ''}</div></div>
      ${txt('d-repliesnote', `Reply clue <span class="muted">(what the letter says, e.g. “thanks for yours of the 5th”)</span> ${infoBtn('replyClue')}`, 'repliesToNote')}
      ${repliesHere.length ? `<p class="small">Answered by: ${repliesHere.map(x => `<a href="#/letter/${x.id}">${esc(x.ref)}</a>`).join(', ')}</p>` : ''}
      ${l.fromId && (l.toIds || []).length ? `<p class="small"><a href="#/conversation?a=${l.fromId}&b=${l.toIds[0]}">Read the letters between ${esc(personName(l.fromId))} and ${esc(personName(l.toIds[0]))} as a conversation ›</a></p>` : ''}

      <h3 class="d-sec">Contents</h3>
      <label>Summary ${infoBtn('summary')}<textarea id="d-summary" data-k="summary" rows="4" placeholder="A few sentences on what the letter is about">${v('summary')}</textarea></label>
      <div class="field"><span class="label">People mentioned ${infoBtn('peopleMentioned')}</span><div id="d-people"></div></div>
      <div class="field"><span class="label">Places mentioned ${infoBtn('placesMentioned')}</span><div id="d-places"></div></div>
      <div class="field"><span class="label">Tags / themes ${infoBtn('tags')}</span><div id="d-tags"></div></div>

      <h3 class="d-sec">Censorship ${infoBtn('censor')}</h3>
      <div class="grid3">
        ${txt('d-cstamp', 'Censor stamp or label', 'censor', 'e.g. Passed by Censor')}
        ${txt('d-cnum', 'Censor number', 'censorNumber', 'e.g. 1234')}
        ${txt('d-csig', "Censor's signature or initials", 'censorSignature')}
      </div>
      <div class="row wrap">
        <label class="inline"><input type="checkbox" id="d-cut" ${l.censoredPassages ? 'checked' : ''}> Passages cut out or blacked out</label>
        <label class="inline"><input type="checkbox" id="d-examiner" ${l.examinerLabel ? 'checked' : ''}> Opened by Examiner label</label>
      </div>

      <h3 class="d-sec">The original</h3>
      <div class="grid2">
        ${txt('d-physical', `Where the original is kept ${infoBtn('physical')}`, 'physicalLocation', 'e.g. Box 1, Folder 3')}
        ${txt('d-condition', `Condition ${infoBtn('condition')}`, 'condition', 'e.g. good, torn fold, faded pencil')}
      </div>
      ${txt('d-prov', `Where it came from <span class="muted">(whose bundle, and how it reached you)</span> ${infoBtn('provenance')}`, 'provenance', 'e.g. Gran’s tin of letters, given by Aunt May in 2025', 'list="dl-prov"')}
      ${txt('d-enclosures', `Enclosures ${infoBtn('enclosures')}`, 'enclosures', 'e.g. photograph, pressed flower, newspaper cutting')}

      <h3 class="d-sec">Privacy and rights ${infoBtn('rights')}</h3>
      <label class="inline"><input type="checkbox" id="d-private" ${l.private ? 'checked' : ''}> Private: leave this letter out of exports, booklets and Word documents ${infoBtn('private')}</label>
      <div class="grid2">
        ${txt('d-rights', 'Copyright holder', 'rightsHolder', "usually the writer's heirs")}
        ${txt('d-perm', 'Permission to share or publish', 'permission', 'e.g. family only; agreed by Aunt May 2026')}
      </div>
      <p class="muted small">Unpublished letters by writers who died before 1969 stay in UK copyright until 31 December 2039, so ask the writer's family before publishing them. Mark single passages as private with the <em>private</em> button above the transcription.</p>

      <label>Notes ${infoBtn('notes')}<textarea id="d-notes" data-k="notes" rows="4" placeholder="Anything else: family background, questions to ask relatives">${v('notes')}</textarea></label>
      <datalist id="dl-places">${placeNames().map(n => `<option value="${esc(n)}">`).join('')}</datalist>
      <datalist id="dl-prov">${[...new Set([...S.letters.values()].map(x => x.provenance).filter(Boolean))].sort(naturalCompare).map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    </div>`;

  const persist = debounce(async () => { await save('letters', l); onTitle(); }, 400);
  const prevCleanup = cleanup;
  cleanup = () => { persist.flush(); if (prevCleanup) prevCleanup(); };
  body.querySelectorAll('[data-k]').forEach(el => el.addEventListener('input', e => { l[el.dataset.k] = e.target.value; setSaving('saving'); persist(); }));
  const check = (sel, key) => body.querySelector(sel)?.addEventListener('change', e => { l[key] = e.target.checked; persist(); });
  check('#d-cut', 'censoredPassages'); check('#d-examiner', 'examinerLabel'); check('#d-private', 'private'); check('#d-signed', 'honourSigned');
  body.querySelectorAll('[data-fspc]').forEach(cb => cb.addEventListener('change', () => {
    l.fspcKept = [...body.querySelectorAll('[data-fspc]')].filter(x => x.checked).map(x => Number(x.dataset.fspc));
    persist();
  }));
  body.querySelector('#d-folder')?.addEventListener('change', async e => {
    if (e.target.value) { l.folderId = e.target.value; delete l.notForFolder; } else delete l.folderId;
    persist.flush(); await save('letters', l);
    toast(e.target.value ? `${l.ref} is now in “${folderById(e.target.value)?.name}”.` : `${l.ref} is no longer in a folder.`, 'success', 3000);
  });
  body.querySelector('#d-type').onchange = e => { l.type = e.target.value; persist.flush(); save('letters', l).then(() => drawDetails(body, l, onTitle)); };
  body.querySelector('#d-replies').onclick = () => { persist.flush(); pickReply(l, id => { l.repliesTo = id; save('letters', l).then(() => drawDetails(body, l, onTitle)); }); };
  body.querySelector('#d-replies-clear')?.addEventListener('click', () => { l.repliesTo = null; persist.flush(); save('letters', l).then(() => drawDetails(body, l, onTitle)); });
  body.querySelector('#d-hist').onclick = () => { persist.flush(); showHistory('letters', l, h => `<p><strong>${esc(h.ref)}</strong> ${esc(h.title || '')}</p><p class="small">${esc([h.dateText, h.summary].filter(Boolean).join(' · '))}</p>`, r => { Object.assign(l, r); drawDetails(body, l, onTitle); onTitle(); }); };
  body.querySelector('#d-ref').addEventListener('change', async e => {
    const nv = e.target.value.trim();
    if (!nv) { e.target.value = l.ref; return; }
    const clash = [...S.letters.values()].find(x => x.id !== l.id && folderName(x.ref).toLowerCase() === folderName(nv).toLowerCase());
    if (clash) { toast(clash.ref.toLowerCase() === nv.toLowerCase() ? `Another letter already uses ${nv}.` : `${nv} is too close to ${clash.ref}: their scans would go in the same folder. Please choose a different reference.`, 'error', 7000); e.target.value = l.ref; return; }
    l.ref = nv; persist.flush(); await save('letters', l); document.querySelector('.letter-head .ref').textContent = nv;
    await tidyFiles(l);
    toast(`Scan files renamed to ${nv}.`, 'success', 2500);
  });

  const dateField = (inputSel, textKey, valueKey, approxKey, hintEl) => {
    const input = body.querySelector(inputSel);
    const show = () => {
      const val = input.value.trim();
      const p = parseDate(val);
      if (hintEl) {
        hintEl.textContent = !val ? '' : p ? `Understood as ${formatDate(p.value, p.approx)}` : 'Not understood as a date. It will be kept as written, but won’t sort on the timeline.';
        hintEl.className = 'hint ' + (val && !p ? 'warn' : '');
      }
      l[textKey] = val; l[valueKey] = p ? p.value : ''; if (approxKey) l[approxKey] = p ? p.approx : false;
    };
    show();
    input.addEventListener('input', () => { show(); setSaving('saving'); persist(); });
  };
  dateField('#d-date', 'dateText', 'date', 'dateApprox', body.querySelector('#d-date-hint'));
  dateField('#d-early', 'dateEarliestText', 'dateEarliest', null, null);
  dateField('#d-late', 'dateLatestText', 'dateLatest', null, null);

  personPicker(body.querySelector('#d-from'), { ids: l.fromId ? [l.fromId] : [], single: true, placeholder: 'Who wrote it', onChange: ids => { l.fromId = ids[0] || null; persist(); addressHints(); } });
  placeField(body.querySelector('#d-place'), { placeId: l.placeId, placeholder: 'Town, camp or ship', onPick: id => { l.placeId = id; persist(); } });
  placeField(body.querySelector('#d-toplace'), { placeId: l.toPlaceId, placeholder: 'Where it was sent', onPick: id => { l.toPlaceId = id; persist(); } });

  const multi = (sel, kind, key, placeholder, sugg) => chipInput(body.querySelector(sel), {
    values: kind === 'tag' ? (l[key] || []) : (l[key] || []).map(placeName).filter(Boolean),
    suggestions: sugg, placeholder,
    onChange: async names => {
      if (kind === 'tag') l[key] = names.map(n => n.toLowerCase());
      else { const ids = []; for (const n of names) ids.push(await resolveName(kind, n)); l[key] = [...new Set(ids.filter(Boolean))]; }
      persist();
      if (key === 'toIds') addressHints();
    },
  });
  personPicker(body.querySelector('#d-to'), { ids: l.toIds || [], placeholder: 'Add a name', onChange: ids => { l.toIds = ids; persist(); addressHints(); } });
  personPicker(body.querySelector('#d-people'), { ids: l.peopleIds || [], placeholder: 'Add a name', onChange: ids => { l.peopleIds = ids; persist(); } });
  multi('#d-places', 'place', 'placeIds', 'Add a place, press Enter', placeNames);
  multi('#d-tags', 'tag', 'tags', 'Add a tag, press Enter', allTags);

  // Suggest the writer's or recipient's known address around the letter's date.
  const addressHints = () => {
    const hint = (personId, el, key) => {
      const target = body.querySelector(el);
      const a = personId && addressAt(S.people.get(personId), l.date || l.dateEarliest);
      if (!a || (l[key] || '').trim()) { target.innerHTML = ''; return; }
      target.innerHTML = `<p class="small addr-hint">${esc(personName(personId))}'s address around then: <em>${esc(a.address)}</em> <button class="btn small" type="button">Use it</button></p>`;
      target.querySelector('button').onclick = () => {
        l[key] = a.address;
        body.querySelector(key === 'fromAddress' ? '#d-fromaddr' : '#d-toaddr').value = a.address;
        if (a.placeId && !l[key === 'fromAddress' ? 'placeId' : 'toPlaceId']) l[key === 'fromAddress' ? 'placeId' : 'toPlaceId'] = a.placeId;
        persist.flush(); save('letters', l).then(() => drawDetails(body, l, onTitle));
      };
    };
    hint(l.fromId, '#d-addr-hint-from', 'fromAddress');
    hint((l.toIds || [])[0], '#d-addr-hint-to', 'toAddress');
  };
  addressHints();

  // An ordinary address with a street ("12 High Street, Okehampton, Devon") names its town: offer it
  // for the place box when that is empty. Forces addresses (APO, c/o, regiments) have no street the
  // map can find, so nothing is offered for them, and the town must be written in the address itself.
  const townOffer = async (key, placeKey, sel, label) => {
    const target = body.querySelector(sel);
    if (!target) return;
    const addr = String(l[key] || '').trim();
    if (target.dataset.addr === addr && target.firstChild && !l[placeKey]) return; // already offered: leave the buttons be
    target.innerHTML = ''; target.dataset.addr = '';
    if (!addr || l[placeKey] || POSTAL_RE.test(addr) || townsDeclined.has(l.id + key + addr)) return;
    let res;
    try { res = await geocode(addr.replace(/\s*\n\s*/g, ', '), { ukFirst: true, limit: 3 }); } catch { return; }
    if (String(l[key] || '').trim() !== addr || l[placeKey] || !document.body.contains(target)) return;
    const named = t => new RegExp(`(^|[^a-z])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i').test(addr);
    const r = (res || []).find(x => ['exact', 'street'].includes(x.accuracy) && x.address.town && named(x.address.town));
    if (!r) return;
    const town = r.address.town;
    target.dataset.addr = addr;
    target.innerHTML = `<p class="small addr-hint town-offer">${label}: <strong>${esc(town)}</strong>, from the address? <button class="btn small" type="button" data-use>Use it</button> <button class="btn link small" type="button" data-no>No</button></p>`;
    target.querySelector('[data-no]').onclick = () => { townsDeclined.add(l.id + key + addr); target.innerHTML = ''; };
    target.querySelector('[data-use]').onclick = async () => {
      const pl = findByName(S.places, town) || { id: uid('pl_'), name: town, lat: null, lng: null, notes: '', created: Date.now() };
      if (!located(pl) && !isPostal(pl) && pl.accuracy !== 'unmappable') {
        let placed = false;
        try { placed = await placeIfClear(pl, await geocode(town, { ukFirst: true, limit: 5 })); } catch { /* use the address's position */ }
        if (!placed) {
          pl.lat = r.lat; pl.lng = r.lng; pl.accuracy = 'town';
          pl.geoLabel = [town, r.address.county, r.address.country].filter(Boolean).join(', ');
          pl.geoSource = r.source;
          await save('places', pl);
        }
      } else if (!S.places.has(pl.id)) await save('places', pl);
      l[placeKey] = pl.id;
      persist.flush();
      await save('letters', l);
      toast(`${label}: ${town}${located(pl) ? ', on the map' : ''}.`, 'success', 3000);
      drawDetails(body, l, onTitle);
    };
  };
  const townOffers = () => {
    townOffer('fromAddress', 'placeId', '#d-town-from', 'Written from');
    townOffer('toAddress', 'toPlaceId', '#d-town-to', 'Sent to');
  };
  body.querySelector('#d-fromaddr').addEventListener('change', townOffers);
  body.querySelector('#d-toaddr').addEventListener('change', townOffers);
  townOffers();

  body.querySelector('#ai-suggest').onclick = async () => {
    if (!S.settings.apiKey) { needKey(); return; }
    persist.flush();
    const btn = body.querySelector('#ai-suggest');
    btn.disabled = true; btn.textContent = 'Reading the transcription…';
    try {
      const sug = await suggestDetails(S.settings, publicText(letterText(l)), {
        knownPeople: [...S.people.values()].map(p => [p.name, p.aka && `also known as ${p.aka}`, p.relationship, p.lifeDates].filter(Boolean).join(', ')),
        knownPlaces: [...S.places.values()].map(p => p.name),
        writer: personName(l.fromId), recipients: (l.toIds || []).map(personName),
      });
      reviewSuggestions(l, sug, () => drawDetails(body, l, onTitle));
    } catch (e) {
      toast(e.message, 'error', 9000);
    }
    btn.disabled = false; btn.textContent = '✨ Suggest details from the transcription';
  };
}

// Choosing the letter this one answers: the likely ones first (from the person being written
// to, sent to the writer, shortly before), then every other letter, with a search box.
function pickReply(l, onPick) {
  const when = x => x.date || x.dateEarliest || '';
  const mine = when(l);
  const clueDay = (String(l.repliesToNote || '').match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/) || [])[1];
  const likely = [...S.letters.values()].filter(x => x.id !== l.id && l.fromId && x.fromId && (l.toIds || []).includes(x.fromId) && (x.toIds || []).includes(l.fromId) && (!mine || !when(x) || when(x) <= mine))
    .sort((a, b) => {
      const ca = clueDay && a.date && Number(a.date.slice(8, 10)) === Number(clueDay), cb = clueDay && b.date && Number(b.date.slice(8, 10)) === Number(clueDay);
      if (ca !== cb) return ca ? -1 : 1;
      return when(b).localeCompare(when(a));
    }).slice(0, 12);
  const row = x => `<button type="button" class="pick-person" data-id="${x.id}"><span class="ref">${esc(x.ref)}</span> <strong>${esc(letterTitle(x))}</strong>
    <span class="muted small pk-sub">${esc([formatDate(x.date, x.dateApprox) || (x.dateEarliest ? 'about ' + formatDate(x.dateEarliest) : 'undated'), [personName(x.fromId), (x.toIds || []).map(personName).join(', ')].filter(Boolean).join(' → ')].filter(Boolean).join(' · '))}${clueDay && x.date && Number(x.date.slice(8, 10)) === Number(clueDay) ? ' · matches the reply clue' : ''}</span></button>`;
  const who = l.fromId && (l.toIds || []).length ? `letters from ${(l.toIds || []).map(personName).join(' or ')} to ${personName(l.fromId)}${mine ? ', written before this one' : ''}` : '';
  const m = modal(`<h2>Which letter does ${esc(l.ref)} reply to?</h2>
    <input type="search" id="rp-q" placeholder="Search: a reference, a name, a date or a word" aria-label="Search letters">
    <div id="rp-likely">${who ? `<h3 class="small-head">Most likely: ${esc(who)}</h3>${likely.length ? `<div class="pick-list">${likely.map(row).join('')}</div>` : `<p class="muted small">None in the archive yet.${l.repliesToNote ? ` The reply clue (“${esc(l.repliesToNote)}”) keeps the hint until that letter turns up.` : ' Write what the letter says in the Reply clue box, so the hint is kept until that letter turns up.'}</p>`}` : '<p class="muted small">Fill in the writer and recipient first and the likely letters will be shown here.</p>'}</div>
    <h3 class="small-head">All letters</h3><div class="pick-list" id="rp-all"></div>
    <div class="modal-actions"><button class="btn" data-none>Not a reply / not known</button><button class="btn" data-close>Cancel</button></div>`, { wide: true });
  const all = sortedLetters().filter(x => x.id !== l.id);
  const draw = () => {
    const q = m.el.querySelector('#rp-q').value.trim().toLowerCase();
    const hits = all.filter(x => !q || [x.ref, letterTitle(x), formatDate(x.date, x.dateApprox), x.dateText, personName(x.fromId), (x.toIds || []).map(personName).join(' '), x.summary].join(' ').toLowerCase().includes(q)).slice(0, 60);
    m.el.querySelector('#rp-all').innerHTML = hits.length ? hits.map(row).join('') : '<p class="muted small">No letters match.</p>';
  };
  draw();
  m.el.querySelector('#rp-q').addEventListener('input', draw);
  m.el.addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) { m.close(); onPick(b.dataset.id); } });
  m.el.querySelector('[data-none]').onclick = () => { m.close(); onPick(null); };
  setTimeout(() => m.el.querySelector('#rp-q').focus(), 30);
}

// Extra fields for particular kinds of wartime post.
function typeFields(l) {
  const t = l.type || '';
  if (/Field Service Post Card/.test(t)) {
    const kept = new Set(l.fspcKept || []);
    return `<fieldset class="typebox"><legend>Field Service Post Card (Army Form A2042)</legend>
      <p class="muted small">Soldiers crossed out the printed lines that did not apply. Tick the lines that were <strong>left in</strong>.</p>
      ${FSPC_LINES.map((line, i) => `<label class="inline fspc"><input type="checkbox" data-fspc="${i}" ${kept.has(i) ? 'checked' : ''}> ${esc(line)}</label>`).join('')}
    </fieldset>`;
  }
  if (/honour envelope/i.test(t)) return `<fieldset class="typebox"><legend>Green honour envelope</legend>
    <p class="muted small">The writer signed to say the contents were only private and family matters, so it skipped the unit censor (but could still be opened at the base).</p>
    <label class="inline"><input type="checkbox" id="d-signed" ${l.honourSigned ? 'checked' : ''}> Signed by the writer</label></fieldset>`;
  if (/Prisoner of war/.test(t)) return `<fieldset class="typebox"><legend>Prisoner of war post</legend><div class="grid2">
    <label>Camp name or number<input data-k="powCamp" value="${esc(l.powCamp || '')}" placeholder="e.g. Stalag Luft III"></label>
    <label>Prisoner number<input data-k="powNumber" value="${esc(l.powNumber || '')}"></label></div></fieldset>`;
  if (/Red Cross/.test(t)) return `<fieldset class="typebox"><legend>Red Cross message</legend>
    <p class="muted small">Messages were limited to 25 words, and the reply was often written on the back of the same form.</p>
    <label>Message reference<input data-k="redCrossRef" value="${esc(l.redCrossRef || '')}"></label></fieldset>`;
  if (/Airgraph/.test(t)) return `<fieldset class="typebox"><legend>Airgraph</legend>
    <p class="muted small">Airgraphs were written on a form, photographed onto film, flown home and printed small.</p>
    <label>Airgraph number<input data-k="airgraphNumber" value="${esc(l.airgraphNumber || '')}"></label></fieldset>`;
  if (/Official notice/.test(t)) return `<fieldset class="typebox"><legend>Official notice</legend>
    <label>Form number and subject<input data-k="formNumber" value="${esc(l.formNumber || '')}" placeholder="e.g. Army Form B104-82, notification of death"></label></fieldset>`;
  return '';
}

// A person's address at a given date, from their list of addresses over time.
function addressAt(person, date) {
  if (!person || !(person.addresses || []).length) return null;
  const d = date || '';
  const hits = person.addresses.filter(a => a.address && (!d || ((!a.from || a.from <= d.slice(0, (a.from || '').length) || a.from.slice(0, d.length) <= d) && (!a.to || d.slice(0, a.to.length) <= a.to))));
  return hits[0] || null;
}

function reviewSuggestions(l, s, done) {
  const rows = [
    ['date', 'Date written', s.date_written, l.dateText || formatDate(l.date, l.dateApprox)],
    ['from', 'From', s.sender, personName(l.fromId)],
    ['to', 'To', (s.recipients || []).join('; '), (l.toIds || []).map(personName).join('; ')],
    ['place', 'Written from', s.place_written_from, placeName(l.placeId)],
    ['fromAddress', "Sender's address as written", s.sender_address, l.fromAddress],
    ['toPlace', 'Sent to', s.place_sent_to, placeName(l.toPlaceId)],
    ['toAddress', "Recipient's address as written", s.recipient_address, l.toAddress],
    ['letterNumber', "Writer's letter number", s.letter_number, l.letterNumber],
    ['fpo', 'Field Post Office or APO number', s.fpo_number, l.fpo],
    ['repliesNote', 'Replies to', s.replies_to, l.repliesToNote],
    ['early', 'Earliest possible date', s.date_earliest, l.dateEarliestText],
    ['late', 'Latest possible date', s.date_latest, l.dateLatestText],
    ['evidence', 'Date evidence', s.date_evidence, l.dateEvidence],
    ['censor', 'Censorship', s.censorship, l.censor],
    ['summary', 'Summary', s.summary, l.summary],
    ['people', 'People mentioned (added)', (s.people_mentioned || []).join('; '), (l.peopleIds || []).map(personName).join('; ')],
    ['places', 'Places mentioned (added)', (s.places_mentioned || []).join('; '), (l.placeIds || []).map(placeName).join('; ')],
    ['tags', 'Tags (added)', (s.themes || []).join('; '), (l.tags || []).join('; ')],
  ].filter(r => (r[2] || '').trim());
  if (!rows.length) { toast('The AI found nothing to suggest for this letter.'); return; }
  // Names: each one can be ticked separately. Names not yet in the archive start unticked and are
  // marked "new", so "Mum", "Bert" and "Albert Hughes" don't quietly become three different people.
  const NAME_ROWS = { from: 'person', to: 'person', people: 'person', place: 'place', toPlace: 'place', places: 'place' };
  // How sure we are which person or place a suggested name means. Only a single clear match
  // starts ticked; anything else is asked about when the suggestions are applied.
  const nameState = (kind, n) => {
    if (kind === 'place') return findByName(S.places, n) ? 'known' : 'new';
    if (isFamilyWord(n)) return 'family';
    const { exact, near } = matchPeople([...S.people.values()], n);
    if (exact.length === 1) return 'known';
    if (exact.length > 1) return 'several';
    return near.length ? 'similar' : 'new';
  };
  const BADGES = {
    new: '<span class="badge new" title="Not in the archive yet. Tick it to add it, or check the spelling first.">new</span>',
    several: '<span class="badge new" title="More than one person in the archive has this name. You will be asked which one.">several with this name</span>',
    similar: '<span class="badge new" title="Someone with a similar name is already in the archive. You will be asked whether it is them.">similar name listed</span>',
    family: '<span class="badge new" title="A family word means different people in different letters. You will be asked who it is.">who is this?</span>',
  };
  const cell = (k, val) => {
    if (NAME_ROWS[k] && ['to', 'people', 'places'].includes(k)) {
      const names = val.split(';').map(x => x.trim()).filter(Boolean);
      return `<div class="namelist">${names.map((n, i) => { const st = nameState(NAME_ROWS[k], n); return `<label class="inline"><input type="checkbox" data-n="${k}" data-i="${i}" ${st === 'known' ? 'checked' : ''}> <input data-nv="${k}" data-i="${i}" value="${esc(n)}">${BADGES[st] || ''}</label>`; }).join('')}</div>`;
    }
    const input = ['summary', 'fromAddress', 'toAddress'].includes(k) ? `<textarea data-v="${k}" rows="3">${esc(val)}</textarea>` : `<input data-v="${k}" value="${esc(val)}">`;
    return input + (NAME_ROWS[k] ? BADGES[nameState(NAME_ROWS[k], val)] || '' : '');
  };
  const ticked = (k, val, cur) => {
    if (NAME_ROWS[k] && nameState(NAME_ROWS[k], val) !== 'known') return false;
    return !cur || k === 'tags';
  };
  const m = modal(`<h2>Suggested details</h2>
    <p class="muted">Tick the suggestions you want to use. You can edit any of them before applying. Names that aren't clearly someone already in the archive start unticked and are marked: if you tick them, you'll be asked who they are, so the same person isn't added twice and people who share a name aren't mixed up.</p>
    <table class="sugg"><thead><tr><th></th><th>Field</th><th>Suggestion</th><th>Currently</th></tr></thead><tbody>
    ${rows.map(([k, label, val, cur]) => `<tr><td>${['to', 'people', 'places'].includes(k) ? '' : `<input type="checkbox" data-k="${k}" ${ticked(k, val, cur) ? 'checked' : ''} aria-label="Use ${esc(label)}">`}</td>
      <td>${esc(label)}</td><td>${cell(k, val)}</td><td class="muted">${esc(cur || '—')}</td></tr>`).join('')}
    </tbody></table>
    <p class="muted small">Ticked new names are added to the People and Places lists. Family words like “Mother” are never added as a person: you'll be asked who is meant.</p>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="apply">Apply ticked suggestions</button></div>`, { wide: true });
  m.el.querySelector('#apply').onclick = async () => {
    const val = k => m.el.querySelector(`[data-v="${k}"]`).value.trim();
    const split = k => val(k).split(';').map(x => x.trim()).filter(Boolean);
    const use = k => m.el.querySelector(`[data-k="${k}"]`)?.checked;
    const pickedNames = k => [...m.el.querySelectorAll(`[data-n="${k}"]`)].filter(c => c.checked).map(c => m.el.querySelector(`[data-nv="${k}"][data-i="${c.dataset.i}"]`).value.trim()).filter(Boolean);
    const ctx = `${l.ref}`;
    const ids = async (kind, names) => { const out = []; for (const n of names) out.push(kind === 'person' ? await choosePerson(n, { context: ctx }) : await resolveName(kind, n)); return out.filter(Boolean); };
    if (use('date')) { const p = parseDate(val('date')); l.dateText = val('date'); l.date = p ? p.value : ''; l.dateApprox = p ? p.approx : false; }
    if (use('from')) l.fromId = (await choosePerson(val('from'), { context: ctx })) || l.fromId;
    const toNames = pickedNames('to');
    if (toNames.length) l.toIds = [...new Set([...(l.toIds || []), ...(await ids('person', toNames))])];
    if (use('place')) l.placeId = await resolveName('place', val('place'));
    if (use('toPlace')) l.toPlaceId = await resolveName('place', val('toPlace'));
    if (use('fromAddress')) l.fromAddress = val('fromAddress');
    if (use('toAddress')) l.toAddress = val('toAddress');
    if (use('letterNumber')) l.letterNumber = val('letterNumber');
    if (use('fpo')) l.fpo = val('fpo');
    if (use('repliesNote')) l.repliesToNote = val('repliesNote');
    if (use('early')) { const p = parseDate(val('early')); l.dateEarliestText = val('early'); l.dateEarliest = p ? p.value : ''; }
    if (use('late')) { const p = parseDate(val('late')); l.dateLatestText = val('late'); l.dateLatest = p ? p.value : ''; }
    if (use('evidence')) l.dateEvidence = val('evidence');
    if (use('censor')) l.censor = val('censor');
    if (use('summary')) l.summary = val('summary');
    const skip = new Set([l.fromId, ...(l.toIds || [])]);
    const ppl = pickedNames('people'), pls = pickedNames('places');
    if (ppl.length) l.peopleIds = [...new Set([...(l.peopleIds || []), ...(await ids('person', ppl)).filter(id => !skip.has(id))])];
    if (pls.length) l.placeIds = [...new Set([...(l.placeIds || []), ...(await ids('place', pls))])];
    if (use('tags')) l.tags = [...new Set([...(l.tags || []), ...split('tags').map(t => t.toLowerCase())])];
    await save('letters', l);
    m.close();
    toast('Details updated.', 'success');
    done();
    const t = document.getElementById('lt-title'); if (t) t.textContent = letterTitle(l);
  };
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------
function viewPeople(main) {
  const people = [...S.people.values()].sort((a, b) => naturalCompare(a.name, b.name));
  const counts = new Map(people.map(p => [p.id, lettersForPerson(p.id)]));
  const total = id => { const r = counts.get(id); return r.wrote.length + r.received.length + r.mentioned.length; };
  const notSame = new Set(S.settings.notSamePeople || []);
  const dups = possibleDuplicates(people, notSame);
  const unused = people.filter(p => !total(p.id));
  const removable = unused.filter(onlyAName);
  main.innerHTML = `
    <div class="page-head"><h1>People <span class="count">${people.length}</span></h1><button class="btn primary" id="add-person">+ Add a person</button></div>
    <p class="muted">Everyone who wrote, received or is mentioned in a letter. People are added when you fill in a letter's details: choose them from the list as you type, so each person is only listed once. ${infoBtn('people')}</p>
    ${dups.length ? `<section class="banner warn dups"><strong>Possibly the same person listed twice (${dups.length})</strong>
      <p class="small">Check each pair. If they are one person, merge them: every letter then points to the one you keep. If they are different people who share a name, say so and they won't be shown here again.</p>
      <ul class="plain-list">${dups.map((d, i) => `<li data-dup="${i}"><span><a href="#/person/${d.a.id}">${esc(d.a.name)}</a> <span class="muted small">(${esc(personDetails(d.a) || 'no details')}, ${lettersWord(total(d.a.id))})</span> and <a href="#/person/${d.b.id}">${esc(d.b.name)}</a> <span class="muted small">(${esc(personDetails(d.b) || 'no details')}, ${lettersWord(total(d.b.id))})</span>${d.kind === 'same' ? ' <span class="badge">same name</span>' : ''}</span>
        <span class="row"><button class="btn small" data-merge="${i}">Merge…</button><button class="btn small" data-diff="${i}">Different people</button></span></li>`).join('')}</ul></section>` : ''}
    ${people.length ? `<input type="search" id="pq" placeholder="Find a person…" aria-label="Find a person">
    <table class="table" id="ptable"><thead><tr><th>Name</th><th>Relationship</th><th>Service details</th><th class="num">Wrote</th><th class="num">Received</th><th class="num">Mentioned in</th></tr></thead><tbody>
      ${people.map(p => { const r = counts.get(p.id); return `<tr data-name="${esc((p.name + ' ' + (p.aka || '')).toLowerCase())}"><td><a href="#/person/${p.id}">${esc(p.name)}</a>${p.aka ? ` <span class="muted small">(${esc(p.aka)})</span>` : ''}${p.living ? ' <span class="badge">living</span>' : ''}${total(p.id) ? '' : ' <span class="badge muted-badge">in no letters</span>'}</td><td>${esc(p.relationship || '')}${p.lifeDates ? ` <span class="muted small">${esc(p.lifeDates)}</span>` : ''}</td><td>${esc([p.rank, p.serviceNumber, p.unit].filter(Boolean).join(', '))}</td><td class="num">${r.wrote.length}</td><td class="num">${r.received.length}</td><td class="num">${r.mentioned.length}</td></tr>`; }).join('')}
    </tbody></table>` : '<p class="empty">No people yet.</p>'}
    ${unused.length ? `<section class="panel unused"><h2>In no letters <span class="count">${unused.length}</span> ${infoBtn('unusedPeople')}</h2>
      <p class="muted small">These people aren't the writer, a recipient or mentioned in any letter, usually because a name was mistyped and then corrected, or a letter was deleted.</p>
      ${removable.length ? `<p>${removable.length === unused.length ? 'None of them' : `${removable.length} of them`} ${removable.length === 1 ? 'has' : 'have'} anything but a name recorded. <button class="btn small" id="tidy-people">Remove ${removable.length === 1 ? 'this person' : `these ${removable.length} people`}</button></p>
        <p class="muted small">${removable.map(p => esc(p.name)).join(', ')}</p>` : ''}
      ${unused.length > removable.length ? `<p class="muted small">Kept because you've added details to them: ${unused.filter(p => !onlyAName(p)).map(p => `<a href="#/person/${p.id}">${esc(p.name)}</a>`).join(', ')}. Delete them from their own page if they aren't needed.</p>` : ''}
    </section>` : ''}`;
  main.querySelector('#add-person').onclick = async () => {
    const name = await promptBox('Name of the person', '', 'e.g. Arthur Smith');
    if (!name) return;
    if (isFamilyWord(name)) { toast('Please use their real name, e.g. “Mary Hughes”, so they can be told apart from others.', 'error', 6000); return; }
    const had = new Set(S.people.keys());
    const id = await choosePerson(name);
    if (!id) return;
    if (had.has(id)) toast(`${personName(id)} is already in the archive.`, 'info', 3500);
    location.hash = `#/person/${id}`;
  };
  main.querySelector('#pq')?.addEventListener('input', e => {
    const q = e.target.value.toLowerCase();
    main.querySelectorAll('#ptable tbody tr').forEach(tr => { tr.hidden = !tr.dataset.name.includes(q); });
  });
  main.querySelectorAll('[data-diff]').forEach(b => b.onclick = async () => {
    const d = dups[Number(b.dataset.diff)];
    S.settings.notSamePeople = [...new Set([...(S.settings.notSamePeople || []), pairKey(d.a.id, d.b.id)])];
    await saveSettings();
    toast(`Noted: ${d.a.name} and ${d.b.name} are different people.${normName(d.a.name) === normName(d.b.name) ? ' Adding dates or a relationship to each helps tell them apart in letters.' : ''}`, 'success', 6000);
    viewPeople(main);
  });
  main.querySelectorAll('[data-merge]').forEach(b => b.onclick = () => {
    const d = dups[Number(b.dataset.merge)];
    const opt = (keep, drop) => `<button type="button" class="pick-person" data-keep="${keep.id}">Keep <strong>${esc(keep.name)}</strong>, and add ${esc(drop.name)}'s letters and details to them
      <span class="muted small pk-sub">${esc(personDetails(keep) || 'no details yet')} · ${lettersWord(total(keep.id))}</span></button>`;
    const m = modal(`<h2>Merge two people</h2>
      <p class="muted">Every letter that names either of them will point to the one you keep. The other name is kept as an “also known as”, and their details are added where the kept person's are empty.</p>
      <div class="pick-list">${opt(d.a, d.b)}${opt(d.b, d.a)}</div>
      <div class="modal-actions"><button class="btn" data-close>Cancel</button></div>`);
    m.el.querySelectorAll('[data-keep]').forEach(x => x.onclick = async () => {
      const into = x.dataset.keep === d.a.id ? d.a : d.b, from = into === d.a ? d.b : d.a;
      m.close();
      await mergePeople(from, into);
      toast(`Merged into ${into.name}.`, 'success');
      viewPeople(main);
    });
  });
  main.querySelector('#tidy-people')?.addEventListener('click', async () => {
    if (!await confirmBox(`Remove ${removable.length === 1 ? removable[0].name : `these ${removable.length} people`} from the people list? They aren't in any letter and have nothing else recorded.`, { ok: 'Remove' })) return;
    await saveMany(removable.map(p => ({ store: 'people', deleteId: p.id })));
    toast('Removed.', 'success');
    viewPeople(main);
  });
}

// For writers who numbered their letters: which numbers are missing from the collection?
function numberGaps(wrote) {
  const nums = wrote.map(l => parseInt(String(l.letterNumber || '').replace(/[^0-9]/g, ''), 10)).filter(n => n > 0).sort((a, b) => a - b);
  if (nums.length < 2) return '';
  const have = new Set(nums), missing = [];
  for (let n = nums[0]; n <= nums[nums.length - 1]; n++) if (!have.has(n)) missing.push(n);
  const ranges = [];
  for (const n of missing) { const last = ranges[ranges.length - 1]; if (last && last[1] === n - 1) last[1] = n; else ranges.push([n, n]); }
  return `<div class="banner ${missing.length ? 'warn' : 'info'}"><strong>Numbered letters:</strong> ${nums[0]} to ${nums[nums.length - 1]}.
    ${missing.length ? `Missing from the collection: ${ranges.map(([a, b]) => (a === b ? a : `${a}–${b}`)).join(', ')}. These may have been lost in the post, or kept by someone else in the family.` : 'None missing.'}</div>`;
}

function correspondents(id) {
  const counts = new Map();
  for (const l of S.letters.values()) {
    const pairs = l.fromId === id ? (l.toIds || []) : (l.toIds || []).includes(id) ? [l.fromId] : [];
    for (const o of pairs) if (o && o !== id) counts.set(o, (counts.get(o) || 0) + 1);
  }
  if (!counts.size) return '';
  return `<h2>Correspondence</h2><ul class="plain-list">${[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([o, n]) => `<li><a href="#/conversation?a=${id}&b=${o}">With ${esc(personName(o))}</a> <span class="muted">(${n} letter${n === 1 ? '' : 's'}, read as a conversation)</span></li>`).join('')}</ul>`;
}

function promptBox(label, value = '', placeholder = '') {
  return new Promise(resolve => {
    const m = modal(`<form><label>${esc(label)}<input id="pv" value="${esc(value)}" placeholder="${esc(placeholder)}" required></label>
      <div class="modal-actions"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">OK</button></div></form>`, { onClose: () => resolve('') });
    const input = m.el.querySelector('#pv');
    setTimeout(() => input.focus(), 20);
    m.el.querySelector('form').onsubmit = e => { e.preventDefault(); resolve(input.value.trim()); m.close(); };
    m.el.querySelector('[data-close]').addEventListener('click', () => resolve(''));
  });
}

function viewPerson(main, id) {
  const p = S.people.get(id);
  if (!p) { main.innerHTML = '<p>Person not found. <a href="#/people">Back to people</a></p>'; return; }
  const r = lettersForPerson(id);
  const others = [...S.people.values()].filter(x => x.id !== id).sort((a, b) => naturalCompare(a.name, b.name));
  const namesakes = others.filter(o => normName(o.name) === normName(p.name) && !(S.settings.notSamePeople || []).includes(pairKey(o.id, p.id)));
  const twins = others.filter(o => normName(o.name) === normName(p.name));
  main.innerHTML = `
    <a href="#/people" class="btn link">‹ All people</a>
    ${twins.length ? `<div class="banner ${namesakes.length ? 'warn' : 'info'}"><strong>${twins.length === 1 ? 'Someone else has' : `${twins.length} others have`} the same name:</strong> ${twins.map(o => `<a href="#/person/${o.id}">${esc(o.name)}</a> <span class="muted small">(${esc(personDetails(o) || 'no details')}, ${lettersWord(personCount(o.id))})</span>`).join('; ')}.
      ${namesakes.length ? 'If they are the same person, merge them below. If not, add dates or a relationship to each, so the right one is easy to pick in a letter.' : 'Marked as different people. Dates or a relationship on each help you pick the right one in a letter.'}</div>` : ''}
    <div class="two-col">
      <section class="panel">
        <div class="person-head">
          <div class="photo">${p.photoFile ? `<img src="archive://local/${p.photoFile.split('/').map(encodeURIComponent).join('/')}" alt="">` : '<span class="muted small">No photo</span>'}
            <label class="btn small"><input type="file" id="p-photo" accept="image/*" hidden>${p.photoFile ? 'Change photo' : 'Add a photo'}</label></div>
          <h1 id="pn">${esc(p.name)}</h1>
        </div>
        <label>Name ${infoBtn('pName')}<input id="p-name" value="${esc(p.name)}"></label>
        <label>Also known as <span class="muted">(nicknames, maiden or married name, initials as used on envelopes; separate with commas)</span> ${infoBtn('pAka')}<input id="p-aka" value="${esc(p.aka || '')}" placeholder="e.g. Bert, A. Hughes, née Walker"></label>
        <label>Relationship to the family ${infoBtn('pRelationship')}<input id="p-relationship" value="${esc(p.relationship || '')}" placeholder="e.g. Katy's great-grandfather; Bert's wife"></label>
        <div class="grid2">
          <label>Rank ${infoBtn('pRank')}<input id="p-rank" value="${esc(p.rank || '')}" placeholder="e.g. Corporal"></label>
          <label>Service number ${infoBtn('pServiceNumber')}<input id="p-serviceNumber" value="${esc(p.serviceNumber || '')}"></label>
        </div>
        <label>Unit, regiment or ship ${infoBtn('pUnit')}<input id="p-unit" value="${esc(p.unit || '')}" placeholder="e.g. 2nd Bn Royal Norfolk Regiment"></label>
        <label>Born / died ${infoBtn('pLifeDates')}<input id="p-lifeDates" value="${esc(p.lifeDates || '')}" placeholder="e.g. 1915–1987"></label>
        <label class="inline living"><input type="checkbox" id="p-living" ${p.living ? 'checked' : ''}> Living: keep their own details private ${infoBtn('pLiving')}</label>
        <h2>Addresses over time ${infoBtn('pAddresses')}</h2>
        <p class="muted small">Where they lived or served, with dates. When a letter from or to them is dated, the address box suggests the right one.</p>
        <div id="p-addresses"></div>
        <label>Notes<textarea id="p-notes" rows="6">${esc(p.notes || '')}</textarea></label>
        <h2>Research</h2>
        <p class="muted small">Searches using this person's name${p.serviceNumber ? ' and service number' : ''}. They open in your web browser.</p>
        <ul class="plain-list research">${RESEARCH_LINKS.map((r, i) => `<li><a href="#" data-rl="${i}">${esc(r.name)} ›</a></li>`).join('')}</ul>
        <p class="muted small">Tip: once you know the unit (e.g. 2nd Battalion) and a letter's date, the unit's war diary for that month usually says where they were and what they were doing. War diaries are at the National Archives.</p>
        <h3>Research to-do list</h3>
        <div id="p-todo"></div>
        <details class="danger-zone"><summary>Merge or delete</summary>
          <p class="muted small">If this person was added twice under different spellings, merge them. Every letter will point to the person you choose, and this name is kept as an “also known as”.</p>
          <div class="row"><select id="merge-into"><option value="">Merge into…</option>${others.map(o => `<option value="${o.id}">${esc(o.name)}${personDetails(o) ? ` (${esc(personDetails(o))})` : ''}</option>`).join('')}</select><button class="btn" id="merge">Merge</button></div>
          <button class="btn danger-outline" id="p-del">Delete this person</button>
        </details>
      </section>
      <section class="panel">
        ${numberGaps(r.wrote)}
        ${correspondents(p.id)}
        <h2>Letters written <span class="count">${r.wrote.length}</span></h2>${letterList(r.wrote)}
        <h2>Letters received <span class="count">${r.received.length}</span></h2>${letterList(r.received)}
        <h2>Mentioned in <span class="count">${r.mentioned.length}</span></h2>${letterList(r.mentioned)}
      </section>
    </div>`;
  const persist = debounce(() => save('people', p), 400);
  cleanup = () => persist.flush();
  for (const k of ['name', 'aka', 'relationship', 'rank', 'serviceNumber', 'unit', 'lifeDates', 'notes']) {
    main.querySelector('#p-' + k).addEventListener('input', e => {
      if (k === 'name' && !e.target.value.trim()) return;
      p[k] = e.target.value; setSaving('saving'); persist();
      if (k === 'name') main.querySelector('#pn').textContent = p.name;
    });
  }
  main.querySelector('#p-living').onchange = e => { p.living = e.target.checked; persist(); };
  main.querySelectorAll('[data-rl]').forEach(a => a.onclick = e => { e.preventDefault(); D['app:openExternal'](RESEARCH_LINKS[Number(a.dataset.rl)].url(p)); });
  main.querySelector('#p-photo').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    const img = await renderImage(f, { maxSide: 800, quality: 0.88 });
    const saved = await D['files:addPhoto'](p.id, new Uint8Array(await img.arrayBuffer()));
    p.photoFile = saved.file; p.photoSha256 = saved.sha256; p.photoSize = saved.size;
    await save('people', p);
    viewPerson(main, id);
  };
  // Addresses over time
  const drawAddresses = () => {
    const box = main.querySelector('#p-addresses');
    const list = p.addresses || [];
    box.innerHTML = `${list.map((a, i) => `<div class="addr-row" data-i="${i}">
        <input data-f="address" value="${esc(a.address || '')}" placeholder="Address, e.g. 22 Station Road, Bolton" aria-label="Address">
        <input data-f="from" value="${esc(a.fromText || a.from || '')}" placeholder="From (e.g. 1939)" aria-label="From">
        <input data-f="to" value="${esc(a.toText || a.to || '')}" placeholder="Until (e.g. 1943)" aria-label="Until">
        <button class="btn small" data-del title="Remove">×</button></div>`).join('')}
      <button class="btn small" id="addr-add">+ Add an address</button>`;
    box.querySelectorAll('.addr-row').forEach(row => {
      const a = list[Number(row.dataset.i)];
      row.querySelectorAll('[data-f]').forEach(inp => inp.addEventListener('input', () => {
        const f = inp.dataset.f;
        if (f === 'address') a.address = inp.value;
        else { const d = parseDate(inp.value); a[f + 'Text'] = inp.value; a[f] = d ? d.value : ''; }
        persist();
      }));
      row.querySelector('[data-del]').onclick = () => { list.splice(Number(row.dataset.i), 1); p.addresses = list; persist(); drawAddresses(); };
    });
    box.querySelector('#addr-add').onclick = () => { p.addresses = [...list, { address: '', from: '', to: '' }]; persist(); drawAddresses(); };
  };
  drawAddresses();
  // Research to-do list
  const drawTodo = () => {
    const box = main.querySelector('#p-todo');
    const list = p.todo || [];
    box.innerHTML = `${list.length ? `<ul class="todo">${list.map((t, i) => `<li data-i="${i}"><label class="inline"><input type="checkbox" ${t.done ? 'checked' : ''}> <span>${esc(t.text)}</span></label>
      <input class="todo-found" value="${esc(t.found || '')}" placeholder="What was found, and where (source, reference)"><button class="btn small" data-del title="Remove">×</button></li>`).join('')}</ul>` : ''}
      <form class="row" id="todo-add"><input placeholder="e.g. Order service record from the National Archives" aria-label="New research task"><button class="btn small">Add</button></form>`;
    box.querySelectorAll('li').forEach(li => {
      const t = list[Number(li.dataset.i)];
      li.querySelector('input[type=checkbox]').onchange = e => { t.done = e.target.checked; persist(); };
      li.querySelector('.todo-found').addEventListener('input', e => { t.found = e.target.value; persist(); });
      li.querySelector('[data-del]').onclick = () => { list.splice(Number(li.dataset.i), 1); p.todo = list; persist(); drawTodo(); };
    });
    box.querySelector('#todo-add').onsubmit = e => { e.preventDefault(); const v = e.target.querySelector('input').value.trim(); if (!v) return; p.todo = [...list, { text: v, done: false, found: '' }]; persist(); drawTodo(); };
  };
  drawTodo();
  main.querySelector('#merge').onclick = async () => {
    const into = S.people.get(main.querySelector('#merge-into').value);
    if (!into) return;
    if (!await confirmBox(`Merge “${p.name}” into “${into.name}”? All letters will then refer to ${into.name}.`, { ok: 'Merge' })) return;
    persist.cancel?.();
    cleanup = null;
    await mergePeople(p, into);
    toast('Merged.', 'success');
    location.hash = `#/person/${into.id}`;
  };
  main.querySelector('#p-del').onclick = async () => {
    const n = r.wrote.length + r.received.length + r.mentioned.length;
    if (!await confirmBox(n ? `${p.name} appears in ${n} letter(s). Deleting removes them from those letters too. If they were added twice under different spellings, use Merge instead, which keeps the letters linked. Delete anyway?` : `Delete ${p.name}?`, { ok: 'Delete', danger: true })) return;
    const ops = [];
    for (const l of S.letters.values()) {
      if (l.fromId === p.id || (l.toIds || []).includes(p.id) || (l.peopleIds || []).includes(p.id)) {
        if (l.fromId === p.id) l.fromId = null;
        l.toIds = (l.toIds || []).filter(x => x !== p.id);
        l.peopleIds = (l.peopleIds || []).filter(x => x !== p.id);
        ops.push({ store: 'letters', value: l });
      }
    }
    ops.push({ store: 'people', deleteId: p.id });
    cleanup = null;
    await saveMany(ops);
    location.hash = '#/people';
  };
}

// ---------------------------------------------------------------------------
// Places and map
// ---------------------------------------------------------------------------
// Maps. The base map is a built-in world map (Natural Earth country outlines, public domain),
// so it works with no internet connection and no account. A detailed street map from Esri
// can be switched on with the layers button when online.
let worldGeo = null;
function worldLayer() {
  if (!worldGeo) worldGeo = topoFeature(worldTopo, worldTopo.objects.countries);
  return L.geoJSON(worldGeo, {
    interactive: true,
    style: { color: '#9c8b74', weight: 0.7, fillColor: '#f4eddc', fillOpacity: 1 },
    onEachFeature: (f, layer) => { if (f.properties?.name) layer.bindTooltip(f.properties.name, { sticky: true, direction: 'top', opacity: 0.85 }); },
  });
}
const MAP_PREF = 'mapStyle';

function makeMap(el, { onClick } = {}) {
  const map = L.map(el, { scrollWheelZoom: true, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, preferCanvas: true, worldCopyJump: true, minZoom: 2 }).setView([51.5, 0], 4);
  map.attributionControl.setPrefix(false);
  // Two true base layers: only one is shown at a time.
  const simple = worldLayer();
  simple.getAttribution = () => 'Map outlines: Natural Earth';
  const street = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 18, attribution: 'Street map &copy; Esri, HERE, Garmin, OpenStreetMap contributors',
  });
  let streetLoaded = 0, streetFailed = 0;
  street.on('tileload', () => { streetLoaded++; });
  street.on('tileerror', () => {
    streetFailed++;
    if (!streetLoaded && streetFailed >= 3 && map.hasLayer(street)) {
      map.removeLayer(street);
      simple.addTo(map);
      try { localStorage.setItem(MAP_PREF, 'simple'); } catch { /* ignore */ }
      toast('The detailed street map is not available right now, so the simple map is shown.', 'info', 6000);
    }
  });
  let pref = 'simple';
  try { pref = localStorage.getItem(MAP_PREF) || 'simple'; } catch { /* ignore */ }
  (pref === 'street' ? street : simple).addTo(map);
  L.control.layers({ 'Simple map (always works)': simple, 'Detailed street map (needs internet)': street }, null, { position: 'topright', collapsed: false }).addTo(map);
  map.on('baselayerchange', e => {
    try { localStorage.setItem(MAP_PREF, e.layer === street ? 'street' : 'simple'); } catch { /* ignore */ }
    if (e.layer === street) { streetLoaded = 0; streetFailed = 0; }
  });
  if (onClick) map.on('click', e => onClick(e.latlng));
  return map;
}

function placeMarker(map, pl, count) {
  return L.circleMarker([pl.lat, pl.lng], { radius: Math.min(16, 6 + Math.sqrt(count || 1) * 2), color: '#6b3e1e', weight: 2, fillColor: pl.accuracy === 'approximate' ? '#e0b070' : '#b5651d', fillOpacity: 0.75 })
    .addTo(map)
    .bindPopup(`<strong><a href="#/place/${pl.id}">${esc(pl.name)}</a></strong><br>${count} letter${count === 1 ? '' : 's'}${pl.accuracy === 'approximate' ? '<br><em>Approximate position</em>' : ''}`);
}

// Postal routings (APO, FPO, BFPO, c/o GPO, CMF...) hid where the writer really was, so they are
// never put on the map or drawn as journeys. A place counts as postal if its type says so, or, when no
// type has been chosen, if its name looks like one.
const POSTAL_RE = /\b(B\.?F\.?P\.?O|A\.?P\.?O|F\.?P\.?O|G\.?P\.?O|C\.?M\.?F|M\.?E\.?F|B\.?L\.?A|S\.?E\.?A\.?C|B\.?N\.?A\.?F|P\.?A\.?I\.?F\.?O\.?R\.?C\.?E|B\.?E\.?F)\b|\bc\/o\b|\bcare of\b|somewhere in|on active service|(army|field|fleet|base) post office/i;
const isPostal = pl => !!pl && (pl.kind === 'postal' || (!pl.kind && POSTAL_RE.test(pl.name || '')));
const located = pl => pl && pl.lat != null && pl.lng != null && pl.accuracy !== 'unmappable' && !isPostal(pl);
const PERSON_COLOURS = ['#7a3e12', '#1f5f8b', '#2f6b3a', '#8b1f5f', '#5f4b8b', '#8b6b1f', '#1f8b7a', '#444'];

// Look a place up on the map. Uses free OpenStreetMap services through the desktop program.
const geocode = (q, opts) => D['geo:search'](q, opts);

function applyGeo(place, r) {
  place.lat = r.lat; place.lng = r.lng;
  place.accuracy = r.accuracy || 'town';
  place.address = { ...(place.address || {}), ...Object.fromEntries(Object.entries(r.address || {}).filter(([, v]) => v)) };
  place.geoLabel = r.label;
  place.geoSource = r.source;
}

// The one map result that clearly is the place typed: a country or region named exactly, or the
// only town or village of that name. Several towns of the same name (Fulham in London and in
// Australia, Alexandria in Scotland and in Egypt) are never guessed between: that is asked.
function clearMatch(name, res) {
  if (!res || !res.length) return null;
  if (res[0].exact) return res[0];
  const n = String(name || '').trim().toLowerCase();
  const named = res.filter(r => r.label.toLowerCase().startsWith(n + ',') || r.label.toLowerCase() === n);
  return named.length === 1 && ['town', 'country'].includes(named[0].accuracy) ? named[0] : null;
}

// Put a place on the map if the search gives one clear answer. Returns true if it was placed.
async function placeIfClear(pl, res) {
  if (!pl || located(pl) || isPostal(pl) || pl.accuracy === 'unmappable') return false;
  if (!res) { try { res = await geocode(pl.name, { ukFirst: true, limit: 5 }); } catch { return false; } }
  const clear = clearMatch(pl.name, res);
  if (!clear) return false;
  applyGeo(pl, clear);
  await save('places', pl);
  return true;
}

const placeState = cur => !cur ? ''
  : located(cur) ? `<span class="ok small" title="${esc(cur.geoLabel || 'On the map')}">● on map</span>`
  : isPostal(cur) ? '<span class="muted small" title="Postal addresses are kept off the map">postal address</span>'
  : cur.accuracy === 'unmappable' ? '<span class="muted small">can’t be mapped</span>'
  : '<button type="button" class="btn small warn-btn pf-choose" title="This place isn’t on the map yet">⚠ Not on the map: choose where</button>';

// Town offers from an address that were turned down ("No"), for this session.
const townsDeclined = new Set();

// A place box for a letter: type a name, pick an existing place or a map match.
// One click and the place is created (or updated) with its map position. Typing a name and moving
// on also works: a clear match is placed by itself, otherwise the box asks where it is.
function placeField(el, { placeId, placeholder, onPick }) {
  const cur = S.places.get(placeId);
  el.innerHTML = `<div class="placefield"><input type="text" value="${esc(cur?.name || '')}" placeholder="${esc(placeholder)}" autocomplete="off">
    <span class="pf-state">${placeState(cur)}</span>
    <div class="pf-list" hidden></div></div>`;
  const input = el.querySelector('input'), list = el.querySelector('.pf-list');
  let token = 0, picked = false, last = { q: '', res: null };
  const redraw = id => placeField(el, { placeId: id, placeholder, onPick });
  const pick = async (id) => { picked = true; list.hidden = true; await onPick(id); redraw(id); };
  const lookup = debounce(async () => {
    const q = input.value.trim();
    const my = ++token;
    if (q.length < 2) { list.hidden = true; return; }
    const lower = q.toLowerCase();
    const mine = [...S.places.values()].filter(pl => pl.name.toLowerCase().includes(lower) || (pl.aka || '').toLowerCase().includes(lower)).slice(0, 5);
    const draw = (geo, note = '') => {
      if (my !== token) return;
      list.innerHTML = `${mine.map(pl => `<button type="button" data-id="${pl.id}"><strong>${esc(pl.name)}</strong> <span class="muted small">already in the archive${located(pl) ? '' : ', not on map'}</span></button>`).join('')}
        ${geo.map((r, i) => `<button type="button" data-geo="${i}">📍 ${esc(r.label)} <span class="muted small">${esc(ACCURACY.find(a => a[0] === r.accuracy)?.[1] || '')}</span></button>`).join('')}
        <div class="pf-foot">${note}<button type="button" class="btn link small" data-plain>Use “${esc(q)}” without a map position</button>
        <button type="button" class="btn link small" data-ai>Ask the AI where this is</button></div>`;
      list.hidden = false;
      list._pos = () => floatBelow(list, input); list._pos();
      list.querySelectorAll('[data-id]').forEach(b => b.onmousedown = e => { e.preventDefault(); pick(b.dataset.id); });
      list.querySelectorAll('[data-geo]').forEach(b => b.onmousedown = async e => {
        e.preventDefault();
        const r = geo[Number(b.dataset.geo)];
        const existing = findByName(S.places, q);
        const pl = existing || { id: uid('pl_'), name: q, lat: null, lng: null, notes: '', created: Date.now() };
        applyGeo(pl, r);
        await save('places', pl);
        pick(pl.id);
      });
      list.querySelector('[data-plain]').onmousedown = async e => { e.preventDefault(); pick(await resolveName('place', q)); };
      list.querySelector('[data-ai]').onmousedown = async e => {
        e.preventDefault();
        const id = await resolveName('place', q);
        await aiLocate(S.places.get(id));
        pick(id);
      };
    };
    draw([], '<span class="muted small">Searching the map…</span> ');
    try { const res = await geocode(q, { ukFirst: true, limit: 5 }); last = { q, res }; draw(res); } catch (err) { draw([], `<span class="muted small">Map search unavailable (${esc(err.message)}).</span> `); }
  }, 450);
  input.addEventListener('input', () => { picked = false; lookup(); });
  input.addEventListener('focus', () => { if (input.value.trim() && !picked) lookup(); });
  el.querySelector('.pf-choose')?.addEventListener('click', () => { picked = false; input.focus(); lookup(); });
  input.addEventListener('blur', () => setTimeout(async () => {
    list.hidden = true;
    if (picked) return;
    const q = input.value.trim();
    if (q === (cur?.name || '')) return;
    picked = true;
    ++token; // ignore a search still on its way
    const id = q ? await resolveName('place', q) : null;
    await onPick(id);
    const pl = S.places.get(id);
    if (pl && !located(pl) && !isPostal(pl)) await placeIfClear(pl, last.q === q ? last.res : null);
    if (document.body.contains(el)) redraw(id);
  }, 200));
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') list.hidden = true;
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
  });
}

async function aiLocate(pl) {
  if (!S.settings.apiKey) { needKey(); return false; }
  const ctx = lettersForPlace(pl.id).slice(0, 3).map(l => [l.fromAddress, l.toAddress, l.summary].filter(Boolean).join(' / ')).join(' | ');
  toast(`Asking the AI where “${pl.name}” was…`, 'info', 3000);
  try {
    const r = await locatePlace(S.settings, pl.name, ctx.slice(0, 1500));
    if (!r.found) { toast(`The AI couldn’t place “${pl.name}”. You can click its position on the map instead.`, 'info', 7000); return false; }
    pl.lat = r.lat; pl.lng = r.lng; pl.accuracy = 'approximate';
    pl.geoLabel = r.name; pl.geoSource = `AI suggestion (${r.confidence} confidence)`;
    pl.notes = [pl.notes, `AI: ${r.explanation}`].filter(Boolean).join('\n');
    await save('places', pl);
    toast(`Placed “${pl.name}” as ${r.name} (approximate).`, 'success', 6000);
    return true;
  } catch (e) { toast(e.message, 'error', 8000); return false; }
}

function viewPlaces(main) {
  const places = [...S.places.values()].sort((a, b) => naturalCompare(a.name, b.name));
  const onMap = places.filter(located);
  const unusedPl = places.filter(p => !placeInUse(p.id));
  const removablePl = unusedPl.filter(onlyAPlaceName);
  const todo = places.filter(p => !located(p) && p.accuracy !== 'unmappable' && !isPostal(p));
  const years = [...S.letters.values()].map(l => (l.date || l.dateEarliest || '').slice(0, 4)).filter(Boolean).map(Number);
  const y0 = Math.min(1914, ...years), y1 = Math.max(1946, ...years);
  const writers = [...new Set([...S.letters.values()].map(l => l.fromId).filter(Boolean))];
  main.innerHTML = `
    <div class="page-head"><h1>Places <span class="count">${places.length}</span></h1>
      <div class="row">${todo.length ? `<button class="btn" id="find-all">Find all places (${todo.length} not on the map)</button>` : ''}<button class="btn primary" id="add-place">+ Add a place</button></div></div>
    <p class="muted">${onMap.length} of ${places.length} places are on the map. Lines run from where each letter was written to where it was sent. Postal addresses (APO, FPO, BFPO, c/o GPO and so on) are kept off the map, because they hid where the writer really was.</p>
    <div class="map-controls row wrap">
      <label class="inline"><input type="checkbox" id="m-lines" checked> Show journeys</label>
      <label class="inline">Colour by <select id="m-colour"><option value="">nothing</option><option value="writer">writer</option></select></label>
      <label class="inline grow">Years <input type="range" id="m-from" min="${y0}" max="${y1}" value="${y0}"> <input type="range" id="m-to" min="${y0}" max="${y1}" value="${y1}"> <span id="m-years">${y0}–${y1}</span></label>
    </div>
    <div id="map" class="map big"></div>
    <div id="m-legend" class="legend"></div>
    ${places.length ? `<table class="table"><thead><tr><th>Place</th><th>Type</th><th class="num">Letters</th><th>On map</th></tr></thead><tbody>
      ${places.map(p => `<tr><td><a href="#/place/${p.id}">${esc(p.name)}</a></td><td>${esc(PLACE_KINDS.find(k => k[0] === (p.kind || ''))?.[1] || '')}</td><td class="num">${lettersForPlace(p.id).length}</td>
        <td>${located(p) ? (p.accuracy === 'approximate' ? '≈ approximate' : p.accuracy === 'country' ? '≈ country or region' : '✓') : isPostal(p) ? '<span class="muted">postal address</span>' : p.accuracy === 'unmappable' ? '<span class="muted">can’t be mapped</span>' : '<span class="muted">not yet</span>'}</td></tr>`).join('')}
    </tbody></table>` : ''}
    ${unusedPl.length ? `<section class="panel unused"><h2>In no letters <span class="count">${unusedPl.length}</span> ${infoBtn('unusedPlaces')}</h2>
      <p class="muted small">These places aren't where a letter was written from or sent to, or mentioned in any letter, usually because a name was mistyped and then corrected (“Fulhan” for “Fulham”), or a letter was deleted.</p>
      ${removablePl.length ? `<p>${removablePl.length === unusedPl.length ? 'None of them' : `${removablePl.length} of them`} ${removablePl.length === 1 ? 'has' : 'have'} anything but a name recorded. <button class="btn small" id="tidy-places">Remove ${removablePl.length === 1 ? 'this place' : `these ${removablePl.length} places`}</button></p>
        <p class="muted small">${removablePl.map(p => esc(p.name)).join(', ')}</p>` : ''}
      ${unusedPl.length > removablePl.length ? `<p class="muted small">Kept because you've added notes or other details to them: ${unusedPl.filter(p => !onlyAPlaceName(p)).map(p => `<a href="#/place/${p.id}">${esc(p.name)}</a>`).join(', ')}. Delete them from their own page if they aren't needed.</p>` : ''}
    </section>` : ''}`;
  main.querySelector('#tidy-places')?.addEventListener('click', async () => {
    if (!await confirmBox(`Remove ${removablePl.length === 1 ? `“${removablePl[0].name}”` : `these ${removablePl.length} places`} from the list? They aren't in any letter and have nothing but a name recorded.`, { ok: 'Remove' })) return;
    await saveMany(removablePl.map(p => ({ store: 'places', deleteId: p.id })));
    toast(`${removablePl.length} place${removablePl.length === 1 ? '' : 's'} removed.`, 'success');
    viewPlaces(main);
  });
  main.querySelector('#add-place').onclick = async () => {
    const name = await promptBox('Name of the place', '', 'e.g. Aldershot, or HMS Belfast');
    if (!name) return;
    const id = await resolveName('place', name);
    const pl = S.places.get(id);
    if (pl && !pl.byHand) { pl.byHand = true; await save('places', pl); } // added on purpose, so never tidied away
    location.hash = `#/place/${id}`;
  };
  main.querySelector('#find-all')?.addEventListener('click', () => findAllPlaces(todo));
  let map;
  try { map = makeMap(main.querySelector('#map')); } catch (e) { main.querySelector('#map').innerHTML = `<p class="muted pad">The map could not load: ${esc(e.message)}</p>`; return; }
  cleanup = () => map.remove();
  const layer = L.layerGroup().addTo(map);
  let first = true;
  const draw = () => {
    layer.clearLayers();
    const from = Number(main.querySelector('#m-from').value), to = Number(main.querySelector('#m-to').value);
    const lo = Math.min(from, to), hi = Math.max(from, to);
    main.querySelector('#m-years').textContent = `${lo}–${hi}`;
    const colourBy = main.querySelector('#m-colour').value;
    const inRange = l => { const y = Number((l.date || l.dateEarliest || '').slice(0, 4)); return !y ? lo === y0 && hi === y1 : y >= lo && y <= hi; };
    const letters = [...S.letters.values()].filter(inRange);
    const counts = new Map();
    for (const l of letters) for (const id of new Set([l.placeId, l.toPlaceId, ...(l.placeIds || [])].filter(Boolean))) counts.set(id, (counts.get(id) || 0) + 1);
    const markers = [];
    let journeys = 0;
    for (const p of onMap) if (counts.get(p.id) || (lo === y0 && hi === y1)) markers.push(placeMarker(layer, p, counts.get(p.id) || 0));
    if (main.querySelector('#m-lines').checked) {
      for (const l of letters) {
        const a = S.places.get(l.placeId), b = S.places.get(l.toPlaceId);
        if (!located(a) || !located(b) || a.id === b.id) continue;
        const colour = colourBy === 'writer' ? PERSON_COLOURS[Math.max(0, writers.indexOf(l.fromId)) % PERSON_COLOURS.length] : '#7a3e12';
        const line = L.polyline([[a.lat, a.lng], [b.lat, b.lng]], { color: colour, weight: 2, opacity: 0.6, dashArray: a.accuracy === 'approximate' || b.accuracy === 'approximate' ? '4 6' : null }).addTo(layer);
        line.bindTooltip(`${esc(l.ref)}: ${esc(a.name)} → ${esc(b.name)}${l.date ? ', ' + esc(formatDate(l.date, l.dateApprox)) : ''}`, { sticky: true });
        line.on('click', () => { location.hash = `#/letter/${l.id}`; });
        journeys++;
        // arrow head near the recipient end
        const t = 0.85, mid = [a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t];
        L.circleMarker(mid, { radius: 3, color: colour, fillColor: colour, fillOpacity: 1, weight: 1 }).addTo(layer);
      }
    }
    main.dataset.journeys = journeys;
    main.querySelector('#m-legend').innerHTML = colourBy === 'writer' ? writers.map((w, i) => `<span><i style="background:${PERSON_COLOURS[i % PERSON_COLOURS.length]}"></i>${esc(personName(w))}</span>`).join('') : '';
    if (first && markers.length) { map.fitBounds(L.featureGroup(markers).getBounds().pad(0.2), { maxZoom: 6 }); first = false; }
  };
  ['#m-from', '#m-to'].forEach(sel => main.querySelector(sel).addEventListener('input', draw));
  ['#m-lines', '#m-colour'].forEach(sel => main.querySelector(sel).addEventListener('change', draw));
  draw();
}

// Work through every place not yet on the map. Only a clear match for a town or village is placed
// automatically (never a street, which is often a British road named after a battle, like Arras Road);
// every result is listed afterwards so it can be checked, changed or undone.
async function findAllPlaces(todo) {
  const m = modal(`<h2>Finding places on the map</h2><p id="fa-msg">Starting…</p><div id="fa-list"></div>
    <div class="modal-actions"><button class="btn" id="fa-stop">Stop</button></div>`, { wide: true });
  let stop = false;
  m.el.querySelector('#fa-stop').onclick = () => { stop = true; m.close(); viewPlaces(document.getElementById('main')); };
  const results = [];
  let placed = 0, i = 0;
  for (const pl of todo) {
    if (stop) return;
    m.el.querySelector('#fa-msg').textContent = `Looking up ${++i} of ${todo.length}: ${pl.name}…`;
    let res = [];
    try { res = await geocode(pl.name, { ukFirst: true, limit: 5 }); } catch { /* skip */ }
    await new Promise(r => setTimeout(r, 1000)); // be gentle with the free service
    const clear = clearMatch(pl.name, res);
    if (clear) { applyGeo(pl, clear); await save('places', pl); placed++; }
    results.push({ pl, res, auto: clear ? res.indexOf(clear) : -1 });
  }
  if (stop) return;
  const unsure = results.filter(r => r.auto < 0).length;
  m.el.querySelector('#fa-msg').innerHTML = `<strong>${placed} placed automatically</strong> (clear matches for a town or village). ${unsure ? `${unsure} need you to choose.` : ''} Please check each one below: wartime places can share a name with somewhere else.`;
  const list = m.el.querySelector('#fa-list');
  list.innerHTML = results.map((u, k) => `<div class="fa-item ${u.auto >= 0 ? 'fa-auto' : ''}" data-k="${k}"><strong>${esc(u.pl.name)}</strong>
    ${u.res.length ? `<select>${u.res.map((r, j) => `<option value="${j}" ${j === u.auto ? 'selected' : ''}>${esc(r.label)} (${esc(ACCURACY.find(a => a[0] === r.accuracy)?.[1] || r.accuracy)})</option>`).join('')}</select><button class="btn small ${u.auto >= 0 ? '' : 'primary'}" data-use>${u.auto >= 0 ? 'Change to this' : 'Use this'}</button>` : '<span class="muted small">No map match.</span>'}
    ${u.auto >= 0 ? '<button class="btn small" data-undo>Undo</button>' : ''}
    <button class="btn small" data-ai>Ask the AI</button><button class="btn small" data-never>Can’t be mapped</button><span class="fa-done">${u.auto >= 0 ? ' ✓ placed' : ''}</span></div>`).join('');
  list.querySelectorAll('.fa-item').forEach(row => {
    const u = results[Number(row.dataset.k)];
    const done = t => { row.querySelector('.fa-done').textContent = t; };
    row.querySelector('[data-use]')?.addEventListener('click', async () => { applyGeo(u.pl, u.res[Number(row.querySelector('select').value)]); await save('places', u.pl); done(' ✓ placed'); });
    row.querySelector('[data-undo]')?.addEventListener('click', async () => { u.pl.lat = null; u.pl.lng = null; u.pl.accuracy = ''; await save('places', u.pl); done(' removed from the map'); });
    row.querySelector('[data-ai]').addEventListener('click', async () => { if (await aiLocate(u.pl)) done(' ✓ placed (approximate)'); });
    row.querySelector('[data-never]').addEventListener('click', async () => { u.pl.accuracy = 'unmappable'; await save('places', u.pl); done(' marked'); });
  });
  const stopBtn = m.el.querySelector('#fa-stop');
  stopBtn.textContent = 'Close';
}

function viewPlace(main, id) {
  const p = S.places.get(id);
  if (!p) { main.innerHTML = '<p>Place not found. <a href="#/places">Back to places</a></p>'; return; }
  const letters = lettersForPlace(id);
  const others = [...S.places.values()].filter(x => x.id !== id).sort((a, b) => naturalCompare(a.name, b.name));
  const ad = p.address || {};
  main.innerHTML = `
    <a href="#/places" class="btn link">‹ All places</a>
    <div class="two-col">
      <section class="panel">
        <h1 id="pn">${esc(p.name)}</h1>
        <div class="grid2">
          <label>Name<input id="pl-name" value="${esc(p.name)}"></label>
          <label>Type<select id="pl-kind">${PLACE_KINDS.map(([k, t]) => `<option value="${k}" ${k === (p.kind || '') ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        </div>
        <div class="field"><span class="label">Address</span>
          <div class="grid3 tight">
            <input data-a="house" value="${esc(ad.house || '')}" placeholder="House" aria-label="House number or name">
            <input data-a="street" value="${esc(ad.street || '')}" placeholder="Street" aria-label="Street">
            <input data-a="town" value="${esc(ad.town || '')}" placeholder="Town or village" aria-label="Town">
            <input data-a="county" value="${esc(ad.county || '')}" placeholder="County" aria-label="County">
            <input data-a="country" value="${esc(ad.country || '')}" placeholder="Country" aria-label="Country">
          </div>
        </div>
        ${isPostal(p) ? `<p class="banner info">This looks like a postal address (an APO, FPO, BFPO or “care of” address). Those hid where the writer really was, so it is kept off the map and out of the journeys. If it is a real place, change its Type above.</p>` : ''}
        <div class="field"><span class="label">Position on the map</span>
          <div class="row"><input id="geo-q" value="${esc([ad.house, ad.street, ad.town || p.name, ad.county].filter(Boolean).join(', '))}" aria-label="Search the map"><button class="btn" id="geo-go">Look up</button><button class="btn" id="geo-ai" title="For wartime camps, airfields and hospitals that a map search can't find">Ask the AI</button></div>
          <div id="geo-results"></div>
          <div class="row wrap small">
            <label class="inline">How accurate: <select id="pl-acc">${ACCURACY.map(([k, t]) => `<option value="${k}" ${k === (p.accuracy || (p.lat != null ? 'town' : '')) ? 'selected' : ''}>${t}</option>`).join('')}<option value="" ${!p.accuracy && p.lat == null ? 'selected' : ''}>Not placed yet</option></select></label>
            ${p.lat != null ? `<span class="muted">At ${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}${p.geoSource ? ` (from ${esc(p.geoSource)})` : ''}.</span> <button class="btn link small" id="geo-clear">Remove from map</button>` : ''}
          </div>
          <p class="muted small">Or click the map to set the position by hand.</p>
        </div>
        <div id="map" class="map"></div>
        <label>Notes<textarea id="pl-notes" rows="5" placeholder="e.g. training camp, family home, hospital">${esc(p.notes || '')}</textarea></label>
        <details class="danger-zone"><summary>Merge or delete</summary>
          <div class="row"><select id="merge-into"><option value="">Merge into…</option>${others.map(o => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select><button class="btn" id="merge">Merge</button></div>
          <button class="btn danger-outline" id="pl-del">Delete this place</button>
        </details>
      </section>
      <section class="panel"><h2>Letters <span class="count">${letters.length}</span></h2>${letterList(letters)}</section>
    </div>`;
  const persist = debounce(() => save('places', p), 400);
  let map, marker;
  const setPos = async (lat, lng, extra = {}) => {
    p.lat = lat; p.lng = lng;
    Object.assign(p, extra);
    if (!p.accuracy || p.accuracy === 'unmappable') p.accuracy = 'approximate';
    await save('places', p);
    if (marker) marker.remove();
    marker = L.circleMarker([lat, lng], { radius: 9, color: '#6b3e1e', fillColor: '#b5651d', fillOpacity: 0.8 }).addTo(map);
    map.setView([lat, lng], Math.max(map.getZoom(), 8));
    toast('Position saved.', 'success', 1500);
  };
  try {
    map = makeMap(main.querySelector('#map'), { onClick: ll => setPos(ll.lat, ll.lng, { geoSource: 'placed by hand' }) });
    if (p.lat != null) { marker = L.circleMarker([p.lat, p.lng], { radius: 9, color: '#6b3e1e', fillColor: '#b5651d', fillOpacity: 0.8 }).addTo(map); map.setView([p.lat, p.lng], 8); }
  } catch (e) { main.querySelector('#map').innerHTML = `<p class="muted pad">The map could not load.</p>`; }
  cleanup = () => { persist.flush(); map?.remove(); };
  main.querySelector('#pl-name').addEventListener('input', e => { if (!e.target.value.trim()) return; p.name = e.target.value; main.querySelector('#pn').textContent = p.name; persist(); });
  main.querySelector('#pl-notes').addEventListener('input', e => { p.notes = e.target.value; persist(); });
  main.querySelector('#pl-kind').onchange = async e => { p.kind = e.target.value; persist.flush(); await save('places', p); const c = cleanup; cleanup = null; c?.(); viewPlace(main, id); };
  main.querySelector('#pl-acc').onchange = e => { p.accuracy = e.target.value; persist(); };
  main.querySelectorAll('[data-a]').forEach(inp => inp.addEventListener('input', () => { p.address = { ...(p.address || {}), [inp.dataset.a]: inp.value }; persist(); }));
  main.querySelector('#geo-clear')?.addEventListener('click', async () => { p.lat = null; p.lng = null; p.accuracy = ''; await save('places', p); viewPlace(main, id); });
  main.querySelector('#geo-ai').onclick = async () => { if (await aiLocate(p)) viewPlace(main, id); };
  const lookup = async () => {
    const box = main.querySelector('#geo-results');
    box.innerHTML = '<p class="muted small">Searching…</p>';
    try {
      const res = await geocode(main.querySelector('#geo-q').value, { ukFirst: true });
      box.innerHTML = res.length ? `<ul class="plain-list geo">${res.map((r, i) => `<li><button class="btn link" data-i="${i}">${esc(r.label)}</button> <span class="muted small">${esc(ACCURACY.find(a => a[0] === r.accuracy)?.[1] || '')}</span></li>`).join('')}</ul>` : '<p class="muted small">Nothing found. Try a different spelling, ask the AI, or click the map.</p>';
      box.querySelectorAll('[data-i]').forEach(b => b.onclick = async () => { const r = res[Number(b.dataset.i)]; applyGeo(p, r); await save('places', p); viewPlace(main, id); toast('Position saved.', 'success', 1500); });
    } catch (e) { box.innerHTML = `<p class="error small">${esc(e.message)} You can click the map instead.</p>`; }
  };
  main.querySelector('#geo-go').onclick = lookup;
  main.querySelector('#geo-q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); lookup(); } });
  main.querySelector('#merge').onclick = async () => {
    const into = S.places.get(main.querySelector('#merge-into').value);
    if (!into) return;
    if (!await confirmBox(`Merge “${p.name}” into “${into.name}”?`, { ok: 'Merge' })) return;
    const swap = x => (x === p.id ? into.id : x);
    const ops = [];
    for (const l of S.letters.values()) {
      const before = JSON.stringify([l.placeId, l.toPlaceId, l.placeIds]);
      l.placeId = swap(l.placeId); l.toPlaceId = swap(l.toPlaceId); l.placeIds = [...new Set((l.placeIds || []).map(swap))];
      if (JSON.stringify([l.placeId, l.toPlaceId, l.placeIds]) !== before) ops.push({ store: 'letters', value: l });
    }
    for (const person of S.people.values()) {
      if ((person.addresses || []).some(a => a.placeId === p.id)) { person.addresses = person.addresses.map(a => ({ ...a, placeId: swap(a.placeId) })); ops.push({ store: 'people', value: person }); }
    }
    if (into.lat == null && p.lat != null) { into.lat = p.lat; into.lng = p.lng; into.accuracy = p.accuracy; }
    if (p.notes) into.notes = [into.notes, p.notes].filter(Boolean).join('\n\n');
    into.aka = [...new Set([...(into.aka || '').split(',').map(x => x.trim()).filter(Boolean), p.name])].join(', ');
    ops.push({ store: 'places', value: into }, { store: 'places', deleteId: p.id });
    cleanup = () => map?.remove();
    await saveMany(ops);
    location.hash = `#/place/${into.id}`;
  };
  main.querySelector('#pl-del').onclick = async () => {
    if (!await confirmBox(letters.length ? `${p.name} is used in ${letters.length} letter(s). Remove it from them and delete it?` : `Delete ${p.name}?`, { ok: 'Delete', danger: true })) return;
    const ops = [];
    for (const l of letters) {
      if (l.placeId === p.id) l.placeId = null;
      if (l.toPlaceId === p.id) l.toPlaceId = null;
      l.placeIds = (l.placeIds || []).filter(x => x !== p.id);
      ops.push({ store: 'letters', value: l });
    }
    ops.push({ store: 'places', deleteId: p.id });
    cleanup = () => map?.remove();
    await saveMany(ops);
    location.hash = '#/places';
  };
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------
function viewTimeline(main) {
  const showHist = S.settings.showHistory !== false;
  const items = [];
  for (const l of S.letters.values()) {
    const d = l.date || l.dateEarliest;
    if (d) items.push({ kind: 'letter', date: d, l });
  }
  for (const e of S.events.values()) if (e.date) items.push({ kind: 'family', date: e.date, e });
  if (showHist) {
    const ys = items.map(i => i.date.slice(0, 4));
    const lo = ys.length ? ys.reduce((a, b) => (a < b ? a : b)) : '1914', hi = ys.length ? ys.reduce((a, b) => (a > b ? a : b)) : '1946';
    for (const [d, t] of HISTORY_EVENTS) if (d.slice(0, 4) >= String(Number(lo) - 1) && d.slice(0, 4) <= String(Number(hi) + 1)) items.push({ kind: 'history', date: d, t });
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'letter' ? 1 : -1));
  const undated = sortedLetters().filter(l => !l.date && !l.dateEarliest);
  const byYear = new Map();
  for (const it of items) { const y = it.date.slice(0, 4); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(it); }
  const item = it => {
    if (it.kind === 'history') return `<li class="tl-item tl-hist"><span class="tl-date">${esc(formatDate(it.date))}</span><span class="tl-event">${esc(it.t)}</span></li>`;
    if (it.kind === 'family') return `<li class="tl-item tl-family"><span class="tl-date">${esc(formatDate(it.date, it.e.approx))}</span><span class="tl-event">${esc(it.e.title)} <button class="btn link small" data-del-ev="${it.e.id}" title="Remove">×</button></span></li>`;
    const l = it.l;
    const range = !l.date && l.dateEarliest ? `between ${formatDate(l.dateEarliest)} and ${formatDate(l.dateLatest) || '?'}` : formatDate(l.date, l.dateApprox);
    return `<li class="tl-item"><span class="tl-date">${esc(range)}</span>
    <a href="#/letter/${l.id}" class="tl-card"><span class="ref">${esc(l.ref)}</span> <strong>${esc(letterTitle(l))}</strong>
    ${l.placeId ? `<span class="muted"> · from ${esc(placeName(l.placeId))}</span>` : ''}
    ${l.summary ? `<p>${esc(l.summary.slice(0, 220))}${l.summary.length > 220 ? '…' : ''}</p>` : ''}</a></li>`;
  };
  main.innerHTML = `
    <div class="page-head"><h1>Timeline</h1><div class="row">
      <label class="inline"><input type="checkbox" id="tl-hist" ${showHist ? 'checked' : ''}> Show major events of the wars</label>
      <button class="btn" id="tl-add">+ Add a family event</button></div></div>
    <p class="muted small">Family events (births, weddings, leave, a move of house) help explain the letters around them.</p>
    ${!items.length && !undated.length ? '<p class="empty">No letters yet.</p>' : ''}
    ${byYear.size ? `<nav class="year-jump">${[...byYear.keys()].map(y => `<a href="#" data-y="${y}">${y} <span class="muted">(${byYear.get(y).filter(i => i.kind === 'letter').length})</span></a>`).join('')}</nav>` : ''}
    ${[...byYear.entries()].map(([y, ls]) => `<section class="tl-year" id="y-${y}"><h2>${y}</h2><ol class="timeline">${ls.map(item).join('')}</ol></section>`).join('')}
    ${undated.length ? `<section class="tl-year"><h2>Not yet dated <span class="count">${undated.length}</span></h2><ul class="plain-list">${undated.map(l => `<li>${letterLink(l)}</li>`).join('')}</ul></section>` : ''}`;
  main.querySelectorAll('[data-y]').forEach(a => a.onclick = e => { e.preventDefault(); document.getElementById('y-' + a.dataset.y)?.scrollIntoView({ behavior: 'smooth' }); });
  main.querySelector('#tl-hist').onchange = async e => { S.settings.showHistory = e.target.checked; await saveSettings(); viewTimeline(main); };
  main.querySelector('#tl-add').onclick = () => {
    const m = modal(`<form><h2>Add a family event</h2>
      <label>What happened<input id="ev-t" required placeholder="e.g. Bert home on leave; baby Joan born"></label>
      <label>When<input id="ev-d" required placeholder="e.g. 3 June 1943, or June 1943"></label>
      <div class="modal-actions"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Add</button></div></form>`);
    m.el.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const d = parseDate(m.el.querySelector('#ev-d').value);
      if (!d) { toast('That date was not understood. Try e.g. 3 June 1943.', 'error'); return; }
      await save('events', { id: uid('ev_'), title: m.el.querySelector('#ev-t').value.trim(), date: d.value, approx: d.approx, created: Date.now() });
      m.close(); viewTimeline(main);
    };
  };
  main.querySelectorAll('[data-del-ev]').forEach(b => b.onclick = async () => { await saveMany([{ store: 'events', deleteId: b.dataset.delEv }]); viewTimeline(main); });
}

// Letters between two people, in date order, side by side like a conversation.
function viewConversation(main, _id, params) {
  const a = params.get('a'), b = params.get('b');
  const list = [...S.letters.values()].filter(l => (l.fromId === a && (l.toIds || []).includes(b)) || (l.fromId === b && (l.toIds || []).includes(a)))
    .sort((x, y) => (x.date || x.dateEarliest || '9999').localeCompare(y.date || y.dateEarliest || '9999') || naturalCompare(x.ref, y.ref));
  main.innerHTML = `<a href="#/person/${a}" class="btn link">‹ ${esc(personName(a))}</a>
    <div class="page-head"><h1>${esc(personName(a))} and ${esc(personName(b))}</h1></div>
    <p class="muted">${list.length} letter${list.length === 1 ? '' : 's'} between them, oldest first. A link shows when a letter answers an earlier one.</p>
    <div class="convo">${list.map(l => {
      const reply = l.repliesTo && S.letters.get(l.repliesTo);
      return `<div class="convo-item ${l.fromId === a ? 'left' : 'right'}">
        <a href="#/letter/${l.id}" class="tl-card"><span class="ref">${esc(l.ref)}</span> <strong>${esc(personName(l.fromId))}</strong>
        <span class="muted"> · ${esc(formatDate(l.date, l.dateApprox) || 'undated')}${l.letterNumber ? ' · their no. ' + esc(l.letterNumber) : ''}</span>
        ${reply ? `<p class="small">↩ answers ${esc(reply.ref)}</p>` : l.repliesToNote ? `<p class="small">↩ ${esc(l.repliesToNote)}</p>` : ''}
        ${l.summary ? `<p>${esc(l.summary.slice(0, 260))}${l.summary.length > 260 ? '…' : ''}</p>` : ''}</a></div>`;
    }).join('')}</div>`;
}

// ---------------------------------------------------------------------------
// Export, backup and restore
// ---------------------------------------------------------------------------
const shareable = () => sortedLetters().filter(l => !l.private);
// Notes often hold family questions and guesses, so they stay out of exports unless asked for.
let exportNotes = false;

function lettersCsv() {
  const head = ['Reference', 'Folder', 'Title', 'Type', 'Date written', 'Date (sortable)', 'Earliest date', 'Latest date', 'Date evidence', 'Postmark', 'FPO/APO', 'From', 'To', 'Written from', 'Sent to',
    "Sender's address as written", "Recipient's address as written", "Writer's letter number", 'Replies to', 'Summary', 'People mentioned', 'Places mentioned', 'Tags',
    'Censor stamp', 'Censor number', "Censor's signature", 'Passages censored', 'Where the original is kept', 'Where it came from', 'Condition', 'Enclosures', 'Copyright holder', 'Permission', ...(exportNotes ? ['Notes'] : []), 'Pages', 'Pages checked', 'Transcription'];
  const rows = shareable().map(l => {
    const pr = letterProgress(l);
    return [l.ref, folderOf(l)?.name || '', l.title, l.type, l.dateText || formatDate(l.date, l.dateApprox), l.date, l.dateEarliestText, l.dateLatestText, l.dateEvidence, l.postmark, l.fpo,
      personName(l.fromId), (l.toIds || []).map(personName).join('; '), placeName(l.placeId), placeName(l.toPlaceId), shareFromAddress(l), shareToAddress(l), l.letterNumber,
      S.letters.get(l.repliesTo)?.ref || l.repliesToNote, l.summary, (l.peopleIds || []).map(personName).join('; '), (l.placeIds || []).map(placeName).join('; '),
      (l.tags || []).join('; '), l.censor, l.censorNumber, l.censorSignature, l.censoredPassages ? 'yes' : '', l.physicalLocation, l.provenance, l.condition, l.enclosures, l.rightsHolder, l.permission, ...(exportNotes ? [l.notes] : []),
      pr.total, pr.checked, publicText(letterText(l))];
  });
  return toCsv([head, ...rows]);
}

function peopleCsv() {
  const refs = list => list.filter(l => !l.private).map(l => l.ref).join('; ');
  const rows = [...S.people.values()].sort((a, b) => naturalCompare(a.name, b.name)).map(p => {
    const r = lettersForPerson(p.id);
    // A living person's own details stay private: only their name and how they are related.
    if (p.living) return [p.name, '', p.relationship, '', '', '', 'living', '', ...(exportNotes ? [''] : []), refs(r.wrote), refs(r.received), refs(r.mentioned)];
    return [p.name, p.aka, p.relationship, p.rank, p.serviceNumber, p.unit, p.lifeDates, (p.addresses || []).map(a => [a.address, [a.fromText, a.toText].filter(Boolean).join('–')].filter(Boolean).join(' ')).join('; '),
      ...(exportNotes ? [p.notes] : []), refs(r.wrote), refs(r.received), refs(r.mentioned)];
  });
  return toCsv([['Name', 'Also known as', 'Relationship', 'Rank', 'Service number', 'Unit', 'Born/died', 'Addresses', ...(exportNotes ? ['Notes'] : []), 'Wrote', 'Received', 'Mentioned in'], ...rows]);
}

function allText() {
  return shareable().map(l => {
    const head = [`${l.ref}  ${letterTitle(l)}`, (l.date || l.dateText) && `Date: ${l.dateText || formatDate(l.date, l.dateApprox)}`, l.placeId && `Written from: ${placeName(l.placeId)}`, l.toPlaceId && `Sent to: ${placeName(l.toPlaceId)}`, l.summary && `Summary: ${l.summary}`].filter(Boolean).join('\n');
    const body = pagesOf(l).map((p, i) => `--- ${sideLabel(p, i)} ---\n${publicText(p.transcription) || '[not yet transcribed]'}`).join('\n\n');
    return `${head}\n\n${body}`;
  }).join('\n\n==========================================\n\n');
}

// "Side 2", "Envelope front"…: sides are numbered among the letter's sides only.
function sideLabel(p, i) {
  if (p.side === 'env-front') return 'Envelope front';
  if (p.side === 'env-back') return 'Envelope back';
  if (p.side === 'enclosure') return 'Enclosure';
  if (p.side === 'picture') return 'Picture side';
  const l = S.letters.get(p.letterId);
  const sides = l ? pagesOf(l).filter(x => (x.side || 'page') === 'page') : [];
  const n = sides.indexOf(p) + 1;
  return `Side ${n || i + 1}`;
}

async function saveExport(name, text, bytes) {
  try {
    const f = await D['files:saveExport']({ name, text, bytes });
    if (f) toast(`Saved to ${f}`, 'success', 6000);
  } catch (e) { toast('Could not save: ' + e.message, 'error', 8000); }
}

function viewExport(main) {
  const st = S.status;
  const problems = st.fileProblems || [];
  main.innerHTML = `
    <div class="page-head"><h1>Export &amp; backup</h1></div>
    ${problems.length ? `<section class="panel banner error"><h2>Scan files that need attention</h2>
      <p>These scans are missing from the archive folder, or have changed since they were added (which can mean the file is damaged). Restoring from a backup from before the problem started will bring them back.</p>
      <ul>${problems.map(pr => { const l = S.letters.get(pr.letterId); return `<li>${l ? `<a href="#/letter/${l.id}">${esc(l.ref)}</a>` : ''} <code>${esc(pr.file)}</code>: ${pr.problem === 'missing' ? 'missing' : 'changed or damaged'}</li>`; }).join('')}</ul></section>` : ''}
    <section class="panel">
      <h2>Automatic backups</h2>
      <p>The program backs up the whole archive (scans and catalogue) once a day while it's open, and again when you close it. Each backup is kept by date, so you can go back to an earlier day.</p>
      <table class="kv">
        <tr><th>Archive folder</th><td><code>${esc(st.archivePath || '')}</code> <button class="btn link small" data-show="archive">Open</button></td></tr>
        <tr><th>Backup folder</th><td>${st.backupPath ? `<code>${esc(st.backupPath)}</code> <button class="btn link small" data-show="backup">Open</button>` : '<strong class="error">Not set</strong>'} <button class="btn small" id="bk-change">${st.backupPath ? 'Change…' : 'Choose…'}</button></td></tr>
        <tr><th>Last backup</th><td>${st.lastBackup ? new Date(st.lastBackup).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' }) + ` (${whenText(st.lastBackup)})` : 'Not yet'}${st.lastBackupError ? `<br><span class="error">Last attempt failed: ${esc(st.lastBackupError)}</span>` : ''}</td></tr>
      </table>
      ${st.backupPath && !/onedrive|dropbox|google ?drive|icloud/i.test(st.backupPath) ? '<p class="banner warn small">The backup folder doesn’t look like a cloud folder (OneDrive, Dropbox, Google Drive). If it is on the same computer as the archive, a computer failure would lose both, so please also back up to a USB stick regularly.</p>' : ''}
      <div class="row wrap"><button class="btn primary" id="bk-now" ${st.backupPath ? '' : 'disabled'}>Back up now</button><span class="muted small" id="bk-msg"></span></div>
      <h3>Second copy on a USB stick</h3>
      <p class="muted">A copy at home protects against problems with the cloud account. ${st.lastUsbBackup ? `Last USB backup: ${whenText(st.lastUsbBackup)}.` : 'No USB backup yet.'} Once a month is plenty.</p>
      <button class="btn" id="bk-usb">Back up to a USB stick or other folder…</button>
      <h3>Go back to an earlier backup</h3>
      <p class="muted">Restoring replaces the archive with how it was on that date. The current state is backed up first and also kept in the archive folder, so nothing is lost.</p>
      <div id="bk-list"><p class="muted small">Loading backups…</p></div>
      <button class="btn small" id="bk-other">Restore from a backup in another folder (e.g. a USB stick)…</button>
    </section>
    <section class="panel">
      <h2>Printable booklet (PDF)</h2>
      <p>Each letter on its own pages, with its details, the scans and the transcription side by side. Save it as a PDF or print it. Private letters and passages are left out, and so are the scans of pages with a private passage (you can choose to include them).</p>
      <div class="row">
        <select id="bk-which"><option value="all">All letters</option><option value="checked">Only fully checked letters</option><option value="filtered">Letters matching the current search on the Letters page</option></select>
        <label class="inline"><input type="checkbox" id="bk-scans" checked> Include scans</label>
        <button class="btn primary" id="booklet">Make booklet</button>
      </div>
    </section>
    <section class="panel">
      <h2>Word, spreadsheets and text</h2>
      <p>For relatives, Excel or Word. Private letters and passages are left out. Files are saved in the archive's <em>exports</em> folder unless you choose somewhere else.</p>
      <label class="inline"><input type="checkbox" id="ex-notes" ${exportNotes ? 'checked' : ''}> Include the Notes boxes in the booklet and spreadsheets <span class="muted small">(left out unless ticked: notes often hold family questions and guesses)</span></label>
      <div class="row wrap">
        <button class="btn" id="docx-all">Transcriptions as a Word document (.docx)</button>
        <button class="btn" id="csv-letters">Letters catalogue (.csv)</button>
        <button class="btn" id="csv-people">People list (.csv)</button>
        <button class="btn" id="txt-all">All transcriptions (.txt)</button>
      </div>
    </section>
    <section class="panel">
      <h2>Check the scan files</h2>
      <p class="muted">Every scan has a fingerprint taken when it was added. The program checks them all once a month and warns if any file has gone missing or been damaged. ${st.lastFileCheck ? `Last checked ${whenText(st.lastFileCheck)}.` : ''}</p>
      <button class="btn" id="chk-now">Check now</button> <span class="muted small" id="chk-msg"></span>
    </section>`;
  main.querySelectorAll('[data-show]').forEach(b => b.onclick = () => D['app:showFolder'](b.dataset.show));
  main.querySelector('#bk-change').onclick = async () => {
    const dir = await D['app:chooseFolder']({ title: 'Choose the backup folder', defaultPath: st.backupPath || st.defaults?.backup });
    if (!dir) return;
    await D['app:setBackupPath'](dir); await refreshStatus(); viewExport(main);
    toast('Backup folder changed. Backing up now…');
    runBackupNow(main);
  };
  main.querySelector('#bk-now').onclick = () => runBackupNow(main);
  main.querySelector('#bk-usb').onclick = async () => {
    const dir = await D['app:chooseFolder']({ title: 'Choose the USB stick, or a folder on it' });
    if (!dir) return;
    const msg = main.querySelector('#bk-msg');
    msg.textContent = 'Backing up to the USB stick…';
    try {
      await D['backup:run'](dir.match(/Wartime Letters/i) ? dir : dir.replace(/[\\/]$/, '') + (dir.includes('\\') ? '\\' : '/') + 'Wartime Letters Backups');
      await refreshStatus(); msg.textContent = ''; toast('USB backup finished. You can remove the stick safely once Windows says so.', 'success', 7000); viewExport(main);
    } catch (e) { msg.textContent = ''; toast('USB backup failed: ' + e.message, 'error', 9000); }
  };
  const drawList = async (dir, box) => {
    try {
      const snaps = await D['backup:list'](dir);
      box.innerHTML = snaps.length ? `<table class="table"><thead><tr><th>Backup</th><th class="num">Letters</th><th class="num">Scans</th><th></th></tr></thead><tbody>
        ${snaps.slice(0, 60).map(sn => `<tr><td>${new Date(sn.date).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</td><td class="num">${sn.letters ?? ''}</td><td class="num">${sn.pages ?? ''}</td>
          <td><button class="btn small" data-snap="${esc(sn.name)}">Restore</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted small">No backups in this folder yet.</p>';
      box.querySelectorAll('[data-snap]').forEach(b => b.onclick = () => doRestore(dir, b.dataset.snap, snaps.find(x => x.name === b.dataset.snap)));
    } catch (e) { box.innerHTML = `<p class="muted small">${esc(e.message)}</p>`; }
  };
  if (st.backupPath) drawList(st.backupPath, main.querySelector('#bk-list')); else main.querySelector('#bk-list').innerHTML = '';
  main.querySelector('#bk-other').onclick = async () => {
    const dir = await D['app:chooseFolder']({ title: 'Choose the backup folder (the one containing “snapshots”)' });
    if (!dir) return;
    const m = modal('<h2>Backups in that folder</h2><div id="o-list"></div><div class="modal-actions"><button class="btn" data-close>Close</button></div>', { wide: true });
    drawList(dir, m.el.querySelector('#o-list'));
  };
  const doRestore = async (dir, name, info) => {
    if (!await confirmBox(`Restore the archive to how it was on ${new Date(info.date).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}${info.letters != null ? ` (${info.letters} letters)` : ''}? The current state is backed up first and kept, so this can be undone.`, { ok: 'Restore', danger: true })) return;
    const m = modal('<h2>Restoring…</h2><p id="rs-msg">Please wait and don’t close the program.</p>');
    try {
      const res = await D['backup:restore']({ backupDir: dir, snapshot: name });
      await loadAll(); await refreshStatus();
      m.close();
      toast(`Restored ${res.letters} letters and ${res.pages} scans.${res.missing ? ` ${res.missing} scan(s) were missing from the backup.` : ''}`, res.missing ? 'error' : 'success', 9000);
      location.hash = '#/letters'; route();
    } catch (e) { m.close(); toast('Restore failed: ' + e.message + ' The archive has not been changed.', 'error', 12000); }
  };
  main.querySelector('#ex-notes').onchange = e => { exportNotes = e.target.checked; };
  main.querySelector('#booklet').onclick = () => {
    location.hash = `#/print?which=${main.querySelector('#bk-which').value}&scans=${main.querySelector('#bk-scans').checked ? 1 : 0}&notes=${exportNotes ? 1 : 0}`;
  };
  main.querySelector('#docx-all').onclick = async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = 'Making the Word document…';
    try {
      const bytes = await lettersToDocx(shareable().map(l => ({ l, title: letterTitle(l), meta: letterMeta(l), pages: pagesOf(l).map((p, i) => ({ label: sideLabel(p, i), text: publicText(p.transcription) })) })));
      await saveExport(`Wartime letters ${todayStamp()}.docx`, null, bytes);
    } catch (err) { toast('Could not make the Word document: ' + err.message, 'error', 8000); }
    btn.disabled = false; btn.textContent = 'Transcriptions as a Word document (.docx)';
  };
  main.querySelector('#csv-letters').onclick = () => saveExport(`letters-catalogue-${todayStamp()}.csv`, lettersCsv());
  main.querySelector('#csv-people').onclick = () => saveExport(`people-${todayStamp()}.csv`, peopleCsv());
  main.querySelector('#txt-all').onclick = () => saveExport(`transcriptions-${todayStamp()}.txt`, allText());
  main.querySelector('#chk-now').onclick = async e => {
    e.target.disabled = true;
    const msg = main.querySelector('#chk-msg');
    try {
      const probs = await D['files:check']();
      await refreshStatus();
      toast(probs.length ? `${probs.length} scan file(s) need attention.` : 'All scan files are present and undamaged.', probs.length ? 'error' : 'success', 6000);
      viewExport(main);
    } catch (err) { msg.textContent = err.message; e.target.disabled = false; }
  };
}

async function runBackupNow(main) {
  const msg = main?.querySelector('#bk-msg');
  if (msg) msg.textContent = 'Backing up…';
  try {
    const res = await D['backup:run']();
    await refreshStatus();
    toast(`Backup finished: ${res.summary.letters} letters, ${res.summary.pages} scans.`, 'success', 5000);
    if (currentView === 'export') viewExport(document.getElementById('main'));
  } catch (e) { if (msg) msg.textContent = ''; await refreshStatus(); toast('Backup failed: ' + e.message, 'error', 9000); }
  drawBackupChip();
}

function letterMeta(l) {
  return [
    ['Date', l.dateText || formatDate(l.date, l.dateApprox) || (l.dateEarliest ? `between ${formatDate(l.dateEarliest)} and ${formatDate(l.dateLatest) || '?'}` : '')],
    ['From', personName(l.fromId)], ['To', (l.toIds || []).map(personName).join(', ')],
    ['Written from', placeName(l.placeId)], ['Sent to', placeName(l.toPlaceId)],
    ["Sender's address", shareFromAddress(l)], ["Recipient's address", shareToAddress(l)],
    ['Type', l.type], ['Postmark', l.postmark], ['FPO/APO', l.fpo], ['Censor', [l.censor, l.censorNumber && 'No. ' + l.censorNumber].filter(Boolean).join(' ')],
    ['Where it came from', l.provenance],
    ['People mentioned', (l.peopleIds || []).map(personName).join(', ')], ['Places mentioned', (l.placeIds || []).map(placeName).join(', ')], ['Tags', (l.tags || []).join(', ')],
  ].filter(r => r[1]);
}

async function viewPrint(main, _id, params) {
  const which = params.get('which') || 'all';
  const scans = params.get('scans') !== '0';
  const notes = params.get('notes') === '1';
  const privScans = params.get('privscans') === '1';
  let letters = (which === 'filtered' ? filterLetters() : sortedLetters()).filter(l => !l.private);
  if (which === 'checked') letters = letters.filter(l => letterProgress(l).key === 'checked');
  if (which !== 'filtered') letters.sort((a, b) => naturalCompare(a.ref, b.ref));
  // A scan shows everything on the page, including passages marked private in the transcription.
  const withPrivate = letters.filter(l => pagesOf(l).some(p => hasPrivate(p.transcription)));
  const showScan = p => scans && (privScans || !hasPrivate(p.transcription));
  const checkedNote = p => p.status === 'checked' && p.checkedBy ? ` <span class="muted small">(checked by ${esc(p.checkedBy)}${p.checkedAt ? ', ' + esc(new Date(p.checkedAt).toLocaleDateString('en-GB', { dateStyle: 'medium' })) : ''})</span>` : '';
  main.innerHTML = `
    <div class="no-print print-bar"><a href="#/export" class="btn link">‹ Back</a><span>${letters.length} letter(s).</span>
      <button class="btn primary" id="do-pdf" disabled>Preparing…</button><button class="btn" id="do-print" disabled>Print…</button></div>
    ${scans && withPrivate.length ? `<div class="no-print banner warn">${withPrivate.length === 1 ? 'One letter has' : `${withPrivate.length} letters have`} a passage marked private (${withPrivate.map(l => esc(l.ref)).join(', ')}). The scan would show that passage, so ${privScans ? '<strong>the scans of those pages are included</strong>' : 'the scans of those pages are <strong>left out</strong>'}.
      <label class="inline"><input type="checkbox" id="pv-scans" ${privScans ? 'checked' : ''}> Include them anyway</label></div>` : ''}
    <div class="booklet">
      <section class="cover"><h1>Wartime Letters</h1><p>${letters.length} letters</p><p class="muted">Made ${new Date().toLocaleDateString('en-GB', { dateStyle: 'long' })}</p></section>
      ${letters.map(l => `<article class="b-letter">
        <h2><span class="ref">${esc(l.ref)}</span> ${esc(letterTitle(l))}</h2>
        <table class="b-meta">${letterMeta(l).map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('')}</table>
        ${l.summary ? `<p class="b-summary">${esc(l.summary)}</p>` : ''}
        ${pagesOf(l).map((p, i) => `<div class="b-page ${showScan(p) ? '' : 'noscan'}">
          ${showScan(p) ? `<div class="b-scan"><img data-page="${p.id}" alt="${esc(sideLabel(p, i))}"></div>` : ''}
          <div class="b-text"><h3>${sideLabel(p, i)}${p.status !== 'checked' ? ` <span class="muted small">(${esc(STATUS[p.status || 'none'].short.toLowerCase())})</span>` : checkedNote(p)}</h3><pre>${esc(publicText(p.transcription) || '[not yet transcribed]')}</pre></div>
        </div>`).join('')}
        ${notes && l.notes ? `<p class="b-notes"><strong>Notes:</strong> ${esc(l.notes)}</p>` : ''}
      </article>`).join('')}
    </div>`;
  main.querySelector('#pv-scans')?.addEventListener('change', e => {
    const q = new URLSearchParams(params); q.set('privscans', e.target.checked ? '1' : '0');
    location.hash = '#/print?' + q.toString();
  });
  // Print-sized, rotated copies of the scans. They are kept as files in the window's memory store
  // (not as text inside the page), so a long booklet doesn't run out of memory.
  const urls = [];
  cleanup = () => { for (const u of urls) URL.revokeObjectURL(u); };
  const imgs = [...main.querySelectorAll('img[data-page]')];
  let n = 0;
  for (const img of imgs) {
    const p = S.pages.get(img.dataset.page);
    main.querySelector('#do-pdf').textContent = `Preparing scans (${++n} of ${imgs.length})…`;
    try {
      const u = URL.createObjectURL(await renderImage(await imageBlob(p), { maxSide: 1400, rotation: p.rotation || 0, quality: 0.82 }));
      urls.push(u);
      img.src = u;
      await img.decode().catch(() => {});
    } catch { img.alt = 'Scan could not be loaded'; }
    if (currentView !== 'print') return;
  }
  const pdf = main.querySelector('#do-pdf'), print = main.querySelector('#do-print');
  pdf.disabled = false; pdf.textContent = 'Save as PDF';
  print.disabled = false;
  print.onclick = () => window.print();
  pdf.onclick = async () => {
    pdf.disabled = true; pdf.textContent = 'Making the PDF…';
    try {
      const f = await D['files:savePdf']({ name: `Wartime letters booklet ${todayStamp()}.pdf` });
      if (f) toast(`Saved to ${f}`, 'success', 7000);
    } catch (e) { toast('Could not make the PDF: ' + e.message, 'error', 9000); }
    pdf.disabled = false; pdf.textContent = 'Save as PDF';
  };
}

// ---------------------------------------------------------------------------
// Settings and help
// ---------------------------------------------------------------------------
async function viewSettings(main) {
  const s = S.settings;
  const st = S.status;
  main.innerHTML = `
    <div class="page-head"><h1>Settings</h1></div>
    <section class="panel">
      <h2>AI reading</h2>
      <p>The AI reading uses Claude, made by Anthropic. You need your own API key, and you pay Anthropic directly for what you use (roughly 1 to 4p a page). Typing letters yourself needs no key.</p>
      <label>Claude API key<div class="row"><input type="password" id="s-key" value="${esc(s.apiKey || '')}" placeholder="sk-ant-…" autocomplete="off"><button class="btn" id="s-show">Show</button><button class="btn" id="s-test">Test</button></div></label>
      <p class="muted small" id="s-test-msg">The key is kept encrypted by Windows for your user account, and sent only to Anthropic. It is not in the archive folder or the backups.</p>
      <details class="sub key-help" ${s.apiKey ? '' : 'open'}><summary>How to get a key (about five minutes)</summary>
        <ol>
          <li>Go to <a href="#" data-ext="https://platform.claude.com">platform.claude.com</a> (the Claude Console, which is separate from the Claude chat app) and create an account with your email address.</li>
          <li>Open <strong>Billing</strong> and click <strong>Buy credits</strong>. It works like a pay-as-you-go phone: you pay in advance, and the AI stops when the credit runs out, so it can never cost more than you put in. Start small: $10 (about £8) covers roughly 200 to 400 pages. Leave automatic top-up switched off.</li>
          <li>Open <strong>Settings › API keys</strong> and click <strong>Create key</strong>. Name it “Wartime Letters”, then copy the key. It starts <code>sk-ant-</code> and is only shown once.</li>
          <li>Paste it in the box above and click <strong>Test</strong>.</li>
        </ol>
        <p class="muted small">Keep the key private, like a password. If you think someone else has it, delete it in the Console and make a new one.</p>
      </details>
      <label>Model<select id="s-model">${MODELS.map(m => `<option value="${m.id}" ${m.id === (s.model || DEFAULT_MODEL) ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
      <label>Notes for the AI <span class="muted">(optional)</span><textarea id="s-extra" rows="4" placeholder="e.g. Most letters are from Albert Hughes, a sapper in the Royal Engineers, to his wife Edna in Leeds. He signs off “Bert” and calls his son “the nipper”.">${esc(s.extraInstructions || '')}</textarea></label>
      <p class="muted small">These notes are sent with every page and help the AI read names and family words correctly.</p>
    </section>
    <section class="panel">
      <h2>Updates</h2>
      <p>Version ${APP_VERSION}. New versions download by themselves and are installed when you close the program.</p>
      <p class="muted" id="s-upd">${updateText(st.update)}</p>
      <button class="btn" id="s-upd-check" ${st.update?.status === 'off' ? 'disabled' : ''}>Check now</button>
    </section>
    <section class="panel">
      <h2>You</h2>
      <label>Your initials <span class="muted">(recorded when you mark a page as checked)</span><input id="s-initials" value="${esc(s.initials || '')}" maxlength="8" placeholder="e.g. KP" style="max-width:8rem"></label>
    </section>
    <section class="panel">
      <h2>Your glossary</h2>
      <p class="muted">Family nicknames, place names and words the built-in glossary doesn't know. They're explained in the reading view, like the built-in wartime terms (${GLOSSARY.length} of them).</p>
      <div id="s-gloss"></div>
      <details><summary>See the built-in terms</summary><dl class="gloss-list">${GLOSSARY.map(([t, m]) => `<dt>${esc(t)}</dt><dd>${esc(m)}</dd>`).join('')}</dl></details>
    </section>
    <section class="panel">
      <h2>Archive folder</h2>
      <p>The archive is kept in <code>${esc(st.archivePath || '')}</code> <button class="btn link small" id="s-open">Open folder</button></p>
      ${st.archiveInOneDrive ? `<p class="muted small">The archive is in OneDrive. The program keeps it on this computer (“Always keep on this device”) and won't open it while another computer has it open. Use it on one computer only. <button class="btn link small" id="s-pin">Keep on this device again now</button></p>` : ''}
      <p class="muted small">To move it to another computer, install the program there and choose “Open an archive from a backup”, or copy this whole folder across and choose “Open an existing archive”. Close the program on the old computer first.</p>
      <button class="btn" id="s-switch">Open a different archive…</button>
      <h3>Scans waiting to be added</h3>
      <p>New scans go in <code>${esc(st.scansInbox || '')}</code> <button class="btn link small" id="s-inbox-open">Open folder</button> <button class="btn small" id="s-inbox-change">Change…</button></p>
      ${st.inboxPhonePath ? `<p class="muted small">From a phone: in the OneDrive app, open <em>${esc(st.inboxPhonePath)}</em> and upload the photos.</p>`
        : `<p class="small warn-text">This folder isn't in OneDrive, so photos can't be uploaded to it from a phone.${st.hasOneDrive ? ' Choose a folder inside OneDrive with “Change…” to make that possible.' : ''}</p>`}
      <p class="muted small">Save scans there from the scanner (or a phone app saving to OneDrive), one letter at a time. The program notices new scans and offers to add them as a letter. Once a letter is added, its scans are moved into the archive (each copy is checked first, and the scans removed from here go to the Recycle Bin).</p>
      <p class="muted small">Version ${esc(st.version || APP_VERSION)}.</p>
    </section>`;
  const key = main.querySelector('#s-key');
  key.addEventListener('change', async () => { s.apiKey = key.value.trim(); await saveSettings(); toast('Key saved.', 'success', 1500); });
  main.querySelector('#s-show').onclick = e => { key.type = key.type === 'password' ? 'text' : 'password'; e.target.textContent = key.type === 'password' ? 'Show' : 'Hide'; };
  main.querySelector('#s-test').onclick = async () => {
    s.apiKey = key.value.trim(); await saveSettings();
    const msg = main.querySelector('#s-test-msg');
    msg.textContent = 'Testing…'; msg.className = 'small';
    try { await testKey(s); msg.textContent = '✓ The key works. AI reading is ready.'; msg.className = 'small ok'; }
    catch (e) { msg.textContent = '✗ ' + e.message; msg.className = 'small error'; }
  };
  main.querySelector('#s-model').onchange = async e => { s.model = e.target.value; await saveSettings(); };
  main.querySelector('#s-upd-check').onclick = async () => { const u = await D['app:checkUpdates'](); main.querySelector('#s-upd').innerHTML = updateText(u); };
  main.querySelector('#s-initials').addEventListener('change', async e => { s.initials = e.target.value.trim(); await saveSettings(); toast('Saved.', 'success', 1200); });
  const extra = main.querySelector('#s-extra');
  const persistExtra = debounce(saveSettings, 500);
  extra.addEventListener('input', () => { s.extraInstructions = extra.value; persistExtra(); });
  cleanup = () => persistExtra.flush();
  const drawGloss = () => {
    const box = main.querySelector('#s-gloss');
    const list = s.glossary || [];
    box.innerHTML = `${list.map((g, i) => `<div class="addr-row" data-i="${i}"><input data-f="term" value="${esc(g.term)}" placeholder="Word" aria-label="Word"><input data-f="meaning" value="${esc(g.meaning)}" placeholder="Meaning" aria-label="Meaning" class="grow"><button class="btn small" data-del>×</button></div>`).join('')}
      <button class="btn small" id="g-add">+ Add a word</button>`;
    box.querySelectorAll('.addr-row').forEach(row => {
      const g = list[Number(row.dataset.i)];
      row.querySelectorAll('[data-f]').forEach(inp => inp.addEventListener('input', () => { g[inp.dataset.f] = inp.value; persistExtra(); }));
      row.querySelector('[data-del]').onclick = () => { list.splice(Number(row.dataset.i), 1); s.glossary = list; saveSettings(); drawGloss(); };
    });
    box.querySelector('#g-add').onclick = () => { s.glossary = [...list, { term: '', meaning: '' }]; drawGloss(); };
  };
  drawGloss();
  main.querySelector('#s-open').onclick = () => D['app:showFolder']('archive');
  main.querySelector('#s-pin')?.addEventListener('click', async () => { toast('Asking OneDrive to keep everything on this computer…', 'info', 3000); const ok = await D['app:keepOnDevice']().catch(() => false); toast(ok ? 'Done: the archive is kept on this computer.' : 'OneDrive did not confirm. You can also right-click the archive folder in File Explorer and choose “Always keep on this device”.', ok ? 'success' : 'info', 8000); });
  main.querySelector('#s-switch').onclick = () => { location.hash = '#/setup?switch=1'; };
  main.querySelector('#s-inbox-open').onclick = () => D['app:showFolder']('inbox');
  main.querySelector('#s-inbox-change').onclick = async () => {
    const p = await D['app:chooseFolder']({ title: 'Where should new scans wait to be added?', defaultPath: st.scansInbox });
    if (!p) return;
    S.status = await D['app:setScansInbox'](p); viewSettings(main); toast('Saved.', 'success', 1500);
  };
}

// The archive seems to be open on another computer (its lock file is recent).
function viewLocked(main) {
  const lk = S.status.lockedArchive;
  document.querySelector('.topbar nav')?.setAttribute('hidden', '');
  main.innerHTML = `<div class="setup"><h1>This archive is open on another computer</h1>
    <section class="panel">
      <p>The archive in <code>${esc(lk.path)}</code> was being used on <strong>${esc(lk.computer)}</strong>${lk.user ? ` (by ${esc(lk.user)})` : ''}, ${whenText(lk.heartbeat)}.</p>
      <p>Opening it on two computers at the same time can damage it, because OneDrive copies the files back and forth. Please close the program on that computer first, wait a few minutes for OneDrive to catch up, then try again.</p>
      <p class="muted small">If that computer is switched off, or the program crashed there, it is safe to open the archive here.</p>
      <div class="row wrap"><button class="btn primary" id="lk-retry">Try again</button><button class="btn" id="lk-anyway">Open it anyway</button><button class="btn link" id="lk-other">Open a different archive…</button></div>
      <p class="error" id="lk-err"></p>
    </section></div>`;
  const opened = async () => { await refreshStatus(); await loadAll(); document.querySelector('.topbar nav')?.removeAttribute('hidden'); location.hash = '#/letters'; route(); };
  main.querySelector('#lk-retry').onclick = async () => {
    try { await D['app:setup']({ mode: 'open', archivePath: lk.path }); await opened(); }
    catch (e) { await refreshStatus(); if (S.status.lockedArchive) viewLocked(main); else main.querySelector('#lk-err').textContent = e.message; }
  };
  main.querySelector('#lk-anyway').onclick = async () => {
    if (!await confirmBox(`Open the archive even though ${lk.computer} may still be using it? Only do this if the program is closed there.`, { ok: 'Open it', danger: true })) return;
    try { await D['app:openAnyway'](); await opened(); } catch (e) { main.querySelector('#lk-err').textContent = e.message; }
  };
  main.querySelector('#lk-other').onclick = () => { S.status.lockedArchive = null; location.hash = '#/setup?switch=1'; route(); };
}

// Shown once: what keeping the archive in OneDrive means.
function oneDriveNote() {
  if (!S.status.archiveInOneDrive || S.settings.oneDriveNoteSeen) return;
  const m = modal(`<h2>Your archive is in OneDrive</h2>
    <p>That's fine, and the program takes some precautions:</p>
    <ul>
      <li>It tells OneDrive to <strong>always keep the archive on this computer</strong>, so scans never become “online only”.</li>
      <li>It <strong>won't open the archive if another computer has it open</strong>, because two computers changing it at once could damage it.</li>
      <li>It <strong>warns you</strong> if OneDrive ever makes a duplicate copy of the catalogue.</li>
    </ul>
    <p>Please use the archive on <strong>this computer only</strong>, and don't move or rename files in the archive folder in OneDrive or File Explorer. Your automatic backups carry on as normal.</p>
    <div class="modal-actions"><button class="btn primary" data-close id="od-ok">I understand</button></div>`);
  m.el.querySelector('#od-ok').addEventListener('click', async () => { S.settings.oneDriveNoteSeen = true; await saveSettings(); });
}

// First run (or switching archive): choose where the archive and its backups live.
function viewSetup(main, _id, params) {
  const st = S.status;
  const d = st.defaults || {};
  let archivePath = d.archive, backupPath = st.backupPath || d.backup;
  document.querySelector('.topbar nav')?.toggleAttribute('hidden', !st.archivePath);
  const draw = () => {
    main.innerHTML = `
      <div class="setup">
        <h1>${params?.get('switch') ? 'Open a different archive' : 'Welcome to the Wartime Letters Archive'}</h1>
        <p>Everything is kept as ordinary files in one <strong>Wartime Letters</strong> folder: the archive itself, a <em>Letter scans to add</em> folder for new scans, and the automatic backups. You can change these later.</p>
        <section class="panel">
          <h2>1. Where to keep the archive</h2>
          <p><code id="su-arch">${esc(archivePath)}</code> <button class="btn small" id="su-arch-c">Change…</button></p>
          ${/onedrive/i.test(archivePath) ? '<p class="muted small">This folder is in OneDrive. That works, with a few precautions the program takes care of: it keeps the scans on this computer, and stops the archive being opened on two computers at once. Use the archive on one computer only.</p>' : ''}
          <h2>2. Where to put the backups</h2>
          <p><code id="su-bk">${esc(backupPath)}</code> <button class="btn small" id="su-bk-c">Change…</button></p>
          <p class="muted small">${/onedrive/i.test(backupPath) ? 'This is in OneDrive, so every backup is also copied off this computer automatically.' : 'Best is a folder in OneDrive, Dropbox or Google Drive, so the backups are also kept off this computer. If you don’t use one, back up to a USB stick regularly as well.'}</p>
          <h2>3. How to start</h2>
          <div class="setup-choices">
            <button class="btn primary big" id="su-new">Start a new archive</button>
            <button class="btn big" id="su-open">Open an existing archive folder</button>
            <button class="btn big" id="su-restore">Open an archive from a backup (new computer)</button>
          </div>
          <p class="error" id="su-err"></p>
        </section>
      </div>`;
    const err = main.querySelector('#su-err');
    // A chosen folder gets the usual layout inside it: <folder>\Wartime Letters\Archive (and \Backups).
    const within = (p, leaf) => { const sep = p.includes('\\') ? '\\' : '/'; const base = p.replace(/[\\/]$/, ''); return /wartime letters/i.test(base) ? base + sep + leaf : base + sep + 'Wartime Letters' + sep + leaf; };
    main.querySelector('#su-arch-c').onclick = async () => { const p = await D['app:chooseFolder']({ title: 'Where should the archive be kept?', defaultPath: archivePath }); if (p) { archivePath = /[\\/]archive$/i.test(p) ? p : within(p, 'Archive'); draw(); } };
    main.querySelector('#su-bk-c').onclick = async () => { const p = await D['app:chooseFolder']({ title: 'Where should backups go?', defaultPath: backupPath }); if (p) { backupPath = /backups$/i.test(p) ? p : within(p, 'Backups'); draw(); } };
    const finish = async () => { await refreshStatus(); await loadAll(); document.querySelector('.topbar nav')?.removeAttribute('hidden'); location.hash = '#/letters'; route(); oneDriveNote(); };
    main.querySelector('#su-new').onclick = async () => {
      try { await D['app:setup']({ mode: 'new', archivePath, backupPath }); await finish(); toast('Your new archive is ready.', 'success'); } catch (e) { err.textContent = e.message; }
    };
    main.querySelector('#su-open').onclick = async () => {
      const p = await D['app:chooseFolder']({ title: 'Choose the archive folder (the one containing catalogue.sqlite)' });
      if (!p) return;
      try { await D['app:setup']({ mode: 'open', archivePath: p, backupPath: st.backupPath || backupPath }); await finish(); } catch (e) {
        await refreshStatus();
        if (S.status.lockedArchive) { viewLocked(main); return; }
        err.textContent = e.message;
      }
    };
    main.querySelector('#su-restore').onclick = async () => {
      const dir = await D['app:chooseFolder']({ title: 'Choose the backup folder (the one containing “snapshots”)', defaultPath: backupPath });
      if (!dir) return;
      let snaps;
      try { snaps = await D['backup:list'](dir); } catch (e) { err.textContent = e.message; return; }
      if (!snaps.length) { err.textContent = 'No backups were found in that folder. Choose the folder that contains “snapshots”.'; return; }
      const latest = snaps[0];
      if (!await confirmBox(`Restore the backup from ${new Date(latest.date).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })} (${latest.letters ?? '?'} letters) into ${archivePath}?`, { ok: 'Restore' })) return;
      const m = modal('<h2>Restoring…</h2><p>Please wait.</p>');
      try {
        await D['backup:restore']({ backupDir: dir, snapshot: latest.name, targetDir: archivePath });
        await D['app:setBackupPath'](dir);
        m.close(); await finish(); toast('The archive has been restored from the backup.', 'success', 6000);
      } catch (e) { m.close(); err.textContent = e.message; }
    };
  };
  draw();
}

function viewHelp(main) {
  main.innerHTML = `
    <div class="page-head"><h1>Help</h1><button class="btn primary" id="open-guide">Open the user guide</button></div>
    <section class="panel prose">
      <h2>The usual routine</h2>
      <ol>
        <li><strong>Photograph one letter</strong>: every side, then both sides of the envelope, into <em>Letter scans to add</em> (see <em>How to photograph or scan</em> below).</li>
        <li><strong>Add it</strong>: the program notices the new scans and offers to add them as a letter (or click <em>+ Add a letter</em>). Say what each scan shows, then add it. Its scans move into the archive. Then scan the next letter.</li>
        <li><strong>Open a letter.</strong> The scan is on the left; zoom with the mouse wheel or the + and − buttons, drag to move, and use Contrast for faint pencil.</li>
        <li><strong>Transcribe</strong> on the right. Type it yourself, or click <em>Read this scan with AI</em> for a first draft. Always compare the draft with the scan and correct it.</li>
        <li>When a side is right, click <strong>Mark as checked</strong>. Transcribe whenever suits you: one letter now, or many later. <em>✨ AI drafts…</em> on the Letters page drafts every scan not started yet, after showing what it will cost.</li>
        <li>Open <strong>Letter details</strong> to record who wrote it, to whom, when and where. Choose people from the list as you type, so each person is only listed once. <em>Suggest details</em> can fill these in from the transcription for you to accept.</li>
        <li>Click any little <strong>i</strong> beside a box for a short explanation of what it is for.</li>
        <li>Use <strong>People</strong>, <strong>Places &amp; map</strong> and <strong>Timeline</strong> to explore the collection.</li>
        <li><strong>Backups happen by themselves</strong> once a day and when you close the program. Plug in a USB stick once a month and use <em>Back up to a USB stick</em> on the Export &amp; backup page.</li>
      </ol>
      <h2>How to photograph or scan</h2>
      ${scanTips()}
      <h2>Transcription conventions</h2>
      <ul>
        <li>Keep the writer's spelling and punctuation. Don't correct it.</li>
        <li><code>[illegible]</code> for a word you can't read; <code>word [?]</code> when you're unsure.</li>
        <li><code>[crossed out: word]</code> for crossings-out, <code>[censored]</code> for words cut or blacked out by the censor.</li>
        <li><code>[inserted: word]</code> for words added above the line, <code>_word_</code> for underlining, <code>[margin: …]</code> for writing in the margin.</li>
        <li><code>[private]…[/private]</code> around anything that should stay in the family: it is left out of exports and booklets.</li>
        <li>The buttons above the typing box insert these for you. <em>Reading view</em> shows a tidy version, with wartime terms explained.</li>
      </ul>
      <h2>Where everything is kept</h2>
      <p>Everything is in the archive folder (see Settings): the scans in <code>originals</code>, one folder per letter, and the catalogue in <code>catalogue.sqlite</code>. Please don’t rename or move files in there by hand; change a letter’s reference number in the program and its files are renamed to match.</p>
      <h2>Keyboard tips</h2>
      <ul><li>Click the scan, then use + and − to zoom and the arrow keys to move around.</li><li>In name boxes, use the arrow keys and Enter to choose from the list. In tag boxes, press Enter after each one.</li></ul>
      <h2>Checking</h2>
      <p>When a side has been compared with the scan line by line, click <strong>Mark as checked</strong>. The program records your initials and the date. A second careful read-through, ideally by someone else, catches the slips the first one misses.</p>
      <p class="muted">Version ${APP_VERSION}. The user guide has more detail: use <em>Open the user guide</em> at the top of this page. A copy is also kept in your Wartime Letters folder.</p>
    </section>`;
  main.querySelector('#open-guide').onclick = async () => {
    try { await D['app:openGuide'](); } catch (e) { toast('Could not open the user guide: ' + e.message, 'error', 8000); }
  };
}

// ---------------------------------------------------------------------------
// Start
// A new version has been downloaded: a bar across the top until the program closes.
function drawUpdateBar(u) {
  let bar = document.getElementById('update-bar');
  if (!u || u.status !== 'ready') { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'update-bar';
    bar.className = 'banner info no-print update-bar';
    document.body.prepend(bar);
  }
  bar.innerHTML = `<strong>Version ${esc(u.version || '')} is ready.</strong> It will be installed when you close the program (your work is saved and backed up first).
    <button class="btn small primary" id="upd-now">Restart and update now</button>`;
  bar.querySelector('#upd-now').onclick = async () => {
    if (!await confirmBox('Close the program, install the new version and start it again? Everything is saved and backed up first.', { ok: 'Restart and update' })) return;
    await D['app:installUpdate']();
  };
}
function updateText(u) {
  switch (u?.status) {
    case 'checking': return 'Checking for a new version…';
    case 'downloading': return `Downloading version ${esc(u.version || '')}…`;
    case 'ready': return `Version ${esc(u.version || '')} is ready: it will be installed when you close the program.`;
    case 'current': return `This is the newest version${u.checked ? ` (checked ${whenText(u.checked)})` : ''}.`;
    case 'error': return `Couldn't check for updates${u.error ? ` (${esc(u.error)})` : ''}. It will try again later; this usually just means no internet.`;
    default: return 'Updates are checked automatically in the installed program.';
  }
}

// ---------------------------------------------------------------------------
async function start() {
  shell();
  await refreshStatus();
  D.on('files:inbox', ({ count }) => {
    const before = S.inboxCount || 0;
    S.inboxCount = count; drawInboxChip();
    if (currentView === 'letters' && !document.querySelector('.modal-backdrop')) route();
    if (count > before && !document.querySelector('.modal-backdrop')) toast(`${count} new scan${count === 1 ? '' : 's'} in “Letter scans to add”. Click “${count} new scan${count === 1 ? '' : 's'}” at the top to add ${count === 1 ? 'it' : 'them'} as a letter.`, 'info', 7000);
  });
  D['files:inboxCount']?.().then(n => { S.inboxCount = n; drawInboxChip(); if (n && currentView === 'letters') route(); }).catch(() => {});
  D.on('backup:state', st => { if (st.status) S.status = st.status; else S.status.backupRunning = st.running; drawBackupChip(); });
  D.on('files:problems', () => refreshStatus().then(() => { if (currentView === 'letters') route(); }));
  D.on('app:update', u => { S.status.update = u; drawUpdateBar(u); const el = document.getElementById('s-upd'); if (el) el.innerHTML = updateText(u); });
  drawUpdateBar(S.status.update);
  setInterval(() => refreshStatus().then(drawBackupChip), 60000);
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', () => { if (cleanup) cleanup(); });
  // The program is closing: save anything still being typed, then tell it to carry on.
  D.on('app:flush', async () => {
    try { if (cleanup) { const c = cleanup; cleanup = null; c(); } await Promise.allSettled([...inflight]); }
    finally { D['app:flushed']().catch(() => {}); }
  });
  if (!S.status.archivePath && S.status.lockedArchive) { viewLocked(document.getElementById('main')); return; }
  if (!S.status.archivePath) { location.hash = '#/setup'; route(); return; }
  try {
    await loadAll();
  } catch (e) {
    document.getElementById('main').innerHTML = `<div class="banner error"><strong>The archive could not open.</strong> ${esc(e.message)}<br><a href="#/setup?switch=1">Choose the archive folder again</a></div>`;
    return;
  }
  await keepOldGroups();
  drawBackupChip();
  route();
  oneDriveNote();
}

// Version 2.2 had a "Group" box, which 2.3 no longer shows. Anything typed there is kept
// as a tag, so it can still be found and filtered on.
async function keepOldGroups() {
  const ops = [];
  for (const l of S.letters.values()) {
    const g = String(l.series || '').trim();
    if (!g) continue;
    l.tags = [...new Set([...(l.tags || []), g])];
    delete l.series;
    ops.push({ store: 'letters', value: l });
  }
  if (ops.length) await saveMany(ops).catch(() => {});
}

start();
