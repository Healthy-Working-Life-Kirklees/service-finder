// Browser test for the main page and the Admin pages. Run by test/run-ui.sh (headless Chromium, mocked Worker, no real API use).
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const CSS_ID = (t) => t.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
const DATA = require(path.join(__dirname, '..', 'data', 'services.json')).services; // the live list
const ALL_JSON = require(path.join(__dirname, '..', 'data', 'services-all.json'));
// The decision and edit tests need services still waiting for review, as they were on 30 Nov 2026. The team decides
// real ones over time, so these three are served to the Admin pages from test/fixtures as they were then.
const FIXTURE = require(path.join(__dirname, 'fixtures', 'review-services.json'));
ALL_JSON.services = ALL_JSON.services.map((x) => (FIXTURE[x.id] ? { ...FIXTURE[x.id], organisationOverview: x.organisationOverview } : x));
// TCD as it was before it was renamed "TCD Mental Health Charity" (4 Dec 2026), for the suggestion tests that rename it.
{
  const tcd = (ALL_JSON.organisations || []).find((o) => o.id === 'tcd');
  if (tcd) { tcd.name = 'TCD'; delete tcd.aliases; delete tcd.overview; }
  for (const x of ALL_JSON.services) if (x.organisation === 'TCD Mental Health Charity') { x.organisation = 'TCD'; delete x.organisationOverview; }
}
const ALL = ALL_JSON.services; // every service

const ON = 'http://127.0.0.1:18480';   // the site as the Pages workflow builds it
const PASS = 'test-pass';

let ok = 0, bad = 0;
const check = (name, cond, extra = '') => {
  (cond ? ok++ : bad++);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '   ' + extra));
};

// ---- in-memory stand-in for the Worker ----
let seq = 0;
let log = [];
let lastChat = null;
let lastChatHeaders = {};
let feedbackFlag = true; // what /health says about feedback
let fbSent = []; // feedback the page sent
let usageSent = []; // anonymous usage events the page sent
const decisions = {}; // listing decisions recorded on the All services page
let applyStatus = null; // what GET /log/apply/status returns (null: "Apply changes now" is off)
let providerLinks = []; // provider review links (GET /log/provider-links)
const pilotOrgs = {}; // organisations in the pilot (GET/PUT /log/pilot)
const notedStore = {}; // To do items noted by the team (GET/POST /log/noted)
const edits = {}; // edits to details recorded on the All services page
const extractSent = []; // what the page sent to /extract (the JSON line)
const suggestReadSent = []; // what the page sent to /suggest/read
const suggestFillSent = []; // what the service form sent to /suggest/fill
const added = {}; // new services added on the All services page
const providerSent = [];
const orgs = {}; // organisation changes made on the All services page
const venueEdits = {}; // venue changes made on the All services page
const mk = (f, status) => {
  const t = new Date().toISOString();
  const it = { id: ++seq, type: f.type || 'Issue', title: f.title, details: f.details || '', area: f.area || 'Other', priority: f.priority || 'Medium', owner: f.owner || '', status: status || 'Open', created: t, updated: t, updates: [] };
  log.push(it);
  return it;
};

// Stored feedback for the User feedback review page.
const FB_PASS = PASS; // one team passcode for every Admin page (the old shared passcode, during the switchover)
// Personal accounts (worker/src/teamauth.js): a team manager's sign-in token is accepted wherever the passcode is.
const MGR_PASS = 'blue kettle orchard lamp';
const MGR_TOKEN = 'hwlt_' + 'M'.repeat(43);
const NEW_TOKEN = 'hwlt_' + 'N'.repeat(43);
const JOIN_CODE = 'J'.repeat(43);
let ended = false; // when true, the manager's token is no longer accepted (a reset or switch-off elsewhere)
const okCred = (v) => v === PASS || ((v === MGR_TOKEN || v === NEW_TOKEN) && !ended);
const teamMembers = [{ short: 'TM', name: 'Test Manager', level: 'manager', status: 'active', added: '2026-12-14', addedBy: 'Phil', lastSignIn: '2026-12-14', link: null, hasPasscode: true }];
const teamHistory = [{ t: '2026-12-14T10:00:00Z', by: 'Phil', action: 'Added and invited', who: 'TM', name: 'Test Manager', detail: 'Team manager' }];
const teamSent = [];
const fbToday = new Date().toISOString().slice(0, 10);
const fbBase = { date: fbToday, schemeIds: [], recordLastUpdated: null, helpful: null, reasons: [], text: '', missedService: null, gapCategories: [], gapArea: null, lang: 'en', mode: 'public', redacted: false, status: 'New', note: '' };
const fbStore = [
  { ...fbBase, id: 1, kind: 'reply', helpful: true, schemeIds: ['my-way-forward'] },
  { ...fbBase, id: 2, kind: 'reply', helpful: true, schemeIds: ['my-way-forward'] },
  { ...fbBase, id: 3, kind: 'reply', helpful: true, schemeIds: ['my-way-forward'], mode: 'staff' },
  { ...fbBase, id: 4, kind: 'reply', helpful: false, schemeIds: ['my-way-forward'], reasons: ['none-fit'], text: 'Nothing near me' },
  { ...fbBase, id: 5, kind: 'card', schemeIds: ['my-way-forward'], recordLastUpdated: '2026-08-03', reasons: ['contact-wrong'] },
  { ...fbBase, id: 7, kind: 'reply', helpful: false, schemeIds: ['my-way-forward'], reasons: ['none-fit'], text: 'Team test entry', team: true },
  { ...fbBase, id: 6, kind: 'gap', reasons: ['missing-service'], missedService: { name: 'A test service', website: '', area: '', role: 'provider', organisation: 'Test Trust', phone: '01924 000000', selfReferral: 'no', audience: ['employer'], groups: ['women'], projects: [{ name: 'Peer group', sessions: [{ where: 'Jo Cox House', day: 'tue', start: '13:00', end: '15:00' }] }] } },
];

// "Who is this for?" has no default any more. The tests search as someone looking for themselves unless a
// choice is already made.
async function chooseMode(page, mode = 'public') {
  await page.evaluate((m) => { if (!document.querySelector('input[name=mode]:checked')) document.querySelector('input[name=mode][value=' + m + ']').checked = true; }, mode);
}

// Before the first cards in a conversation the page asks "Have we understood you?". This says yes, so the
// cards show. It does nothing when the cards are already showing.
async function showCards(page) {
  await page.waitForSelector('.check-summary .check-actions .btn.primary, .card');
  const yes = page.locator('.check-summary .check-actions .btn.primary');
  if (await yes.count()) await yes.click();
  await page.waitForSelector('.card');
}

