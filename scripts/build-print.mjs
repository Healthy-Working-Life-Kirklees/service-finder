// Builds a printable A4 directory of the live services: a cover, four indexes
// (A to Z, Kirklees, North Kirklees, South Kirklees), then one service per page in four
// sections: All Kirklees, North Kirklees, South Kirklees and National, A to Z in each.
//
//   node scripts/build-print.mjs && python3 scripts/render-print.py
//
// The output is one self-contained HTML file (fonts, logos and QR codes embedded) in
// print/out/. Open it in Chrome or Edge and print to A4 with "Background graphics" on,
// or run scripts/render-print.py to make the PDF.
//
//   node scripts/build-print.mjs --site _site
//
// Writes the version for the website instead: directory.html, directory.css,
// directory.js and img/hwl-logo.png into the assembled site folder. Its "Download PDF" link
// stays hidden until scripts/render-print-pdf.mjs has made the PDF (the deploy runs both). It uses the site's
// own fonts and logos and has no inline script or style, so it works under the
// site's Content Security Policy. The Pages workflow runs this on every deploy.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import '../site/listing-logic.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'print', 'out');
// The finder's address for the cover's QR code, given when building (SITE_URL=https://... ) once the site is public.
const SITE_URL = process.env.SITE_URL || '';
const STALE_DAYS = 135; // same as the site and admin/help.js

const NORTH = ['Batley', 'Dewsbury', 'Mirfield', 'Spen Valley'];
const SOUTH = ['Colne Valley', 'Holme Valley', 'Huddersfield', 'Kirkburton'];

// The Support Finder isn't public yet. Set this to true to put its web address and
// QR code back on the cover (the space for them is kept).
const SHOW_SITE_LINK = Boolean(SITE_URL);

// --site <folder>: build the website version into that folder (see the top of this file).
const siteArg = process.argv.indexOf('--site');
const SITE_DIR = siteArg > -1 ? path.resolve(process.argv[siteArg + 1] || '') : null;
if (siteArg > -1 && !process.argv[siteArg + 1]) throw new Error('--site needs a folder, for example --site _site');

// ---------- data ----------
const TODAY = new Date().toISOString().slice(0, 10);
const L = globalThis.LISTING;
const ORGS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'organisations.json'), 'utf8')).organisations; } catch { return []; }
})();
const VENUES = (() => {
  try { return new Map(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'venues.json'), 'utf8')).venues.map((v) => [v.id, v])); } catch { return new Map(); }
})();
const orgOverview = (name) => (ORGS.find((o) => o.name === name || (o.aliases || []).includes(name)) || {}).overview || '';
const dir = path.join(ROOT, 'data', 'services');
const services = fs.readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  .filter((s) => s.listing && s.listing.decision === 'include')
  // Only services with a project or session open (or opening to referrals soon) on the day it is built. The
  // directory is rebuilt each morning, so closed projects drop out on their own (site/listing-logic.js).
  .filter((s) => globalThis.LISTING.visible(s, TODAY).length > 0)
  .sort((a, b) => a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }));

const today = new Date();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const fmtDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
const edition = `${MONTHS[today.getMonth()]} ${today.getFullYear()}`;
const ageDays = (iso) => (today - new Date(iso + 'T00:00:00')) / 86400000;

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const shortUrl = (u) => u.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');

