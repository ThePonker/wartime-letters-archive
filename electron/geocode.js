// Looking up places and addresses, using free services built on OpenStreetMap.
// Photon first (fast, typo-tolerant), Nominatim as a fallback. Results lean towards the UK.
'use strict';
const { net, app } = require('electron');
const { regionFor } = require('./regions');

const UA = () => `WartimeLettersArchive/${app.getVersion()} (family archive desktop program)`;
let lastNominatim = 0;
const cache = new Map();

async function getJson(url) {
  const res = await net.fetch(url, { headers: { 'User-Agent': UA(), Accept: 'application/json', 'Accept-Language': 'en-GB,en' } });
  if (!res.ok) throw new Error('Map search is not available right now (' + res.status + ').');
  return res.json();
}

function tidy(parts) {
  return parts.filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
}

async function photon(q, { ukFirst = true, limit = 6 } = {}) {
  const u = new URL('https://photon.komoot.io/api/');
  u.searchParams.set('q', q);
  u.searchParams.set('limit', String(limit));
  u.searchParams.set('lang', 'en');
  if (ukFirst) { u.searchParams.set('lat', '53.5'); u.searchParams.set('lon', '-2.0'); u.searchParams.set('location_bias_scale', '0.3'); }
  const data = await getJson(u.toString());
  return (data.features || []).map(f => {
    const p = f.properties || {};
    const street = [p.housenumber, p.street].filter(Boolean).join(' ');
    return {
      label: tidy([p.name !== p.street ? p.name : '', street, p.city || p.town || p.village, p.county, p.state, p.country]),
      lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0],
      address: { house: p.housenumber || '', street: p.street || '', town: p.city || p.town || p.village || p.name || '', county: p.county || p.state || '', country: p.country || '' },
      accuracy: p.type === 'country' ? 'country' : p.housenumber ? 'exact' : p.street ? 'street' : ['city', 'town', 'village', 'hamlet', 'suburb', 'locality'].includes(p.type) || ['place', 'boundary'].includes(p.osm_key) ? 'town' : 'approximate',
      source: 'Photon (OpenStreetMap)',
    };
  });
}

async function nominatim(q, { ukFirst = true, limit = 6, ukOnly = false } = {}) {
  const wait = 1100 - (Date.now() - lastNominatim); // the service asks for no more than one search a second
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastNominatim = Date.now();
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('addressdetails', '1');
  u.searchParams.set('limit', String(limit));
  u.searchParams.set('q', q);
  if (ukOnly) u.searchParams.set('countrycodes', 'gb');
  else if (ukFirst) u.searchParams.set('viewbox', '-8.7,60.9,1.8,49.8');
  const data = await getJson(u.toString());
  return data.map(r => {
    const a = r.address || {};
    return {
      label: r.display_name, lat: Number(r.lat), lng: Number(r.lon),
      address: { house: a.house_number || '', street: a.road || '', town: a.city || a.town || a.village || a.hamlet || '', county: a.county || a.state_district || a.state || '', country: a.country || '' },
      accuracy: (r.addresstype || r.type) === 'country' ? 'country' : a.house_number ? 'exact' : a.road ? 'street' : ['city', 'town', 'village', 'hamlet', 'administrative', 'suburb'].includes(r.addresstype || r.type) ? 'town' : 'approximate',
      source: 'Nominatim (OpenStreetMap)',
    };
  });
}

// A country or region named on its own comes first, ahead of British places with the same name
// (the search otherwise prefers British places), and other results for the country are dropped.
function withRegion(q, res) {
  const r = regionFor(q);
  return r ? [r, ...res.filter(x => x.accuracy !== 'country')] : res;
}

async function search(q, opts = {}) {
  q = String(q || '').trim();
  if (q.length < 2) return [];
  if (process.env.WLA_GEO_MOCK) { // automated tests
    const all = JSON.parse(require('fs').readFileSync(process.env.WLA_GEO_MOCK, 'utf8'));
    return withRegion(q, all[q.toLowerCase()] || []);
  }
  const key = JSON.stringify([q.toLowerCase(), opts]);
  if (cache.has(key)) return cache.get(key);
  let res = [];
  try { res = await photon(q, opts); } catch { /* fall back */ }
  if (!res.length) {
    try { res = await nominatim(q, opts); } catch (e) { if (!regionFor(q)) throw e; } // a country still works offline
  }
  // UK results first when asked
  if (opts.ukFirst !== false) res.sort((a, b) => (b.address.country === 'United Kingdom') - (a.address.country === 'United Kingdom'));
  res = withRegion(q, res);
  cache.set(key, res);
  return res;
}

module.exports = { search };
