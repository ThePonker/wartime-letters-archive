// Matching people's names, so the same person isn't added twice and two people who share a
// name aren't mixed up. Plain functions with no screen code, so they can be tested on their own.

// Titles, ranks and honorifics that don't change who someone is.
const TITLES = new Set(['mr', 'mrs', 'miss', 'ms', 'master', 'dr', 'rev', 'revd', 'sir', 'lady', 'pte', 'private', 'spr', 'sapper', 'gnr', 'gunner', 'dvr', 'driver', 'tpr', 'trooper', 'rfn', 'rifleman', 'cfn', 'craftsman', 'sig', 'signalman', 'l/cpl', 'lcpl', 'cpl', 'corporal', 'bdr', 'bombardier', 'sgt', 'serjeant', 'sergeant', 'l/sgt', 'csm', 'rsm', 'cqms', 'lt', 'lieut', 'lieutenant', '2/lt', '2lt', 'capt', 'captain', 'maj', 'major', 'col', 'colonel', 'ac', 'ac1', 'ac2', 'lac', 'ab', 'os', 'po', 'cpo', 'wren', 'aircraftman', 'nurse', 'sister', 'jnr', 'junior', 'snr', 'senior', 'jr', 'sr']);

// Common English nicknames of the period, grouped with the names they come from.
const NICKS = [
  ['thomas', 'tom', 'tommy'], ['albert', 'bert', 'bertie', 'herbert', 'bertram', 'hubert', 'gilbert'], ['william', 'will', 'willie', 'bill', 'billy'],
  ['john', 'jack', 'johnny', 'jock'], ['henry', 'harry', 'hal', 'hank'], ['edward', 'ted', 'teddy', 'ned', 'eddie', 'ed'], ['frederick', 'fred', 'freddie', 'freddy'],
  ['alfred', 'alf', 'alfie', 'fred'], ['richard', 'dick', 'dicky', 'rich', 'richie'], ['robert', 'bob', 'bobby', 'rob', 'robbie', 'bert'], ['james', 'jim', 'jimmy', 'jamie'],
  ['joseph', 'joe', 'joey'], ['charles', 'charlie', 'charley', 'chas', 'chuck'], ['ernest', 'ernie'], ['walter', 'wally', 'walt'], ['archibald', 'archie'],
  ['sidney', 'sydney', 'sid'], ['leslie', 'les'], ['stanley', 'stan'], ['arthur', 'art', 'artie'], ['george', 'georgie'], ['samuel', 'sam', 'sammy'],
  ['benjamin', 'ben', 'benny'], ['daniel', 'dan', 'danny'], ['david', 'dave', 'davy'], ['douglas', 'doug', 'dougie'], ['kenneth', 'ken', 'kenny'],
  ['leonard', 'len', 'lenny'], ['reginald', 'reg', 'reggie'], ['ronald', 'ron', 'ronnie'], ['donald', 'don', 'donnie'], ['raymond', 'ray'],
  ['patrick', 'pat', 'paddy'], ['michael', 'mike', 'mick', 'mickey'], ['percival', 'percy'], ['cyril', 'cy'], ['wilfred', 'wilf'], ['horace', 'horry'],
  ['margaret', 'maggie', 'meg', 'peggy', 'madge', 'maisie', 'greta', 'rita'], ['elizabeth', 'lizzie', 'liz', 'beth', 'bessie', 'betty', 'betsy', 'elsie', 'lily', 'libby'],
  ['mary', 'polly', 'molly', 'mollie', 'mae', 'may', 'mamie'], ['ann', 'anne', 'annie', 'nancy', 'nan', 'nanny'], ['catherine', 'kathleen', 'katherine', 'kate', 'kitty', 'kath', 'katy', 'cathy'],
  ['ellen', 'helen', 'eleanor', 'nellie', 'nell', 'nelly', 'ella'], ['florence', 'florrie', 'flo', 'floss'], ['edith', 'edie', 'edy'], ['winifred', 'winnie', 'win'],
  ['dorothy', 'dot', 'dottie', 'dolly', 'dora'], ['cecilia', 'cecily', 'cissie', 'cissy'], ['sarah', 'sally', 'sadie'], ['jane', 'jenny', 'jennie', 'janet', 'jean'],
  ['alice', 'allie', 'ally'], ['emily', 'emmy', 'em', 'emma'], ['harriet', 'hattie', 'hetty'], ['louisa', 'louise', 'lou', 'lulu'], ['victoria', 'vicky', 'vic'],
  ['gertrude', 'gertie', 'trudy'], ['matilda', 'tilly', 'tillie', 'maud', 'maude'], ['agnes', 'aggie', 'nessie'], ['frances', 'fanny', 'fran', 'francie'],
  ['susan', 'susannah', 'sue', 'susie', 'sukey'], ['clara', 'clare', 'claire'], ['beatrice', 'bea', 'beattie', 'trixie'], ['violet', 'vi'], ['olive', 'ollie'],
  ['edna', 'eddie'], ['ada', 'addie'], ['evelyn', 'eve', 'evie'], ['phyllis', 'phyl'], ['gladys', 'glad'], ['muriel', 'mu'], ['irene', 'renee', 'rene'],
];
const NICK = new Map();
NICKS.forEach((group, gi) => { for (const n of group) { if (!NICK.has(n)) NICK.set(n, new Set()); NICK.get(n).add(gi); } });