const inNorth = (s) => s.areas.some((a) => NORTH.includes(a));
const inSouth = (s) => s.areas.some((a) => SOUTH.includes(a));
// Each service goes in one section. National services are National. Otherwise a service
// with a base or sessions only in North (or only in South) Kirklees towns goes in that
// section, and everything else (both halves, or Kirklees-wide with no town) in All Kirklees.
const SECTIONS = [
  { key: 'all', label: 'All Kirklees', title: 'All Kirklees', intro: 'Services that run across the whole of Kirklees, or in both North and South Kirklees. Includes regional services (West Yorkshire or wider) that Kirklees residents can use.' },
  { key: 'north', label: 'North Kirklees', title: 'North Kirklees', intro: 'Services with a base or sessions in Batley, Dewsbury, Mirfield or Spen Valley.' },
  { key: 'south', label: 'South Kirklees', title: 'South Kirklees', intro: 'Services with a base or sessions in Huddersfield, Colne Valley, Holme Valley or Kirkburton.' },
  { key: 'national', label: 'National', title: 'National services', intro: 'Services for the whole of the UK or England, usually by phone or online. Anyone in Kirklees can use them.' },
];
const SECTION = Object.fromEntries(SECTIONS.map((x) => [x.key, x]));
function sectionOf(s) {
  if (s.level === 'national') return SECTION.national;
  if (inNorth(s) && !inSouth(s)) return SECTION.north;
  if (inSouth(s) && !inNorth(s)) return SECTION.south;
  return SECTION.all;
}
const coverage = (s) => sectionOf(s);
// A section with no services gets no divider page or contents line (an empty one would crash the build).
const bySection = SECTIONS.map((sec) => ({ ...sec, list: services.filter((s) => sectionOf(s) === sec) })).filter((sec) => sec.list.length);
const ordered = bySection.flatMap((sec) => sec.list);

// ---------- index pagination ----------
// Rows have a fixed height in the CSS (6.4mm), so pages can be laid out here and the
// page numbers in the indexes are exact. A heading costs 2 rows.
const FIRST_ROWS = 31, NEXT_ROWS = 36;
function paginate(items) {
  const pages = [[]]; let used = 0; let cap = FIRST_ROWS; let group = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cost = it.type === 'h' ? 2 : 1;
    const need = it.type === 'h' ? cost + 1 : cost; // keep a heading with its first row
    if (used + need > cap) {
      pages.push([]); used = 0; cap = NEXT_ROWS;
      if (it.type === 'r' && group) { pages.at(-1).push({ type: 'h', text: group + ' (continued)' }); used += 2; }
    }
    if (it.type === 'h') group = it.text;
    pages.at(-1).push(it); used += cost;
  }
  return pages;
}

const fullItems = services.map((s) => ({ type: 'r', s }));
const kirkleesItems = services.filter((s) => sectionOf(s) !== SECTION.national).map((s) => ({ type: 'r', s }));
function areaItems(towns) {
  const items = [];
  for (const t of towns) {
    const list = services.filter((s) => s.areas.includes(t));
    if (!list.length) continue;
    items.push({ type: 'h', text: t, count: list.length });
    for (const s of list) items.push({ type: 'r', s });
  }
  const wide = services.filter((s) => sectionOf(s) === SECTION.all && !towns.some((t) => s.areas.includes(t)));
  items.push({ type: 'h', text: 'Across all of Kirklees', count: wide.length });
  for (const s of wide) items.push({ type: 'r', s });
  return items;
}

const fullPages = paginate(fullItems);
const kirkleesPages = paginate(kirkleesItems);
const northPages = paginate(areaItems(NORTH));
const southPages = paginate(areaItems(SOUTH));

// Page plan: cover, indexes, then for each section a divider page and its services.
const fullStart = 2;
const kirkleesStart = fullStart + fullPages.length;
const northStart = kirkleesStart + kirkleesPages.length;
const southStart = northStart + northPages.length;
let next = southStart + southPages.length;
const pageOf = new Map();
for (const sec of bySection) {
  sec.divider = next++;
  for (const s of sec.list) pageOf.set(s.id, next++);
}
const totalPages = next - 1;
const nationalCount = bySection.find((x) => x.key === 'national')?.list.length ?? 0;

