// Countries and wartime regions that letters often name on their own ("somewhere in France" was
// often all the censor allowed). The map search prefers British places, which pushed these
// below British farms and lanes of the same name, so they are recognised here and offered first,
// pinned at roughly the middle of the country or region.
'use strict';

// [names (first is the label), latitude, longitude, note]
const REGIONS = [
  [['France'], 46.6, 2.4],
  [['Belgium'], 50.6, 4.6],
  [['Holland', 'Netherlands', 'The Netherlands'], 52.2, 5.5],
  [['Germany'], 51.1, 10.4],
  [['Italy'], 42.8, 12.6],
  [['Sicily'], 37.5, 14.1],
  [['Sardinia'], 40.1, 9.0],
  [['Corsica'], 42.15, 9.1],
  [['Greece'], 39.1, 22.0],
  [['Crete'], 35.24, 24.8],
  [['Malta'], 35.9, 14.4],
  [['Gibraltar'], 36.14, -5.35],
  [['Spain'], 40.2, -3.6],
  [['Portugal'], 39.6, -8.0],
  [['Switzerland'], 46.8, 8.2],
  [['Austria'], 47.6, 14.1],
  [['Czechoslovakia'], 49.7, 15.5],
  [['Poland'], 52.1, 19.4],
  [['Russia', 'Soviet Union', 'USSR'], 56.0, 40.0, 'European Russia'],
  [['Norway'], 61.5, 9.5],
  [['Denmark'], 56.0, 9.5],
  [['Sweden'], 62.0, 15.0],
  [['Finland'], 64.0, 26.0],
  [['Yugoslavia'], 44.0, 20.0],
  [['Albania'], 41.15, 20.17],
  [['Bulgaria'], 42.7, 25.5],
  [['Romania', 'Rumania'], 45.9, 24.97],
  [['Hungary'], 47.16, 19.5],
  [['Turkey'], 39.0, 35.2],
  [['Gallipoli', 'Dardanelles'], 40.25, 26.45, 'the peninsula'],
  [['Egypt'], 26.8, 30.8],
  [['Libya'], 27.0, 17.0],
  [['Tunisia'], 34.0, 9.5],
  [['Algeria'], 28.0, 2.6],
  [['Morocco'], 31.8, -7.1],
  [['North Africa', 'N Africa', 'N. Africa'], 30.0, 10.0, 'region'],
  [['Western Desert'], 30.8, 26.0, 'Egypt and Libya'],
  [['Middle East'], 29.0, 42.0, 'region'],
  [['Palestine'], 31.9, 35.0],
  [['Syria'], 35.0, 38.5],
  [['Lebanon'], 33.85, 35.86],
  [['Iraq', 'Mesopotamia'], 33.2, 43.7],
  [['Persia', 'Iran'], 32.4, 53.7],
  [['Sudan'], 15.0, 30.2],
  [['Abyssinia', 'Ethiopia'], 9.1, 40.5],
  [['Kenya'], 0.0, 37.9],
  [['South Africa'], -30.6, 22.9],
  [['India'], 22.0, 79.0],
  [['Ceylon', 'Sri Lanka'], 7.87, 80.77],
  [['Burma', 'Myanmar'], 21.9, 95.96],
  [['Malaya'], 4.2, 102.0],
  [['China'], 35.0, 104.0],
  [['Japan'], 36.2, 138.25],
  [['Far East'], 20.0, 110.0, 'region'],
  [['Australia'], -25.3, 133.8],
  [['New Zealand'], -41.5, 172.8],
  [['Canada'], 56.1, -106.3],
  [['America', 'USA', 'U.S.A.', 'United States'], 39.8, -98.6],
  [['Iceland'], 64.96, -19.0],
  [['Ireland', 'Eire'], 53.4, -8.2],
  [['Northern Ireland', 'Ulster'], 54.6, -6.7],
  [['Scotland'], 56.5, -4.2],
  [['Wales'], 52.3, -3.7],
  [['England'], 52.56, -1.47],
  [['Channel Islands'], 49.35, -2.4],
  [['Isle of Man'], 54.24, -4.55],
  [['Normandy'], 49.18, 0.1, 'region'],
  [['Flanders'], 50.85, 3.0, 'region'],
  [['The Somme', 'Somme'], 49.9, 2.3, 'region'],
  [['Western Front'], 50.0, 2.8, 'France and Belgium'],
];

const norm = s => String(s || '').toLowerCase().replace(/[.']/g, '').replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
const INDEX = new Map();
for (const [names, lat, lng, note] of REGIONS) for (const n of names) INDEX.set(norm(n), { name: names[0], lat, lng, note });

// The country or region a search names exactly, as a search result, or null.
function regionFor(q) {
  const r = INDEX.get(norm(q));
  if (!r) return null;
  return {
    label: `${r.name} (${r.note ? r.note : 'the whole country'})`,
    lat: r.lat, lng: r.lng,
    address: { house: '', street: '', town: '', county: '', country: r.name },
    accuracy: 'country',
    exact: true,
    source: 'Built-in list of countries and regions',
  };
}

module.exports = { regionFor, REGIONS };
