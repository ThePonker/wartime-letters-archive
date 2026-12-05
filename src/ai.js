// AI reading of letters, using Claude through the Anthropic API.
import Anthropic from '@anthropic-ai/sdk';
import { renderImage, blobToBase64 } from './util.js';

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best reading, about 2-4p a page)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (cheaper, about 1-2p a page)' },
];
export const DEFAULT_MODEL = 'claude-opus-5-5';

function client(apiKey) {
  if (!apiKey) throw new Error('No API key yet. Add your Claude API key in Settings first.');
  // The key is kept only on this computer and sent only to Anthropic.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new Error('The API key was not accepted. Check it in Settings.');
  if (err instanceof Anthropic.PermissionDeniedError) return new Error('This API key is not allowed to use that model. Try the other model in Settings.');
  if (err instanceof Anthropic.RateLimitError) return new Error('Too many requests, or the account has run out of credit. Wait a minute, or check your balance at console.anthropic.com.');
  if (err instanceof Anthropic.BadRequestError) {
    const msg = String(err.message || '');
    if (/credit balance/i.test(msg)) return new Error('The Anthropic account has run out of credit. Top it up at console.anthropic.com.');
    return new Error('The request was not accepted: ' + msg);
  }
  if (err instanceof Anthropic.APIConnectionError) return new Error('Could not reach the AI service. Check the internet connection.');
  if (err instanceof Anthropic.InternalServerError) return new Error('The AI service had a problem. Please try again in a moment.');
  return err instanceof Error ? err : new Error(String(err));
}

async function call(settings, body) {
  const c = client(settings.apiKey);
  let res;
  try {
    res = await c.beta.messages.create({
      model: settings.model || DEFAULT_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      ...body,
    });
  } catch (err) {
    throw friendlyError(err);
  }
  if (res.stop_reason === 'refusal') {
    throw new Error('The AI declined to read this page. Please type it by hand instead.');
  }
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  return { text, truncated: res.stop_reason === 'max_tokens', usage: res.usage };
}

const TRANSCRIBE_SYSTEM = `You transcribe handwritten and typed letters, postcards and forms from the First and Second World Wars for a family archive.

Transcribe the page exactly as written:
- Keep the writer's own spelling, grammar, punctuation, capitals and abbreviations. Do not correct or modernise anything.
- Keep the line breaks of the original. Separate paragraphs with a blank line.
- Write [illegible] for a word you cannot read, and put a question mark in brackets after a word you are unsure of, like this: Margate [?].
- Write crossed-out words as [crossed out: word] when you can read them, and [censored] for words cut or blacked out by the censor.
- Write words added above the line as [inserted: word], and underlined words as _word_.
- Note anything that is not the main text in square brackets, such as [censor stamp: Passed by Censor 1234], [drawing of a cat], [margin: ...] or [page torn].
- If the page is an envelope, a postcard or a printed form (for example a Field Service Post Card, airgraph, Red Cross message or prisoner-of-war card), transcribe all the writing and printing on it, and mark printed lines that have been crossed out with [crossed out: ...].

Reply with the transcription only: no heading, introduction or comments.`;

export async function transcribePage(settings, page, { knownNames = [], letterContext = '', imageBlob } = {}) {
  const img = await renderImage(imageBlob || page.image, { maxSide: 2000, rotation: page.rotation || 0, quality: 0.88 });
  const data = await blobToBase64(img);
  const hints = [];
  if (knownNames.length) hints.push(`Names that often appear in this collection (use these spellings when the handwriting matches): ${knownNames.slice(0, 60).join(', ')}.`);
  if (letterContext) hints.push(`About this letter: ${letterContext}`);
  if (settings.extraInstructions) hints.push(`Notes from the archive owner: ${settings.extraInstructions}`);
  const { text, truncated } = await call(settings, {
    output_config: { effort: 'medium' },
    system: TRANSCRIBE_SYSTEM,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
        { type: 'text', text: (hints.length ? hints.join('\n') + '\n\n' : '') + 'Transcribe this page.' },
      ],
    }],
  });
  if (!text) throw new Error('The AI returned no text for this page.');
  return truncated ? text + '\n\n[transcription cut short - please check the end of the page]' : text;
}