// ---------- assets ----------
const b64 = (p) => fs.readFileSync(p).toString('base64');
const fontFaces = [
  ['DM Sans', 500, 'dm-sans-latin-500-normal'], ['DM Sans', 700, 'dm-sans-latin-700-normal'],
  ['Noto Sans', 400, 'noto-sans-latin-400-normal'], ['Noto Sans', 600, 'noto-sans-latin-600-normal'], ['Noto Sans', 700, 'noto-sans-latin-700-normal'],
].map(([fam, w, f]) => {
  const src = SITE_DIR ? `fonts/${f}.woff2` : `data:font/woff2;base64,${b64(path.join(ROOT, 'site/fonts', f + '.woff2'))}`;
  return `@font-face{font-family:"${fam}";font-weight:${w};font-style:normal;src:url(${src}) format("woff2");}`;
}).join('\n');
const hwlLogo = SITE_DIR ? 'img/hwl-logo.png' : `data:image/png;base64,${b64(path.join(ROOT, 'print/assets/hwl-logo.png'))}`;
const logoCache = new Map();
function orgLogo(file) {
  if (!file) return null;
  if (!logoCache.has(file)) logoCache.set(file, SITE_DIR ? `img/logos/${file}` : `data:image/webp;base64,${b64(path.join(ROOT, 'site/img/logos', file))}`);
  return logoCache.get(file);
}
const qrCache = new Map();
async function qr(url) {
  if (!qrCache.has(url)) {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#17303a', light: '#0000' } });
    qrCache.set(url, svg);
  }
  return qrCache.get(url);
}

// ---------- page parts ----------
const SELF = { yes: ['self', 'You can refer yourself'], partly: ['self', 'Self-referral with a link from a professional'], tbc: ['', 'Self-referral: to be confirmed'], no: ['', 'Needs a referral'] };

function footer(n, left) {
  return `<footer class="pfoot"><span class="pf-left">${left}</span><span class="pf-num">${n}</span></footer>`;
}
const brandFoot = `Healthy Working Life Kirklees &middot; Support Finder &middot; ${edition}`;

function indexRow(s) {
  const c = coverage(s);
  return `<li class="row"><a href="#${esc(s.id)}"><span class="nm">${s.hwlFunded ? '<span class="hwl" title="Healthy Working Life scheme">&#9679;</span>' : ''}${esc(s.name)}<span class="og"> &middot; ${esc(s.organisation)}</span></span><span class="ar ar-${c.key}">${c.label}</span><span class="dots"></span><span class="pg">${pageOf.get(s.id)}</span></a></li>`;
}
function indexPages(pages, startNo, { title, kicker, intro, cls }) {
  return pages.map((items, i) => {
    const head = i === 0
      ? `<header class="ix-head first"><p class="kicker">${kicker}</p><h1>${title}</h1><div class="ix-intro">${intro}</div></header>`
      : `<header class="ix-head"><p class="kicker">${kicker}</p><h1 class="cont">${title} <span>(continued)</span></h1></header>`;
    const body = items.map((it) => it.type === 'h'
      ? `<li class="grp"><span>${esc(it.text)}</span>${it.count != null ? `<span class="cnt">${it.count} service${it.count === 1 ? '' : 's'}</span>` : ''}</li>`
      : indexRow(it.s)).join('');
    return `<section class="page index ${cls}" id="p${startNo + i}"><div class="brandbar"><a class="bb-logo" href="#p1" aria-label="Healthy Working Life: back to the contents"><span class="hwl-logo" aria-hidden="true"></span></a><a class="bb-text" href="#p1">Support Finder</a></div>${head}<ul class="ix">${body}</ul>${footer(startNo + i, brandFoot)}</section>`;
  }).join('\n');
}