const strip = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

// "Pte. T. Hughes (Tom)" -> ['t', 'hughes']: lower case, no accents, punctuation, titles or brackets.
export function nameWords(name) {
  return strip(name).replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9/'\- ]+/g, ' ').replace(/['’]/g, '')
    .split(/[\s-]+/).filter(w => w && !TITLES.has(w) && !TITLES.has(w.replace(/\//g, '')));
}

export const normName = name => nameWords(name).join(' ');

function sameFirst(a, b) {
  if (a === b) return true;
  if (a.length === 1 || b.length === 1) return a[0] === b[0]; // an initial
  const ga = NICK.get(a), gb = NICK.get(b);
  if (ga && gb) for (const g of ga) if (gb.has(g)) return true;
  return false;
}

// Letters swapped, added, dropped or changed: "Hughs", "Albret".
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
const slip = (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && editDistance(x, y) <= 1);

// How alike two names are: 'same' (only spacing, case, dots or a title differ), 'near' (a
// nickname, an initial or a small spelling slip in an otherwise matching name, or a surname on
// its own), or null. Different first names that merely look alike (Ada, Edna) don't count.
export function compareNames(x, y) {
  const a = nameWords(x), b = nameWords(y);
  if (!a.length || !b.length) return null;
  if (a.join(' ') === b.join(' ')) return 'same';
  const sa = a[a.length - 1], sb = b[b.length - 1];
  if (a.length === 1 || b.length === 1) return a.length !== b.length && sa === sb && sa.length > 3 ? 'near' : null;
  const fa = a[0], fb = b[0];
  if (sa === sb && (sameFirst(fa, fb) || slip(fa, fb))) return 'near';
  if (sa.length >= 5 && sb.length >= 5 && slip(sa, sb) && (sameFirst(fa, fb) || fa === fb)) return 'near';
  return null;
}

// "Also known as" names. A maiden name written "née Walker" means "Edna Walker".
const akaList = p => String(p.aka || '').split(',').map(s => s.trim()).filter(Boolean)
  .map(a => (/^n[ée]e\s+/i.test(a) ? `${nameWords(p.name)[0] || ''} ${a.replace(/^n[ée]e\s+/i, '')}`.trim() : a));

// Everyone a typed name could mean. exact: name or "also known as" matches (spacing, case and
// titles aside). near: likely the same person spelt differently. Each list holds people.
export function matchPeople(people, name) {
  const exact = [], near = [];
  const n = normName(name);
  if (!n) return { exact, near };
  for (const p of people) {
    const names = [p.name, ...akaList(p)];
    if (names.some(x => normName(x) === n)) { exact.push(p); continue; }
    if (names.some(x => compareNames(x, name) === 'near')) near.push(p);
  }
  return { exact, near };
}

// Pairs of people who may be the same person entered twice. notSame: Set of "idA|idB" keys
// the user has said are different people.
export const pairKey = (a, b) => [a, b].sort().join('|');
export function possibleDuplicates(people, notSame = new Set()) {
  const out = [];
  const list = [...people];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const p = list[i], q = list[j];
    if (notSame.has(pairKey(p.id, q.id))) continue;
    const pn = [p.name, ...akaList(p)], qn = [q.name, ...akaList(q)];
    let kind = null;
    for (const x of pn) for (const y of qn) {
      if (nameWords(x).length < 2 || nameWords(y).length < 2) continue; // a nickname or surname on its own proves nothing
      const c = compareNames(x, y);
      if (c === 'same') kind = 'same'; else if (c === 'near' && !kind) kind = 'near';
    }
    if (kind) out.push({ a: p, b: q, kind });
  }
  return out;
}

// Words letters use for family members instead of names. Typed as a person's name, these
// usually mean different people in different letters.
const FAMILY_WORDS = /^(?:(?:my|your|our|his|her|the|dear|poor|old|young|little)\s+)*(?:mother|mum|mam|ma|mummy|mammy|father|dad|daddy|pa|pop|papa|gran|granny|grandma|grandmother|nan|nana|nanna|grandad|grandpa|granddad|grandfather|son|daughter|sister|sis|brother|bro|aunt|auntie|aunty|uncle|cousin|nipper|kiddies|kids|children|baby|the boys|the girls|wife|husband|missus|hubby|sweetheart|darling|love|pal|mate|chum|in-laws)s?$/i;
export const isFamilyWord = name => FAMILY_WORDS.test(String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.!,?]+$/, ''));