const DETAILS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['date_written', 'place_written_from', 'sender', 'recipients', 'summary', 'people_mentioned', 'places_mentioned', 'themes'],
  properties: {
    date_written: { type: 'string', description: 'Date the letter was written as stated or clearly implied, in the form 12 May 1943, May 1943 or 1943. Empty string if unknown.' },
    place_written_from: { type: 'string', description: 'Town, camp, ship or address the letter was written from, as a short place name. Empty string if unknown.' },
    sender: { type: 'string', description: 'Full name of the writer as best known, e.g. from the signature. Empty string if unknown.' },
    recipients: { type: 'array', items: { type: 'string' }, description: 'Names of the people the letter is addressed to.' },
    summary: { type: 'string', description: 'Two or three plain sentences summarising the letter.' },
    people_mentioned: { type: 'array', items: { type: 'string' }, description: 'Other people mentioned by name, not the sender or recipients.' },
    places_mentioned: { type: 'array', items: { type: 'string' }, description: 'Places mentioned (towns, countries, camps, ships), as short place names.' },
    themes: { type: 'array', items: { type: 'string' }, description: 'Up to six short lowercase topic tags, e.g. rationing, leave, air raids, family news, training, censorship.' },
    date_earliest: { type: 'string', description: 'If the exact date is not stated: the earliest date the letter could have been written, judging from events, seasons or other clues, as 12 May 1943, May 1943 or 1943. Empty string if not needed or no clue.' },
    date_latest: { type: 'string', description: 'If the exact date is not stated: the latest date the letter could have been written, in the same form. Empty string if not needed or no clue.' },
    date_evidence: { type: 'string', description: 'One sentence on what the date or date range is based on. Empty string if the date is written on the letter.' },
    sender_address: { type: 'string', description: "The writer's address exactly as written on the letter (including service number, rank, unit, Field Post Office, ship or camp), with commas between lines. Empty string if none." },
    recipient_address: { type: 'string', description: "The recipient's address exactly as written, with commas between lines. Empty string if none." },
    place_sent_to: { type: 'string', description: 'Short place name of where the letter was sent (town or camp). Empty string if unknown.' },
    letter_number: { type: 'string', description: 'The number the writer gave this letter, e.g. "No. 23" -> "23". Empty string if none.' },
    replies_to: { type: 'string', description: 'If the letter replies to an earlier one ("thanks for yours of the 5th"), the date or description of that letter. Empty string if none.' },
    fpo_number: { type: 'string', description: 'A Field Post Office, Army Post Office, Fleet Post Office or BFPO number from the address or postmark, e.g. "FPO 302", "APO S11", "BFPO 39". Empty string if none.' },
    censorship: { type: 'string', description: 'Any censor stamp, number, signature or censored passages mentioned or visible in the text. Empty string if none.' },
  },
};
DETAILS_SCHEMA.required = Object.keys(DETAILS_SCHEMA.properties);

export async function suggestDetails(settings, transcription, { knownPeople = [], knownPlaces = [], writer = '', recipients = [] } = {}) {
  if (!transcription.trim()) throw new Error('There is no transcription to read yet. Type or AI-read the pages first.');
  const hints = [];
  if (knownPeople.length) hints.push(`People already in the archive, with what is known about them. When a name in the letter is one of these people, give their name exactly as listed here (before the first comma):\n${knownPeople.slice(0, 200).map(p => '- ' + p).join('\n')}`);
  if (writer) hints.push(`The writer is already recorded as: ${writer}.`);
  if (recipients.length) hints.push(`The recipient is already recorded as: ${recipients.join(', ')}.`);
  hints.push('Letters often name family members by relationship ("Mother", "Dad", "your sister", "the nipper"). Work out who is meant from the writer, the recipient and the relationships listed above, and give that person\'s listed name. If you cannot be sure who it is, give the word itself followed by your best guess in brackets, e.g. "Mother (the writer\'s mother?)", so the archive owner can decide. Never treat two different people with the same name as one person.');
  if (knownPlaces.length) hints.push(`Places already in the archive (reuse these exact names when they match): ${knownPlaces.slice(0, 150).join('; ')}`);
  if (settings.extraInstructions) hints.push(`Notes from the archive owner: ${settings.extraInstructions}`);
  const { text } = await call(settings, {
    output_config: { effort: 'low', format: { type: 'json_schema', schema: DETAILS_SCHEMA } },
    system: 'You help catalogue a family collection of First and Second World War letters. Read the transcription and fill in the catalogue fields. Only state what the letter supports; leave a field empty rather than guess.',
    messages: [{
      role: 'user',
      content: (hints.length ? hints.join('\n') + '\n\n' : '') + 'Transcription of the letter:\n\n' + transcription,
    }],
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('The AI reply could not be read. Please try again.');
  }
}

export async function testKey(settings) {
  const { text } = await call(settings, {
    output_config: { effort: 'low' },
    max_tokens: 2000,
    messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
  });
  return text;
}

const LOCATE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['found', 'name', 'lat', 'lng', 'confidence', 'explanation'],
  properties: {
    found: { type: 'boolean', description: 'false if you cannot say where this was with any confidence' },
    name: { type: 'string', description: 'The place as you identified it, e.g. "RAF Lossiemouth, Moray, Scotland"' },
    lat: { type: 'number' }, lng: { type: 'number' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    explanation: { type: 'string', description: 'One or two sentences: what the place was and how sure you are.' },
  },
};

// For wartime places a map search can't find: camps, airfields, hospitals, ships' home ports.
export async function locatePlace(settings, name, context = '') {
  const { text } = await call(settings, {
    output_config: { effort: 'low', format: { type: 'json_schema', schema: LOCATE_SCHEMA } },
    system: 'You help a family place First and Second World War locations on a map: army camps, barracks, RAF stations, hospitals, POW camps, training grounds and towns as named at the time. Give the best coordinates you can for where the place was. If it is a ship, give its usual home port only if the context suggests it, otherwise found=false. Never invent a place.',
    messages: [{ role: 'user', content: `Where was this? "${name}"` + (context ? `\nContext from the letters: ${context}` : '') }],
  });
  return JSON.parse(text);
}

// Explain a word or abbreviation from a wartime letter.
export async function explainTerm(settings, term, sentence = '') {
  const { text } = await call(settings, {
    output_config: { effort: 'low' },
    max_tokens: 1000,
    system: 'You explain words, abbreviations and slang found in British First and Second World War letters, in one or two plain sentences for a family reader. If it is not a known term, say so briefly.',
    messages: [{ role: 'user', content: `What does "${term}" mean?` + (sentence ? ` It appears in: "${sentence}"` : '') }],
  });
  return text;
}