function list(arr) { return arr && arr.length ? `<ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''; }

async function servicePage(s, n) {
  const c = coverage(s);
  const logo = orgLogo(s.logo);
  const thumb = logo
    ? `<div class="thumb logo"><img src="${logo}" alt=""></div>`
    : `<div class="thumb thumb-${(s.id.length + s.name.length) % 5}"><span>${esc(s.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase())}</span></div>`;
  const self = SELF[s.selfReferral?.allowed] || null;
  const badges = [
    s.hwlFunded ? '<span class="badge hwlb">Healthy Working Life scheme</span>' : '',
    L.visible(s, TODAY).every((x) => x.state === 'soon') ? `<span class="badge notopen">Referrals open soon</span>` : s.open ? '<span class="badge live">Open to referrals</span>' : '<span class="badge notopen">Not open yet</span>',
    self ? `<span class="badge ${self[0]}">${self[1]}</span>` : '',
    s.level === 'regional' ? '<span class="badge">Regional service</span>' : '',
    s.level === 'national' ? '<span class="badge">National service</span>' : '',
    s.age ? `<span class="badge">Age: ${esc(s.age)}</span>` : '',
  ].join('');

  // The projects (and sessions) open or opening soon on the day the directory is built, with their own details.
  const facts = (o, dates) => [o.when, o.duration, o.cost && o.cost !== s.cost ? 'Cost: ' + o.cost : '', o.places, o.age && o.age !== s.age ? 'Age ' + o.age : '', (o.eligibility || []).length ? 'Also: ' + o.eligibility.join('; ') : '', ...L.dateWords(dates, TODAY)].filter(Boolean);
  const shown = L.visible(s, TODAY);
  const acts = shown.map((x) => {
    const p = x.project;
    const showName = p.name && p.name.trim().toLowerCase() !== s.name.trim().toLowerCase();
    const own = facts(p, x.sessions.length ? {} : x.dates);
    // The timetable: one line per session, by day, with its venue.
    const sessions = [...x.sessions].sort((a, b) => L.byDay(a.session, b.session)).map((c) => {
      const se = c.session;
      const v = se.venue && VENUES.get(se.venue);
      const head = [se.name, L.timeWords(se)].filter(Boolean).join(', ');
      const rest = [v ? v.name : '', se.note || se.when, ...facts({ ...se, when: null, age: se.age && se.age !== p.age ? se.age : null }, c.dates)].filter(Boolean).join('. ');
      return `<li>${head ? `<strong>${esc(head)}.</strong> ` : ''}${esc(rest)}</li>`;
    }).join('');
    return `<li>${showName ? `<strong>${esc(p.name)}.</strong> ` : ''}${esc(p.overview || '')}${own.length ? ` <span class="dur">(${esc(own.join('. '))})</span>` : ''}${p.area ? ` <span class="dur">Area: ${esc(p.area)}.</span>` : ''}${sessions ? `<ul class="cohorts">${sessions}</ul>` : ''}</li>`;
  }).join('');
  const vline = (id) => (VENUES.has(id) ? L.venueLine(VENUES.get(id)) : null);
  const where = [...new Set([...(s.venues || []).map(vline).filter(Boolean), ...(s.locations || []), ...shown.flatMap((x) => [...(x.project.where || []), ...x.sessions.flatMap((c) => [vline(c.session.venue), ...(c.session.where || [])].filter(Boolean))])])];

  const contact = [
    s.phone ? `<div class="ct"><dt>Phone</dt><dd>${esc(s.phone)}</dd></div>` : '',
    s.email ? `<div class="ct"><dt>Email</dt><dd>${esc(s.email)}</dd></div>` : '',
    s.webpage ? `<div class="ct"><dt>Website</dt><dd class="url">${esc(shortUrl(s.webpage))}</dd></div>` : '',
  ].join('') || '<div class="ct"><dd>No contact details yet.</dd></div>';

  const towns = s.areas.filter((a) => a !== 'Online' && a !== 'Kirklees-wide');
  const areaLine = [...towns, ...(s.areas.includes('Kirklees-wide') ? ['All of Kirklees'] : []), ...(s.areas.includes('Online') ? ['Online'] : [])].join(', ');

  const extras = [
    s.cost ? `<h3>Cost</h3><p>${esc(s.cost)}</p>` : '',
    s.languages ? `<h3>Languages and formats</h3><p>${esc(s.languages)}</p>` : '',
    s.workExperience && !/^no$|^not known$/i.test(s.workExperience) ? `<h3>Volunteering or work experience</h3><p>${esc(s.workExperience)}</p>` : '',
    s.coachNotes ? `<h3>Good to know</h3><p>${esc(s.coachNotes)}</p>` : '',
  ].join('');

  const qrBlock = s.webpage ? `<div class="qr">${await qr(s.webpage)}<span>Scan to open the website</span></div>` : '';
  const stale = ageDays(s.lastUpdated) > STALE_DAYS;

  return `<section class="page svc cov-${c.key}" id="${esc(s.id)}" data-keywords="${esc([...(s.categories || []), ...(s.areas || []).map((a) => a === 'Kirklees-wide' ? 'All Kirklees' : a)].join(' '))}">
  <div class="tab"><span>${c.label}</span></div>
  <div class="brandbar"><a class="bb-logo" href="#p1" aria-label="Healthy Working Life: back to the contents"><span class="hwl-logo" aria-hidden="true"></span></a><a class="bb-text" href="#p1">Support Finder</a><span class="bb-cov">${c.label}</span><button type="button" class="print-one" data-print-page aria-label="Print the page for ${esc(s.name)}">Print this page</button></div>
  <header class="svc-head">${thumb}<div class="ttl"><h2>${esc(s.name)}</h2><p class="org">${esc(s.organisation)}${(s.partners || []).length ? ` in partnership with ${esc(s.partners.join(', ').replace(/, ([^,]*)$/, ' and $1'))}` : ''}</p><div class="badges">${badges}</div></div></header>
  <div class="fit"><div class="svc-body">
    <div class="main">
      <p class="whofor">${esc(s.whoFor)}</p>${orgOverview(s.organisation) ? `<p class="orgabout"><strong>About ${esc(s.organisation)}:</strong> ${esc(orgOverview(s.organisation))}</p>` : ''}
      <h3>What they offer</h3><ul class="acts">${acts}</ul>
      ${(s.eligibility || []).length ? `<h3>Who can join</h3>${list(s.eligibility)}` : ''}
      ${(s.exclusions || []).length ? `<h3>Who they can't help</h3>${list(s.exclusions)}` : ''}
      <h3>Where</h3>${list(where)}${areaLine ? `<p class="areas"><span>Areas:</span> ${esc(areaLine)}</p>` : ''}
    </div>
    <aside class="side">
      <h3>Contact</h3><dl class="contact">${contact}</dl>
      <h3>How to get in</h3>${list(s.referralRoutes)}${s.selfReferral?.note ? `<p class="selfnote">${esc(s.selfReferral.note)}</p>` : ''}
      ${extras}
      ${qrBlock}
    </aside>
  </div></div>
  <div class="checked">Information last checked: ${fmtDate(s.lastUpdated)}.${stale ? ' <strong>Please check these details are still right before referring.</strong>' : ''}</div>
  ${footer(n, brandFoot)}
</section>`;
}

function dividerPage(sec) {
  const first = pageOf.get(sec.list[0].id), last = pageOf.get(sec.list.at(-1).id);
  return `<section class="page divider cov-${sec.key}" id="p${sec.divider}">
  <div class="brandbar"><a class="bb-logo" href="#p1" aria-label="Healthy Working Life: back to the contents"><span class="hwl-logo" aria-hidden="true"></span></a><a class="bb-text" href="#p1">Support Finder</a></div>
  <div class="dv-main"><p class="kicker">Section ${bySection.indexOf(sec) + 1} of ${bySection.length}</p><h1>${sec.title}</h1>
  <p class="dv-intro">${sec.intro}</p><p class="dv-count">${sec.list.length} services, A to Z, on pages ${first} to ${last}.</p></div>
  ${footer(sec.divider, brandFoot)}
</section>`;
}

async function cover() {
  const hwlCount = services.filter((s) => s.hwlFunded).length;
  const row = (label, page) => `<li><a href="#p${page}"><span>${label}</span><span class="dots"></span><span>${page}</span></a></li>`;
  const online = SHOW_SITE_LINK
    ? `${await qr(SITE_URL)}<div><strong>The latest version is online</strong><span>${esc(shortUrl(SITE_URL))}</span></div>`
    : ''; // space kept for the web address and QR code once the site is public
  return `<section class="page cover" id="p1">
  <img class="cover-logo" src="${hwlLogo}" alt="Healthy Working Life">
  <div class="cover-main">
    <p class="kicker">Kirklees &middot; Printed directory &middot; ${edition}</p>
    <h1>Support Finder</h1>
    <p class="lede">Support for health and work in Kirklees: ${services.length} services, one per page.</p>
    <div class="contents-wrap">
    <ol class="contents"><li class="ch">Indexes</li>
      ${row('All services, A to Z', fullStart)}
      ${row('Services in Kirklees, A to Z (not national)', kirkleesStart)}
      ${row('North Kirklees, by town', northStart)}
      ${row('South Kirklees, by town', southStart)}
    </ol>
    <ol class="contents"><li class="ch">Services</li>
      ${bySection.map((sec) => row(`${sec.title} (${sec.list.length})`, sec.divider)).join('\n      ')}
    </ol>
    </div>
    <div class="howto">
      <h2>How to use this directory</h2>
      <ul>
        <li>Find a service in one of the indexes and turn to its page number.</li>
        <li><span class="hwl">&#9679;</span> marks the ${hwlCount} Healthy Working Life schemes.</li>
        <li>Each page says whether you can refer yourself, and when the details were last checked.</li>
        <li>Services change often. Before you refer someone, check the details with the service.</li>
      </ul>
    </div>
  </div>
  <div class="cover-online">${online}</div>
</section>`;
}

async function build() {
  const styles = fs.readFileSync(path.join(ROOT, 'print', 'styles', 'base.css'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'print', 'styles', 'directory.css'), 'utf8');
  const parts = [await cover()];
  const tagNote = '<p class="legend"><span class="hwl">&#9679;</span> Healthy Working Life scheme</p>';
  parts.push(indexPages(fullPages, fullStart, {
    title: 'All services, A to Z', kicker: 'Index', cls: 'ix-full',
    intro: `<p>Every service in this directory. The tag after each name shows which section it's in: All Kirklees, North Kirklees, South Kirklees or National. National services are usually by phone or online, and anyone in Kirklees can use them.</p>${tagNote}`,
  }));
  parts.push(indexPages(kirkleesPages, kirkleesStart, {
    title: 'Services in Kirklees, A to Z', kicker: 'Index', cls: 'ix-kirklees',
    intro: `<p>Every service delivered in Kirklees: the All Kirklees, North Kirklees and South Kirklees sections. It leaves out the ${nationalCount} national services, which are in the full index.</p>${tagNote}`,
  }));
  parts.push(indexPages(northPages, northStart, {
    title: 'North Kirklees', kicker: 'Area index', cls: 'ix-north',
    intro: `<p>Services with a base or sessions in Batley, Dewsbury, Mirfield and Spen Valley, then services that run across all of Kirklees. A service that runs in more than one town is listed under each.</p><p>The ${nationalCount} national services, mostly by phone or online, are open to North Kirklees too. They're in the full index.</p>`,
  }));
  parts.push(indexPages(southPages, southStart, {
    title: 'South Kirklees', kicker: 'Area index', cls: 'ix-south',
    intro: `<p>Services with a base or sessions in Huddersfield, Colne Valley, Holme Valley and Kirkburton, then services that run across all of Kirklees. A service that runs in more than one town is listed under each.</p><p>The ${nationalCount} national services, mostly by phone or online, are open to South Kirklees too. They're in the full index.</p>`,
  }));
  for (const sec of bySection) {
    parts.push(dividerPage(sec));
    for (const s of sec.list) parts.push(await servicePage(s, pageOf.get(s.id)));
  }

  const screenBar = `<nav class="screen-bar" aria-label="Directory">
  ${SITE_DIR ? '<a class="sb-back" href="./">&larr; Back to the Support Finder</a>' : ''}
  <span class="sb-title">Printable directory &middot; ${services.length} services &middot; ${edition}</span>
  <div class="sb-search" role="search">
    <label for="dir-search" class="visually-hidden">Search the directory</label>
    <input type="search" id="dir-search" placeholder="Search services, e.g. debt, Dewsbury" autocomplete="off" spellcheck="false" aria-controls="dir-results" aria-describedby="dir-count" aria-expanded="false">
    <p id="dir-count" class="visually-hidden" role="status" aria-live="polite"></p>
    <ul id="dir-results" class="sb-results" hidden></ul>
  </div>
  <button type="button" class="sb-print" data-print-all>Print the whole directory</button>
  ${SITE_DIR ? '<a class="sb-pdf" href="support-finder-directory.pdf" download hidden data-pdf-link>Download PDF</a>' : ''}
</nav>`;
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Healthy Working Life Support Finder: printable directory</title>`;
  const body = `<body class="design-c">