async function worker(route) {
  const req = route.request();
  const url = new URL(req.url());
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-team-passcode, x-feedback-passcode, x-team-test', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS' };
  const json = (obj, status = 200) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(obj) });
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });

  // Admin sign-in and the Team members page (worker/src/teamauth.js).
  if (url.pathname.startsWith('/team/')) {
    const body = req.postData() ? JSON.parse(req.postData()) : {};
    const cred = req.headers()['x-team-passcode'];
    teamSent.push({ method: req.method(), path: url.pathname, body, cred });
    if (url.pathname === '/team/signin') {
      if (body.passcode === PASS) return json({ shared: true, who: { kind: 'shared', short: body.name, name: body.name, level: 'shared' }, canManage: false });
      if (body.name.toLowerCase() === 'tm' && body.passcode === MGR_PASS) {
        ended = false;
        return json({ token: MGR_TOKEN, who: { kind: 'member', short: 'TM', name: 'Test Manager', level: 'manager' }, canManage: true });
      }
      return json({ error: "That name and passcode don't match.", status: 401 }, 401);
    }
    if (url.pathname === '/team/join/check') return body.code === JOIN_CODE ? json({ name: 'New Person', short: 'NP', kind: 'invite' }) : json({ error: "This link isn't working." }, 404);
    if (url.pathname === '/team/join') {
      if (body.code !== JOIN_CODE) return json({ error: "This link isn't working." }, 404);
      if (String(body.passcode).length < 12) return json({ error: 'Your passcode must be at least 12 characters.' }, 400);
      return json({ token: NEW_TOKEN, who: { kind: 'member', short: 'NP', name: 'New Person', level: 'member' }, canManage: false });
    }
    if (!okCred(cred)) return json({ error: 'Your sign-in has ended. Please sign in again.' }, 401);
    if (url.pathname === '/team/signout') return json({ ok: true });
    if (url.pathname === '/team/members' && cred !== MGR_TOKEN) return json({ error: 'Only team managers can do this.' }, 403);
    if (url.pathname === '/team/members' && req.method() === 'GET') return json({ members: teamMembers, history: teamHistory, me: 'TM' });
    if (url.pathname === '/team/members' && req.method() === 'POST') {
      const m = { short: body.short, name: body.name, level: body.level, status: 'invited', added: '2026-12-14', addedBy: 'TM', lastSignIn: null, link: { kind: 'invite', expires: '2026-12-21T10:00:00Z' }, hasPasscode: false };
      teamMembers.push(m);
      teamHistory.unshift({ t: new Date().toISOString(), by: 'TM', action: 'Added and invited', who: m.short, name: m.name, detail: '' });
      return json({ member: m, code: JOIN_CODE }, 201);
    }
    const tm = url.pathname.match(/^\/team\/members\/([A-Za-z0-9-]+)(\/link)?$/);
    const who = tm && teamMembers.find((x) => x.short === tm[1]);
    if (who && req.method() === 'PATCH') {
      if (body.on === false) { who.status = 'off'; who.link = null; }
      if (body.level) who.level = body.level;
      teamHistory.unshift({ t: new Date().toISOString(), by: 'TM', action: body.on === false ? 'Switched off' : 'Made a team manager', who: who.short, name: who.name, detail: '' });
      return json({ member: who });
    }
    if (who && tm[2] && req.method() === 'POST') { who.link = { kind: who.hasPasscode ? 'reset' : 'invite', expires: '2026-12-21T10:00:00Z' }; return json({ member: who, code: JOIN_CODE }); }
    if (who && tm[2] && req.method() === 'DELETE') { who.link = null; return json({ member: who }); }
    return json({ error: 'Not found.' }, 404);
  }

  // "Update from text or a document": the first line is JSON; a file, if any, follows a newline.
  // "Fill this in for me" on the service form (someone from the service).
  if (url.pathname === '/suggest/fill' && req.method() === 'POST') {
    const meta = JSON.parse((req.postData() || '').split('\n')[0]);
    suggestFillSent.push(meta);
    return json({ isService: 'yes', changes: { name: 'Example Job Club', whoFor: 'Adults looking for work in Batley.', webpage: 'https://example.org/job-club' }, filled: ['Name of the service', 'Who your service is for', 'Website'],
      notUsed: [{ what: 'Social media: Example on Facebook', why: 'There is no web address for it.' }], truncated: false });
  }
  // "Fill this in for me" in Suggest a service.
  if (url.pathname === '/suggest/read' && req.method() === 'POST') {
    const meta = JSON.parse((req.postData() || '').split('\n')[0]);
    suggestReadSent.push(meta);
    if (meta.url === 'https://blocked.example.org/') return json({ error: 'That web page couldn\'t be opened.', code: 'page' }, 422);
    return json({ isService: 'yes', fields: { name: 'Example Job Club', organisation: 'Example Trust', website: 'https://example.org/job-club', phone: '01484 222333', area: 'Dewsbury', summary: 'Weekly job club for adults looking for work.' } });
  }
  if (url.pathname === '/extract' && req.method() === 'POST') {
    if (req.headers()['x-team-passcode'] !== FB_PASS && !okCred(req.headers()['x-team-passcode'])) return json({ error: 'Wrong passcode.' }, 401);
    const raw = req.postData() || '';
    const meta = JSON.parse(raw.split('\n')[0]);
    extractSent.push(meta);
    return json({ sameService: 'unsure', sameServiceNote: 'It names a different town.', source: meta.source || 'Leaflet', truncated: false,
      suggestions: [
        { field: 'phone', label: 'Phone', before: meta.service.phone || null, value: '01484 111222', evidence: 'New phone number: 01484 111222' },
        { field: 'cost', label: 'Cost', before: meta.service.cost || null, value: 'Free', evidence: 'It is free' },
      ],
      notUsed: [{ what: 'Social media: Example on Facebook', why: 'There is no web address for it.' }] });
  }
  if (url.pathname === '/health') return json({ ok: true, aiConfigured: true, teamLog: true, feedback: feedbackFlag, usage: true });
  if (url.pathname === '/usage/days' && req.method() === 'GET') {
    if (req.headers()['x-team-passcode'] !== FB_PASS && !okCred(req.headers()['x-team-passcode'])) return json({ error: 'Wrong passcode.' }, 401);
    const team = url.searchParams.get('source') === 'team';
    return json({ days: [{ date: fbToday, counts: team ? { 'search|en|staff': 2 } : { 'search|en|public': 4, 'conversation|en|public': 2 }, total: 1, tokens: { 'claude-sonnet-5-5': { calls: team ? 2 : 4, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } } }] });
  }
  if (url.pathname === '/usage' && req.method() === 'POST') { usageSent.push(JSON.parse(req.postData())); return route.fulfill({ status: 204, headers: cors }); }
  // Reading feedback (the User feedback review page), with the team passcode.
  if (url.pathname.startsWith('/feedback/')) {
    if (req.headers()['x-team-passcode'] !== FB_PASS && !okCred(req.headers()['x-team-passcode'])) return json({ error: 'Wrong passcode.' }, 401);
    if (url.pathname === '/feedback/items' && req.method() === 'GET') return json({ items: fbStore, statuses: ['New', 'Reviewed', 'Actioned', 'Not actioned'] });
    if (url.pathname === '/feedback/export.csv') return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'text/csv' }, body: '"id","date"\r\n"1","2026-10-01"\r\n' });
    const m = url.pathname.match(/^\/feedback\/items\/(\d+)$/);
    if (m && req.method() === 'PATCH') {
      const item = fbStore.find((x) => x.id === Number(m[1]));
      if (!item) return json({ error: 'Not found.' }, 404);
      Object.assign(item, JSON.parse(req.postData()));
      return json({ item });
    }
    return json({ error: 'Not found.' }, 404);
  }
  if (url.pathname === '/feedback' && req.method() === 'POST') {
    fbSent.push(JSON.parse(req.postData()));
    return json({ ok: true, redacted: false }, 201);
  }

  if (url.pathname === '/chat') {
    const body = JSON.parse(req.postData());
    const last = body.messages[body.messages.length - 1].content;
    lastChat = body;
    lastChatHeaders = req.headers();
    if (/crisis/i.test(last)) return json({ status: 'results', message: 'I am sorry you feel like this.', recommendations: [], safety_concern: true, urgent_types: ['mental_health_crisis'], pii_detected: false, understood_needs: [], follow_up_questions: [] });
    if (/abuse/i.test(last)) return json({ status: 'results', message: 'I am so sorry. You deserve to be safe.', recommendations: [], safety_concern: true, urgent_types: ['domestic_abuse'], pii_detected: false, understood_needs: [], follow_up_questions: [] });
    if (/unsure/i.test(last)) return json({ status: 'needs_more_info', message: 'Thanks, I can help. One quick question.', recommendations: [], safety_concern: false, urgent_types: [], pii_detected: false, understood_needs: ['needs support'], follow_up_questions: ['Which town are you nearest to?'], question_options: [{ question: 'Which town are you nearest to?', options: ['Batley', 'Dewsbury', 'Huddersfield'] }] });
    if (/Jane Smith/.test(last)) return json({ status: 'results', message: 'Here is a match.', recommendations: [], safety_concern: false, urgent_types: [], pii_detected: true, understood_needs: [], follow_up_questions: [] });
    if (/partnership/i.test(last)) return json({ status: 'results', message: 'Here are some options.', recommendations: [{ id: 'proper-progress', why: 'One.', fit: 'strong' }, { id: 'audio-boost', why: 'Two.', fit: 'possible' }, { id: 'acas-helpline', why: 'Three.', fit: 'possible' }, { id: 'sound-steps-2', why: 'Four.', fit: 'possible' }], safety_concern: false, urgent_types: [], pii_detected: false, understood_needs: [], follow_up_questions: [] });
    if (/several/i.test(last)) return json({ status: 'results', message: 'Here are some options.', recommendations: [{ id: 'my-way-forward', why: 'One.', fit: 'strong' }, { id: 'acas-helpline', why: 'Two.', fit: 'possible' }, { id: 'nope-not-real', why: 'Dropped.', fit: 'possible' }], safety_concern: false, urgent_types: [], pii_detected: false, understood_needs: [], follow_up_questions: [] });
    return json({ status: 'results', message: 'Here is a match.', recommendations: [{ id: 'my-way-forward', why: 'Fits your age and situation.', fit: 'possible', check_first: 'Check they are not claiming Universal Credit with a job-search requirement.' }], safety_concern: false, urgent_types: [], pii_detected: false, understood_needs: ['aged 20', 'anxious'], follow_up_questions: [] });
  }

  if (url.pathname.startsWith('/provider/') && req.method() === 'POST') {
    providerSent.push(JSON.parse(req.postData() || '{}'));
    return json({ ok: true, t: new Date().toISOString() });
  }
  if (url.pathname.startsWith('/provider/') && req.method() === 'GET') {
    const all = require(path.join(__dirname, '..', 'data', 'services-all.json'));
    const svc = all.services.find((x) => x.id === (url.pathname.includes('bbbb') ? 'acas-helpline' : 'my-way-forward'));
    return json({ service: svc, contact: 'Sam', expires: '2027-01-31T00:00:00Z', lastReply: null, choices: all.choices, organisations: all.organisations, venues: all.venues, otherServices: [] });
  }
  if (url.pathname.startsWith('/log/')) {
    if (!okCred(req.headers()['x-team-passcode'])) return json({ error: 'Wrong passcode.' }, 401);
    if (url.pathname === '/log/check') return json({ ok: true });
    if (url.pathname === '/log/items' && req.method() === 'GET') return json({ items: log });
    if (url.pathname === '/log/items' && req.method() === 'POST') return json({ item: mk(JSON.parse(req.postData())) }, 201);
    if (url.pathname === '/log/import') {
      if (log.length) return json({ imported: 0, reason: 'The log already has entries.' });
      const { items } = JSON.parse(req.postData());
      items.forEach((x) => mk(x, x.status));
      return json({ imported: items.length });
    }
    if (url.pathname === '/log/apply/status') return applyStatus ? json(applyStatus) : json({ error: 'Off.', off: true }, 404);
    if (url.pathname === '/log/provider-links' && req.method() === 'GET') return json({ links: providerLinks });
    const hm = url.pathname.match(/^\/log\/provider-links\/([A-Za-z0-9_-]{32})\/handled$/);
    if (hm && req.method() === 'POST') {
      const b = JSON.parse(req.postData());
      const l = providerLinks.find((x) => x.token === hm[1]);
      const r = l && l.replies.find((x) => x.t === b.t);
      if (!r) return json({ error: 'Not found.' }, 404);
      r.handled = { by: b.by, t: new Date().toISOString(), note: b.note };
      return json({ link: l });
    }
    if (url.pathname === '/log/decisions') return json({ decisions });
    if (url.pathname === '/log/edits') return json({ edits });
    if (url.pathname === '/log/new') return json({ added });
    if (url.pathname === '/log/orgs') return json({ orgs });
    if (url.pathname === '/log/pilot') return json({ pilot: pilotOrgs });
    if (url.pathname === '/log/noted' && req.method() === 'GET') return json({ noted: notedStore });
    if (url.pathname === '/log/noted' && req.method() === 'POST') {
      const b = JSON.parse(req.postData());
      notedStore[b.key] = notedStore[b.key] || { by: b.by, t: new Date().toISOString() };
      return json({ key: b.key, item: notedStore[b.key] });
    }
    const pm = url.pathname.match(/^\/log\/pilot\/([a-z0-9-]+)$/);
    if (pm && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      if (b.on) pilotOrgs[pm[1]] = pilotOrgs[pm[1]] || { by: b.by, t: new Date().toISOString() }; else delete pilotOrgs[pm[1]];
      return json({ id: pm[1], item: pilotOrgs[pm[1]] || null });
    }
    if (url.pathname === '/log/venues') return json({ venues: venueEdits });
    const vm = url.pathname.match(/^\/log\/venues\/([a-z0-9-]+)$/);
    if (vm && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      venueEdits[vm[1]] = { ...b, t: new Date().toISOString(), history: [] };
      return json({ id: vm[1], item: venueEdits[vm[1]] });
    }
    if (vm && req.method() === 'DELETE') {
      delete venueEdits[vm[1]];
      return json({ id: vm[1], deleted: true });
    }
    const om = url.pathname.match(/^\/log\/orgs\/([a-z0-9-]+)$/);
    if (om && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      orgs[om[1]] = { ...b, t: new Date().toISOString(), history: [] };
      return json({ id: om[1], item: orgs[om[1]] });
    }
    if (om && req.method() === 'DELETE') {
      delete orgs[om[1]];
      return json({ id: om[1], deleted: true });
    }
    const nm = url.pathname.match(/^\/log\/new\/([a-z0-9-]+)$/);
    if (nm && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      const t = new Date().toISOString();
      added[nm[1]] = { service: b.service, note: b.note, by: b.by, checkedUrl: b.checkedUrl || null, created: (added[nm[1]] || {}).created || t, createdBy: (added[nm[1]] || {}).createdBy || b.by, t, history: [] };
      return json({ id: nm[1], item: added[nm[1]] });
    }
    if (nm && req.method() === 'DELETE') {
      delete added[nm[1]];
      return json({ id: nm[1], deleted: true });
    }
    const em = url.pathname.match(/^\/log\/edits\/([a-z0-9-]+)$/);
    if (em && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      edits[em[1]] = { ...b, t: new Date().toISOString(), history: [] };
      return json({ id: em[1], item: edits[em[1]] });
    }
    if (em && req.method() === 'DELETE') {
      delete edits[em[1]];
      return json({ id: em[1], deleted: true });
    }
    const dm = url.pathname.match(/^\/log\/decisions\/([a-z0-9-]+)$/);
    if (dm && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      const prev = decisions[dm[1]];
      decisions[dm[1]] = { decision: b.decision, note: b.note, by: b.by, t: new Date().toISOString(), history: prev ? [...prev.history, { decision: prev.decision, note: prev.note, by: prev.by, t: prev.t }] : [] };
      return json({ id: dm[1], item: decisions[dm[1]] });
    }
    const m = url.pathname.match(/^\/log\/items\/(\d+)$/);
    if (m && req.method() === 'PATCH') {
      const it = log.find((x) => x.id === Number(m[1]));
      const b = JSON.parse(req.postData());
      if (b.status && b.status !== it.status) it.updates.push({ t: new Date().toISOString(), by: b.by || '', text: 'Status changed from ' + it.status + ' to ' + b.status + '.' });
      for (const k of ['status', 'priority', 'owner', 'type', 'area', 'title', 'details']) if (b[k] !== undefined) it[k] = b[k];
      if (b.update) it.updates.push({ t: new Date().toISOString(), by: b.by || '', text: b.update });
      it.updated = new Date().toISOString();
      return json({ item: it });
    }
  }
  return json({ error: 'Not found.' }, 404);
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, acceptDownloads: true });
  await ctx.route('https://mock.workers.dev/**', worker);
  // The commissioner map's background tiles: never fetched in the test.
  await ctx.route('https://tile.openstreetmap.org/**', (r) => r.fulfill({ status: 204, body: '' }));
  await ctx.route(ON + '/admin/services-all.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ALL_JSON) }));
  const page = await ctx.newPage();

  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy|Refused to/i.test(m.text())) problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));

  // ---------- main page ----------
  await page.goto(ON + '/');
  check('main: no team bar on the public page', (await page.locator('.teambar').count()) === 0);
  check('main: one link to Admin, and nothing else for the team', (await page.locator('a[href^="admin/"]').evaluateAll((a) => a.map((x) => x.getAttribute('href') + '|' + x.textContent))).join() === 'admin/|Admin');
  check('main: the word MVP is not on the page', !(await page.content()).includes('MVP'));
  check('main: "Who is this for?" has no default', (await page.locator('input[name=mode]:checked').count()) === 0);
  await page.fill('#message', 'I am 20 and anxious in Dewsbury');
  await page.click('#send');
  await page.waitForTimeout(200);
  check('main: searching without choosing asks for the choice and sends nothing', (await page.locator('#mode-error').isVisible()) && (await page.locator('.bubble.user').count()) === 0);
  await page.check('input[name=mode][value=public]');
  check('main: choosing hides the prompt', !(await page.locator('#mode-error').isVisible()));
  await page.click('#send');
  await page.waitForSelector('.check-summary');
  check('check: summary shown before any cards', (await page.locator('.card').count()) === 0 && (await page.locator('.check-summary h2').textContent()) === 'Have we understood you?' && (await page.locator('.check-list li').allTextContents()).join('|') === 'Aged 20|Anxious');
  check('check: no feedback buttons while the summary waits', (await page.locator('.fb-reply').count()) === 0);
  await page.waitForTimeout(300);
  check('check: summary announced to screen readers', (await page.textContent('#sr-status')).includes('Have we understood you?'));
  await page.locator('.check-summary .btn.primary').click();
  await page.waitForSelector('.card');
  check('check: "Yes" shows the cards with no second call to the AI', (await page.locator('.check-actions').count()) === 0 && (await page.locator('.check-done').textContent()) === 'Thanks for checking.' && lastChat.messages.length === 1);
  check('usage: summary "yes" counted', usageSent.some((e) => e.e === 'summary' && e.k === 'yes'));
  check('main: "other options" offered under the results', (await page.locator('.more-options .chip').count()) === 1);
  check('usage: page visit sent with no identifiers', usageSent.some((e) => e.e === 'visit') && usageSent.every((e) => Object.keys(e).every((k) => ['e', 's', 'k', 'lang', 'mode'].includes(k))), JSON.stringify(usageSent));
  check('main: scheme card rendered from the data file', (await page.locator('.card h3').first().textContent()) === 'My Way Forward');
  // Worked out from the data: My Way Forward is the card shown, and it is flagged only while it is overdue.
  const mwfData = DATA.find((x) => x.id === 'my-way-forward');
  const mwfOverdue = (Date.now() - Date.parse(mwfData.lastUpdated + 'T00:00:00')) / 86400000 > 135;
  check('main: overdue warning only when the entry is overdue', (await page.locator('.card .stale').count()) === (mwfOverdue ? 1 : 0));

  // ---------- "What's on near me" tab ----------
  {
    const wp = await page.context().newPage();
    await wp.goto(ON + '/');
    check('whats on: the Support Finder is the tab that opens', (await wp.getAttribute('#tab-find', 'aria-selected')) === 'true' && await wp.locator('#panel-whatson').isHidden());
    await wp.click('#tab-whatson');
    await wp.waitForSelector('.wo-week');
    check('whats on: the tab opens the calendar, with the note about what it shows', wp.url().endsWith('#whats-on') && await wp.locator('#panel-find').isHidden() && (await wp.textContent('.wo-note')).includes('only shows activities with set days and times'));
    check('whats on: a week of seven days', (await wp.locator('.wo-day').count()) === 7);
    check('whats on: you can\'t go back before this week', await wp.locator('.wo-steps .btn').first().isDisabled());
    check('whats on: distance waits for a postcode', await wp.locator('#wo-within').isDisabled());
    // A date far ahead: every session in the test data that runs every week, on its day.
    await wp.fill('#wo-date', '2031-06-02');
    await wp.dispatchEvent('#wo-date', 'change');
    check('whats on: a date picks its week, as far ahead as wanted', (await wp.textContent('.wo-week-title')).includes('2 June 2031'));
    const n = await wp.locator('.wo-entry').count();
    check('whats on: ongoing weekly sessions are still on years ahead', n > 0, String(n));
    // The postcode is looked up on the page as it's typed: no button, nothing sent.
    const sent = [];
    wp.on('request', (r) => { if (r.url().startsWith('https://mock.workers.dev')) sent.push(r.url()); });
    await wp.locator('#wo-postcode').pressSequentially('hd1', { delay: 30 });
    await wp.waitForSelector('.wo-near');
    check('whats on: the first half of a postcode narrows it as it is typed', (await wp.textContent('.wo-near')).includes('HD1') && (await wp.textContent('.wo-near')).includes('roughly') && !(await wp.locator('#wo-within').isDisabled()));
    await wp.locator('#wo-postcode').pressSequentially(' 2tt', { delay: 30 });
    await wp.waitForFunction(() => document.querySelector('.wo-near') && document.querySelector('.wo-near').textContent.includes('HD1 2TT'));
    check('whats on: a whole postcode shows distances', !(await wp.textContent('.wo-near')).includes('roughly') && (await wp.locator('.wo-entry').count()) <= n && (await wp.locator('.wo-dist').count()) === (await wp.locator('.wo-entry').count()));
    check('whats on: the postcode is never sent anywhere', sent.length === 0, sent.join());
    await wp.selectOption('#wo-within', '');
    await wp.locator('#wo-postcode').press('Backspace');
    await wp.locator('#wo-postcode').pressSequentially('T', { delay: 30 });
    check('whats on: "Any distance" stays chosen while the postcode is typed', (await wp.inputValue('#wo-within')) === '');
    check('whats on: the postcode data is credited', (await wp.textContent('.wo-credit')).includes('Office for National Statistics'));
    await wp.fill('#wo-postcode', 'zz9 9zz');
    await wp.waitForSelector('.wo-place-status .wo-error');
    check('whats on: an unknown postcode says so', (await wp.textContent('.wo-place-status')).includes("don't know that postcode") && (await wp.locator('#wo-within').isDisabled()));
    await wp.fill('#wo-postcode', '');
    if (await wp.locator('.wo-entry').count()) {
      const name = (await wp.locator('.wo-entry .wo-name').first().textContent()).split(':')[0];
      await wp.locator('.wo-entry').first().click();
      await wp.waitForSelector('dialog[open] .card');
      check('whats on: an activity opens its card', (await wp.textContent('dialog[open] .card h3')) === name);
      await wp.keyboard.press('Escape');
      check('whats on: closing the card goes back to the activity', (await wp.locator('dialog[open]').count()) === 0 && await wp.evaluate(() => document.activeElement.classList.contains('wo-entry')));
    }
    await wp.click('#tab-find');
    check('whats on: back to the Support Finder', await wp.locator('#panel-find').isVisible() && !wp.url().includes('#'));
    // "Skip to the message box" from What's on: one press goes to the message box.
    await wp.click('#tab-whatson');
    await wp.locator('a.skip').focus();
    await wp.keyboard.press('Enter');
    await wp.waitForTimeout(100);
    check('whats on: "Skip to the message box" works first time from What\'s on', await wp.locator('#panel-find').isVisible() && await wp.evaluate(() => document.activeElement && document.activeElement.id === 'message'));
    await wp.close();
  }
  // "Use my location", then a postcode while the postcode file couldn't be loaded: the location filter goes.
  {
    await ctx.grantPermissions(['geolocation']);
    await ctx.setGeolocation({ latitude: 53.645, longitude: -1.785 });
    const wl = await ctx.newPage();
    await wl.route('**/postcode-areas.json', (r) => r.fulfill({ status: 404, body: '' }));
    await wl.goto(ON + '/#whats-on');
    await wl.waitForSelector('.wo-week');
    await wl.click('.wo-place .btn');
    await wl.waitForSelector('.wo-near');
    check('whats on: "Use my location" narrows the calendar, with a button to clear it', !(await wl.locator('#wo-within').isDisabled()) && (await wl.locator('.wo-place-status button').count()) === 1);
    await wl.locator('#wo-postcode').pressSequentially('hd1', { delay: 30 });
    await wl.waitForSelector('.wo-place-status .wo-error');
    check('whats on: a postcode that can\'t be looked up stops measuring from the location', (await wl.locator('.wo-near').count()) === 0 && await wl.locator('#wo-within').isDisabled() && (await wl.locator('.wo-dist').count()) === 0);
    await wl.close();
    await ctx.clearPermissions();
  }

  // ---------- folding cards ----------
  {
    const one = page.locator('.card').first();
    const btn = one.locator('.more-btn');
    check('cards: a single result starts open', (await btn.getAttribute('aria-expanded')) === 'true' && await one.locator('.more').isVisible() && (await btn.textContent()) === 'Hide full details');
    check('cards: the button points at the section it opens', (await btn.getAttribute('aria-controls')) === (await one.locator('.more').getAttribute('id')));
    check('cards: no "all" button with one result', (await page.locator('.cards-bar').count()) === 0);
    const p2 = await ctx.newPage();
    p2.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
    await p2.goto(ON + '/');
    await p2.check('input[name=mode][value=staff]');
    await p2.fill('#message', 'show me several options');
    await p2.click('#send');
    await p2.waitForSelector('.card');
    const cards = p2.locator('.card');
    check('cards: unknown ids are left out', (await cards.count()) === 2);
    check('cards: several results start folded, with the summary still showing', (await p2.locator('.card .more-btn[aria-expanded="false"]').count()) === 2 && (await p2.locator('.card .more:visible').count()) === 0 && await cards.first().locator('.whofor').isVisible() && await cards.first().locator('.why').isVisible());
    check('cards: contact details are inside the folded part', (await cards.first().locator('.more .contact').count()) === 1);
    const shortH = (await cards.first().boundingBox()).height;
    await cards.first().locator('.more-btn').click();
    check('cards: "Show full details" opens one card only', (await cards.first().locator('.more-btn').getAttribute('aria-expanded')) === 'true' && await cards.first().locator('.more .contact').isVisible() && !(await cards.nth(1).locator('.more').isVisible()));
    check('cards: a folded card is much shorter than an open one', (await cards.first().boundingBox()).height > shortH * 1.5, shortH + ' vs ' + (await cards.first().boundingBox()).height);
    check('usage: opening a card is counted once, with the scheme', usageSent.filter((e) => e.e === 'expand').length === 1 && usageSent.find((e) => e.e === 'expand').s === 'my-way-forward', JSON.stringify(usageSent.filter((e) => e.e === 'expand')));
    await cards.first().locator('.more-btn').click();
    check('cards: pressing again folds it', !(await cards.first().locator('.more').isVisible()) && (await cards.first().locator('.more-btn').textContent()) === 'Show full details');
    {
      // Partnerships and where the details came from.
      const p3 = await ctx.newPage();
      p3.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
      await p3.goto(ON + '/');
      await p3.check('input[name=mode][value=staff]');
      await p3.fill('#message', 'partnership options please');
      await p3.click('#send');
      await p3.waitForSelector('.card');
      const c3 = p3.locator('.card');
      check('cards: a partnership shows the lead and "In partnership with" the others', (await c3.first().locator('.org').first().textContent()) === 'Proper Job Theatre Company' && (await c3.first().locator('.org.partners').textContent()) === 'In partnership with KLTV and Thread Republic');
      check('cards: a service with no partners has no partner line', (await c3.nth(2).locator('.org.partners').count()) === 0);
      {
        // Audio Boost: where people live and work situation are also written as eligibility lines: each shows once.
        const ab = ALL.find((x) => x.id === 'audio-boost');
        const lines = await c3.nth(1).evaluate((n) => [...n.querySelectorAll('li')].map((l) => l.textContent));
        const want = ab.eligibility.every((l) => lines.includes(l));
        check('cards: a rule already written as an eligibility line isn\'t repeated from the structured answers', want && !lines.includes('People living in Kirklees') && !lines.some((l) => /^Economically inactive/.test(l)), JSON.stringify(lines));
        // Sound Steps: its rules are ticked essential, not written: age and health show as lines too.
        const ssCard = c3.filter({ hasText: 'Sound Steps' }).first();
        const ssLines = await ssCard.evaluate((n) => [...n.querySelectorAll('li')].map((l) => l.textContent));
        check('cards: essential age and health show under who can join when they aren\'t written as lines', ssLines.includes('Aged 18-24') && ssLines.includes('Has a health condition or disability') && ssLines.includes('People living in Kirklees'), JSON.stringify(ssLines));
      }
      check('cards: a verified listing says the organisation confirmed it; a website listing says so', /^Details confirmed by the organisation on /.test(await c3.nth(1).locator('.meta').textContent()) && /^Details from the service's website, last checked /.test(await c3.nth(2).locator('.meta').textContent()) && /^Information last checked/.test(await c3.first().locator('.meta').textContent()));
      await p3.close();
    }
    await p2.click('.cards-bar .all-btn');
    check('cards: "Show full details for all" opens every card', (await p2.locator('.card .more:visible').count()) === 2 && (await p2.textContent('.cards-bar .all-btn')) === 'Hide full details for all');
    await p2.click('.cards-bar .all-btn');
    check('cards: and folds them again', (await p2.locator('.card .more:visible').count()) === 0);
    await p2.close();
  }

  // ---------- feedback: "Report a problem with this listing" ----------
  const lastSent = () => fbSent[fbSent.length - 1];
  const waitSent = async (n) => { for (let i = 0; i < 50 && fbSent.length < n; i++) await page.waitForTimeout(100); };
  const cardLink = page.locator('.card').first().locator('.fb-card .linkish');
  check('feedback: each card has a "Report a problem" link', (await cardLink.textContent()) === 'Report a problem with this listing' && (await cardLink.getAttribute('aria-expanded')) === 'false');
  await cardLink.focus();
  await page.keyboard.press('Enter');
  const cardForm = page.locator('.card').first().locator('form.fb-card-form');
  await cardForm.waitFor();
  check('feedback: the card form opens inside the card from the keyboard', (await cardLink.getAttribute('aria-expanded')) === 'true' && (await cardLink.getAttribute('aria-controls')) === (await cardForm.getAttribute('id')));
  check('feedback: card form has a fieldset, a legend with the scheme name in English, and 7 labelled tick boxes', (await cardForm.locator('fieldset legend [lang="en"]').textContent()) === 'My Way Forward' && (await cardForm.locator('fieldset label input[type=checkbox]').count()) === 7);
  const ta = cardForm.locator('textarea');
  const taId = await ta.getAttribute('id');
  check('feedback: comment box has a label, the privacy note and a 300 character limit', (await ta.getAttribute('maxlength')) === '300' && (await cardForm.locator('label[for="' + taId + '"]').count()) === 1 && (await cardForm.locator('.fb-note').textContent()).includes("Please don't include names, contact details") && (await ta.getAttribute('aria-describedby')).includes(taId + '-note'));
  await cardForm.locator('button[type=submit]').click();
  check('feedback: sending with nothing ticked asks for a tick', (await cardForm.locator('.fb-error').textContent()).includes('at least one') && fbSent.length === 0);
  await cardForm.locator('input[value="contact-wrong"]').check();
  await cardForm.locator('input[value="missing-details"]').check();
  await ta.fill('The number 07700 900123 rang out, email info@example.org');
  check('feedback: the page warns that contact details will be removed', await cardForm.locator('.fb-warn').isVisible() && (await cardForm.locator('.fb-warn').textContent()).includes('remove'));
  await cardForm.locator('button[type=submit]').click();
  await page.locator('.card').first().locator('.fb-thanks').waitFor();
  const sentCard = lastSent();
  const mwf = DATA.find((x) => x.id === 'my-way-forward');
  check('feedback: card entry sends the scheme id, the record date, reasons, mode and language', sentCard.kind === 'card' && sentCard.schemeIds.join() === 'my-way-forward' && sentCard.recordLastUpdated === mwf.lastUpdated && sentCard.reasons.join() === 'contact-wrong,missing-details' && sentCard.mode === 'public' && sentCard.lang === 'en', JSON.stringify(sentCard));
  check('feedback: contact details removed in the page before sending', sentCard.text === 'The number [removed] rang out, email [removed]', sentCard.text);
  check('feedback: thank-you replaces the form and has focus', await page.evaluate(() => document.activeElement.classList.contains('fb-thanks')) && (await page.locator('.card').first().locator('form, .fb-card .linkish').count()) === 0);
  await page.waitForTimeout(300);
  check('feedback: thank-you announced in the live region', (await page.textContent('#sr-status')).includes("We'll check this listing"));

  // ---------- feedback: "Was this helpful?" ----------
  check('feedback: helpful buttons under a reply with cards', (await page.locator('.fb-helpful').count()) === 1 && (await page.locator('.fb-helpful button').allTextContents()).join() === 'Yes,No');
  check('feedback: "Tell us" link under the result reply', (await page.locator('.fb-reply .fb-gap-link').first().textContent()) === 'Know a service that should be here? Tell us');
  await page.locator('.fb-helpful button', { hasText: 'Yes' }).click();
  await page.locator('.fb-reply .fb-thanks').first().waitFor();
  const sentYes = lastSent();
  check('feedback: Yes sends straight away with only the ids, mode and language', sentYes.kind === 'reply' && sentYes.helpful === true && sentYes.schemeIds.join() === 'my-way-forward' && Object.keys(sentYes).sort().join() === 'helpful,kind,lang,mode,schemeIds', JSON.stringify(sentYes));
  check('feedback: thank-you after Yes has focus', await page.evaluate(() => document.activeElement.classList.contains('fb-thanks')));
  await page.fill('#message', 'crisis');
  await chooseMode(page);
  await page.click('#send');
  await page.waitForSelector('.crisis');
  check('main: crisis panel shown when flagged', (await page.locator('.crisis').count()) === 1);
  check('feedback: no helpful buttons or feedback links under an urgent support reply', (await page.locator('.fb-reply').count()) === 1);
  check('main: card shows the fit badge and the check-first line', (await page.locator('.card .badge.fit-possible').first().textContent()) === 'Worth checking' && (await page.locator('.card .check').first().textContent()).startsWith('Check first:'));
  check('main: what was understood is in the summary, not repeated under the confirmed results', (await page.locator('.check-list').first().textContent()).includes('Anxious') && (await page.locator('.bubble .understood').count()) === 0);
  check('main: mental health crisis panel has the Single Point of Access number', (await page.locator('.crisis').first().textContent()).includes('01924 316830'));
  await page.fill('#message', 'there is abuse at home');
  await chooseMode(page);
  await page.click('#send');
  await page.waitForFunction(() => document.querySelectorAll('.crisis').length === 2);
  const abuse = await page.locator('.crisis').nth(1).textContent();
  check('main: domestic abuse panel has 999 and NHS 111, and no mental health number', abuse.includes('999') && abuse.includes('NHS 111') && !abuse.includes('01924'), abuse);
  const abusePanel = page.locator('.crisis').nth(1);
  check('main: domestic abuse panel gives the checked helplines as tap-to-call links', (await abusePanel.locator('a[href="tel:08000527222"]').count()) === 1 && (await abusePanel.locator('a[href="tel:08082000247"]').count()) === 1);
  check('main: domestic abuse panel links to the safety contacts page', (await abusePanel.locator('a.safety-link').getAttribute('href') || '').startsWith('safety.html'));
  await page.fill('#message', 'I am unsure what I need');
  await chooseMode(page);
  await page.click('#send');
  await page.waitForFunction(() => document.body.textContent.includes('Which town are you nearest to?'));
  await page.waitForFunction(() => !document.querySelector('#send').disabled);
  check('feedback: no helpful buttons or feedback links under a reply that asks questions', (await page.locator('.fb-reply').count()) === 1 && (await page.locator('.fb-helpful').count()) === 0);
  const qBox = page.locator('.answer-box').last();
  const boxHint = () => page.evaluate(() => [document.querySelector('label[for=message]').textContent, document.querySelector('#message').placeholder]);
  let hint = await boxHint();
  check('message box: while questions are waiting, it says "Tell me more" with a short hint', hint[0] === 'Tell me more, or ask about these services' && hint[1] === 'Anything else to add? You can also ask about the services.', JSON.stringify(hint));
  check('answers: the question is a labelled group of tappable answers plus "Prefer not to say"', (await qBox.locator('fieldset legend').textContent()) === 'Which town are you nearest to?' && (await qBox.locator('input[type=radio]').count()) === 4 && (await qBox.locator('label.answer-option').last().textContent()) === 'Prefer not to say');
  check('answers: the question is not repeated in the message above', !(await page.locator('.bubble.assistant').last().locator(':scope > p').allTextContents()).join(' ').includes('Which town'));
  await qBox.locator('.answer-continue').click();
  check('answers: Continue with nothing picked asks for an answer and sends nothing', await qBox.locator('.answer-error').isVisible() && lastChat.messages[lastChat.messages.length - 1].content === 'I am unsure what I need');
  await qBox.locator('label.answer-option', { hasText: 'Dewsbury' }).click();
  await qBox.locator('.answer-continue').click();
  await page.waitForFunction(() => document.querySelectorAll('.bubble.assistant').length >= 6 && !document.querySelector('#send').disabled);
  check('answers: the question asked is kept in the history for the AI, even though it was only shown with buttons', lastChat.messages.some((m) => m.role === 'assistant' && m.content.startsWith('Thanks, I can help. One quick question.') && m.content.includes('Which town are you nearest to?')), JSON.stringify(lastChat.messages));
  check('answers: no "what I have understood" line under a question', (await page.locator('.bubble.assistant').filter({ has: page.locator('.answer-box') }).locator('.understood').count()) === 0);
  hint = await boxHint();
  check('message box: after a search, it asks for more detail or questions about the services, worded for "for myself"', hint[0] === 'Tell me more, or ask about these services' && hint[1].startsWith('For example: I live in Dewsbury'), JSON.stringify(hint));
  check('answers: the tapped answer is sent with its question', lastChat.messages[lastChat.messages.length - 1].content === 'Which town are you nearest to? Dewsbury', JSON.stringify(lastChat.messages.slice(-1)));
  check('answers: the old question keeps only the picked answer and can no longer be changed', (await qBox.locator('fieldset[disabled]').count()) === 1 && (await qBox.locator('.answer-continue').count()) === 0);
  check('usage: tapped answer counted', usageSent.some((e) => e.e === 'answers' && e.k === 'tapped'));
  check('main: follow-up questions asked are recorded in the history sent back', lastChat.messages.some((m) => m.role === 'assistant' && m.content.includes('(Follow-up questions asked: 1)')), JSON.stringify(lastChat.messages));

  // ---------- feedback: "No", then "It missed a service I know about" ----------
  const reply2 = page.locator('.fb-reply').nth(1);
  check('feedback: helpful buttons under the next result reply', (await reply2.locator('.fb-helpful').count()) === 1);
  await reply2.locator('.fb-helpful button', { hasText: 'No' }).click();
  const noForm = reply2.locator('form.fb-no-form');
  await noForm.waitFor();
  check('feedback: No opens tick boxes, with focus on the first', (await noForm.locator('input[type=checkbox]').count()) === 4 && await page.evaluate(() => document.activeElement.value === 'none-fit') && (await noForm.locator('textarea').getAttribute('maxlength')) === '300');
  check('feedback: gap form not open yet', (await reply2.locator('form.fb-gap-form').count()) === 0);
  await noForm.locator('input[value="missed-service"]').check();
  await reply2.locator('form.fb-gap-form').waitFor();
  check('feedback: "It missed a service I know about" opens the gap form, the same one as the Tell us link', (await reply2.locator('form.fb-gap-form').count()) === 1 && (await reply2.locator('.fb-gap-link').getAttribute('aria-expanded')) === 'true' && (await reply2.locator('.fb-gap-link').getAttribute('aria-controls')) === (await reply2.locator('form.fb-gap-form').getAttribute('id')));
  await page.waitForTimeout(300);
  check('feedback: opening the gap form is announced', (await page.textContent('#sr-status')).includes('opened below'));
  await noForm.locator('input[value="info-wrong"]').check();
  await noForm.locator('button[type=submit]').click();
  await reply2.locator('.fb-thanks').first().waitFor();
  const sentNo = lastSent();
  check('feedback: No sends the reasons, ids, mode and language', sentNo.kind === 'reply' && sentNo.helpful === false && sentNo.reasons.join() === 'info-wrong,missed-service' && sentNo.schemeIds.join() === 'my-way-forward', JSON.stringify(sentNo));
  const gapForm = reply2.locator('form.fb-gap-form');
  check('feedback: gap form is still open after sending the No form', await gapForm.isVisible());
  check('feedback: service fields only appear once "a service" is ticked', !(await gapForm.locator('.fb-sub').first().isVisible()));
  await gapForm.locator('input[value="missing-service"]').check();
  const svcSub = gapForm.locator('.fb-sub').first();
  check('feedback: gap form first asks only "from this service, or suggesting it?"', await svcSub.isVisible() && (await svcSub.locator('input[type=radio]').count()) === 2 && !(await svcSub.locator('label:text-is("Name of the service (mandatory)")').isVisible()));
  await gapForm.locator('button[type=submit]').click();
  check('feedback: "from this service, or suggesting it?" is needed', (await gapForm.locator('.fb-error').textContent()).includes('from the service or suggesting it') && lastSent() === sentNo && await page.evaluate(() => document.activeElement.type === 'radio'));
  await svcSub.locator('input[type=radio][value=suggester]').check();
  const topLabels = await svcSub.locator('.fb-rest > .fb-field > label').allTextContents();
  check('feedback: "not from the organisation" asks for the names and a way to find out more, nothing else', topLabels.join('|') === 'Name of the service (mandatory)|Name of organisation (mandatory)|Its website|Its phone number|Email address for the service|Area it covers|Anything else we should know?' && !(await svcSub.locator('details.fb-more').count()) && (await svcSub.locator('.fb-prompt').textContent()).includes('a website or a contact') && !(await svcSub.locator('label:has-text("You may use our logo")').count()), topLabels.join('|'));
  await gapForm.locator('button[type=submit]').click();
  check('feedback: the service name is needed', (await gapForm.locator('.fb-error').textContent()).includes('name of the service') && lastSent() === sentNo);
  check('feedback: both missing names get a red box and a message, and focus jumps to the service name', (await svcSub.locator('.fb-field.fb-invalid').count()) === 2 && (await svcSub.locator('.fb-field-error:visible').count()) === 2 && (await svcSub.getByLabel('Name of the service (mandatory)', { exact: true }).getAttribute('aria-invalid')) === 'true' && await page.evaluate(() => document.activeElement.labels && document.activeElement.labels[0].textContent === 'Name of the service (mandatory)'));
  const areaOpts = await svcSub.locator('select').first().locator('option').allTextContents();
  check('feedback: area choices come from the data, plus "Don\'t know"', areaOpts.includes('Batley') && areaOpts.includes('Kirklees-wide') && areaOpts[areaOpts.length - 1] === "Don't know" && areaOpts.length === new Set(DATA.flatMap((x) => x.areas)).size + 2, areaOpts.join('|'));
  await svcSub.getByLabel('Name of the service (mandatory)', { exact: true }).fill('Batley Job Club');
  await gapForm.locator('button[type=submit]').click();
  check('feedback: the organisation is needed too', (await gapForm.locator('.fb-error').textContent()).includes('organisation') && lastSent() === sentNo);
  check('feedback: typing a name clears its red box; the organisation keeps its own and gets the focus', (await svcSub.locator('.fb-field.fb-invalid').count()) === 1 && (await svcSub.getByLabel('Name of the service (mandatory)', { exact: true }).getAttribute('aria-invalid')) === null && await page.evaluate(() => document.activeElement.labels[0].textContent === 'Name of organisation (mandatory)'));
  await svcSub.getByLabel('Name of organisation (mandatory)', { exact: true }).fill('Batley Trust');
  await gapForm.locator('button[type=submit]').click();
  check('feedback: a website, phone or email is needed, so we can find out more', (await gapForm.locator('.fb-error').textContent()).includes('website, phone number or email') && lastSent() === sentNo);
  await gapForm.locator('input[type=url]:visible').fill('not a web address');
  await gapForm.locator('button[type=submit]').click();
  check('feedback: a bad website is explained and not sent', (await gapForm.locator('.fb-error').textContent()).includes('http') && lastSent() === sentNo);
  await gapForm.locator('input[type=url]:visible').fill('www.example.org/job-club');
  await svcSub.locator('select').first().selectOption('Batley');
  await gapForm.locator('button[type=submit]').click();
  await reply2.locator('.fb-gap-slot .fb-thanks').waitFor();
  const sentGap = lastSent();
  check('feedback: gap entry sent, with the website given https://', sentGap.kind === 'gap' && sentGap.reasons.join() === 'missing-service' && sentGap.missedService.name === 'Batley Job Club' && sentGap.missedService.website === 'https://www.example.org/job-club' && sentGap.missedService.area === 'Batley' && sentGap.missedService.role === 'suggester' && sentGap.missedService.organisation === 'Batley Trust' && Object.keys(sentGap.missedService).length === 5 && sentGap.mode === 'public', JSON.stringify(sentGap));
  await page.fill('#message', 'My name is Jane Smith and I need work');
  await chooseMode(page);
  await page.click('#send');
  await page.waitForSelector('.pii-note');
  check('main: reminder about identifying details shown when flagged', (await page.locator('.pii-note').textContent()).includes('please leave them out'));
  check('feedback: "Tell us" link under a result reply with no cards, but no helpful buttons', (await page.locator('.fb-reply').count()) === 3 && (await page.locator('.fb-reply').nth(2).locator('.fb-helpful').count()) === 0 && (await page.locator('.fb-reply').nth(2).locator('.fb-gap-link').count()) === 1);

  // ---------- feedback: "Suggest a service" in the header, any time ----------
  const sugBtn = page.locator('#suggest-btn');
  check('feedback: "Suggest a service" button in the header', await sugBtn.isVisible() && (await sugBtn.textContent()).trim() === 'Suggest a service' && (await sugBtn.getAttribute('aria-expanded')) === 'false');
  check('feedback: no "Tell us" link in the emergency footer', (await page.locator('.site-footer .fb-gap-link, #fb-footer').count()) === 0);
  // "Who is this for?" is hidden during a chat, so try the button on a fresh page, with no chat at all.
  await page.goto(ON + '/');
  await sugBtn.waitFor();
  await page.locator('label:has(input[name=mode][value=staff])').click();
  await sugBtn.click();
  const panel = page.locator('#suggest-panel');
  const footForm = panel.locator('form.fb-gap-form');
  await footForm.waitFor();
  check('feedback: "What\'s missing?" is a choice of one', (await footForm.locator('input[name=gap][type=radio]').count()) === 3 && (await footForm.locator('legend').first().textContent()) === "What's missing? Choose one.");
  check('feedback: the button opens a panel with nothing ticked', (await sugBtn.getAttribute('aria-expanded')) === 'true' && (await panel.locator('h2').textContent()) === 'Suggest a service' && (await footForm.locator('input[name=gap]:checked').count()) === 0 && !(await footForm.locator('.fb-sub').first().isVisible()));
  check('feedback: focus moves to the first tick box', await page.evaluate(() => document.activeElement && document.activeElement.name === 'gap'));
  await footForm.locator('input[value="missing-support"]').check();
  check('feedback: categories come from the data, in English, plus "Something else"', (await footForm.locator('input[name=category]').count()) === new Set(DATA.flatMap((x) => x.categories)).size + 1 && (await footForm.locator('label:has(input[value="Carers"]) span').first().getAttribute('lang')) === 'en');
  await footForm.locator('input[name=category][value="Carers"]').check();
  await footForm.locator('.fb-sub').nth(1).locator('select').selectOption('Dewsbury');
  await footForm.locator('textarea[name=text]').fill('Nothing for young carers who want work.');
  await footForm.locator('button[type=submit]').click();
  await panel.locator('.fb-thanks').waitFor();
  const sentFoot = lastSent();
  check('feedback: header form sends a gap entry with categories and area, in staff mode', sentFoot.kind === 'gap' && sentFoot.reasons.join() === 'missing-support' && sentFoot.gapCategories.join() === 'Carers' && sentFoot.gapArea === 'Dewsbury' && sentFoot.mode === 'staff' && !sentFoot.missedService, JSON.stringify(sentFoot));
  await panel.locator('button:text-is("Close")').click();
  check('feedback: Close shuts the panel and returns focus to the button', !(await panel.isVisible()) && (await sugBtn.getAttribute('aria-expanded')) === 'false' && await page.evaluate(() => document.activeElement.id === 'suggest-btn'));

  // Someone from the service: the full service form, on its own page (the same form as the verify page).
  await sugBtn.click();
  await footForm.waitFor();
  await footForm.locator('input[value="missing-service"]').check();
  const sub = footForm.locator('.fb-sub').first();
  check('feedback: choosing a service hides the support questions', !(await footForm.locator('input[name=category]').first().isVisible()) && !(await footForm.locator('input[value="missing-support"]').isChecked()));
  await sub.locator('input[type=radio][value=provider]').check();
  check('feedback: "I work for or run this service" points to the service form, and this form\'s own Send steps aside', (await sub.locator('.fb-prompt').textContent()).includes('service form') && (await sub.locator('a.btn[href^="./suggest.html"]').getAttribute('target')) === '_blank' && !(await footForm.locator('.fb-actions button[type=submit]').isVisible()), JSON.stringify([await sub.locator('.fb-prompt').count(), await sub.locator('a.btn').count(), await footForm.locator('.fb-actions button[type=submit]').isVisible()]));
  await sub.locator('input[type=radio][value=suggester]').check();
  check('feedback: ...and comes back for the short version', await footForm.locator('.fb-actions button[type=submit]').isVisible());
  // "Fill this in for me": a web page read to fill in the form.
  const readBox = sub.locator('details.fb-read');
  check('feedback: "Fill this in for me" is offered, closed, and says a web link or document can be used without opening it', (await readBox.count()) === 1 && !(await readBox.getAttribute('open')) && (await readBox.locator('summary .fb-read-sub').isVisible()) && (await readBox.locator('summary').textContent()).includes('web link, leaflet or document'));
  await readBox.locator('summary').click();
  await readBox.locator('button:has-text("Fill in the form")').click();
  check('feedback: fill-in needs a web address, text or a document', (await readBox.locator('.fb-read-status').textContent()).includes('Give a web address'));
  await readBox.locator('input[type=url]').fill('https://blocked.example.org/');
  await readBox.locator('button:has-text("Fill in the form")').click();
  await page.waitForFunction(() => /couldn't be read/.test(document.querySelector('.fb-read-status').textContent));
  check('feedback: a page that can\'t be read says so, in plain words', (await readBox.locator('.fb-read-status').textContent()).includes('Facebook'));
  await readBox.locator('input[type=url]').fill('https://example.org/job-club');
  await readBox.locator('button:has-text("Fill in the form")').click();
  await page.waitForFunction(() => /filled in/.test(document.querySelector('.fb-read-status').textContent));
  const rs = suggestReadSent[suggestReadSent.length - 1];
  check('feedback: fill-in sends only the web address, text and file', rs.url === 'https://example.org/job-club' && rs.text === '' && Object.keys(rs).sort().join() === 'text,url', JSON.stringify(rs));
  check('feedback: fill-in fills the boxes and says how many', (await footForm.locator('.fb-filled').count()) === 6 && (await readBox.locator('.fb-read-status').textContent()).includes('6 answers'), String(await footForm.locator('.fb-filled').count()));
  check('feedback: filled answers can be checked and changed', (await sub.locator('.fb-filled input').first().inputValue()) === 'Example Job Club' && (await footForm.locator('textarea[name=text]').inputValue()).startsWith('Weekly job club') && (await sub.locator('.fb-filled select').inputValue()) === 'Dewsbury');
  await sugBtn.click();
  const sentFoot2 = lastSent();
  await page.goto(ON + '/suggest.html?org=' + encodeURIComponent('Batley Community Trust'));
  await page.waitForSelector('#pc-app:not([hidden])');
  check('service form: the same three-part form, starting empty with the organisation filled in and no "Unknown" labels', (await page.locator('.lf-steps .lf-step').count()) === 3 && (await page.inputValue('#sg-organisation')) === 'Batley Community Trust' && (await page.inputValue('#sg-name')) === '' && (await page.locator('.lf-label').count()) === 0);
  await page.fill('#sg-name', 'Batley Job Club');
  await page.fill('#sg-whoFor', 'Anyone in Batley looking for work.');
  await page.locator('#sg-residence input[value=kirklees]').check();
  const aboveRes = page.locator('.lf-above[data-ess=residence]');
  check('service form: where people live shows in the eligibility, with its own "Essential" tick, unticked to start', await aboveRes.isVisible() && (await aboveRes.textContent()).includes('People living in Kirklees') && !(await aboveRes.locator('input[type=checkbox]').isChecked()));
  await aboveRes.getByLabel('Essential').check();
  await page.locator('#sg-residence input[value=west-yorkshire]').check();
  await page.locator('#sg-residence input[value=kirklees]').check();
  check('service form: the tick stays when the answer above is changed and the line redrawn', await page.locator('.lf-above[data-ess=residence] input[type=checkbox]').isChecked());
  const catBox = page.locator('#sg-categories');
  await catBox.getByLabel('Benefits and money', { exact: true }).check();
  check('service form: with one kind of support ticked, there is no "main one" question', !(await catBox.locator('.lf-main').isVisible()));
  await catBox.getByLabel('Apprenticeships', { exact: true }).check();
  await catBox.locator('.lf-main').getByLabel('Apprenticeships', { exact: true }).check();
  check('service form: with two or more, it asks which is the main one, from only those ticked', await catBox.locator('.lf-main').isVisible() && (await catBox.locator('.lf-main input').count()) === 2);
  await page.click('.lf-step[data-part="2"]');
  await page.fill('#sg-webpage', 'www.example.org/job-club');
  await page.click('.lf-step[data-part="3"]');
  await page.locator('.lf-proj textarea').first().fill('Weekly job club with CV help.');
  const proj1 = page.locator('.lf-proj').first();
  check('service form: cost is asked for each activity, not in part 2', await proj1.getByLabel('Cost', { exact: true }).isVisible() && !(await page.locator('.lf-part[data-part="2"] [data-key=cost]').count()));
  await proj1.getByLabel('Cost', { exact: true }).fill('Free');
  await proj1.getByLabel('At set times and places').check();
  await proj1.locator('input[type=radio][value=no]').last().check();
  if (!(await proj1.locator('.lf-place').count())) await proj1.locator('button', { hasText: 'Add another place' }).click();
  const place1 = proj1.locator('.lf-place').first();
  check('service form: one box per place, with the week down the left', (await place1.locator('.lf-week tbody tr.lf-tt-day').count()) === 7 && await place1.getByLabel('Place', { exact: true }).isVisible());
  check('service form: "It’s online, not at a place" only shows when the activity runs online or by phone', !(await proj1.locator('button', { hasText: 'It’s online, not at a place' }).isVisible()));
  await proj1.getByLabel('Online or by phone').check();
  await proj1.locator('button', { hasText: 'It’s online, not at a place' }).click();
  const onlineBox = proj1.locator('.lf-place-online');
  check('service form: an online box needs no place', await onlineBox.isVisible() && !(await onlineBox.getByLabel('Place', { exact: true }).count()));
  await onlineBox.getByLabel('Tuesday', { exact: true }).check();
  await onlineBox.getByLabel('Kirklees school term time only').check();
  await page.fill('#sg-yourname', 'Sam');
  await page.click('.pc-send button[type=submit]');
  check('service form: unanswered questions are a reminder, with "Send anyway"', await page.locator('.pc-left').isVisible() && lastSent() === sentFoot2);
  await page.locator('.pc-left button', { hasText: 'Send anyway' }).click();
  await page.waitForSelector('.lf-review');
  const rv = await page.locator('.lf-review').innerText();
  check('service form: "Check your answers" shows what they told us, by part, before anything is sent', lastSent() === sentFoot2 && rv.includes('Part 1: The service and who can join') && rv.includes('People living in Kirklees (essential)') && rv.includes('Cost: Free') && rv.includes('Online') && rv.includes('Sam') && !(await page.locator('.lf-part').first().isVisible()), rv.slice(0, 600));
  await page.locator('.lf-review-row', { hasText: 'Who can use it' }).first().locator('button', { hasText: 'Change' }).click().catch(() => page.locator('.lf-review-change button').first().click());
  check('service form: "Change" goes back to that question in the form', !(await page.locator('.lf-review').count()) && await page.locator('.lf-part:visible').count() === 1);
  await page.click('.lf-step[data-part="3"]');
  await page.click('.pc-send button[type=submit]');
  await page.locator('.pc-left button', { hasText: 'Send anyway' }).click();
  await page.locator('.lf-review button', { hasText: 'Send to the Healthy Working Life team' }).click();
  await page.waitForSelector('.pc-thanks');
  const sentFull = lastSent();
  const fm = sentFull.missedService || {};
  check('service form: sent to the team as a suggested service with the whole listing', sentFull.kind === 'gap' && sentFull.reasons.join() === 'missing-service' && fm.role === 'provider' && fm.name === 'Batley Job Club' && fm.organisation === 'Batley Community Trust' && fm.contactName === 'Sam' && fm.listing && fm.listing.whoFor === 'Anyone in Batley looking for work.' && JSON.stringify(fm.listing.residence) === '{"scope":"kirklees"}' && fm.listing.projects[0].overview === 'Weekly job club with CV help.' && fm.listing.webpage === 'https://www.example.org/job-club' && fm.listing.cost === 'Free' && fm.listing.categories.join() === 'Apprenticeships,Benefits and money' && JSON.stringify(fm.listing.essential) === '["residence"]' && !('cost' in fm.listing.projects[0]) && JSON.stringify(fm.listing.projects[0].sessions) === '[{"id":"tue","where":["Online"],"termTime":true,"days":["tue"]}]' && fm.website === 'https://www.example.org/job-club', JSON.stringify(fm.listing && [fm.listing.cost, fm.listing.projects]));
  check('service form: offers to add another service from the same organisation', await page.locator('.pc-thanks button', { hasText: 'Tell us about another service' }).isVisible());
  // "Fill this in for me" on the service form: a web link fills in the form, marked, to check and send.
  await page.locator('.pc-thanks button', { hasText: 'Tell us about another service' }).click();
  await page.waitForSelector('details.pc-fill');
  const fillBox = page.locator('details.pc-fill');
  check('service form: "Fill this in for me" is offered, and says a web link or document can be used without opening it', !(await fillBox.getAttribute('open')) && (await fillBox.locator('summary .fb-read-sub').isVisible()) && (await fillBox.locator('summary').textContent()).includes('web link, leaflet or document'));
  await fillBox.locator('summary').click();
  await page.fill('#sg-fill-url', 'https://example.org/job-club');
  await fillBox.locator('button', { hasText: 'Fill in the form' }).click();
  await page.waitForSelector('.pc-filled');
  const fs1 = suggestFillSent[suggestFillSent.length - 1];
  check('service form: fill-in sends the web link and what was typed so far', fs1.url === 'https://example.org/job-club' && fs1.service.organisation === 'Batley Community Trust' && Array.isArray(fs1.venues) && fs1.venues.length > 0 && !fs1.file, JSON.stringify(Object.keys(fs1)));
  check('service form: the answers are filled in, keeping what was typed', (await page.inputValue('#sg-name')) === 'Example Job Club' && (await page.inputValue('#sg-whoFor')) === 'Adults looking for work in Batley.' && (await page.inputValue('#sg-organisation')) === 'Batley Community Trust');
  check('service form: filled answers are marked "Filled in for you"', (await page.locator('.changed-tag:visible', { hasText: 'Filled in for you' }).count()) >= 2, String(await page.locator('.changed-tag:visible').count()));
  check("service form: says how many were filled in and what couldn't be", (await page.locator('.pc-filled').textContent()).includes('filled in 3 answers') && (await page.locator('.pc-filled').textContent()).includes('Example on Facebook'));
  await page.click('.lf-step[data-part="2"]');
  check('service form: answers in other parts are filled in too', (await page.inputValue('#sg-webpage')) === 'https://example.org/job-club');
  await page.waitForTimeout(500);
  check('service form: the filled-in answers are kept as the draft', await page.evaluate(() => JSON.parse(localStorage.getItem('hwl-suggest-draft')).values.name === 'Example Job Club'));
  await page.evaluate(() => localStorage.removeItem('hwl-suggest-draft'));
  await page.goto(ON + '/');
  await sugBtn.waitFor();
  await sugBtn.click();
  await footForm.waitFor();
  await sugBtn.click();
  check('feedback: the button closes the panel too', !(await panel.isVisible()));
  const everything = JSON.stringify(fbSent);
  check('feedback: nothing from the conversation is ever sent', fbSent.length === 6 && fbSent.every((x) => !('messages' in x) && !('understood_needs' in x) && !('message' in x)) && !everything.includes('aged 20') && !everything.includes('Here is a match'), everything);
  check('feedback: nothing stored in the browser', await page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === ''));

  // ---------- Admin home and signing in ----------
  await page.goto(ON + '/admin/help.html');
  await page.waitForURL(/\/admin\/\?next=help\.html$/);
  check('admin: not signed in, an Admin page sends you to sign in first', await page.locator('#gate').isVisible() && !(await page.locator('#app').isVisible()));
  check('admin: says why', (await page.textContent('#gate-msg')).includes('Please sign in'));
  for (const p of ['services.html', 'log.html', 'feedback.html']) {
    await page.goto(ON + '/admin/' + p);
    await page.waitForURL(/\/admin\/\?next=/);
    check('admin: ' + p + ' is not shown without signing in', page.url().endsWith('?next=' + p) && (await page.locator('.svc, #list .entry').count()) === 0);
  }
  await page.goto(ON + '/admin/');
  check('admin: home page asks for the passcode and a name', await page.locator('#pass').isVisible() && await page.locator('#by').isVisible() && !(await page.locator('#app').isVisible()));
  await page.fill('#pass', 'wrong');
  await page.click('#unlock');
  await page.waitForSelector('#gate-msg:not([hidden])');
  check('admin: a sign-in name is needed', (await page.textContent('#gate-msg')).includes('sign-in name'));
  await page.fill('#by', 'PL');
  await page.fill('#pass', 'wrong');
  await page.click('#unlock');
  await page.waitForSelector('#gate-msg:not([hidden])');
  check('admin: wrong passcode explained', (await page.textContent('#gate-msg')).includes("don't match"));
  check('admin: wrong passcode is not kept', await page.evaluate(() => !sessionStorage.getItem('hwlTeamPass')));
  await page.fill('#pass', PASS);
  await page.fill('#by', 'PL');
  await page.click('#unlock');
  await page.waitForSelector('#app:not([hidden])');
  check('admin: signed in, the seven Admin pages are listed (Team members only for team managers)', (await page.locator('.admin-tools li:not([hidden]) a').evaluateAll((a) => a.map((x) => x.getAttribute('href')))).join() === 'todo.html,help.html,organisation.html,services.html,commissioner.html,log.html,feedback.html');
  check('admin: team bar says signed in with the name', (await page.textContent('.teambar .team-auth')).includes('Signed in as PL'));
  // ---------- Admin test mode ----------
  const usageBefore = usageSent.length;
  await page.click('#test-mode');
  await page.waitForURL(ON + '/');
  await page.waitForSelector('.team-test-bar');
  check('test mode: the finder shows the test mode bar', (await page.textContent('.team-test-bar')).includes('Test mode') && await page.locator('.team-test-stop').isVisible());
  await page.waitForFunction((n) => true, usageBefore);
  await page.waitForTimeout(300);
  check('test mode: usage events carry the team marker', usageSent.slice(usageBefore).length > 0 && usageSent.slice(usageBefore).every((e) => e.t === PASS), JSON.stringify(usageSent.slice(usageBefore)));
  await chooseMode(page);
  await page.fill('#message', 'I am 20 and anxious in Dewsbury');
  await page.click('#send');
  await page.waitForSelector('.check-summary, .card, .bubble.assistant');
  check('test mode: searches carry the team marker', lastChatHeaders['x-team-test'] === PASS);
  await page.click('.team-test-stop');
  await page.waitForLoadState();
  await page.waitForTimeout(300);
  check('test mode: "Stop test mode" turns it off', !(await page.locator('.team-test-bar').count()) && await page.evaluate(() => !sessionStorage.getItem('hwlTeamTest') && window.HWL_TEAM_TEST === ''));
  const afterStop = usageSent.length;
  await page.reload();
  await page.waitForTimeout(300);
  check('test mode: ...and later events are ordinary again', usageSent.slice(afterStop).every((e) => !('t' in e)));
  await page.goto(ON + '/admin/');
  await page.waitForSelector('#app:not([hidden])');
  await page.goto(ON + '/admin/?next=https://example.org/');
  check('admin: only goes on to Admin pages after signing in', page.url().startsWith(ON + '/admin/') && await page.locator('#app').isVisible());
  await page.goto(ON + '/admin/?next=help.html');
  await page.waitForURL(/\/admin\/help\.html$/);
  check('admin: already signed in, a sign-in link goes straight on', page.url().endsWith('/admin/help.html'));
  check('admin: every page links to the Admin home and the To do list', (await page.locator('.teambar a', { hasText: 'Admin home' }).getAttribute('href')) === './' && (await page.locator('.teambar a', { hasText: 'To do' }).getAttribute('href')) === 'todo.html');
  check('admin: the word MVP is not on the help page', !(await page.content()).includes('MVP'));

  // ---------- help page ----------
  await page.goto(ON + '/admin/help.html');
  await page.waitForSelector('#data-table tbody tr');
  const schemeCount = DATA.length;
  check(`help: data table lists all ${schemeCount} schemes`, (await page.locator('#data-table tbody tr').count()) === schemeCount);
  // Worked out from the data, as the team keeps checking entries and the number goes down.
  const overdue = DATA.filter((x) => (Date.now() - Date.parse(x.lastUpdated + 'T00:00:00')) / 86400000 > 135).length;
  check(`help: overdue entries flagged (${overdue} in the data)`, (await page.locator('#data-table .pill.warn').count()) >= overdue, String(await page.locator('#data-table .pill.warn').count()));
  check('help: not-open schemes flagged', (await page.locator('#data-table .pill.bad').count()) === DATA.filter((x) => !x.open).length);
  check('help: has the key sections', (await page.locator('h2').allTextContents()).join('|').includes('Reporting a problem'));
  check('help: explains keeping the data up to date, with a request to copy', (await page.locator('h2#checks').count()) === 1 && (await page.textContent('#check-request')).includes('service check'));
  await page.click('button[data-copy="#check-request"]');
  check('help: the Copy button responds', /Cop|copy/.test(await page.textContent('button[data-copy="#check-request"]')));

  // ---------- all services page ----------
  await page.goto(ON + '/admin/services.html');
  await page.waitForSelector('.svc');
  check(`services: lists all ${ALL.length} services, including those not on the live list`, (await page.locator('.svc').count()) === ALL.length, String(await page.locator('.svc').count()));
  check('services: live list holds only included services', ALL.length > DATA.length && DATA.every((x) => x.listing.decision === 'include'));
  await page.waitForSelector('.svc .decide');
  check('services: signed in from Admin home, so decision controls shown', !(await page.locator('#signin-form').isVisible()));
  await page.selectOption('#f-listing', 'review');
  check('services: "waiting for review" filter', (await page.locator('.svc').count()) === ALL.filter((x) => x.listing.decision === 'review').length);
  check('services: waiting-for-review badge and reason shown', (await page.locator('.svc .pill.warn', { hasText: 'Waiting for review' }).count()) > 0 && (await page.locator('.svc .listing').first().textContent()).startsWith('Waiting for review:'));
  await page.click('#clear');
  await page.fill('#q', 'gambling');
  await page.waitForTimeout(300);
  const gambling = await page.locator('.svc').count();
  check('services: search narrows the list', gambling > 0 && gambling < schemeCount, String(gambling));
  check('services: search is kept in the address', page.url().includes('q=gambling'));
  await page.click('#clear');
  await page.selectOption('#f-type', 'hwl');
  check('services: HWL filter shows the HWL schemes', (await page.locator('.svc').count()) === ALL.filter((x) => x.hwlFunded).length);
  await page.goto(ON + '/admin/services.html?review=closed');
  await page.waitForSelector('.svc');
  check('services: filters restored from the address (not open)', (await page.locator('.svc').count()) === ALL.filter((x) => !x.open).length);
  check('services: edit link points at the scheme file', /\/edit\/main\/data\/services\/[a-z0-9-]+\.json$/.test(await page.locator('.svc a', { hasText: 'Edit on GitHub' }).first().getAttribute('href')));

  // ---------- log page ----------
  await page.goto(ON + '/admin/log.html');
  check('log: opens straight away, signed in from Admin home', await page.waitForSelector('#app:not([hidden])', { timeout: 5000 }).then(() => true, () => false) && !(await page.locator('#gate').isVisible()));
  check('log: unlocked, starter offer shown on an empty log', await page.waitForSelector('#starter:not([hidden])', { timeout: 5000 }).then(() => true, () => false));
  await page.click('#load-starter');
  await page.waitForSelector('#list .entry');
  check('log: starter list loaded (14 open shown, 1 done hidden)', (await page.locator('#list .entry').count()) === 14, String(await page.locator('#list .entry').count()));
  check('log: starter offer hides once loaded', !(await page.locator('#starter').isVisible()));
  const stats = await page.locator('#summary .stat').allTextContents();
  check('log: summary shows 4 open high-priority items', stats.some((s) => s.includes('High priority open') && s.startsWith('4')), stats.join(' | '));
  check('log: high priority sorted first', (await page.locator('#list .entry').first().getAttribute('class')).includes('pri-High'));

  await page.selectOption('#flt-status', 'all');
  check('log: "Everything" shows all 15', (await page.locator('#list .entry').count()) === 15);
  await page.selectOption('#flt-status', 'active');
  await page.selectOption('#flt-type', 'Action');
  check('log: type filter works', (await page.locator('#list .entry').count()) > 0 && (await page.locator('#list .entry .pill.blue').allTextContents()).every((t) => t === 'Action'));
  await page.selectOption('#flt-type', '');
  await page.fill('#flt-q', 'overdue');
  check('log: search finds the overdue entry', (await page.locator('#list .entry').count()) === 1);
  await page.fill('#flt-q', '');

  await page.fill('#by', 'TB');
  await page.selectOption('#flt-status', 'all');
  await page.selectOption('#st-2', 'In progress');
  for (let i = 0; i < 50 && (await page.inputValue('#st-2')) !== 'In progress'; i++) await page.waitForTimeout(100);
  check('log: status change saved', (await page.inputValue('#st-2')) === 'In progress');
  await page.click('#list .entry:has(#nt-2) summary');
  await page.fill('#nt-2', 'Emailed the provider');
  await page.click('#list .entry:has(#nt-2) >> text=Add note');
  await page.waitForSelector('#list .entry:has(#nt-2) .notes li >> text=Emailed the provider');
  const noteText = await page.locator('#list .entry:has(#nt-2) .notes').textContent();
  check('log: note added with the initials and a status-change line', noteText.includes('Emailed the provider') && noteText.includes('TB') && noteText.includes('In progress'), noteText);
  check('log: notes stay expanded after saving', await page.locator('#list .entry:has(#nt-2) details').evaluate((d) => d.open));

  await page.fill('#ow-3', 'Sam');
  await page.click('#list .entry:has(#ow-3) >> text=Save owner');
  await page.waitForSelector('#list .entry:has(#ow-3) .meta >> text=owner: Sam');
  check('log: owner saved', true);

  await page.click('#new');
  await page.fill('#f-title', '=HYPERLINK("x") test entry');
  await page.fill('#f-details', 'Typed: made up. Expected: a card. Got: nothing.');
  await page.selectOption('#f-type', 'Issue');
  await page.selectOption('#f-priority', 'High');
  await page.click('#form button[type=submit]');
  await page.waitForSelector('#list .entry:has-text("HYPERLINK")');
  check('log: new entry saved and listed', (await page.locator('#list .entry').count()) === 16);
  check('log: new entry form closes', !(await page.locator('#form').isVisible()));

  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const csv = fs.readFileSync(await dl.path(), 'utf8');
  check('log: CSV downloaded with a sensible name', /^support-finder-log-\d{4}-\d{2}-\d{2}\.csv$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check('log: CSV has header and 16 rows', csv.includes('"ID","Type","Title"') && csv.trim().split(/\r?\n/).length >= 17);
  check('log: CSV neutralises a leading "=" (formula injection)', csv.includes("\"'=HYPERLINK"), csv.slice(0, 200));

  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  check('log: stays unlocked on reload (this tab only)', await page.waitForSelector('#list .entry', { timeout: 5000 }).then(() => true, () => false));
  // suggested entries: offered, added in one go, note appended to #12, not offered again
  await page.waitForSelector('#suggested:not([hidden])');
  check('log: suggested entries are offered', (await page.textContent('#suggested')).includes('Data freshness') && (await page.textContent('#suggested')).includes('12 new entries'), await page.textContent('#suggested'));
  await page.selectOption('#flt-status', 'all');
  const before = await page.locator('#list .entry').count();
  await page.locator('#suggested button').first().click();
  for (let i = 0; i < 50 && (await page.locator('#list .entry').count()) !== before + 12; i++) await page.waitForTimeout(200);
  check('log: 12 suggested entries added', (await page.locator('#list .entry').count()) === before + 12);
  await page.waitForSelector('#suggested:not([hidden])');
  check('log: the urgent-support pack is still offered', (await page.textContent('#suggested')).includes('Urgent support') && (await page.textContent('#suggested')).includes('2 new entries'), await page.textContent('#suggested'));
  await page.locator('#suggested button').first().click();
  for (let i = 0; i < 50 && (await page.locator('#list .entry').count()) !== before + 14; i++) await page.waitForTimeout(200);
  check('log: 2 urgent-support entries added', (await page.locator('#list .entry').count()) === before + 14);

  await page.waitForSelector('#suggested:not([hidden])');
  check('log: the October import pack is still offered', (await page.textContent('#suggested')).includes('October 2026 import') && (await page.textContent('#suggested')).includes('22 new entries'), await page.textContent('#suggested'));
  await page.locator('#suggested button').first().click();
  await page.locator('#suggested').waitFor({ state: 'hidden' });
  for (let i = 0; i < 50 && (await page.locator('#list .entry').count()) !== before + 36; i++) await page.waitForTimeout(200);
  check('log: 22 import-check entries added', (await page.locator('#list .entry').count()) === before + 36);
  check('log: freshness entries have their details', (await page.locator('#list .entry', { hasText: 'option B: AI-assisted' }).locator('.details').textContent()).includes('15p to 35p'));
  check('log: note appended to the existing "keep the data fresh" entry', (await page.locator('#list .entry', { hasText: 'Keep the data fresh automatically' }).locator('summary').textContent()).includes('(1)'));
  await page.reload();
  await page.waitForSelector('#list .entry');
  check('log: suggestions are not offered twice', !(await page.locator('#suggested').isVisible()));

  // ---------- listing decisions on the All services page (signed in from the log, same tab) ----------
  await page.goto(ON + '/admin/services.html?listing=review&q=hub-of-hope');
  await page.waitForSelector('#signed-in:not([hidden])');
  check('decide: signed in via the log passcode in this tab', (await page.textContent('#signed-in-text')).includes('0 decisions, 0 edited services and 0 new services'), await page.textContent('#signed-in-text'));
  await page.waitForSelector('.svc .decide');
  check('decide: decision controls shown', (await page.locator('#svc-hub-of-hope .decide input[type=radio]').count()) === 4);
  check('decide: planned dates hidden until planned is chosen', !(await page.locator('#svc-hub-of-hope .planned-fields').isVisible()));
  await page.check('#svc-hub-of-hope .decide input[value=planned]');
  check('decide: choosing planned asks when it is expected', await page.locator('#exp-hub-of-hope').isVisible() && await page.locator('#chk-hub-of-hope').isVisible());
  await page.check('#svc-hub-of-hope .decide input[value=include]');
  check('decide: and hides it again for another choice', !(await page.locator('#svc-hub-of-hope .planned-fields').isVisible()));
  await page.fill('#by', '');
  await page.check('#svc-hub-of-hope input[value=exclude]');
  await page.click('#svc-hub-of-hope .decide button');
  check('decide: needs a name first', (await page.textContent('#svc-hub-of-hope .decide .msg[role=status]')).includes('name'));
  await page.fill('#by', 'TB');
  await page.click('#svc-hub-of-hope .decide button');
  check('decide: exclude needs a reason', (await page.textContent('#svc-hub-of-hope .decide .msg[role=status]')).includes('why'));
  await page.fill('#note-hub-of-hope', 'A directory, not a service');
  await page.click('#svc-hub-of-hope .decide button');
  await page.waitForSelector('#svc-hub-of-hope .pill.blue >> text=waiting to be applied');
  check('decide: saved and shown as waiting to be applied', decisions['hub-of-hope'] && decisions['hub-of-hope'].decision === 'exclude' && decisions['hub-of-hope'].by === 'TB');
  check('decide: "Saved." confirmation', (await page.textContent('#svc-hub-of-hope .decide .msg[role=status]')).includes('Saved'));
  // an incomplete service: choosing include warns that it can't go live yet
  await page.goto(ON + '/admin/services.html?q=offploy');
  await page.waitForSelector('#svc-offploy .decide');
  await page.check('#svc-offploy input[value=include]');
  check('decide: warns when an incomplete service is chosen for the live list', await page.locator('#svc-offploy .decide .msg.info').isVisible());
  await page.click('#svc-offploy .decide button');
  await page.waitForSelector('#svc-offploy .pill.blue');

  // ---------- adding a new service ----------
  await page.goto(ON + '/admin/services.html');
  await page.waitForSelector('#add-service:not([hidden])');
  await page.click('#add-service');
  await page.waitForSelector('#add-panel form');
  await page.fill('#ed-new-service-name', 'Acas Helpline');
  check('add: id made from the name', (await page.inputValue('#ed-new-service-newid')) === 'acas-helpline');
  await page.fill('#ed-new-service-newid', 'batley-job-club');
  await page.fill('#ed-new-service-organisation', 'Batley Community Centre');
  await page.fill('#ed-new-service-whoFor', 'Anyone in Batley looking for work.');
  await page.check('#ed-new-service-categories input[value="Finding work"]');
  await page.check('#ed-new-service-areas input[value=Batley]');
  check('add: the form is in three parts, all on one page for the team', (await page.locator('#add-panel .lf-part').count()) === 3 && (await page.locator('#add-panel .lf-part-title').allTextContents()).join('|') === 'Part 1: The service and who can join|Part 2: Contact and how people get in|Part 3: Activities and timetable' && (await page.locator('#add-panel .lf-steps').count()) === 0);
  // Who can use it: where they live (certain parts warns who won't see it), health, work situation, age.
  await page.locator('#ed-new-service-residence input[value=parts]').check();
  await page.locator('#ed-new-service-residence-areas input[value=Batley]').check();
  check('add: "certain parts of Kirklees" says who won\'t be shown it', (await page.textContent('#ed-new-service-residence .lf-warn')).includes("won't be shown this service") && (await page.textContent('#ed-new-service-residence .lf-warn')).includes('Dewsbury'));
  await page.locator('#ed-new-service-work input[value=yes]').check();
  await page.locator('#ed-new-service-work label:has-text("Claiming certain benefits") input').check();
  await page.locator('#ed-new-service-work-benefits label:has-text("Universal Credit, any") input').check();
  await page.fill('#ed-new-service-agemin', '18+');
  check('add: age boxes take numbers only, and fill in the words for the card', (await page.inputValue('#ed-new-service-agemin')) === '18' && (await page.inputValue('#ed-new-service-age')) === '18+');
  check('add: eligibility shows the answers from above', (await page.locator('#add-panel .lf-fromabove .lf-above').allTextContents()).join('|') === 'People living in BatleyFrom above Essential|Work situation: Claiming Universal Credit, anyFrom above Essential|Age: 18+From above Essential', (await page.locator('#add-panel .lf-fromabove .lf-above').allTextContents()).join('|'));
  // How people get in: no referral needed, so the ways in are optional.
  await page.locator('#ed-new-service-referral input[value=no]').check();
  check('add: with no referral needed, the box asks how people sign up', (await page.textContent('#add-panel [data-key=referralRoutes] .lf-lab')) === 'How people sign up or book, if they need to' && !(await page.locator('#ed-new-service-referral-who').isVisible()));
  await page.locator('#add-panel [data-key=referralRoutes] .lf-line input').first().fill('Drop in');
  check('add: the organisation box suggests organisations already listed', (await page.locator('#add-panel datalist option').count()) > 100);
  check('add: a new organisation name is accepted and shown as new', (await page.textContent('#add-panel .lf-match')).includes('new organisation'));
  await page.locator('#add-panel .lf-proj input[type=text]').first().fill('Job club');
  await page.locator('#add-panel .lf-proj textarea').first().fill('CV help and job search.');
  await page.locator('#add-panel .lf-proj fieldset[data-key=cohorts] input[value=no]').check();
  await page.locator('#add-panel .lf-plain-block .lf-dates input[type=date]').nth(2).fill('2027-02-01');
  await page.locator('#add-panel .lf-plain-block .lf-dates input[type=date]').nth(3).fill('2027-01-01');
  await page.fill('#ed-new-service-why', 'Suggested by a work coach');
  await page.click('#add-panel button[type=submit]');
  check('add: an activity that ends before it starts is caught', (await page.textContent('#add-panel .msg')).includes('ends before it starts'), await page.textContent('#add-panel .msg'));
  await page.locator('#add-panel .lf-plain-block .lf-dates input[type=date]').nth(3).fill('');
  check('add: the timetable shows once "At set times and places" is ticked', !(await page.locator('#add-panel .lf-plain-block .lf-sessions-box').isVisible()));
  await page.locator('#add-panel .lf-runs label:has-text("At set times and places") input').check();
  check('add: ...with a first time and place ready to fill in', await page.locator('#add-panel .lf-plain-block .lf-sessions-box').isVisible() && (await page.locator('#add-panel .lf-session').count()) === 1);
  const sess = page.locator('#add-panel .lf-session').first();
  await sess.getByLabel('Place', { exact: true }).fill('Batley Library');
  check('add: a place we don\'t list asks for its address and postcode', await sess.locator('.lf-newvenue').isVisible() && (await sess.getByLabel('Name of the place', { exact: true }).inputValue()) === 'Batley Library');
  await sess.getByLabel('Address', { exact: true }).fill('Market Place, Batley');
  await sess.getByLabel('Full postcode', { exact: true }).fill('WF17');
  await sess.getByLabel('Tuesday', { exact: true }).check();
  await sess.getByLabel('Tuesday: from', { exact: true }).fill('10:00');
  await sess.getByLabel('Tuesday: until', { exact: true }).fill('12:00');
  check('add: "How often" starts at every week', (await sess.getByLabel('Tuesday: how often', { exact: true }).inputValue()) === 'weekly');
  await page.click('#add-panel button[type=submit]');
  check('add: a new place needs its full postcode', (await page.textContent('#add-panel .msg')).includes('full postcode'), await page.textContent('#add-panel .msg'));
  await sess.getByLabel('Full postcode', { exact: true }).fill('wf17 5da');
  // Cohorts: each needs a name; it is labelled with it.
  await page.locator('#add-panel .lf-proj fieldset[data-key=cohorts] input[value=yes]').check();
  const grp = page.locator('#add-panel .lf-cohort').first();
  check('add: "Are there different cohorts?" Yes adds a cohort', (await page.locator('#add-panel .lf-cohort').count()) === 1 && (await grp.locator('legend').first().textContent()) === 'Cohort' && !(await page.locator('#add-panel .lf-plain-block').isVisible()));
  await page.click('#add-panel button[type=submit]');
  check('add: a cohort needs a name', (await page.textContent('#add-panel .msg')).includes('give each cohort a name'), await page.textContent('#add-panel .msg'));
  await grp.getByLabel('Name of the cohort (mandatory)', { exact: true }).fill('Cohort 1: ages 18 to 24');
  check('add: the cohort is labelled with its name', (await grp.locator('legend').first().textContent()) === 'Cohort: Cohort 1: ages 18 to 24');
  await grp.locator('fieldset[data-key=cohort-open] input[value=no]').check();
  await grp.getByLabel('Age for this cohort', { exact: true }).fill('16 to 24');
  await page.click('#add-panel button[type=submit]');
  check('add: a cohort can only narrow the service\'s age', (await page.textContent('#add-panel .msg')).includes('can only narrow'), await page.textContent('#add-panel .msg'));
  await grp.locator('button:text-is("Remove this cohort")').click();
  await page.locator('#add-panel .lf-proj fieldset[data-key=cohorts] input[value=no]').check();
  await page.fill('#ed-new-service-why', 'Suggested by a work coach');
  await page.click('#add-panel button[type=submit]');
  check('add: warns about a possible duplicate first', (await page.textContent('#add-panel .msg')).includes('may already be listed') && (await page.textContent('#add-panel .msg')).includes('Acas helpline'), await page.textContent('#add-panel .msg'));
  await page.fill('#ed-new-service-name', 'Batley Job Club');
  await page.click('#add-panel button[type=submit]');
  await page.waitForSelector('#svc-batley-job-club');
  check('add: saved to the Worker as a whole service', added['batley-job-club'] && added['batley-job-club'].service.areas.join() === 'Batley' && added['batley-job-club'].service.name === 'Batley Job Club');
  const np = added['batley-job-club'].service.projects;
  check('add: the activity and time and place are saved with ids made from their names, the start date, the day and times, and the new place written out', np.length === 1 && np[0].id === 'job-club' && np[0].runsFrom === '2027-02-01' && !np[0].runsTo && np[0].runs.join() === 'set' && JSON.stringify(np[0].sessions) === JSON.stringify([{ id: 'batley-library-tue', venue: { name: 'Batley Library', address: 'Market Place, Batley', postcode: 'WF17 5DA' }, days: ['tue'], start: '10:00', end: '12:00' }]), JSON.stringify(np));
  const ns = added['batley-job-club'].service;
  check('add: the new answers are saved: where they live, work situation, age and referral', JSON.stringify(ns.residence) === '{"scope":"parts","areas":["Batley"]}' && JSON.stringify(ns.work) === '{"needed":"yes","situations":["benefits"],"benefits":["Universal Credit, any"]}' && ns.ageMin === 18 && ns.ageMax === null && ns.age === '18+' && JSON.stringify(ns.referral) === '{"needed":"no"}' && ns.selfReferral.allowed === 'yes', JSON.stringify({ r: ns.residence, w: ns.work, a: [ns.ageMin, ns.ageMax, ns.age], rf: ns.referral, sr: ns.selfReferral }));
  check('add: listed as new, with the "new" filter on', (await page.locator('.svc').count()) === 1 && (await page.inputValue('#f-listing')) === 'new' && (await page.locator('#svc-batley-job-club .pill.blue', { hasText: 'New: not yet in the data' }).count()) === 1);
  check('add: can be decided on like any other', (await page.locator('#svc-batley-job-club .decide input[type=radio]').count()) === 4);
  await page.check('#svc-batley-job-club input[value=include]');
  await page.click('#svc-batley-job-club .decide button');
  await page.waitForSelector('#svc-batley-job-club .pill.blue >> text=waiting to be applied');
  check('add: decision recorded for the new service', decisions['batley-job-club'] && decisions['batley-job-club'].decision === 'include');
  await page.click('#svc-batley-job-club .edit-open button:has-text("Edit details")');
  await page.waitForSelector('#svc-batley-job-club form');
  check('add: editing a new service starts from what was saved', (await page.inputValue('#ed-batley-job-club-whoFor')) === 'Anyone in Batley looking for work.');
  await page.fill('#ed-batley-job-club-phone', '01924 000000');
  await page.click('#svc-batley-job-club form button[type=submit]');
  await page.waitForSelector('#svc-batley-job-club .msg.ok');
  check('add: edits to a new service update it, not a separate edit', added['batley-job-club'].service.phone === '01924 000000' && !edits['batley-job-club']);
  check('add: summary counts new services', (await page.locator('#summary .stat').allTextContents()).some((x) => x.startsWith('1') && x.includes('new services waiting to be added')));
  await page.reload();
  await page.waitForSelector('#svc-batley-job-club');
  check('add: still there after reloading (from the Worker)', (await page.locator('#svc-batley-job-club').count()) === 1);
  page.once('dialog', (d) => d.accept());
  await page.click('#svc-batley-job-club button:has-text("Discard this new service")');
  await page.waitForSelector('#svc-batley-job-club', { state: 'detached' });
  check('add: a new service can be discarded', !added['batley-job-club']);
  delete decisions['batley-job-club'];

  // ---------- review queue: every service waiting for review, one after another ----------
  await page.goto(ON + '/admin/services.html');
  await page.waitForSelector('#open-queue:not([hidden])');
  // Waiting for review in the data, less the two decided above (Hub of Hope and Offploy), which wait to be applied.
  const qWant = ALL.filter((x) => x.listing.decision === 'review' && !decisions[x.id]).length;
  check('queue: button counts what nobody has decided', (await page.textContent('#open-queue')) === 'Review queue (' + qWant + ')', await page.textContent('#open-queue'));
  await page.click('#open-queue');
  await page.waitForSelector('#queue-panel .q-item');
  check('queue: lists each of them once', (await page.locator('#queue-panel .q-item').count()) === qWant, String(await page.locator('#queue-panel .q-item').count()));
  check('queue: decided services are left out', (await page.locator('#q-hub-of-hope').count()) === 0 && (await page.locator('#q-offploy').count()) === 0);
  check('queue: says why it is waiting', (await page.textContent('#q-iask-immigration-asylum .q-facts')).includes("Why it's waiting"));
  check('queue: first choice has focus', await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('q-choice')));
  await page.click('#q-iask-immigration-asylum .q-exclude');
  check('queue: chosen button is pressed', (await page.getAttribute('#q-iask-immigration-asylum .q-exclude', 'aria-pressed')) === 'true' && (await page.getAttribute('#q-iask-immigration-asylum .q-include', 'aria-pressed')) === 'false');
  await page.click('#q-iask-immigration-asylum button:has-text("Save and go to the next")');
  check('queue: exclude needs a reason', (await page.textContent('#q-iask-immigration-asylum .msg[role=status]')).includes('why'));
  await page.click('#q-iask-immigration-asylum .q-planned');
  check('queue: planned asks when it is expected', await page.locator('#qe-iask-immigration-asylum').isVisible());
  await page.click('#q-iask-immigration-asylum .q-exclude');
  check('queue: and hides it again', !(await page.locator('#qe-iask-immigration-asylum').isVisible()));
  await page.fill('#qn-iask-immigration-asylum', 'Advice only, no employment offer');
  await page.click('#q-iask-immigration-asylum button:has-text("Save and go to the next")');
  await page.waitForSelector('#q-iask-immigration-asylum.done');
  check('queue: saved as a team decision', decisions['iask-immigration-asylum'] && decisions['iask-immigration-asylum'].decision === 'exclude' && decisions['iask-immigration-asylum'].note === 'Advice only, no employment offer' && decisions['iask-immigration-asylum'].by === 'TB');
  check('queue: stays in view, marked as saved', (await page.textContent('#q-iask-immigration-asylum')).includes('Saved: Exclude completely'));
  check('queue: count and button go down', (await page.textContent('#queue-panel .count')).includes((qWant - 1) + ' service') && (await page.textContent('#open-queue')) === 'Review queue (' + (qWant - 1) + ')');
  check('queue: focus moves to the next service', await page.evaluate(() => { const a = document.activeElement; return Boolean(a && a.classList.contains('q-choice') && !a.closest('.q-item').classList.contains('done')); }));
  check('queue: the service card shows the decision too', (await page.locator('#svc-iask-immigration-asylum .pill.blue', { hasText: 'waiting to be applied' }).count()) === 1);
  await page.click('#queue-panel button:has-text("Close")');
  check('queue: closes', await page.locator('#queue-panel').isHidden());
  delete decisions['iask-immigration-asylum'];

  await page.goto(ON + '/admin/services.html?decision=pending');
  await page.waitForSelector('.svc');
  check('decide: "waiting to be applied" filter shows both decisions', (await page.locator('.svc').count()) === 2, String(await page.locator('.svc').count()));
  const sStats = await page.locator('#summary .stat').allTextContents();
  check('decide: summary counts decisions waiting to be applied', sStats.some((x) => x.startsWith('2') && x.includes('waiting to be applied')), sStats.join(' | '));
  const [dd] = await Promise.all([page.waitForEvent('download'), page.click('#export-decisions')]);
  const saved = JSON.parse(fs.readFileSync(await dd.path(), 'utf8'));
  check('decide: decisions download for apply-decisions', saved.decisions['offploy'].decision === 'include' && saved.decisions['hub-of-hope'].decision === 'exclude' && 'edits' in saved);

  // ---------- editing a service's details ----------
  await page.goto(ON + '/admin/services.html?q=offploy');
  await page.waitForSelector('#svc-offploy .edit-open button');
  await page.click('#svc-offploy .edit-open button');
  await page.waitForSelector('#svc-offploy form.edit-form');
  check('edit: form starts from the data', (await page.inputValue('#ed-offploy-name')) === "Offploy" && (await page.inputValue('#ed-offploy-level')) === 'national');
  check('edit: "To be completed" boxes highlighted', (await page.locator('#svc-offploy .edit .tbc').count()) >= 3, String(await page.locator('#svc-offploy .edit .tbc').count()));
  await page.click('#svc-offploy form.edit-form button[type=submit]');
  check('edit: nothing changed is caught', (await page.textContent('#svc-offploy .edit .msg')).includes('Nothing has changed'));
  await page.fill('#ed-offploy-phone', '01484 000000');
  await page.fill('#ed-offploy-whoFor', 'Adults in Kirklees with complex needs.');
  await page.check('#ed-offploy-areas input[value=Batley]');
  await page.locator('#svc-offploy .lf-proj textarea').first().fill('One-to-one key worker support.');
  check('edit: changed questions are marked', (await page.locator('#svc-offploy .lf-field.changed').count()) >= 2 && (await page.locator('#svc-offploy .lf-projects-box.changed').count()) === 1);
  await page.click('#svc-offploy form.edit-form button[type=submit]');
  check('edit: needs a reason', (await page.textContent('#svc-offploy .edit .msg')).includes('what changed'));
  await page.fill('#ed-offploy-why', 'Phoned the provider');
  await page.check('#ed-offploy-checked');
  await page.click('#svc-offploy form.edit-form button[type=submit]');
  await page.waitForSelector('#svc-offploy .waiting');
  const sent = edits['offploy'];
  check('edit: ticking an area keeps the existing order and adds it last', JSON.stringify(sent.changes.areas) === JSON.stringify([...ALL.find((x) => x.id === 'offploy').areas, 'Batley']), JSON.stringify(sent.changes.areas));
  check('edit: categories untouched are not sent (order kept)', !('categories' in sent.changes));
  check('edit: only the changed fields are sent, with what the data said', sent && Object.keys(sent.changes).sort().join() === 'areas,phone,projects,whoFor' && sent.before.phone === null && sent.checked === true && sent.by === 'TB', JSON.stringify(sent && sent.changes));
  check('edit: waiting changes shown, old and new', (await page.textContent('#svc-offploy .waiting')).includes('01484 000000') && (await page.locator('#svc-offploy .waiting del').count()) === 4);
  check('edit: badge says it is waiting to be applied', (await page.locator('#svc-offploy .pill.blue', { hasText: 'Details edited by TB' }).count()) === 1);
  await page.click('#svc-offploy .edit-open button');
  await page.waitForSelector('#svc-offploy form.edit-form');
  check('edit: editing again starts from the waiting changes', (await page.inputValue('#ed-offploy-phone')) === '01484 000000');
  await page.click('#svc-offploy .edit button:has-text("Cancel")');
  await page.goto(ON + '/admin/services.html?decision=edited');
  await page.waitForSelector('.svc');
  check('edit: "details edited" filter', (await page.locator('.svc').count()) === 1);
  page.once('dialog', (d) => d.accept());
  await page.click('#svc-offploy .waiting button');
  await page.waitForSelector('#svc-offploy .waiting', { state: 'detached' });
  check('edit: waiting changes can be discarded', !edits['offploy']);

  // ---------- "Update from text or a document" ----------
  await page.goto(ON + '/admin/services.html?q=offploy');
  await page.waitForSelector('#svc-offploy .edit-open button');
  await page.click('#svc-offploy .edit-open button:has-text("Update from text or a document")');
  await page.waitForSelector('#svc-offploy .decide.extract');
  await page.click('#svc-offploy .decide.extract button:has-text("Read it")');
  check('extract: needs text or a document', (await page.textContent('#svc-offploy .decide.extract .msg')).includes('Paste some text'));
  await page.fill('#ex-text-offploy', 'Some notes from the provider.');
  await page.setInputFiles('#ex-file-offploy', path.join(__dirname, 'fixtures', 'briefing-note.docx'));
  await page.fill('#ex-source-offploy', 'Briefing note, Dec 2026');
  await page.click('#svc-offploy .decide.extract button:has-text("Read it")');
  await page.waitForSelector('#svc-offploy .decide.extract .suggest');
  const xs = extractSent[extractSent.length - 1];
  check('extract: sends the service, the venues and the source', xs.service.id === 'offploy' && Array.isArray(xs.venues) && xs.venues.length > 0 && xs.source === 'Briefing note, Dec 2026');
  check('extract: a Word document is turned into text and sent with the pasted text', xs.text.startsWith('Some notes from the provider.') && xs.text.includes('New phone number: 01484 111222') && xs.text.includes('Day\tTuesday') && !xs.file, JSON.stringify(xs.text));
  check('extract: suggestions shown, old and new, with where they came from', (await page.locator('#svc-offploy .suggest li').count()) === 2 && (await page.textContent('#svc-offploy .suggest')).includes('01484 111222') && (await page.textContent('#svc-offploy .suggest')).includes('From the source'));
  check('extract: "couldn\'t use" listed', (await page.textContent('#svc-offploy .not-used')).includes('Example on Facebook'));
  check('extract: warns when it may be about another service', (await page.textContent('#svc-offploy .decide.extract')).includes('It names a different town'));
  await page.uncheck('#ex-offploy-cost');
  await page.click('#svc-offploy .decide.extract button:has-text("Put the ticked changes")');
  await page.waitForSelector('#svc-offploy form.edit-form');
  check('extract: the ticked change is put into Edit details', (await page.inputValue('#ed-offploy-phone')) === '01484 111222');
  check('extract: an unticked change is left out', (await page.locator('#svc-offploy .lf-field.changed').count()) === 1, String(await page.locator('#svc-offploy .lf-field.changed').count()));
  check('extract: "what changed and why" says where it came from', (await page.inputValue('#ed-offploy-why')).startsWith('From Briefing note, Dec 2026 (read with Claude): Phone'));
  check('extract: "checked as current" is not ticked for you', !(await page.isChecked('#ed-offploy-checked')));
  await page.click('#svc-offploy form.edit-form button[type=submit]');
  await page.waitForSelector('#svc-offploy .waiting');
  check('extract: saved as an ordinary edit', edits['offploy'] && edits['offploy'].changes.phone === '01484 111222' && !('cost' in edits['offploy'].changes) && edits['offploy'].checkedWith == null, JSON.stringify(edits['offploy']));
  page.once('dialog', (d) => d.accept());
  await page.click('#svc-offploy .waiting button');
  await page.waitForSelector('#svc-offploy .waiting', { state: 'detached' });

  // ---------- organisations ----------
  await page.click('#open-orgs');
  await page.waitForSelector('#orgs-panel:not([hidden]) .org');
  check('orgs: the panel lists organisations', (await page.locator('#orgs-panel details.org').count()) > 0);
  // Any organisation will do (the real ones get combined and renamed over time).
  const pj = page.locator('#orgs-panel details.org').first();
  await pj.locator('summary').click();
  await pj.locator('textarea').first().fill('A theatre company. Runs Healthy Working Life projects.');
  await pj.locator('textarea').last().fill('Same organisation');
  await pj.locator('button:has-text("Save organisation changes")').click();
  check('orgs: an overview mentioning Healthy Working Life is refused (it belongs on the service)', (await pj.locator('.msg').textContent()).includes('Healthy Working Life'));
  await pj.locator('textarea').first().fill('');
  const target = await pj.locator('select option').nth(1).getAttribute('value');
  const targetName = await pj.locator('select option').nth(1).textContent();
  await pj.locator('select').selectOption(target);
  page.once('dialog', (d) => d.accept());
  await pj.locator('button:has-text("Save organisation changes")').click();
  await page.waitForSelector('#orgs-panel .waiting');
  const oc = Object.values(orgs)[0];
  check('orgs: the waiting count includes organisation changes', /1 organisation change waiting/.test(await page.textContent('#apply-pending').catch(() => '')) || !(await page.locator('#apply-now').isVisible()));
  check('orgs: combining is saved as a change waiting to be applied', oc && oc.changes.mergeInto === target && oc.by === 'TB' && (await page.textContent('#orgs-panel .waiting')).includes('combine into ' + targetName), JSON.stringify(orgs));
  page.once('dialog', (d) => d.accept());
  await page.click('#orgs-panel .waiting button:has-text("Discard")');
  await page.waitForSelector('#orgs-panel .waiting', { state: 'detached' });
  check('orgs: a waiting organisation change can be discarded', !Object.keys(orgs).length);
  await page.click('#orgs-panel button:has-text("Close organisations")');

  // ---------- venues ----------
  await page.click('#open-venues');
  await page.waitForSelector('#venues-panel:not([hidden]) .venue');
  check('venues: the panel lists venues and postcodes shared by more than one venue', (await page.locator('#venues-panel details.venue').count()) > 0 && (await page.textContent('#venues-panel')).includes('postcodes shared by more than one venue'));
  await page.fill('#venue-q', 'WF12 8DJ');
  check('venues: search finds venues by postcode', (await page.locator('#venues-panel details.venue').count()) >= 3);
  const ev = page.locator('#venues-panel details.venue').first();
  await ev.locator('summary').click();
  await ev.locator('select').selectOption({ index: 1 });
  await ev.locator('textarea').last().fill('Same building');
  page.once('dialog', (d) => d.accept());
  await ev.locator('button:has-text("Save venue changes")').click();
  await page.waitForSelector('#venues-panel .waiting');
  const vc = Object.values(venueEdits)[0];
  check('venues: combining is saved as a change waiting to be applied', vc && vc.changes.mergeInto && vc.by === 'TB' && (await page.textContent('#venues-panel .waiting')).includes('combine into'), JSON.stringify(venueEdits));
  page.once('dialog', (d) => d.accept());
  await page.click('#venues-panel .waiting button:has-text("Discard")');
  await page.waitForSelector('#venues-panel .waiting', { state: 'detached' });
  check('venues: a waiting venue change can be discarded', !Object.keys(venueEdits).length);
  await page.click('#venues-panel button:has-text("Close venues")');

  // ---------- "Apply changes now": what the last run couldn't apply ----------
  // Offploy is chosen for the live list (above) but its details still say "To be completed", so the run sets it aside.
  const ranAt = new Date().toISOString(); // after the decisions above, so what they set aside still counts
  const lastRun = { id: 9, status: 'completed', conclusion: 'success', created: ranAt, updated: ranAt, title: 'Apply team changes and put them live (from the All services page, TB)', url: 'https://github.com/run' };
  const waitingNow = async () => Number(((await page.textContent('#apply-pending')).match(/^(\d+) services? ha/) || [0, 0])[1]);
  applyStatus = { on: true, apply: lastRun, site: null, worker: null, report: { run: 9, setAside: [] } };
  await page.reload();
  await page.waitForSelector('#apply-now:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#apply-pending').textContent.length > 0);
  const waitBefore = await waitingNow();
  applyStatus = { ...applyStatus, report: { run: 9, setAside: [{ kind: 'service', id: 'offploy', name: "Offploy", by: 'TB', why: 'chosen to go on the live list, but its details still say "To be completed"' }] } };
  await page.reload();
  await page.waitForSelector('#apply-aside:not([hidden])');
  const asideText = await page.textContent('#apply-aside');
  check('apply: what the last run couldn\'t apply is listed, with why', asideText.includes('1 change couldn\u2019t be applied') && asideText.includes("Offploy") && asideText.includes('To be completed'), asideText);
  check('apply: those aren\'t counted as waiting', (await waitingNow()) === waitBefore - 1 && (await page.textContent('#apply-pending')).includes('couldn\u2019t be applied'), waitBefore + " / " + (await page.textContent('#apply-pending')));
  {
    // Saving an edit updates the count beside "Apply changes now" straight away (it used to wait for a reload).
    await page.goto(ON + '/admin/services.html#svc-sound-steps-2');
    await page.waitForSelector('#svc-sound-steps-2 .edit-open button');
    await page.waitForFunction(() => /^\d+ services? ha|Nothing waiting/.test(document.querySelector('#apply-pending').textContent));
    const before = await waitingNow();
    await page.click('#svc-sound-steps-2 .edit-open button:has-text("Edit details")');
    await page.waitForSelector('#svc-sound-steps-2 form');
    await page.fill('#ed-sound-steps-2-phone', '01924 000123');
    await page.fill('#ed-sound-steps-2-why', 'Phoned them');
    await page.click('#svc-sound-steps-2 form button[type=submit]');
    await page.waitForSelector('#svc-sound-steps-2 .msg.ok');
    check('apply: saving an edit counts it beside "Apply changes now" at once', (await waitingNow()) === before + 1, before + ' / ' + (await page.textContent('#apply-pending')));
    delete edits['sound-steps-2'];
  }
  await page.click('#apply-aside a:has-text("Offploy")');
  check('apply: the link opens that service', await page.locator('#svc-offploy details').evaluate((d) => d.open).catch(() => false));
  applyStatus = null;
  // ---------- "Checked with the provider" filter ----------
  const soon = new Date(Date.now() + 20 * 864e5).toISOString();
  const ago = (d) => new Date(Date.now() - d * 864e5).toISOString();
  providerLinks = [
    { id: 'my-way-forward', token: 'a'.repeat(32), contact: 'Sam', by: 'TB', created: ago(3), expires: soon, replies: [] },
    { id: 'acas-helpline', token: 'b'.repeat(32), contact: 'Jo', by: 'TB', created: ago(3), expires: soon, replies: [{ name: 'Jo', t: ago(1), allCorrect: true, note: '', changes: {} }] },
  ];
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#signed-in').hidden);
  await page.click('#clear');
  const shown = async (v) => { await page.selectOption('#f-provider', v); return page.locator('.svc').evaluateAll((a) => a.map((e) => e.id.slice(4))); };
  let ids = await shown('sent');
  check('provider filter: sent shows the services with a review link', ids.length === 2 && ids.includes('my-way-forward') && ids.includes('acas-helpline'), ids.join());
  ids = await shown('no-reply');
  check('provider filter: sent, no reply yet', ids.length === 1 && ids[0] === 'my-way-forward', ids.join());
  ids = await shown('replied');
  check('provider filter: replied', ids.length === 1 && ids[0] === 'acas-helpline', ids.join());
  ids = await shown('reply-waiting');
  check('provider filter: a reply the team hasn\'t dealt with yet', ids.length === 1 && ids[0] === 'acas-helpline', ids.join());
  await page.click('#svc-acas-helpline summary');
  await page.waitForSelector('#svc-acas-helpline .provider .reply');
  check('all services: a provider\'s reply comes with a pilot invitation to copy', (await page.locator('#svc-acas-helpline .provider button:text-is("Copy a pilot invitation email")').count()) === 1);
  ids = await shown('not-sent');
  const liveNot = await shown('live-not-sent');
  check('provider filter: not sent leaves those two out, and live-not-sent is part of it', !ids.includes('my-way-forward') && !ids.includes('acas-helpline') && liveNot.length > 0 && liveNot.length < ids.length && liveNot.every((i) => ids.includes(i)), ids.length + ' / ' + liveNot.length);
  check('provider filter: kept in the address', new URL(page.url()).searchParams.get('provider') === 'live-not-sent');
  await page.selectOption('#f-provider', '');
  providerLinks = [];

  // ---------- Across Kirklees (commissioner view) ----------
  await page.goto(ON + '/admin/commissioner.html');
  await page.waitForSelector('#stats .stat');
  const cmStats = await page.locator('#stats .stat').allTextContents();
  check('across: counts the live list (services, sessions, venues)', cmStats.length === 5 && Number(cmStats[0].match(/\d+/)[0]) > 100, cmStats.join(' | '));
  await page.selectOption('#f-group', 'women');
  const womenCount = Number((await page.locator('#stats .stat').first().textContent()).match(/\d+/)[0]);
  check('across: the "Who it\'s for" filter narrows the services', womenCount < Number(cmStats[0].match(/\d+/)[0]), String(womenCount));
  await page.click('#f-reset');
  await page.check('#f-grant');
  await page.click('#tab-list');
  const grantShown = await page.locator('#view-list').textContent();
  require(path.join(__dirname, '..', 'site', 'listing-logic.js'));
  // Only those on show today: a grant project whose referrals have closed (Audio Boost, from 17 December 2026) isn't.
  const grantLive = DATA.filter((x) => globalThis.LISTING.GRANT_PROJECTS.includes(x.id) && globalThis.LISTING.isShown(x));
  check('across: "grant projects only" shows the grant projects on the live list and nothing else', Number((await page.locator('#stats .stat').first().textContent()).match(/\d+/)[0]) === grantLive.length && grantLive.every((x) => grantShown.includes(x.name)) && !grantShown.includes('Acas'), String(grantLive.length) + ' ' + (await page.locator('#stats .stat').first().textContent()));
  await page.click('#f-reset');
  await page.click('#tab-week');
  check('across: the timetable has a column for each day and lists what has no day yet', (await page.locator('#view-week .cm-day').count()) === 7 && (await page.textContent('#view-week')).includes('No day given'));
  await page.click('#tab-wards');
  check('across: by ward shows services with no venue separately, never as a gap', (await page.textContent('#view-wards')).includes('(No venue given)'));
  await page.click('#tab-gaps');
  check('across: says how much data is still to collect', /services haven't ticked who they're for/.test(await page.textContent('#view-gaps')));
  const [cmDl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const cmCsv = fs.readFileSync(await cmDl.path(), 'utf8');
  check('across: the timetable downloads as a spreadsheet, one row per session', cmCsv.startsWith('"Service","Organisation"') && cmCsv.split('\r\n').length > 100);
  await page.goto(ON + '/admin/services.html?decision=pending');
  await page.waitForSelector('.svc');
  const [dc] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const csv2 = fs.readFileSync(await dc.path(), 'utf8');
  check('decide: CSV includes the live list and team decision', csv2.includes('"Live list"') && csv2.includes('"Exclude completely"'), csv2.slice(0, 600));
  await page.click('#lock');
  await page.waitForURL(/\/admin\/\?next=services\.html/);
  check('decide: signing out goes back to Admin home to sign in', await page.locator('#gate').isVisible() && (await page.locator('.decide').count()) === 0);
  await page.goto(ON + '/admin/log.html');
  await page.waitForURL(/\/admin\/\?next=log\.html$/);
  check('log: signed out, the log asks you to sign in first', await page.locator('#gate').isVisible());
  await page.fill('#pass', PASS);
  await page.click('#unlock');
  await page.waitForURL(/\/admin\/log\.html$/);
  check('log: after signing in you are taken back to the log', await page.waitForSelector('#app:not([hidden])', { timeout: 5000 }).then(() => true, () => false));

  await page.click('#lock');
  await page.waitForURL(/\/admin\/\?next=log\.html$/);
  check('log: lock returns to the sign-in', await page.locator('#gate').isVisible());
  await page.reload();
  check('log: still locked after reload', await page.locator('#gate').isVisible() && !(await page.locator('#app').isVisible()));

  // ---------- User feedback review page ----------
  await page.goto(ON + '/admin/feedback.html');
  await page.waitForURL(/\/admin\/\?next=feedback\.html$/);
  await page.fill('#pass', 'wrong');
  await page.click('#unlock');
  await page.waitForTimeout(200);
  check('review: wrong passcode refused', (await page.textContent('#gate-msg')).includes("don't match") && !(await page.locator('#app').isVisible()));
  await page.fill('#pass', FB_PASS);
  await page.click('#unlock');
  await page.waitForURL(/\/admin\/feedback\.html$/);
  await page.waitForSelector('#app:not([hidden])');
  check('review: team bar marks the page', (await page.locator('.teambar a[aria-current="page"]').textContent()) === 'Feedback and usage');
  check('review: starts at "Since live testing started", showing delivery partners and the public', (await page.inputValue('#period')) === 'live' && (await page.inputValue('#source')) === 'real');
  await page.selectOption('#period', '30');
  await page.waitForSelector('#usage .stat');
  const usStats = await page.locator('#usage > .summary .stat b').allTextContents();
  check('review: usage shows real use only', usStats[2] === '4', usStats.join());
  check('review: the team testing AI cost is noted under real use', (await page.textContent('#usage')).includes('Admin team testing in this period used another 2 AI calls'));
  const fbStats = await page.locator('#summary .stat b').allTextContents();
  check('review: totals (75% helpful, 3 yes, 1 no, 1 listing problem, 1 missing)', fbStats.slice(0, 5).join() === '75%,3,1,1,1', fbStats.join());
  check('review: list hides plain Yes answers', (await page.locator('#list .entry').count()) === 3);
  check('review: team test feedback is not in the real list', !(await page.textContent('#list')).includes('Team test entry'));
  await page.selectOption('#source', 'team');
  check('review: "Admin team testing" shows only test mode feedback, labelled', (await page.locator('#list .entry').count()) === 1 && (await page.textContent('#list')).includes('Team test entry') && (await page.locator('#list .pill:text-is("Team test")').count()) === 1);
  check('review: ...and only test mode usage', (await page.locator('#usage > .summary .stat b').allTextContents())[2] === '2' && (await page.textContent('#usage')).includes('Showing Admin team testing only'));
  await page.selectOption('#source', 'real');
  check('review: shows scheme names, not ids', (await page.textContent('#list')).includes('My Way Forward'));
  const sugText = await page.locator('#list .entry:has(#st-6)').textContent();
  check('review: a suggestion shows who sent it and the details they gave', sugText.includes('Someone from the service') && sugText.includes('6 details') && sugText.includes('Peer group: Where and when: Jo Cox House, Tuesdays 1pm to 3pm.') && sugText.includes('Women') && !sugText.includes('[object Object]') && sugText.includes('Test Trust') && sugText.includes('01924 000000') && sugText.includes('No, needs a referral') && sugText.includes('Employers'), sugText);
  await page.locator('#list .entry').first().locator('select').selectOption('Actioned');
  await page.waitForTimeout(200);
  check('review: status change is saved', fbStore.find((x) => x.id === 6).status === 'Actioned');
  const fbDl = page.waitForEvent('download');
  await page.click('#export');
  check('review: CSV download', (await fbDl).suggestedFilename().endsWith('.csv'));
  await page.selectOption('#flt-kind', 'provider');
  await page.selectOption('#flt-status', '');
  check('review: filter for services sent in by the service itself', (await page.locator('#list .entry').count()) === 1);
  await page.locator('#list .entry:has(#st-6) button:text-is("Start a new listing from this")').click();
  await page.waitForSelector('#add-panel:not([hidden]) form.edit-form');
  const draftVal = (k) => page.locator('#add-panel #' + CSS_ID('ed-new-service-' + k)).inputValue();
  check('review: "Start a new listing" opens Add a service on All services, filled in from the suggestion', (await draftVal('name')) === 'A test service' && (await draftVal('organisation')) === 'Test Trust' && (await draftVal('phone')) === '01924 000000' && (await draftVal('newid')) === 'a-test-service' && (await page.locator('#add-panel .from-suggestion').isVisible()) && (await draftVal('why')).includes('feedback #6'));
  check('review: the draft is used once and not left in the browser', await page.evaluate(() => sessionStorage.getItem('hwl-listing-draft') === null));
  await page.locator('#add-panel button:text-is("Cancel")').click();

  // ---------- one sign-in for every Admin page ----------
  check('one sign-in: team bar says signed in', (await page.textContent('.teambar .team-auth')).includes('Signed in'));
  await page.goto(ON + '/admin/log.html');
  check('one sign-in: the log opens without asking again', await page.waitForSelector('#app:not([hidden])', { timeout: 5000 }).then(() => true, () => false) && !(await page.locator('#gate').isVisible()));
  await page.goto(ON + '/admin/services.html');
  check('one sign-in: All services is signed in without asking again', await page.waitForSelector('#signed-in:not([hidden])', { timeout: 5000 }).then(() => true, () => false));
  await page.goto(ON + '/admin/help.html');
  check('one sign-in: the help page shows it too', (await page.textContent('.teambar .team-auth')).includes('Signed in'));
  await page.click('.teambar .team-auth button');
  await page.waitForURL(/\/admin\/\?next=help\.html$/);
  check('one sign-in: signing out in the team bar goes back to sign in', (await page.textContent('.teambar .team-auth')).includes('Not signed in') && await page.locator('#gate').isVisible());
  await page.goto(ON + '/admin/feedback.html');
  await page.waitForURL(/\/admin\/\?next=feedback\.html$/);
  check('one sign-in: ...and signs out of every page', await page.locator('#gate').isVisible() && !(await page.locator('#app').isVisible()));
  check('one sign-in: the sign-in box explains it is one sign-in for all pages', (await page.textContent('#gate')).includes('One sign-in for all the Admin pages'));
  await page.fill('#pass', FB_PASS);
  await page.click('#unlock');
  await page.waitForURL(/\/admin\/feedback\.html$/);
  await page.waitForSelector('#app:not([hidden])');
  await page.click('#lock');
  await page.waitForURL(/\/admin\/\?next=feedback\.html$/);
  check('review: lock returns to the sign-in', await page.locator('#gate').isVisible());

  // ---------- feedback switched off on the Worker ----------
  feedbackFlag = false;
  await page.goto(ON + '/');
  await page.waitForTimeout(300);
  await page.fill('#message', 'I am 20 and anxious in Dewsbury');
  await chooseMode(page);
  await page.click('#send');
  await showCards(page);
  check('feedback off: no card link, no helpful buttons, no Tell us links', (await page.locator('.fb-card, .fb-reply, .fb-helpful').count()) === 0);
  check('feedback off: "Suggest a service" hidden', !(await page.locator('#suggest-btn').isVisible()));
  feedbackFlag = true;

  // ---------- feedback in Urdu (right to left) ----------
  await page.goto(ON + '/?lang=ur');
  await page.waitForSelector('#suggest-btn:not([hidden])');
  await page.fill('#message', 'I am 20 and anxious in Dewsbury');
  await chooseMode(page);
  await page.click('#send');
  await showCards(page);
  await page.waitForSelector('.card .fb-card .linkish');
  await page.locator('.card .fb-card .linkish').first().click();
  await page.locator('#suggest-btn').click();
  const urCard = page.locator('form.fb-card-form').first();
  await urCard.waitFor();
  const dirs = await page.evaluate(() => [...document.querySelectorAll('form.fb-card-form, #suggest-panel form.fb-gap-form')].map((f) => getComputedStyle(f).direction));
  check('feedback in Urdu: the forms are laid out right to left', dirs.length === 2 && dirs.every((d) => d === 'rtl'), dirs.join());
  check('feedback in Urdu: the wording is in Urdu and the scheme name stays in English', (await page.locator('.card .fb-card .linkish').first().textContent()) === 'اس اندراج میں مسئلے کی اطلاع دیں' && (await urCard.locator('legend [lang="en"]').textContent()) === 'My Way Forward');
  const newKeys = ['answerHint', 'answerPreferNot', 'answerContinue', 'answerNeedOne', 'checkTitleSelf', 'checkTitleStaff', 'checkIntro', 'checkYes', 'checkNo', 'checkFix', 'checkThanks'];
  const untranslated = await page.evaluate((keys) => keys.filter((k) => /[A-Za-z]{3}/.test(window.I18N.t(k))), newKeys);
  check('answers and check in Urdu: all the new wording is translated', untranslated.length === 0, untranslated.join());
  const tickBox = await urCard.locator('input[type=checkbox]').first().boundingBox();
  const tickText = await urCard.locator('.fb-tick label span').first().boundingBox();
  check('feedback in Urdu: tick boxes sit on the right of their labels', tickBox.x > tickText.x, JSON.stringify([tickBox, tickText]));

  // ---------- "Have we understood you?": something's not right ----------
  await page.goto(ON + '/');
  await page.fill('#message', 'I am 20 and anxious in Dewsbury');
  await chooseMode(page);
  await page.click('#send');
  await page.waitForSelector('.check-summary');
  await page.locator('.check-summary .check-actions .btn.secondary').click();
  check('check: "Something\'s not right" asks what was wrong and moves to the message box', await page.locator('.check-fix').isVisible() && await page.evaluate(() => document.activeElement.id === 'message'));
  await page.fill('#message', 'I am 40, not 20');
  await page.click('#send');
  await page.waitForSelector('.check-summary >> nth=1');
  const fixed = lastChat.messages;
  check('check: the correction is sent with a note that the summary was not right, and no services were shown', fixed.length === 3 && fixed[1].role === 'assistant' && fixed[1].content.includes('aged 20; anxious') && fixed[1].content.includes('no services were shown') && !fixed[1].content.includes('Services shown') && fixed[2].content === 'I am 40, not 20', JSON.stringify(fixed));
  check('check: the first summary can no longer be answered, and the new one is checked again', (await page.locator('.check-summary').first().locator('.check-actions, .check-fix').count()) === 0 && (await page.locator('.check-summary').nth(1).locator('.check-actions').count()) === 1 && (await page.locator('.card').count()) === 0);
  check('usage: summary "changed" counted', usageSent.some((e) => e.e === 'summary' && e.k === 'changed'));
  await page.locator('.check-summary').nth(1).locator('.btn.primary').click();
  await page.waitForSelector('.card');
  check('check: after a yes, cards show', (await page.locator('.card').count()) === 1);

  // ---------- feedback forms at the largest text size, high contrast, phone width ----------
  await page.setViewportSize({ width: 375, height: 800 });
  for (const q of ['?size=3&contrast=high', '?lang=ur&size=3']) {
    await page.goto(ON + '/' + q);
    await page.waitForSelector('#suggest-btn:not([hidden])');
    await page.fill('#message', 'I am 20 and anxious in Dewsbury');
    await chooseMode(page);
  await page.click('#send');
    await showCards(page);
    await page.waitForSelector('.card .fb-card .linkish');
    await page.locator('.card .fb-card .linkish').first().click();
    await page.locator('.fb-reply .fb-helpful button').nth(1).click();
    await page.locator('.fb-no-form input[value="missed-service"]').check();
    await page.locator('.fb-reply form.fb-gap-form input[value="missing-service"]').check();
    await page.locator('.fb-reply form.fb-gap-form input[value="missing-support"]').check();
    await page.waitForTimeout(200);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('feedback: no sideways scrolling with the forms open at ' + q, over <= 1, 'overflow ' + over + 'px');
  }
  await page.setViewportSize({ width: 1000, height: 900 });

  // ---------- phone-width layout ----------
  await page.setViewportSize({ width: 375, height: 800 });
  const phoneOver = async (name, path) => {
    await page.goto(ON + path);
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('phone width: no sideways scrolling on ' + name, over <= 1, 'overflow ' + over + 'px');
  };
  await phoneOver('main', '/');
  await phoneOver('Admin sign-in', '/admin/');
  await page.fill('#pass', PASS);
  await page.click('#unlock');
  await page.waitForSelector('#app:not([hidden])');
  await phoneOver('Admin home', '/admin/');
  for (const p of ['help', 'services', 'feedback']) await phoneOver(p, '/admin/' + p + '.html');
  await page.goto(ON + '/admin/log.html');
  await page.waitForSelector('#list .entry');
  const overLog = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('phone width: no sideways scrolling on the open log', overLog <= 1, 'overflow ' + overLog + 'px');

  // ---------- help with abuse and safety (safety.html) ----------
  for (const q of ['', '?size=3&contrast=high', '?lang=ur&size=3', '?lang=pl']) await phoneOver('safety page ' + (q || 'default'), '/safety.html' + q);
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(ON + '/?lang=pl');
  await page.click('#safety-link');
  await page.waitForURL(/safety\.html\?lang=pl/);
  check('safety: the footer button opens the safety page in the same language', (await page.locator('h1').textContent()).startsWith('Pomoc'));
  check('safety: numbers in translated text are tap-to-call links', (await page.locator('a[href="tel:01484414960"]').count()) === 1 && (await page.locator('a[href="tel:08001111"]').count()) === 1);
  await page.goto(ON + '/safety.html?lang=ur');
  check('safety: Urdu page is right to left with its own title', (await page.evaluate(() => document.documentElement.dir)) === 'rtl' && (await page.title()).includes('زیادتی'));
  await page.goto(ON + '/safety.html');
  check('safety: every number on the page is a tap-to-call link', (await page.locator('a[href^="tel:"]').count()) >= 18);
  await page.click('#back-link');
  await page.waitForURL((u) => !u.pathname.endsWith('safety.html'));
  check('safety: back link returns to the main page', (await page.locator('#message').count()) === 1);
  await page.goto(ON + '/safety.html');
  await page.route('https://www.bbc.co.uk/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>Weather</title>' }));
  await page.click('#quick-exit');
  await page.waitForURL(/bbc\.co\.uk\/weather/);
  await page.goBack();
  check('safety: quick exit replaces the page, so Back does not return to it', !page.url().endsWith('safety.html'), page.url());
  await page.unroute('https://www.bbc.co.uk/**');

  // ---------- partner check page: "a different service" is kept apart from sending ----------
  await page.goto(ON + '/provider-check.html#' + 'a'.repeat(32));
  await page.waitForSelector('#pc-app:not([hidden])');
  const pcOrder = await page.evaluate(() => { const send = document.querySelector('.pc-send'); const other = document.querySelector('.pc-other'); return Boolean(send && other && (send.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) && !send.contains(other)); });
  check('partner page: "Do you run a different service?" comes after the send box, outside it', pcOrder);
  check('partner page: only one "Add another project to" route (in the form), none beside the different-service link', (await page.locator('.pc-other button').count()) === 0 && (await page.locator('.pc-other a.btn').textContent()).includes('different service'));
  check('partner page: says it sends nothing on this page', (await page.locator('.pc-other').textContent()).includes("doesn't send anything on this page"));
  check('partner page: no unsent-changes warning before anything changes', await page.locator('.pc-unsent').isHidden());
  await page.locator('.pc-form textarea, .pc-form input[type=text]').first().fill('Changed for the test');
  await page.locator('.pc-form textarea, .pc-form input[type=text]').first().dispatchEvent('input');
  await page.waitForTimeout(200);
  check('partner page: with unsent changes, the different-service section says to send them first', await page.locator('.pc-unsent').isVisible());
  {
    // The three parts, one at a time; where answers came from; questions that must be answered; the draft.
    await page.evaluate(() => localStorage.clear());
    await page.goto(ON + '/provider-check.html#' + 'b'.repeat(32));
    await page.reload(); // only the # changed, so load the page again
    await page.waitForSelector('#pc-app:not([hidden])');
    const visibleParts = async () => page.locator('.lf-part:visible').evaluateAll((ps) => ps.map((p) => p.dataset.part).join());
    check('partner form: three parts, one shown at a time, with links between them', (await page.locator('.lf-steps .lf-step').count()) === 3 && (await visibleParts()) === '1' && (await page.locator('.lf-step[aria-current=step]').textContent()) === '1. The service and who can join');
    check('partner form: answers found online say so, unknown ones ask to be answered', (await page.locator('[data-key=whoFor] .lf-label-found').textContent()).startsWith('Found on your website') && (await page.locator('#pc-work .lf-label-unknown').textContent()) === 'Unknown: please answer' && (await page.locator('#pc-residence .lf-label-found').count()) === 1);
    await page.click('.lf-part[data-part="1"] .lf-partnav .btn.primary');
    const formTop = await page.evaluate(() => Math.round(document.querySelector('.lf-top').getBoundingClientRect().top));
    check('partner form: "Next" goes to part 2, back at the top of the form', (await visibleParts()) === '2' && formTop >= -2 && formTop <= 40, String(formTop));
    await page.click('.lf-step[data-part="3"]');
    check('partner form: the send box is at the end of part 3', (await visibleParts()) === '3' && await page.locator('.pc-send').isVisible());
    await page.click('.lf-step[data-part="1"]');
    await page.fill('#pc-whoFor', 'People in Kirklees looking for a way forward.');
    await page.click('.lf-step[data-part="3"]');
    await page.click('.pc-send button[type=submit]');
    check('partner form: unanswered questions are a reminder before sending, not a rule', await page.locator('.pc-left').isVisible() && (await page.textContent('.pc-left')).includes('Work situation') && (await page.locator('.pc-left button', { hasText: 'Send anyway' }).count()) === 1 && providerSent.length === 0, await page.textContent('.pc-left'));
    await page.locator('.pc-left button', { hasText: 'Work situation' }).click();
    check('partner form: each one goes back to its question', (await visibleParts()) === '1');
    await page.waitForTimeout(600);
    await page.reload();
    await page.waitForSelector('#pc-app:not([hidden])');
    check('partner form: a draft is kept on this device and filled in again', (await page.inputValue('#pc-whoFor')) === 'People in Kirklees looking for a way forward.' && (await page.textContent('.pc-draft')).includes("We've filled in the answers you saved"));
    await page.locator('#pc-residence input[value=kirklees]').check();
    await page.locator('#pc-work input[value=no]').check();
    await page.locator('#pc-noage').check();
    await page.click('.lf-step[data-part="2"]');
    await page.fill('#pc-workExperience', '');
    await page.locator('#pc-referral input[value=yes]').check();
    await page.locator('#pc-referral-who input[value=professional]').check();
    await page.fill('#pc-referral-professionals', 'GP or work coach');
    await page.click('.lf-step[data-part="3"]');
    const proj = page.locator('.lf-proj').first();
    for (const k of ['multi']) await page.locator('fieldset[data-key=' + k + '] input[value=no]').check();
    if (!(await proj.locator('.lf-runs input:checked').count())) await proj.locator('.lf-runs label:has-text("By appointment") input').check();
    await proj.locator('fieldset[data-key=act-open] input[value=yes]').check();
    await proj.locator('fieldset[data-key=cohorts] input[value=no]').check();
    const before = providerSent.length;
    await page.click('.pc-send button[type=submit]');
    if (await page.locator('.pc-left button', { hasText: 'Send anyway' }).isVisible()) await page.locator('.pc-left button', { hasText: 'Send anyway' }).click();
    await page.waitForSelector('.lf-review');
    const prv = await page.locator('.lf-review').innerText();
    check('partner form: "Check your changes" shows only what they changed', providerSent.length === before && prv.includes('People in Kirklees looking for a way forward.') && prv.includes('GP or work coach') && !prv.includes('Acas helpline:'), prv.slice(0, 500));
    await page.locator('.lf-review button', { hasText: 'Send my changes' }).click();
    await page.waitForSelector('.pc-thanks');
    const got = providerSent[before];
    check('partner form: sends only what changed, with the new answers', got && got.changes.whoFor === 'People in Kirklees looking for a way forward.' && JSON.stringify(got.changes.residence) === '{"scope":"kirklees"}' && JSON.stringify(got.changes.work) === '{"needed":"no"}' && JSON.stringify(got.changes.referral) === '{"needed":"yes","who":"professional","professionals":"GP or work coach"}' && got.changes.selfReferral.allowed === 'no' && got.changes.age === 'All ages' && !('name' in got.changes) && !('workExperience' in got.changes), JSON.stringify(got && got.changes));
    check('partner form: the draft is cleared once sent', await page.evaluate(() => !Object.keys(localStorage).some((k) => k.startsWith('hwl-verify-draft-'))));
  }

  // ---------- the To do list, checking a partner's reply and a suggestion, organisations ----------
  await page.goto(ON + '/admin/');
  await page.evaluate((p) => { sessionStorage.setItem('hwlTeamPass', p); sessionStorage.setItem('hwlLogBy', 'PL'); }, PASS);
  const replyT = new Date(Date.now() - 3600e3).toISOString();
  const ab = ALL.find((x) => x.id === 'audio-boost');
  providerLinks = [{ token: 'r'.repeat(32), id: 'audio-boost', contact: 'Sam', by: 'PL', created: new Date(Date.now() - 86400e3).toISOString(), expires: new Date(Date.now() + 20 * 86400e3).toISOString(), cancelled: null, sent: 1,
    replies: [{ t: replyT, name: 'Sam', allCorrect: false, note: 'New number', changes: { phone: '01924 000001', gate: ab.gate.filter((g) => g !== 'Lives in Kirklees' && g !== 'Aged 18 or over'), referralRoutes: ['Apply at https://example.org/apply-now.'] }, before: { phone: ab.phone, gate: ab.gate, referralRoutes: ab.referralRoutes } }] },
    { token: 'w'.repeat(32), id: 'my-way-forward', contact: 'Jo', by: 'PL', created: new Date(Date.now() - 2 * 86400e3).toISOString(), expires: new Date(Date.now() + 20 * 86400e3).toISOString(), cancelled: null, sent: 0, replies: [] }];
  await page.goto(ON + '/admin/');
  await page.waitForSelector('#app:not([hidden])');
  check('admin home: the Admin pages only, with the To do list on its own page', (await page.locator('#todo').count()) === 0 && (await page.getAttribute('.admin-tools a >> nth=0', 'href')) === 'todo.html');
  fbStore.push({ ...fbBase, id: 8, kind: 'gap', reasons: ['missing-service'], missedService: { name: 'Mental health support sessions', role: 'provider', organisation: 'TCD Mental Health Charity', organisationOverview: 'A charity in Kirklees.', age: '20+', exclusions: "Under 11's", eligibility: 'Mental Health', healthNeed: 'none', groups: ['young-people', 'young-adults', 'adults', 'adults-50', 'older-people', 'parents', 'mothers', 'fathers', 'women', 'men', 'mental-health'], email: 'x@example.org', projects: [{ name: 'Peer groups', sessions: [{ group: 'Young adults', age: '20 to 25', where: 'Jo Cox House', day: 'wed' }] }] } });
  await page.goto(ON + '/admin/todo.html');
  await page.waitForSelector('#todo .todo-sec');
  const todoText = await page.textContent('#todo');
  check('to do: "Ready to go live" comes first', (await page.locator('#todo .todo-sec h2').first().textContent()).startsWith('Ready to go live'));
  const checkSec = page.locator('#todo .todo-sec', { hasText: 'Check these: duplicates and partnerships' });
  const checkText = await checkSec.textContent();
  check('to do: possible duplicate organisations and partnerships are listed to check', checkText.includes('Possible partnership') && /Possible duplicate organisation|Partner name to check/.test(checkText), checkText.slice(0, 400));
  const nDupes = await checkSec.locator('.todo-item').count();
  await checkSec.locator('.todo-item', { hasText: 'Possible partnership' }).first().locator('button:text-is("It’s one organisation")').click();
  await page.waitForFunction((n) => [...document.querySelectorAll('#todo .todo-sec')].find((x) => x.textContent.includes('Check these')).querySelectorAll('.todo-item').length === n, nDupes - 1).catch(() => {});
  check('to do: "It’s one organisation" takes it off the list, for the whole team', (await page.locator('#todo .todo-sec', { hasText: 'Check these' }).locator('.todo-item').count()) === nDupes - 1 && Object.keys(notedStore).some((k) => k.startsWith('partner:') && notedStore[k].by), JSON.stringify(notedStore));
  // Ending soon: "Checked: it closes then" takes it off (the data decides which ones are within 30 days today).
  const ending = page.locator('#todo .todo-item', { hasText: 'Ending soon' });
  const nEnding = await ending.count();
  if (nEnding) {
    await ending.first().locator('button', { hasText: /^Checked: it (closes|ends) then$/ }).click();
    await page.waitForFunction((n) => [...document.querySelectorAll('#todo .todo-item')].filter((x) => x.textContent.includes('Ending soon')).length === n, nEnding - 1).catch(() => {});
    check('to do: "Checked: it closes then" takes an ending-soon reminder off for the whole team', (await ending.count()) === nEnding - 1 && Object.keys(notedStore).some((k) => k.startsWith('end:')), JSON.stringify(notedStore));
  } else check('to do: no ending-soon reminders in today\'s data to note', true);
  check('to do: the partner reply is listed to check, with the Healthy Working Life rule flagged', todoText.includes('Audio Boost: 3 changes from Sam') && todoText.includes('remove a grant funding rule'), todoText.slice(0, 600));
  check('to do: the suggestion is listed, with things to ask', todoText.includes('Mental health support sessions, from TCD Mental Health Charity') && /\d+ things to ask/.test(todoText));
  check('to do: a link with no reply is "waiting on a partner", with a reminder to copy', todoText.includes('My Way Forward: no reply yet') && await page.locator('#todo button', { hasText: 'Copy a reminder email' }).count() === 1);
  await page.click('#todo a:text-is("Check changes")');
  await page.waitForSelector('.change');
  check('reply: one card per change, old and new', (await page.locator('.change').count()) >= 2 && (await page.textContent('#page')).includes('01924 000001'));
  check('reply: links in a change can be clicked (and open in a new tab)', (await page.getAttribute('.change .now a[href="https://example.org/apply-now"]', 'target')) === '_blank');
  await page.evaluate(() => { window.__copied = ''; navigator.clipboard.writeText = async (t) => { window.__copied = t; }; });
  await page.click('#page button:text-is("Copy a pilot invitation email")');
  const invite = await page.evaluate(() => window.__copied);
  check('reply: a pilot invitation can be copied, thanking them by name for checking the service', invite.startsWith('Subject: Would you like to help pilot') && invite.includes('Hi Sam,') && invite.includes('Thank you for checking your entry for Audio Boost') && invite.includes(ON + '/') && !/\n\n\n/.test(invite) && !/:\n\n- /.test(invite), invite.slice(0, 300));
  check('reply: taking out a grant funding rule is flagged to check, not locked', (await page.textContent('.change.blocked')).includes('Check this: it takes out "Lives in Kirklees"') && (await page.locator('.change.blocked input[value=use]').isChecked()));
  await page.click('.decide-bar button:text-is("Save as checked")');
  await page.waitForSelector('.msg.ok');
  const ed = edits['audio-boost'];
  check('reply: saved as a checked edit, using their change as it is', ed && ed.checked === true && ed.changes.phone === '01924 000001' && !ed.changes.gate.includes('Lives in Kirklees') && !ed.changes.gate.includes('Aged 18 or over') && ed.note.includes('From Sam'), JSON.stringify(ed));
  check('reply: saving marks the reply itself as dealt with, so a later edit can\'t bring it back or hide it', Boolean(providerLinks[0].replies[0].handled), JSON.stringify(providerLinks[0].replies[0]));
  await page.goto(ON + '/admin/todo.html');
  await page.waitForSelector('#todo .todo-sec');
  check('to do: the reply has moved to "ready to go live"', !(await page.textContent('#todo')).includes('3 changes from Sam') && (await page.textContent('.todo-ready')).includes('Audio Boost'));
  await page.goto(ON + '/admin/services.html#svc-audio-boost');
  await page.waitForSelector('#svc-audio-boost details[open]');
  await page.waitForTimeout(500);
  check('all services: a reply that has been dealt with has no "Review their changes" button (it would show older values)', (await page.locator('#svc-audio-boost button:has-text("Review their changes")').count()) === 0 && (await page.locator('#svc-audio-boost').innerText()).includes('use Edit details'));
  // Using none of a reply's changes marks it as dealt with.
  providerLinks[0].replies.push({ t: new Date().toISOString(), name: 'Sam', allCorrect: false, note: '', changes: { phone: '01924 999999' }, before: { phone: ab.phone } });
  await page.goto(ON + '/admin/reply.html?id=audio-boost');
  await page.waitForSelector('.change');
  await page.check('.change input[value=skip]');
  await page.click('.decide-bar button:text-is("Don\'t use any of them")');
  await page.waitForSelector('.msg.ok');
  check('reply: using none of them marks the reply as dealt with', Boolean(providerLinks[0].replies[1].handled));
  // Replies dealt with another way, or before replies could be marked (December 2026): they mustn't come back.
  {
    const live = (x) => x.listing.decision === 'include' && !['audio-boost', 'my-way-forward'].includes(x.id) && !edits[x.id] && !providerLinks.some((l) => l.id === x.id);
    const conf = ALL.find((x) => live(x) && x.provenance && x.provenance.providerChecked);
    const plain = ALL.filter((x) => live(x) && !(x.provenance && x.provenance.providerChecked) && x.phone);
    const [p1, p2] = plain;
    const t0 = new Date(Date.parse(conf.provenance.providerChecked + 'T10:00:00Z') - 3 * 86400e3).toISOString();
    const old = new Date(Date.now() - 30 * 86400e3).toISOString();
    const lk = (token, id, name, t, r) => ({ token: token.repeat(32), id, contact: name, by: 'PL', created: t, expires: t, cancelled: null, sent: 1, replies: [{ t, name, note: '', ...r }] });
    providerLinks.push(lk('c', conf.id, 'Al', t0, { allCorrect: true, changes: {} }), lk('d', p1.id, 'Bo', old, { allCorrect: false, changes: { phone: '01924 111111' } }), lk('e', p2.id, 'Cy', old, { allCorrect: false, changes: { phone: '01924 222222' } }));
    await page.goto(ON + '/admin/todo.html');
    await page.waitForSelector('#todo .todo-sec');
    const tx = await page.textContent('#todo');
    check('to do: an old reply on a listing the organisation has confirmed since stays off the list', !tx.includes(conf.name + ': says everything is correct'), conf.id);
    check('to do: an old reply nobody marked is listed, with "Already dealt with"', tx.includes(p1.name + ': 1 change from Bo') && (await page.locator('#todo .todo-item', { hasText: p1.name + ': 1 change from Bo' }).locator('button:text-is("Already dealt with")').count()) === 1);
    page.once('dialog', (d) => d.accept());
    await page.locator('#todo .todo-item', { hasText: p1.name + ': 1 change from Bo' }).locator('button:text-is("Already dealt with")').click();
    await page.waitForFunction((n) => !document.querySelector('#todo').textContent.includes(n), p1.name + ': 1 change from Bo').catch(() => {});
    const h1 = providerLinks.find((l) => l.token === 'd'.repeat(32)).replies[0].handled;
    check('to do: "Already dealt with" takes it off for everyone, saying who', !(await page.textContent('#todo')).includes(p1.name + ': 1 change from Bo') && h1 && h1.by === 'PL', JSON.stringify(h1));
    // The service's own Edit details, while a reply waits: a tick links the save to the reply.
    await page.goto(ON + '/admin/services.html#svc-' + p2.id);
    await page.waitForSelector('#svc-' + p2.id + ' details[open]');
    await page.click('#svc-' + p2.id + ' .edit-open button:has-text("Edit details")');
    await page.waitForSelector('#svc-' + p2.id + ' form');
    const deals = page.locator('#ed-' + p2.id + '-deals');
    check('edit details: offers to deal with the waiting reply, ticked', (await deals.isChecked()) && (await page.locator('label', { has: deals }).textContent()).includes('Cy’s reply'));
    await page.fill('#ed-' + p2.id + '-phone', '01924 222222');
    await page.fill('#ed-' + p2.id + '-why', 'Typed in from Cy’s reply.');
    await page.click('#svc-' + p2.id + ' form button[type=submit]');
    await page.waitForSelector('#svc-' + p2.id + ' .msg.ok').catch(() => {});
    const h2 = providerLinks.find((l) => l.token === 'e'.repeat(32)).replies[0].handled;
    check('edit details: saving deals with the reply and counts as checked with the partner', Boolean(h2) && edits[p2.id] && edits[p2.id].checkedWith === 'provider' && edits[p2.id].checked === true, JSON.stringify([h2, edits[p2.id] && edits[p2.id].checkedWith]));
  }
  // A suggested service.
  await page.goto(ON + '/admin/suggestion.html?id=8');
  await page.waitForSelector('.ask-table');
  const sugg = await page.textContent('#page');
  check('suggestion: matched to the organisation already listed (TCD)', sugg.includes('looks like') && sugg.includes('Add it under TCD'));
  check('suggestion: picks out what to ask (age, groups, who can join, health need, other services)', ['Age', 'Who can join', 'Health need', 'Other TCD services'].every((w) => sugg.includes(w)), sugg.slice(0, 800));
  check('suggestion: projects and groups in words', sugg.includes('Young adults, age 20 to 25: Jo Cox House, Wednesdays'));
  await page.click('.decide-bar button:text-is("Mark as waiting on them")');
  await page.waitForSelector('.msg.ok');
  check('suggestion: "waiting on them" is saved with what was asked', fbStore.find((x) => x.id === 8).status === 'Reviewed' && fbStore.find((x) => x.id === 8).note.includes('Age'));
  await page.goto(ON + '/admin/suggestion.html?id=8');
  await page.waitForSelector('.decide-bar');
  const btnText = () => page.textContent('.decide-bar button.primary');
  check('suggestion: with the rename ticked, it says one organisation, renamed, and the button uses the new name', (await page.textContent('#page')).includes('Add it under TCD, renamed to "TCD Mental Health Charity"') && (await page.textContent('#page')).includes('It stays one organisation') && (await btnText()) === 'Start the listing under TCD Mental Health Charity', await btnText());
  await page.locator('input[type=checkbox]').first().uncheck();
  check('suggestion: unticking the rename goes back to TCD', (await btnText()) === 'Start the listing under TCD' && !(await page.textContent('#page')).includes('renamed to'));
  await page.locator('input[type=checkbox]').first().check();
  await page.click('.decide-bar button:has-text("Start the listing under TCD Mental Health Charity")');
  await page.waitForURL(/services\.html/);
  await page.waitForSelector('#add-panel:not([hidden]) form, #add-panel:not([hidden]) .edit');
  check('suggestion: starting the listing renames the organisation (keeping the old name) and opens Add a service under the new name', orgs.tcd && orgs.tcd.changes.name === 'TCD Mental Health Charity' && (await page.inputValue('#add-panel [data-key=organisation] input')) === 'TCD Mental Health Charity', JSON.stringify(orgs.tcd));
  // A suggestion sent with the full service form: the whole listing is shown, and starts the new listing.
  fbStore.push({ ...fbBase, id: 9, kind: 'gap', reasons: ['missing-service'], missedService: { name: 'Brand New Job Club', role: 'provider', organisation: 'Brand New Trust', contactName: 'Sam', website: 'https://example.org/club',
    listing: { organisation: 'Brand New Trust', name: 'Brand New Job Club', whoFor: 'Anyone in Batley looking for work.', webpage: 'https://example.org/club', residence: { scope: 'kirklees' }, referral: { needed: 'no' }, projects: [{ id: 'brand-new-job-club', name: 'Brand New Job Club', overview: 'Weekly job club.' }] } } });
  await page.goto(ON + '/admin/suggestion.html?id=9');
  await page.waitForSelector('.decide-bar');
  const full9 = await page.textContent('#page');
  check('suggestion: the full service form shows every answer, with links, and nothing to ask', full9.includes('Anyone in Batley looking for work.') && full9.includes('People living in Kirklees') && full9.includes('No referral needed') && full9.includes('full service form') && (await page.locator('#page a[href="https://example.org/club"]').count()) > 0 && !(await page.locator('.ask-table').count()), full9.slice(0, 900));
  await page.click('.decide-bar button:has-text("Start the listing")');
  await page.waitForURL(/services\.html/);
  await page.waitForSelector('#add-panel:not([hidden]) form, #add-panel:not([hidden]) .edit');
  const addText = await page.locator('#add-panel').evaluate((n) => [...n.querySelectorAll('input, textarea')].map((i) => i.value).join(' | '));
  check('suggestion: starting it fills Add a service with their whole listing', addText.includes('Brand New Job Club') && addText.includes('Anyone in Batley looking for work.') && addText.includes('Weekly job club.') && (await page.locator('#add-panel input[value=kirklees]').isChecked()), addText.slice(0, 500));
  // "Show the whole listing" (a link to one service) lands on that service, even once the team's changes load.
  await page.goto(ON + '/admin/reply.html?id=audio-boost');
  await page.waitForSelector('#page a:text-is("Show the whole listing")');
  await page.click('#page a:text-is("Show the whole listing")');
  await page.waitForSelector('#svc-audio-boost details[open]');
  await page.waitForTimeout(400);
  const shownIds = await page.locator('#list > [id^=svc-]').evaluateAll((els) => els.map((e) => e.id));
  const atTop = await page.evaluate(() => { const r = document.querySelector('#svc-audio-boost').getBoundingClientRect(); return r.top > -5 && r.top < innerHeight / 2 ? true : r.top + ' of ' + innerHeight + ' scrollY ' + scrollY; });
  check('link to one service: shows that service, open and in view', shownIds[0] === 'svc-audio-boost' && atTop === true, shownIds.slice(0, 3).join() + ' ' + atTop);
  // Organisations.
  await page.goto(ON + '/admin/organisation.html');
  await page.waitForSelector('.org-list-page li');
  const orgShown = await page.locator('.org-list-page li').count();
  const orgCount = await page.locator('#page .count').textContent();
  check('organisations: the whole list is shown, A to Z', orgShown > 80 && orgCount.startsWith(orgShown + ' '), orgShown + ' ' + orgCount);
  await page.fill('#org-find', 'tcd');
  await page.click('.org-list-page a >> nth=0');
  await page.waitForSelector('.org-head');
  const orgText = await page.textContent('#page');
  check('organisation: shows its services with projects, and the Healthy Working Life marker only on the funded one', orgText.includes('TCD Healthy Futures') && orgText.includes("Luke's Lads") && orgText.includes('Project: Healthy Futures Programme') && (await page.locator('.org-head .pill.blue').count()) === 0);
  check('organisation: the waiting suggestion is shown under it', orgText.includes('Mental health support sessions'));
  check('organisation: not in the pilot to start, with a pilot invitation to copy (it runs local services)', !(await page.isChecked('#pilot-switch')) && (await page.locator('.org-head button:text-is("Copy a pilot invitation email")').count()) === 1);
  await page.check('#pilot-switch');
  await page.waitForFunction(() => document.querySelector('.org-head').parentElement.textContent.includes('Added to the pilot by'));
  check('organisation: the pilot switch is saved for the team, with who switched it on', Boolean(pilotOrgs.tcd && pilotOrgs.tcd.by));
  await page.evaluate(() => { window.__copied = ''; navigator.clipboard.writeText = async (t) => { window.__copied = t; }; });
  await page.click('.org-head button:text-is("Copy a pilot invitation email")');
  const orgInvite = await page.evaluate(() => window.__copied);
  check('organisation: the invitation has no service thank-you and a name to fill in when no one has been sent a link', orgInvite.includes('Hi [name],') && !orgInvite.includes('Thank you for checking') && orgInvite.includes('join the pilot'), orgInvite.slice(0, 200));
  check('organisation: "Add a service" adds it under this organisation', (await page.getAttribute('.org-head a:text-is("Add a service")', 'href')) === 'services.html?add=TCD');
  await page.goto(ON + '/admin/organisation.html');
  await page.waitForSelector('.org-list-page li');
  check('organisations: the list marks who is in the pilot', (await page.locator('.org-list-page li', { hasText: 'TCD' }).first().textContent()).includes('In the pilot'));
  await page.check('#org-pilot-only');
  check('organisations: can show only those in the pilot', (await page.locator('.org-list-page li').count()) === 1);
  await page.goto(ON + '/admin/organisation.html?id=tcd');
  await page.waitForSelector('#pilot-switch');
  await page.uncheck('#pilot-switch');
  await page.waitForFunction(() => document.body.textContent.includes('Not in the pilot.'));
  check('organisation: switching it off takes it out of the pilot', !pilotOrgs.tcd);
  providerLinks = [];

  // ---------- old /mvp/ addresses ----------
  // The Pages workflow publishes small redirect pages at /mvp/; this local build doesn't, so only check the config.
  const cfg = await (await page.goto(ON + '/config.js')).text();
  check('config: only says where the Worker is', cfg.includes('apiBase') && !cfg.includes('mvp'), cfg);


  // ---------- personal accounts: signing in, Team members, invite links ----------
  await page.goto(ON + '/admin/');
  if (await page.locator('#app').isVisible()) await page.click('#lock');
  await page.fill('#by', 'tm');
  await page.fill('#pass', MGR_PASS);
  await page.click('#unlock');
  await page.waitForSelector('#app:not([hidden])');
  check('accounts: a team manager signs in with their own name and passcode, and gets a token', (await page.evaluate(() => sessionStorage.getItem('hwlTeamPass'))) === MGR_TOKEN && (await page.textContent('.teambar .team-auth')).includes('Signed in as TM'));
  check('accounts: team managers see Team members on the Admin home', await page.locator('#team-link').isVisible());
  await page.goto(ON + '/admin/log.html');
  await page.waitForSelector('#app:not([hidden])');
  check('accounts: the name box is locked to the sign-in name', (await page.inputValue('#by')) === 'TM' && (await page.getAttribute('#by', 'readonly')) !== null);
  await page.goto(ON + '/admin/team.html');
  await page.waitForSelector('#app:not([hidden])');
  check('team page: lists who has access, marking you', (await page.textContent('#members')).includes('Test Manager (you)') && (await page.textContent('#history')).includes('Added and invited'));
  check('team page: no reset or switch-off buttons for yourself', (await page.locator('#members tr', { hasText: 'Test Manager' }).locator('button').count()) === 0);
  await page.fill('#add-name', 'New Person');
  await page.fill('#add-short', 'NP');
  await page.click('#add-go');
  await page.waitForSelector('#link-box:not([hidden])');
  check('team page: adding someone shows a one-off invite link to send', (await page.inputValue('#link-url')).endsWith('/admin/join.html#' + JOIN_CODE) && (await page.textContent('#members')).includes('Invited'));
  check('team page: the add form sent the name, sign-in name and level', teamSent.some((x) => x.path === '/team/members' && x.method === 'POST' && x.body.short === 'NP' && x.body.level === 'member'));
  page.once('dialog', (d) => d.accept());
  await page.locator('#members tr', { hasText: 'New Person' }).locator('button:text-is("Switch off")').click();
  await page.waitForFunction(() => document.querySelector('#members').textContent.includes('Switched off'));
  check('team page: switch someone off (after confirming)', teamMembers.find((x) => x.short === 'NP').status === 'off');
  const [hdl] = await Promise.all([page.waitForEvent('download'), page.click('#history-csv')]);
  check('team page: change history downloads as CSV', fs.readFileSync(await hdl.path(), 'utf8').includes('Switched off'));

  // The token ends (a reset elsewhere): the next request takes you back to sign in.
  ended = true;
  await page.goto(ON + '/admin/log.html');
  await page.waitForURL(/\/admin\/\?next=log\.html$/);
  check('accounts: an ended sign-in goes back to the Admin home, explained', (await page.textContent('#gate-msg')).includes('sign-in has ended') && !(await page.evaluate(() => sessionStorage.getItem('hwlTeamPass'))));
  ended = false;

  // The invite page.
  await page.goto(ON + '/admin/join.html#' + JOIN_CODE);
  await page.waitForSelector('#join:not([hidden])');
  check('join: the invite page says whose link it is, and takes the code out of the address', (await page.textContent('#join-who')).includes('New Person') && !page.url().includes(JOIN_CODE));
  await page.fill('#pass1', 'seven quiet herons fly');
  await page.fill('#pass2', 'seven quiet herons fl');
  await page.click('#join-go');
  check('join: the two passcodes must match', (await page.textContent('#join-err')).includes("don't match"));
  await page.fill('#pass2', 'seven quiet herons fly');
  await page.click('#join-go');
  await page.waitForURL(ON + '/admin/');
  await page.waitForSelector('#app:not([hidden])');
  check('join: setting the passcode signs them in', (await page.textContent('.teambar .team-auth')).includes('Signed in as NP') && !(await page.locator('#team-link').isVisible()));
  await page.goto(ON + '/admin/team.html');
  await page.waitForSelector('#status-msg:not([hidden])');
  check('team page: a team member is told it is for team managers', (await page.textContent('#status-msg')).includes('Only team managers') && !(await page.locator('#app').isVisible()));
  await page.goto(ON + '/admin/join.html#nonsense');
  await page.waitForFunction(() => document.querySelector('#join-msg').className.includes('err'));
  check('join: a broken link is explained', (await page.textContent('#join-msg')).includes("isn't working"));
  await page.goto(ON + '/admin/');
  await page.click('#lock');
  check('accounts: signing out ends the token on the Worker too', teamSent.some((x) => x.path === '/team/signout' && x.cred === NEW_TOKEN));

  check('no console errors or CSP violations anywhere', problems.filter((p) => !/status of (401|403|404|422)/.test(p)).length === 0, problems.join(' || '));
  await browser.close();
  console.log(`passed=${ok} failed=${bad}`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('TEST CRASHED:', e); process.exit(2); });
