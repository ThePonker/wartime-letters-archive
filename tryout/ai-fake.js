// Try-out stand-in for ai.js: no internet here, so the "AI" gives made-up answers after a short pause.
export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best reading, about 2-4p a page)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (cheaper, about 1-2p a page)' },
];
export const DEFAULT_MODEL = 'claude-opus-5-5';

const pause = ms => new Promise(r => setTimeout(r, ms));

export async function transcribePage(settings, page) {
  await pause(1800);
  const T = window.__TRY;
  const known = T && T.scanText(page);
  if (known) return known;
  return '[Try-out: in the real program Claude reads your own scan here. This made-up draft only shows what happens next.]\n\nMy dear Edna,\nJust a few lines to let you know I am keeping well and hope this finds you the same. [illegible] has been very kind to us.\nAll my love,\nBert';
}

export async function suggestDetails(settings, transcription) {
  await pause(1500);
  if (!transcription.trim()) throw new Error('There is no transcription to read yet. Type or AI-read the pages first.');
  const T = window.__TRY;
  const hit = T && T.detailsFor(transcription);
  if (hit) return hit;
  return {
    date_written: '', place_written_from: '', sender: '', recipients: [], summary: 'Try-out: in the real program Claude summarises the letter here and suggests the date, people and places it mentions.',
    people_mentioned: [], places_mentioned: [], themes: ['family news'], date_earliest: '', date_latest: '', date_evidence: '',
    sender_address: '', recipient_address: '', place_sent_to: '', letter_number: '', replies_to: '', fpo_number: '', censorship: '',
  };
}

export async function testKey() { await pause(600); return 'ready'; }

export async function locatePlace(settings, name) {
  await pause(1000);
  const T = window.__TRY;
  const g = T && T.gazetteer(name)[0];
  if (g) return { found: true, name: g.label, lat: g.lat, lng: g.lng, confidence: 'medium', explanation: 'Try-out answer from a small built-in list of places.' };
  return { found: false, name, lat: 0, lng: 0, confidence: 'low', explanation: 'Try-out: the real program would ask Claude where this was.' };
}

export async function explainTerm(settings, term) {
  await pause(900);
  return `Try-out: in the real program Claude explains “${term}” here in a sentence or two.`;
}