${screenBar}
${parts.join('\n')}`;
  const css = `${fontFaces}\n.hwl-logo{background:url(${hwlLogo}) center/contain no-repeat;}\n${styles}`;
  const summary = `${totalPages} pages: ${services.length} services (${bySection.map((x) => `${x.label} ${x.list.length}`).join(', ')}); indexes ${fullPages.length} + ${kirkleesPages.length} + ${northPages.length} + ${southPages.length}`;

  if (SITE_DIR) {
    // Same security policy as the main page, so no inline script or style.
    const csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'`;
    const html = `<!doctype html>
<html lang="en-GB"><head>${head}
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="robots" content="noindex, nofollow">
<link rel="stylesheet" href="directory.css">
<script src="directory.js" defer></script></head>
${body}
</body></html>`;
    fs.mkdirSync(path.join(SITE_DIR, 'img'), { recursive: true });
    fs.writeFileSync(path.join(SITE_DIR, 'directory.html'), html);
    fs.writeFileSync(path.join(SITE_DIR, 'directory.css'), css);
    fs.writeFileSync(path.join(SITE_DIR, 'directory.js'), PAGE_JS);
    fs.copyFileSync(path.join(ROOT, 'print/assets/hwl-logo.png'), path.join(SITE_DIR, 'img/hwl-logo.png'));
    console.log(`${summary} -> ${path.relative(ROOT, SITE_DIR) || '.'}/directory.html`);
    return;
  }

  const html = `<!doctype html>
<html lang="en-GB"><head>${head}
<style>${css}</style></head>
${body}
<script>${PAGE_JS}</script>
</body></html>`;
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'support-finder-directory.html');
  fs.writeFileSync(file, html);
  console.log(`${summary} -> ${path.relative(ROOT, file)}`);
}

