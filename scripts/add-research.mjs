// Puts services found by research straight into the data, waiting for review, so the team decides on them in the
// Review queue on the All services page (Admin) instead of in a separate spreadsheet.
//
//   npm run add-research -- --input research.csv --source "web research, December 2026"
//   add --dry-run to see what would happen without changing anything
//   add --allow-duplicates to add rows that look like a service already listed (normally they're left out)
//
// The input is a .csv or .json file with one service per row, in the columns of the October 2026 research
// spreadsheet (headers in any order and any case; only Service and Organisation are needed):
//
//   Level, Service, Organisation, Categories, What it does, Who it's for, How to access, Web page, Phone, Email,
//   Where, Cost, Languages, Evidence it's current, Confidence, Source checked, Found via
//
// Each row becomes data/services/<id>.json through scripts/apply-decisions.mjs, the same route as "Add a service",
// so new organisations, the data check and the file layout are handled the same way. Every one is "review": nothing
// goes live until the team includes it. What the research didn't find says "To be completed". Categories, areas,
// audience and health focus are a first guess from the row, to be checked in the queue.
//
// A row is left out, and reported, when it looks like a service already in the data (same name, same web page or
// same phone number) or like another row in the same file. Rows already added by an earlier run are recognised
// and not added twice.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const input = opt('--input');
const dir = path.resolve(opt('--dir') || path.join(root, 'data', 'services'));
const dryRun = args.includes('--dry-run');
const allowDupes = args.includes('--allow-duplicates');
const today = opt('--date') || new Date().toISOString().slice(0, 10);
if (!input) {
  console.error('Give --input <research.csv or .json>, and --source "<what the research was>".');
  process.exit(2);
}
const source = (opt('--source') || 'research').trim() + ` (${today})`;
const schema = JSON.parse(fs.readFileSync(path.join(root, 'data', 'schema.json'), 'utf8'));
const CATEGORIES = schema.properties.categories.items.enum;
const AREAS = schema.properties.areas.items.enum;
const PLACEHOLDER = 'To be completed';

// ---------- read the rows ----------
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] || ''])));
}
const raw = fs.readFileSync(input, 'utf8').replace(/^﻿/, '');
const rows = /\.json$/i.test(input) ? JSON.parse(raw) : parseCsv(raw);
// Headers in any case, with or without punctuation: "Who it's for", "who its for" and "whoFor" all match.
const key = (h) => String(h).toLowerCase().replace(/[^a-z]/g, '');
const COLS = { level: 'level', service: 'name', name: 'name', organisation: 'organisation', categories: 'categories', whatitdoes: 'overview',
  whoitsfor: 'whoFor', whofor: 'whoFor', howtoaccess: 'access', webpage: 'webpage', website: 'webpage', phone: 'phone', email: 'email', where: 'where',
  cost: 'cost', languages: 'languages', evidenceitscurrent: 'evidence', evidence: 'evidence', confidence: 'confidence', sourcechecked: 'checkedUrl',
  foundvia: 'foundVia' };
const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const research = rows.map((r) => {
  const o = {};
  for (const [h, v] of Object.entries(r)) if (COLS[key(h)]) o[COLS[key(h)]] = clean(v);
  return o;
});

// ---------- what's already in the data ----------
const squash = (t) => String(t || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const pageOf = (u) => {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch { return ''; }
};
const digits = (p) => String(p || '').replace(/\D/g, '');
const existing = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !['organisations.json', 'venues.json', 'decisions.json'].includes(f))
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
const seen = { name: new Map(), page: new Map(), phone: new Map() };
const remember = (s, label) => {
  if (squash(s.name)) seen.name.set(squash(s.name), label);
  if (pageOf(s.webpage)) seen.page.set(pageOf(s.webpage), label);
  if (digits(s.phone).length >= 10) seen.phone.set(digits(s.phone), label);
};
for (const s of existing) remember(s, `\`${s.id}\` (${s.name})`);
const ids = new Set(existing.map((s) => s.id));
// Rows added by an earlier run of the same research count as already added, whichever day that run was.
const undated = (src) => String(src || '').replace(/ \(\d{4}-\d\d-\d\d\)$/, '');
const bySource = new Map(existing.filter((s) => s.provenance && undated(s.provenance.source) === undated(source)).map((s) => [squash(s.name) + '|' + squash(s.organisation), s.id]));

// ---------- turn each row into a service ----------
const slug = (t) => String(t).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
function newId(r) {
  for (const c of [slug(r.name), slug(r.name + ' ' + r.organisation)]) if (c && !ids.has(c)) return c;
  for (let n = 2; ; n += 1) { const c = slug(r.name).slice(0, 46) + '-' + n; if (!ids.has(c)) return c; }
}
const HEALTH = { 'Mental health': 'mental-health', MSK: 'musculoskeletal-pain', 'Drug/alcohol': 'substance-use', Carers: 'unpaid-caring', 'Long-term conditions': 'any', 'Disability & neurodiversity': 'any', 'Health linked to work': 'any' };
const isUrl = (u) => /^https?:\/\/\S+$/i.test(u || '');

