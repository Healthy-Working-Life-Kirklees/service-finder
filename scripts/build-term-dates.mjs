// Builds data/term-dates.json from Kirklees Council's school term dates page, so the "What's on near me" calendar can
// leave sessions ticked "Kirklees school term time only" off in the school holidays.
//
//   node scripts/build-term-dates.mjs                      read the council's page and write data/term-dates.json
//   node scripts/build-term-dates.mjs --html page.html     from a saved copy of the page (tests)
//   ... --out x.json                                        write somewhere else
//
// The page lists each school year ("2026 to 2027 term dates") with, per term, lines such as
//   "Term starts: Tuesday 1 September 2026."  "Half term holiday: Monday 26 October to Friday 30 October 2026."
//   "Christmas holiday: Monday 21 December 2026 to Friday 1 January 2027."  "Summer holiday: Wednesday 26 July to date to be confirmed."
// A date with no year takes the year of the date after it. Anything the reader can't make sense of stops the run
// (so a changed page is noticed rather than read wrongly), and the dates are checked: every holiday sits between the
// first and last day of its school year, and the terms and holidays follow on from each other.
// These are the dates for community, voluntary controlled and community special schools. Academies and some church
// schools set their own, so listings still say "term time only" for people to check.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PAGE = 'https://www.kirklees.gov.uk/beta/schools/school-term-dates.aspx';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)';
const DATE = `${DAY}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS.join('|')})(?:\\s+(\\d{4}))?`;

// The page as lines of text.
export function pageText(html) {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(h\d|li|p|tr|td|th|div|br|section|summary|details|dt|dd)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'")
    .split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

const iso = (d, m, y) => `${y}-${String(MONTHS.indexOf(m.toLowerCase()) + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// One line: { what, from, to } (to is null for "to date to be confirmed"; from === to for a single day).
// A date with no year at all ("Wednesday 26 July to date to be confirmed") takes the school year's: its first year
// for September to December, its second for January to August.
function readLine(line, schoolYear) {
  const m = line.match(new RegExp(`^([^:]{3,60}):\\s*${DATE}(?:\\s+to\\s+(?:${DATE}|(date to be confirmed)))?\\.?\\s*(.*)$`, 'i'));
  if (!m) return null;
  const [, what, d1, m1, y1, d2, m2, y2, tbc] = m;
  const guess = (mon) => (MONTHS.indexOf(mon.toLowerCase()) >= 8 ? schoolYear[0] : schoolYear[1]);
  if (d2 && !y2 && !y1) return { error: 'no year' };
  const year2 = y2 || y1 || (tbc ? guess(m1) : null);
  // "Friday 26 March to Friday 9 April 2027": the first date takes the second's year, or the year before when the
  // range runs over New Year ("Monday 21 December to Friday 1 January 2027").
  const mi = (mon) => MONTHS.indexOf(mon.toLowerCase());
  const year1 = y1 || (year2 && d2 && mi(m1) > mi(m2) ? String(Number(year2) - 1) : year2);
  if (!year1) return { error: 'no year' };
  return { what: what.trim(), from: iso(d1, m1, year1), to: tbc ? null : d2 ? iso(d2, m2, year2) : iso(d1, m1, year1) };
}

export function readTermDates(html) {
  const years = [];
  let year = null;
  const problems = [];
  for (const line of pageText(html)) {
    const head = line.match(/^(\d{4}) to (\d{4}) term dates:?$/i);
    if (head) {
      if (years.some((y) => y.name === head[1] + ' to ' + head[2])) { year = years.find((y) => y.name === head[1] + ' to ' + head[2]); continue; }
      year = { name: head[1] + ' to ' + head[2], start: null, end: null, holidays: [], days: [] };
      years.push(year);
      continue;
    }
    if (!year || !/:/.test(line) || !new RegExp(DAY, 'i').test(line)) continue;
    const r = readLine(line, year.name.split(' to ').map(Number));
    if (!r) { problems.push('Could not read: ' + line); continue; }
    if (r.error) { problems.push('No year in: ' + line); continue; }
    const what = r.what.toLowerCase();
    if (what === 'term starts') { if (!year.start || r.from < year.start) year.start = r.from; continue; }
    if (what === 'term ends') { if (!year.end || r.from > year.end) year.end = r.from; continue; }
    if (/holiday/.test(what)) { year.holidays.push({ name: r.what, from: r.from, to: r.to }); continue; }
    // "May day", "Election day" and the like. The finder treats a bank holiday as a day off (LISTING.inTerm); the
    // others are up to each school, so they are kept for reference only.
    year.days.push({ name: r.what, on: r.from });
  }
  for (const y of years) {
    if (!y.start || !y.end) problems.push(`${y.name}: no first or last day of term`);
    for (const h of y.holidays) {
      if (h.to && h.to < h.from) problems.push(`${y.name}: ${h.name} ends before it starts`);
      if (y.start && h.from < y.start) problems.push(`${y.name}: ${h.name} starts before term does`);
      if (h.to && y.end && h.to > y.end && !/summer/i.test(h.name)) problems.push(`${y.name}: ${h.name} ends after the last day of term`);
    }
    y.holidays.sort((a, b) => a.from.localeCompare(b.from));
  }
  if (!years.length) problems.push('No school years found on the page.');
  return { years, problems };
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
  const out = arg('--out') || path.join(root, 'data', 'term-dates.json');
  let html;
  if (arg('--html')) html = fs.readFileSync(arg('--html'), 'utf8');
  else {
    const r = await fetch(PAGE, { headers: { 'user-agent': 'hwl-support-finder' } });
    if (!r.ok) throw new Error('The council page could not be read: ' + r.status);
    html = await r.text();
  }
  const { years, problems } = readTermDates(html);
  if (problems.length) throw new Error('The term dates page has changed in a way this script does not understand:\n  ' + problems.join('\n  '));
  const data = {
    about: 'Kirklees school term dates (community, voluntary controlled and community special schools), for "What\'s on near me". Built by scripts/build-term-dates.mjs from the council\'s page. Do not edit by hand.',
    source: PAGE,
    built: new Date().toISOString().slice(0, 10),
    years,
  };
  fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n');
  for (const y of years) {
    console.log(`${y.name}: term ${y.start} to ${y.end}`);
    for (const h of y.holidays) console.log(`  ${h.name}: ${h.from} to ${h.to || 'to be confirmed'}`);
    for (const d of y.days) console.log(`  (${d.name}: ${d.on})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