// The page's own script: fits long services onto one page, the print buttons, and on
// screen, scales the A4 pages down to fit a narrow window.
const PAGE_JS = `// Shrink the text on any service page whose content doesn't fit on one A4 page.
(function () {
  document.querySelectorAll('.page.svc .fit').forEach(function (box) {
    var size = 100;
    var tooBig = function () { return box.scrollHeight > box.clientHeight + 1; };
    while (tooBig() && size > 88) { size -= 2; box.style.fontSize = size + '%'; }
    // Long entries: tighten the spacing and widen the main column, then shrink again if needed.
    if (tooBig()) { box.closest('.page').classList.add('compact'); size = 100; box.style.fontSize = ''; }
    while (tooBig() && size > 66) { size -= 2; box.style.fontSize = size + '%'; }
    box.closest('.page').setAttribute('data-size', size);
    if (box.scrollHeight > box.clientHeight) box.closest('.page').setAttribute('data-short', Math.round((box.scrollHeight - box.clientHeight) / 3.78) + 'mm');
    if (box.scrollHeight > box.clientHeight + 1) box.closest('.page').setAttribute('data-overflow', 'yes');
  });
  document.documentElement.setAttribute('data-fitted', 'yes');

  // On screen, scale the A4 pages down to fit a narrow window (phones). Printing ignores this.
  var A4_PX = 210 * 96 / 25.4;
  function fitScreen() {
    var scale = Math.min(1, (document.documentElement.clientWidth - 16) / A4_PX);
    document.documentElement.style.setProperty('--screen-scale', String(scale));
  }
  fitScreen();
  window.addEventListener('resize', fitScreen);

  document.addEventListener('click', function (e) {
    if (e.target.closest('[data-print-all]')) window.print();
  });

  // Search (on screen only). Looks through each service's name, organisation, page text,
  // categories and areas. Name matches come first. Choosing a result jumps to its page.
  var input = document.getElementById('dir-search');
  var list = document.getElementById('dir-results');
  var count = document.getElementById('dir-count');
  if (input && list) {
    var norm = function (t) { return (t || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); };
    var entries = [].map.call(document.querySelectorAll('.page.svc'), function (pg) {
      return {
        id: pg.id,
        name: pg.querySelector('h2').textContent,
        org: pg.querySelector('.org').textContent,
        section: (pg.querySelector('.bb-cov') || {}).textContent || '',
        page: (pg.querySelector('.pf-num') || {}).textContent || '',
        n: norm(pg.querySelector('h2').textContent),
        o: norm(pg.querySelector('.org').textContent),
        k: norm(pg.getAttribute('data-keywords')),
        all: norm(pg.querySelector('.fit').textContent)
      };
    });
    var MAX = 30;
    var close = function () { list.hidden = true; input.setAttribute('aria-expanded', 'false'); };
    var run = function () {
      var words = norm(input.value).split(' ').filter(Boolean);
      list.textContent = '';
      if (!words.length) { close(); count.textContent = ''; return; }
      var hits = [];
      entries.forEach(function (x) {
        var score = 0;
        for (var i = 0; i < words.length; i++) {
          var w = words[i];
          // Words match from their start ("esol" finds ESOL, not "Resolution").
          var s = x.n.indexOf(w) === 0 ? 8 : (' ' + x.n).indexOf(' ' + w) > -1 ? 6
            : (' ' + x.o).indexOf(' ' + w) > -1 ? 3 : (' ' + x.k).indexOf(' ' + w) > -1 ? 3 : (' ' + x.all).indexOf(' ' + w) > -1 ? 1 : 0;
          if (!s) return; // every word has to match somewhere
          score += s;
        }
        hits.push({ x: x, score: score });
      });
      hits.sort(function (a, b) { return b.score - a.score || a.x.name.localeCompare(b.x.name); });
      count.textContent = hits.length ? hits.length + (hits.length === 1 ? ' service found' : ' services found') : 'No services found';
      if (!hits.length) {
        var none = document.createElement('li');
        none.className = 'sb-none';
        none.textContent = 'No services match. Try a shorter word, a town, or a topic such as debt or carers.';
        list.appendChild(none);
      }
      hits.slice(0, MAX).forEach(function (h) {
        var li = document.createElement('li');
        var a = document.createElement('a');
        a.href = '#' + h.x.id;
        var nm = document.createElement('span'); nm.className = 'r-name'; nm.textContent = h.x.name;
        var meta = document.createElement('span'); meta.className = 'r-meta'; meta.textContent = h.x.org + ' \\u00b7 ' + h.x.section;
        var pgn = document.createElement('span'); pgn.className = 'r-page'; pgn.textContent = 'p. ' + h.x.page;
        a.appendChild(nm); a.appendChild(meta); a.appendChild(pgn);
        li.appendChild(a); list.appendChild(li);
      });
      if (hits.length > MAX) {
        var more = document.createElement('li');
        more.className = 'sb-none';
        more.textContent = 'Showing the best ' + MAX + ' of ' + hits.length + '. Add another word to narrow it down.';
        list.appendChild(more);
      }
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    };
    var links = function () { return [].slice.call(list.querySelectorAll('a')); };
    input.addEventListener('input', run);
    input.addEventListener('focus', function () { if (input.value) run(); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { var l = links(); if (l.length) { e.preventDefault(); l[0].focus(); } }
      else if (e.key === 'Enter') { var f = links()[0]; if (f) { e.preventDefault(); f.click(); } }
      else if (e.key === 'Escape') { close(); }
    });
    list.addEventListener('keydown', function (e) {
      var l = links(), i = l.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' && i < l.length - 1) { e.preventDefault(); l[i + 1].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); (i > 0 ? l[i - 1] : input).focus(); }
      else if (e.key === 'Escape') { close(); input.focus(); }
    });
    list.addEventListener('click', function (e) { if (e.target.closest('a')) close(); });
    document.addEventListener('click', function (e) { if (!e.target.closest('.sb-search')) close(); });
  }

  // "Print this page" on each service: print just that page, then put the directory back.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-print-page]');
    if (!btn) return;
    var page = btn.closest('.page');
    document.body.classList.add('printing-one');
    page.classList.add('print-target');
    var done = function () {
      document.body.classList.remove('printing-one');
      page.classList.remove('print-target');
      window.removeEventListener('afterprint', done);
    };
    window.addEventListener('afterprint', done);
    window.print();
  });
})();
`;

await build();