function service(r, id) {
  const cats = String(r.categories || '').split(/[;,]/).map(clean).filter(Boolean);
  const categories = cats.map((c) => CATEGORIES.find((x) => x.toLowerCase() === c.toLowerCase())).filter(Boolean);
  const unknown = cats.filter((c) => !CATEGORIES.some((x) => x.toLowerCase() === c.toLowerCase()));
  const lv = String(r.level || '').toLowerCase();
  const level = ['local', 'regional', 'national'].includes(lv) ? lv : 'local';
  const where = r.where || '';
  const towns = AREAS.filter((a) => !['Kirklees-wide', 'Online'].includes(a) && new RegExp('\\b' + a + '\\b', 'i').test(where));
  const areas = [...(towns.length ? towns : ['Kirklees-wide']), ...(/online|phone|web|text|uk-wide|national/i.test(where) || level !== 'local' ? ['Online'] : [])];
  const s = {
    name: r.name,
    organisation: r.organisation,
    open: true,
    level,
    audience: categories.includes('Employers') && categories.length === 1 ? ['employer'] : ['individual'],
    categories: categories.length ? categories : ['Finding work'],
    whoFor: r.whoFor || `${PLACEHOLDER}: the research did not say who this is for.`,
    age: null,
    webpage: isUrl(r.webpage) ? r.webpage : null,
    email: /^\S+@\S+\.\S+$/.test(r.email || '') ? r.email : null,
    phone: r.phone || null,
    social: [],
    locations: [],
    areas: [...new Set(areas)],
    eligibility: [],
    exclusions: [],
    gate: [],
    healthFocus: [...new Set(categories.map((c) => HEALTH[c]).filter(Boolean))].sort((a, b) => (a === 'any') - (b === 'any')).filter((h, i, all) => h !== 'any' || all.length === 1),
    referralRoutes: [r.access || PLACEHOLDER],
    selfReferral: { allowed: 'tbc', note: r.access ? `From the research: ${r.access}` : `${PLACEHOLDER}.` },
    projects: [{ id, name: r.name, overview: r.overview || `${PLACEHOLDER}: the research did not say what it offers.` }],
    workExperience: 'Not known',
    ...(r.cost ? { cost: r.cost } : {}),
    ...(r.languages ? { languages: r.languages } : {}),
    notes: [where ? `Where (from the research): ${where}.` : '', 'Categories, areas, audience and health focus are a first guess from the research: check them before including.',
      unknown.length ? `Research categories not on our list: ${unknown.join(', ')}.` : '', categories.length ? '' : 'The research gave no category we use, so "Finding work" is a placeholder.'].filter(Boolean).join(' '),
    reviewCycle: 'Quarterly',
  };
  return s;
}

// ---------- check and collect ----------
const added = {};
const left = [];
const already = [];
for (const [i, r] of research.entries()) {
  const line = i + 2; // the row in the file, after its header
  if (!r.name || !r.organisation) { left.push({ line, name: r.name || '(no name)', why: 'it needs a service name and an organisation' }); continue; }
  if (bySource.has(squash(r.name) + '|' + squash(r.organisation))) { already.push({ line, name: r.name, id: bySource.get(squash(r.name) + '|' + squash(r.organisation)) }); continue; }
  const like = seen.name.get(squash(r.name)) || (pageOf(r.webpage) && seen.page.get(pageOf(r.webpage))) || (digits(r.phone).length >= 10 && seen.phone.get(digits(r.phone)));
  if (like && !allowDupes) {
    const how = seen.name.get(squash(r.name)) === like ? 'the same name as' : seen.page.get(pageOf(r.webpage)) === like ? 'the same web page as' : 'the same phone number as';
    left.push({ line, name: r.name, why: `it has ${how} ${like}` });
    continue;
  }
  const id = newId(r);
  ids.add(id);
  const s = service(r, id);
  remember(s, `row ${line} (${r.name})`);
  const conf = (r.confidence || '').toLowerCase();
  added[id] = {
    service: s,
    note: r.evidence || 'No evidence given by the research.',
    checkedUrl: isUrl(r.checkedUrl) ? r.checkedUrl : isUrl(r.webpage) ? r.webpage : undefined,
    research: { source, ...(r.foundVia ? { foundVia: r.foundVia } : {}), ...(['high', 'medium', 'low'].includes(conf) ? { confidence: conf } : {}) },
    by: 'research', createdBy: 'research', created: today + 'T00:00:00Z', t: today + 'T00:00:00Z',
  };
}

// ---------- write them through apply-decisions.mjs ----------
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'research-')), 'added.json');
fs.writeFileSync(tmp, JSON.stringify({ added }, null, 2));
const out = Object.keys(added).length
  ? execFileSync(process.execPath, [path.join(root, 'scripts', 'apply-decisions.mjs'), '--input', tmp, ...(opt('--dir') ? ['--dir', dir] : []), ...(dryRun ? ['--dry-run'] : [])], { encoding: 'utf8' })
  : '';
console.log(`# Research added for review: ${source}\n`);
console.log(`${research.length} rows read. ${Object.keys(added).length} to add, ${left.length} left out, ${already.length} already added.\n`);
if (left.length) {
  console.log(`## Left out (${left.length})\n`);
  for (const l of left) console.log(`- Row ${l.line}, **${l.name}**: ${l.why}.`);
  console.log(allowDupes ? '' : '\nIf one of these really is a different service, add it with "Add a service" on the All services page, or run again with --allow-duplicates.\n');
}
if (already.length) {
  console.log(`## Already added by an earlier run (${already.length})\n`);
  for (const a of already) console.log(`- Row ${a.line}, **${a.name}**: \`${a.id}\``);
  console.log('');
}
if (out) console.log(out.replace(/^# Development team changes\n+/, ''));
if (!dryRun && Object.keys(added).length) console.log('They are now in the data as "waiting for review". Open a pull request; once it is merged they show in the Review queue on the All services page.');
