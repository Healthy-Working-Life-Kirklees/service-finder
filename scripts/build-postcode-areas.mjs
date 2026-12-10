// Builds data/postcode-areas.json: the middle of every postcode district ("HD9") and sector ("HD9 3") in and around
// Kirklees, so "What's on near me" (site/whats-on.js) can work out distances from a postcode on the person's own
// device, as they type, without sending it anywhere.
//
// Source: the ONS Postcode Directory (ONSPD), Office for National Statistics, Open Government Licence. It is updated
// four times a year (February, May, August, November); the "Refresh postcode areas" workflow runs this soon after.
// The middle of a sector or district is the average position of its live (not retired) postcodes.
//
//   node scripts/build-postcode-areas.mjs                 find the newest ONSPD and build
//   ONSPD_URL=<zip address> node scripts/build-postcode-areas.mjs     use this download instead
//   node scripts/build-postcode-areas.mjs --zip file.zip [--out x.json]   from a zip already downloaded (tests)
//
// Kept: every sector with a postcode in Kirklees, and every sector or district whose middle is within RADIUS miles of
// Kirklees, so people just over the border get distances too.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIRKLEES = 'E08000034';
const CENTRE = { lat: 53.645, lng: -1.78 };
const RADIUS = 20;
// Postcode areas that reach within RADIUS of Kirklees (the ONSPD has one file per area).
const AREAS = ['HD', 'WF', 'BD', 'HX', 'LS', 'S', 'OL', 'SK', 'DN'];

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const out = arg('--out') || path.join(root, 'data', 'postcode-areas.json');

function miles(a, b) {
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

// The newest ONSPD on the ONS Open Geography Portal (ArcGIS Online).
async function newestOnspd() {
  if (process.env.ONSPD_URL) return { url: process.env.ONSPD_URL, title: '' };
  const q = encodeURIComponent('title:"ONS Postcode Directory" AND owner:ONSGeography_data');
  const r = await fetch(`https://www.arcgis.com/sharing/rest/search?q=${q}&sortField=modified&sortOrder=desc&num=25&f=json`);
  if (!r.ok) throw new Error('ArcGIS search failed: ' + r.status);
  const items = ((await r.json()).results || [])
    .filter((x) => /^ONS Postcode Directory \((\w+) (\d{4})\)$/i.test(x.title || '') && /zip|csv/i.test((x.type || '') + (x.name || '')));
  if (!items.length) throw new Error('No ONSPD download found. Set ONSPD_URL to the zip address from the ONS Open Geography Portal.');
  const it = items[0];
  return { url: `https://www.arcgis.com/sharing/rest/content/items/${it.id}/data`, title: it.title };
}

async function download(url, file) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('Download failed: ' + r.status);
  const w = fs.createWriteStream(file);
  for await (const chunk of r.body) w.write(chunk);
  await new Promise((res) => w.end(res));
}

// The CSV files to read: one per postcode area where the zip has them, otherwise the one big file.
function csvFiles(zip) {
  const names = execFileSync('unzip', ['-Z1', zip], { maxBuffer: 1 << 26 }).toString().split('\n').filter(Boolean);
  const perArea = names.filter((n) => /\.csv$/i.test(n) && AREAS.some((a) => new RegExp('_' + a + '\\.csv$', 'i').test(n)));
  if (perArea.length) return perArea;
  const big = names.filter((n) => /^Data\/[^/]*ONSPD[^/]*\.csv$/i.test(n) || /ONSPD_[A-Z]{3}_\d{4}_UK\.csv$/i.test(n));
  if (!big.length) throw new Error('No postcode CSV found in the zip.');
  return big;
}

async function readCsv(zip, name, onRow) {
  const child = spawn('unzip', ['-p', zip, name]);
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let cols = null;
  for await (const line of rl) {
    const cells = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
    if (!cols) { cols = Object.fromEntries(cells.map((c, i) => [c.toLowerCase(), i])); continue; }
    onRow(cells, cols);
  }
}

async function main() {
  let zip = arg('--zip');
  let title = '';
  if (!zip) {
    const src = await newestOnspd();
    title = src.title;
    zip = path.join(os.tmpdir(), 'onspd.zip');
    console.log('Downloading ' + (title || src.url));
    await download(src.url, zip);
  }
  const files = csvFiles(zip);
  const sectors = new Map();
  const districts = new Map();
  const inKirklees = new Set();
  let live = 0;
  const add = (map, key, lat, lng) => { const s = map.get(key) || { lat: 0, lng: 0, n: 0 }; s.lat += lat; s.lng += lng; s.n++; map.set(key, s); };
  for (const f of files) {
    await readCsv(zip, f, (c, cols) => {
      const pc = c[cols.pcds];
      const term = c[cols.doterm];
      const la = c[cols.oslaua ?? Object.entries(cols).find(([k]) => /^lad\d+cd$/.test(k))?.[1]];
      const lat = Number(c[cols.lat]);
      const lng = Number(c[cols.long]);
      if (!pc || term || !(lat > 49 && lat < 61) || !Number.isFinite(lng)) return;
      const m = pc.toUpperCase().match(/^([A-Z]{1,2}\d[A-Z\d]?) (\d)[A-Z]{2}$/);
      if (!m) return;
      live++;
      add(sectors, m[1] + ' ' + m[2], lat, lng);
      add(districts, m[1], lat, lng);
      if (la === KIRKLEES) inKirklees.add(m[1] + ' ' + m[2]);
    });
  }
  if (!live || !inKirklees.size) throw new Error(`Nothing usable found (live postcodes: ${live}, Kirklees sectors: ${inKirklees.size}).`);
  const pick = (map, keep) => Object.fromEntries([...map.entries()]
    .map(([k, s]) => [k, { lat: s.lat / s.n, lng: s.lng / s.n }])
    .filter(([k, p]) => keep(k, p))
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([k, p]) => [k, [Number(p.lat.toFixed(4)), Number(p.lng.toFixed(4))]]));
  const near = (p) => miles(CENTRE, p) <= RADIUS;
  const sectorsOut = pick(sectors, (k, p) => inKirklees.has(k) || near(p));
  const keptDistricts = new Set(Object.keys(sectorsOut).map((k) => k.split(' ')[0]));
  const districtsOut = pick(districts, (k) => keptDistricts.has(k));
  const edition = (title.match(/\((\w+ \d{4})\)/) || path.basename(zip).match(/ONSPD_([A-Z]{3}_\d{4})/i) || [])[1] || '';
  const data = {
    about: 'The middle of each postcode district and sector in and around Kirklees, for "What\'s on near me". Built by scripts/build-postcode-areas.mjs. Do not edit by hand.',
    source: 'ONS Postcode Directory' + (edition ? ' (' + edition.replace('_', ' ') + ')' : ''),
    attribution: 'Source: Office for National Statistics licensed under the Open Government Licence v.3.0. Contains OS data © Crown copyright and database right ' + new Date().getUTCFullYear() + '. Contains Royal Mail data © Royal Mail copyright and database right ' + new Date().getUTCFullYear() + '.',
    built: new Date().toISOString().slice(0, 10),
    districts: districtsOut,
    sectors: sectorsOut,
  };
  fs.writeFileSync(out, JSON.stringify(data, null, 0).replace(/("districts":|"sectors":)/g, '\n$1') + '\n');
  console.log(`${Object.keys(districtsOut).length} districts and ${Object.keys(sectorsOut).length} sectors (${inKirklees.size} with Kirklees postcodes) written to ${path.relative(root, out)}, from ${data.source}.`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
