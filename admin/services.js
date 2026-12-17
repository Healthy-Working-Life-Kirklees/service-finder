// All services: a searchable, filterable list of every scheme and service (services-all.json, which includes
// those not on the live list), for the development team to check what's there, what's missing and what needs reviewing,
// and to decide for each one: include it on the live list, give it further review, exclude it completely, or mark it
// planned (announced or coming, not running yet).
//
// The search and filters live in the address (for example services.html?listing=review), so a filtered view
// can be shared as a link. Decisions are stored on the Worker with the team log, behind the Admin sign-in,
// which is kept in this browser tab only (sessionStorage), as on the log page. They reach the live finder
// when scripts/apply-decisions.mjs writes them into the data in a pull request.
(() => {
  'use strict';

  const STALE_DAYS = 135; // the page's "may be out of date" warning, as on the scheme cards
  const CYCLE_DAYS = { Quarterly: 91, 'Six-monthly': 182, Yearly: 365 };
  const REPO = 'https://github.com/Healthy-Working-Life-Kirklees/service-finder';
  const $ = (s) => document.querySelector(s);
  const cfg = window.FINDER_CONFIG || {};
  const API = String(cfg.apiBase || '').replace(/\/$/, '');
  // One passcode for all the Admin pages, shared through team-auth.js.
  const AUTH = window.TEAM_AUTH || { PASS_KEY: 'hwlTeamPass', BY_KEY: 'hwlLogBy', refresh: () => {} };
  const PASS_KEY = AUTH.PASS_KEY;
  const BY_KEY = AUTH.BY_KEY;
  const PLACEHOLDER = 'To be completed';
  const store = {
    get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } },
    set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* ignore */ } },
    del: (k) => { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
  };
  let pass = store.get(PASS_KEY);
  let team = null; // { <service id>: { decision, note, by, t, history } } once signed in
  let edits = null; // { <service id>: { changes, before, note, by, t, checked, checkedUrl, history } } once signed in
  let added = null; // { <new id>: { service, note, by, created, createdBy, t, checkedUrl, history } } once signed in
  let baseServices = []; // the services in the data; services = these plus new ones waiting to be added
  let choices = {}; // the allowed values for the edit form, from services-all.json
  let organisations = []; // every organisation record (data/organisations.json), from services-all.json
  let venues = []; // every venue record (data/venues.json), from services-all.json
  let pilotOrgs = {}; // { <organisation id>: { by, t } } organisations taking part in the pilot (a switch on Organisations)
  let venueChanges = null; // { <venue id>: { changes, before, note, by, t } } waiting to be applied, once signed in
  let orgChanges = null; // { <organisation id>: { changes, before, note, by, t } } waiting to be applied, once signed in
  const editing = new Set(); // services whose edit form is open
  let plinks = null; // provider review links (providerlink.js in the Worker), once signed in
  const prefill = {}; // <service id> -> { changes, note } from a provider's reply, opened in the edit form
  const sending = new Set(); // services whose "send to provider" form is open
  const reading = new Map(); // <service id> -> the "Update from text or a document" box: { text, source, file, busy, result }

  // ---------- small DOM helper (text only, never innerHTML) ----------
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'value') n.value = v;
      else if (k === 'checked') n.checked = Boolean(v);
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
    return n;
  }
  const isUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
  const link = (href, text) => (isUrl(href) ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text }) : document.createTextNode(text || ''));
  const list = (v) => (Array.isArray(v) ? v : []);
  const fmt = (iso) => {
    const d = new Date(iso + 'T00:00:00');
    return isNaN(d) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const daysSince = (iso) => Math.floor((Date.now() - Date.parse(iso + 'T00:00:00')) / 86400000);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

  const HEALTH = {
    any: 'Any health condition or disability',
    'mental-health': 'Mental health',
    'severe-mental-illness': 'Severe mental illness',
    'musculoskeletal-pain': 'Musculoskeletal pain',
    'substance-use': 'Substance use',
    'learning-disability-autism': 'Learning disability or autism',
    'unpaid-caring': 'Unpaid caring',
    none: 'No health requirement',
  };
  const SELF = { yes: 'Can refer themselves', partly: 'Self-referral: partly', no: 'Needs a referral', tbc: 'Self-referral: to be confirmed' };
  const LEVEL = { local: 'Local', regional: 'Regional', national: 'National' };
  const LISTING = { include: ['On the live list', 'ok'], review: ['Waiting for review', 'warn'], exclude: ['Excluded', 'bad'], planned: ['Planned', 'blue'], new: ['New: not yet in the data', 'blue'] };
  const CHOICE = { include: 'Include on the live list', review: 'Needs further review', exclude: 'Exclude completely', planned: 'Planned: announced or coming, not running yet' };
  const when = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const listing = (s) => (s.listing && LISTING[s.listing.decision] ? s.listing.decision : 'include');
  // Where the team has got to with a service: no decision yet, decided but not yet in the data, or applied.
  function teamState(x) {
    const t = team && team[x.s.id];
    if (!t) return x.s.listing && x.s.listing.by ? 'applied' : 'undecided';
    if (t.decision !== x.listing) return 'pending';
    // A planned service's dates are part of the decision: changing them is a change to apply.
    const L = x.s.listing || {};
    return t.decision !== 'planned' || ((t.expected || '') === (L.expected || '') && (t.checkFrom || '') === (L.checkFrom || '')) ? 'applied' : 'pending';
  }
  // "Spring 2027", or "Spring 2027; check from 1 Mar 2027", for a planned decision or listing.
  const plannedText = (o) => (o && o.expected ? 'expected ' + o.expected + (o.checkFrom ? '; check from ' + fmt(o.checkFrom) : '') : '');
  // A change to a service's details: none, waiting to be applied, or already in the data.
  // Compares values whatever order an object's keys are in, treating empty as missing.
  const canon = (v) => {
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) return null;
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]).filter(([, x]) => x !== null));
    return v;
  };
  const norm = (v) => JSON.stringify(canon(v));
  const LL = globalThis.LISTING; // shared project and date rules (../listing-logic.js)
  function editState(x) {
    const e = edits && edits[x.s.id];
    if (!e) return 'none';
    // Only "checked and still right" (no changes): applied once the data's last-checked date has caught up.
    const d0 = String(e.t).slice(0, 10);
    // A provider's own check also waits until it is recorded as provenance.providerChecked.
    if (e.checkedWith === 'provider' && String((x.s.provenance && x.s.provenance.providerChecked) || '') < d0) return 'pending';
    if (!Object.keys(e.changes).length) return e.checked && String(x.s.lastUpdated || '') < d0 ? 'pending' : 'applied';
    const want = settleVenues(e.changes);
    return Object.keys(e.changes).every((k) => norm(x.s[k]) === norm(want[k])) ? 'applied' : 'pending';
  }
  // A venue written out in a change ({ name, address, postcode }) reads as the venue now in the data with the same
  // address, once applied (the same matching as scripts/apply-decisions.mjs).
  const squash = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function venueIdOf(v) {
    if (!v || typeof v !== 'object') return v;
    const f = venues.find((x) => x.postcode === v.postcode && (squash(x.address) === squash(v.address) || x.name.toLowerCase() === String(v.name).toLowerCase()));
    return f ? f.id : v;
  }
  function settleVenues(c) {
    const out = { ...c };
    if (Array.isArray(out.venues)) out.venues = [...new Set(out.venues.map(venueIdOf))];
    if (Array.isArray(out.projects)) out.projects = out.projects.map((p) => (p.sessions ? { ...p, sessions: p.sessions.map((x) => (x.venue ? { ...x, venue: venueIdOf(x.venue) } : x)) } : p));
    return out;
  }

  // ---------- derived facts about each service ----------
  function review(s) {
    if (!s.open) return 'closed';
    const days = daysSince(s.lastUpdated);
    if (days > STALE_DAYS) return 'overdue';
    if (days > (CYCLE_DAYS[s.reviewCycle] || 91)) return 'due';
    return 'current';
  }
  const REVIEW = { overdue: ['Overdue a check', 'bad'], due: ['Due a check', 'warn'], current: ['Up to date', 'ok'], closed: ['Not open', 'bad'] };
  const confidence = (s) => (s.provenance && s.provenance.confidence) || 'none';
  // "Free if eligible", "Toolkit free; masterclasses paid", "£5 per 28 days" and so on. "Not stated" isn't a charge.
  function notFree(s) {
    const c = String(s.cost || '').trim();
    if (!c || /^not stated/i.test(c)) return false;
    return !/^free\b/i.test(c) || /fees|paid|interest|£|if eligible|for most|for jobseekers/i.test(c);
  }

  function gaps(s) {
    const g = new Set();
    if (!s.phone) g.add('no-phone');
    if (!s.email) g.add('no-email');
    if (!s.webpage) g.add('no-web');
    if (!s.phone && !s.email && !s.webpage) g.add('no-contact');
    if (!s.age) g.add('no-age');
    if (list(s.gate).length) g.add('gated');
    if (list(s.requiresMention).length) g.add('mention');
    if (notFree(s)) g.add('not-free');
    if (LL.endingSoon(s).length) g.add('ending');
    if (LL.closedParts(s).length) g.add('ended');
    if (LL.parts(s).some((x) => x.state === 'later' || x.sessions.some((c) => c.state === 'later'))) g.add('opening');
    // The timetable: projects with no days or times yet, and services that haven't said who they're for.
    if (list(s.projects).some((p) => !list(p.sessions).some((x) => list(x.days).length) && !list(p.runs).every((r) => r !== 'set'))) g.add('no-times');
    if (!list(s.groups).length) g.add('no-groups');
    if (list(s.projects).some((p) => list(p.sessions).some((x) => x.note && !list(x.days).length))) g.add('times-in-words');
    if (tooLong(s).length) g.add('too-long');
    if (!s.organisationOverview) g.add('no-org-overview');
    return g;
  }
  // Text written before the character limits that is longer than them now. Kept as it is; flagged to shorten.
  function tooLong(s) {
    const out = [];
    if (s.whoFor && s.whoFor.length > LL.LIMITS.whoFor) out.push('Who it\'s for (' + s.whoFor.length + ' of ' + LL.LIMITS.whoFor + ')');
    if (s.organisationOverview && s.organisationOverview.length > LL.LIMITS.orgOverview) out.push('Organisation overview (' + s.organisationOverview.length + ' of ' + LL.LIMITS.orgOverview + ')');
    if (s.coachNotes && s.coachNotes.length > LL.LIMITS.coachNotes) out.push('Anything coaches should know (' + s.coachNotes.length + ' of ' + LL.LIMITS.coachNotes + ')');
    for (const p of list(s.projects)) if (p.overview && p.overview.length > LL.LIMITS.projectOverview) out.push('Overview of "' + p.name + '" (' + p.overview.length + ' of ' + LL.LIMITS.projectOverview + ')');
    return out;
  }

  // Everything searchable, lower-cased once.
  function haystack(s) {
    const p = s.provenance || {};
    return [
      s.id, s.name, s.organisation, s.organisationOverview, s.whoFor, s.age, s.phone, s.email, s.webpage, s.cost, s.languages, s.notes, s.coachNotes, s.workExperience,
      ...list(s.categories), ...list(s.areas), ...list(s.locations), ...list(s.eligibility), ...list(s.exclusions), ...list(s.gate),
      ...list(s.referralRoutes), ...list(s.healthFocus).map((h) => HEALTH[h] || h), ...list(s.audience), LEVEL[s.level],
      s.hwlFunded ? 'healthy working life hwl' : '', s.selfReferral && s.selfReferral.note,
      ...list(s.projects).flatMap((a) => [a.name, a.overview, a.duration, a.when, a.places, a.age, ...list(a.where), ...list(a.eligibility), ...list(a.gate),
        ...list(a.sessions).flatMap((c) => [c.name, c.when, c.note, c.places, c.age, ...list(c.days).map((d) => LL.DAY_NAMES[d]), ...list(c.where), ...list(c.eligibility), ...list(c.gate), ...venueWords(c.venue)])]),
      ...list(s.venues).flatMap(venueWords), ...list(s.groups).map((g) => LL.GROUPS[g] || g),
      p.source, p.status, p.foundVia, p.evidence, s.listing && s.listing.reason,
    ].filter(Boolean).join(' \n ').toLowerCase();
  }

  // ---------- state, kept in the address ----------
  const FIELDS = ['q', 'listing', 'decision', 'type', 'level', 'area', 'category', 'health', 'audience', 'self', 'review', 'confidence', 'gap', 'provider', 'sort'];
  const input = {
    q: $('#q'), listing: $('#f-listing'), decision: $('#f-decision'), type: $('#f-type'), level: $('#f-level'), area: $('#f-area'), category: $('#f-category'), health: $('#f-health'),
    audience: $('#f-audience'), self: $('#f-self'), review: $('#f-review'), confidence: $('#f-confidence'), gap: $('#f-gap'), provider: $('#f-provider'), sort: $('#f-sort'),
  };

  function readUrl() {
    const p = new URLSearchParams(location.search);
    for (const f of FIELDS) {
      const v = p.get(f) || '';
      const box = input[f];
      if (box.tagName === 'SELECT') box.value = [...box.options].some((o) => o.value === v) ? v : box.options[0].value;
      else box.value = v;
    }
  }
  function writeUrl() {
    const p = new URLSearchParams();
    for (const f of FIELDS) {
      const v = input[f].value.trim();
      if (v && !(f === 'sort' && v === 'name')) p.set(f, v);
    }
    const qs = p.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  }
  const anyFilter = () => FIELDS.some((f) => f !== 'sort' && input[f].value.trim());

  // ---------- filtering ----------
  let services = [];

  function matches(x) {
    const s = x.s;
    const v = (f) => input[f].value;
    if (v('listing') && x.listing !== v('listing')) return false;
    if (v('decision')) {
      const t = team && team[s.id];
      if (v('decision') === 'undecided' && teamState(x) !== 'undecided') return false;
      if (v('decision') === 'pending' && teamState(x) !== 'pending') return false;
      if (v('decision') === 'edited' && editState(x) !== 'pending') return false;
      if (v('decision').startsWith('team-') && (!t || 'team-' + t.decision !== v('decision'))) return false;
    }
    if (v('type') === 'hwl' && !s.hwlFunded) return false;
    if (v('type') === 'other' && s.hwlFunded) return false;
    if (v('level') && s.level !== v('level')) return false;
    if (v('area') && !list(s.areas).includes(v('area'))) return false;
    if (v('category') && !list(s.categories).includes(v('category'))) return false;
    if (v('health') === 'none' ? list(s.healthFocus).length : v('health') && !list(s.healthFocus).includes(v('health'))) return false;
    if (v('audience') && !list(s.audience).includes(v('audience'))) return false;
    if (v('self') && (!s.selfReferral || s.selfReferral.allowed !== v('self'))) return false;
    if (v('review') && x.review !== v('review')) return false;
    if (v('confidence') && x.confidence !== v('confidence')) return false;
    if (v('gap') && !x.gaps.has(v('gap'))) return false;
    // Checked with the provider: from the review links, so only once signed in (ignored otherwise).
    if (v('provider') && plinks && providerState(x) !== v('provider') && !(PROVIDER_GROUP[v('provider')] || []).includes(providerState(x))) return false;
    const words = input.q.value.toLowerCase().split(/\s+/).filter(Boolean);
    return words.every((w) => x.text.includes(w));
  }

  const ORDER = { new: -1, review: 0, include: 1, planned: 2, exclude: 3 };
  const SORTS = {
    listing: (a, b) => ORDER[a.listing] - ORDER[b.listing] || SORTS.name(a, b),
    name: (a, b) => a.s.name.localeCompare(b.s.name, 'en-GB', { sensitivity: 'base' }),
    org: (a, b) => a.s.organisation.localeCompare(b.s.organisation, 'en-GB', { sensitivity: 'base' }) || SORTS.name(a, b),
    oldest: (a, b) => a.s.lastUpdated.localeCompare(b.s.lastUpdated) || SORTS.name(a, b),
    newest: (a, b) => b.s.lastUpdated.localeCompare(a.s.lastUpdated) || SORTS.name(a, b),
  };

  function shown() {
    return services.filter(matches).sort(SORTS[input.sort.value] || SORTS.name);
  }

  // ---------- drawing ----------
  function row(dl, label, value) {
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) return;
    const dd = el('dd');
    if (Array.isArray(value)) dd.append(el('ul', {}, value.map((x) => el('li', {}, x))));
    else dd.append(value);
    dl.append(el('dt', { text: label }), dd);
  }

  const partName = (x) => x.project.name + (x.session ? ' (' + (x.session.name || LL.timeWords(x.session) || 'a session') + ')' : '');
  // A venue's name, address and ward, for search and the timetable.
  const venueWords = (v) => {
    const x = typeof v === 'string' ? venueById(v) : v;
    return x ? [x.name, x.address, x.postcode, x.ward].filter(Boolean) : [];
  };
  const venueById = (id) => venues.find((v) => v.id === id);
  const venueText = (v) => {
    const x = typeof v === 'string' ? venueById(v) : v;
    if (!x) return typeof v === 'string' ? v + ' (not in the venues list)' : '';
    return LL.venueLine(x) + (x.ward ? ' (' + x.ward + ' ward)' : x.id ? ' (ward not looked up yet)' : ' (new venue)');
  };
  // Projects and sessions with what is set for each, and whether they show today.
  const STATE_WORDS = { open: 'Showing', soon: 'Showing: referrals open soon', later: 'Not shown yet: referrals open later', closed: 'Closed: not shown' };
  function projectList(s) {
    return LL.parts(s).map((x) => {
      const p = x.project;
      const bits = (o, dates, st) => [
        list(o.runs).length ? 'Runs: ' + o.runs.map((r) => LL.RUNS[r] || r).join(', ') : '', o.area ? 'Area: ' + o.area : '',
        o.where && o.where.length ? 'Where: ' + o.where.join('; ') : '', o.when ? 'When: ' + o.when : '', o.duration ? 'How long: ' + o.duration : '', o.cost ? 'Cost: ' + o.cost : '', o.places ? o.places : '',
        o.age ? 'Age ' + o.age : '', list(o.eligibility).length ? 'Extra criteria: ' + o.eligibility.join('; ') : '', list(o.gate).length ? 'Essential: ' + o.gate.join('; ') : '',
        list(o.audience).length ? 'Works with: ' + o.audience.join(', ') : '', ...LL.dateWords(dates), STATE_WORDS[st],
      ].filter(Boolean).join('. ');
      const sess = [...x.sessions].sort((a2, b2) => LL.byDay(a2.session, b2.session));
      return el('div', { class: 'proj' },
        el('strong', { text: p.name }), el('code', { class: 'pid', text: p.id }), ': ' + (p.overview || ''),
        el('p', { class: 'hint', text: bits(p, x.dates, x.state) }),
        sess.length ? el('table', { class: 'timetable' },
          el('thead', {}, el('tr', {}, ['Session', 'Day and time', 'Venue', 'For', 'Dates'].map((h) => el('th', { scope: 'col', text: h })))),
          el('tbody', {}, sess.map((c) => {
            const se = c.session;
            const when = LL.timeWords(se);
            return el('tr', {},
              el('td', {}, se.name || '', ' ', el('code', { class: 'pid', text: se.id })),
              el('td', {}, when || el('span', { class: 'gap', text: se.note ? 'In words: ' + se.note : 'Not given' })),
              el('td', { text: [se.venue ? venueText(se.venue) : '', ...list(se.where)].filter(Boolean).join('; ') || '' }),
              el('td', { text: [se.age ? 'Age ' + se.age : '', ...list(se.eligibility)].filter(Boolean).join('; ') }),
              el('td', { text: [...LL.dateWords(c.dates), STATE_WORDS[c.state]].join('. ') }));
          }))) : null);
    });
  }

  function entry(x) {
    const s = x.s;
    const days = daysSince(s.lastUpdated);
    const [revText, revClass] = REVIEW[x.review];
    const p = s.provenance || {};

    const [lText, lClass] = LISTING[x.listing];
    const t = team && team[s.id];
    const state = teamState(x);
    const pills = el('p', { class: 'badges' },
      el('span', { class: 'pill ' + lClass, text: lText }),
      x.isNew ? el('span', { class: 'pill', text: 'Added by ' + x.entry.createdBy + ', ' + when(x.entry.created) }) : null,
      state === 'pending' ? el('span', { class: 'pill blue', text: 'Team chose: ' + CHOICE[t.decision].toLowerCase() + ' (waiting to be applied)' }) : null,
      editState(x) === 'pending' ? el('span', { class: 'pill blue', text: (Object.keys(edits[s.id].changes).length ? 'Details edited by ' : 'Checked as current by ') + edits[s.id].by + ' (waiting to be applied)' }) : null,
      providerNews(x) ? el('span', { class: 'pill warn', text: 'Provider replied: ' + providerNews(x) }) : null,
      x.incomplete ? el('span', { class: 'pill warn', text: 'Details to be completed' }) : null,
      s.hwlFunded ? el('span', { class: 'pill blue', text: 'HWL scheme' }) : null,
      el('span', { class: 'pill', text: LEVEL[s.level] || s.level }),
      el('span', { class: 'pill ' + revClass, text: revText }),
      s.selfReferral ? el('span', { class: 'pill' + (s.selfReferral.allowed === 'yes' ? ' ok' : ''), text: SELF[s.selfReferral.allowed] || s.selfReferral.allowed }) : null,
      x.confidence === 'medium' || x.confidence === 'low' ? el('span', { class: 'pill warn', text: 'Confidence: ' + x.confidence }) : null,
      x.gaps.has('mention') ? el('span', { class: 'pill', text: 'Only shown when mentioned' }) : null,
      x.gaps.has('no-contact') ? el('span', { class: 'pill bad', text: 'No contact details' }) : null,
      ...LL.endingSoon(s).map((e) => el('span', { class: 'pill warn', text: partName(e) + (e.kind === 'ends' ? ' ends ' : ' stops taking referrals ') + LL.longDate(e.date) })),
      ...LL.closedParts(s).map((c) => el('span', { class: 'pill bad', text: partName(c) + ' has closed: no longer shown' })),
      x.gaps.has('too-long') ? el('span', { class: 'pill warn', text: 'Text over the character limits' }) : null
    );

    const dl = el('dl', { class: 'facts' });
    const contact = [];
    if (s.phone) contact.push(el('span', { text: 'Phone: ' + s.phone }));
    if (s.email) contact.push(el('span', {}, 'Email: ', el('a', { href: 'mailto:' + s.email, text: s.email })));
    if (s.webpage) contact.push(el('span', {}, 'Web: ', link(s.webpage, s.webpage)));
    row(dl, 'Contact', contact.length ? el('span', { class: 'stack' }, contact) : el('span', { class: 'gap', text: 'None listed' }));
    row(dl, 'Who it\'s for', s.whoFor);
    row(dl, 'Age', s.age || el('span', { class: 'gap', text: 'Not given' }));
    row(dl, 'Audience', list(s.audience).map((a) => a[0].toUpperCase() + a.slice(1)).join(', '));
    row(dl, 'Health focus', list(s.healthFocus).length ? list(s.healthFocus).map((h) => HEALTH[h] || h).join(', ') : 'No health requirement');
    row(dl, 'Must already be', list(s.gate));
    row(dl, 'Eligibility', list(s.eligibility));
    row(dl, 'Can\'t help', list(s.exclusions));
    row(dl, 'How to get in', list(s.referralRoutes).map((r) => {
      const m = r.match(/^(.*?):?\s*(https?:\/\/\S+)$/);
      return m ? el('span', {}, m[1] ? m[1] + ': ' : '', link(m[2], m[2])) : r;
    }));
    row(dl, 'Self-referral', s.selfReferral ? (SELF[s.selfReferral.allowed] || '') + (s.selfReferral.note ? '. ' + s.selfReferral.note : '') : '');
    row(dl, 'Projects', projectList(s));
    row(dl, 'Places used by every project', list(s.locations));
    row(dl, 'Areas', list(s.areas).join(', '));
    row(dl, 'Categories', list(s.categories).join(', '));
    row(dl, 'Work experience', s.workExperience);
    row(dl, 'Cost', s.cost);
    row(dl, 'Languages and formats', s.languages);
    row(dl, 'Anything coaches should know', s.coachNotes);
    row(dl, 'Team notes', s.notes ? el('span', { class: 'pre', text: s.notes }) : null);
    row(dl, 'Taking new referrals', s.open ? 'Yes' : 'No (never recommended)');
    row(dl, 'Organisation overview', s.organisationOverview || el('span', { class: 'gap', text: 'None yet' }));
    row(dl, 'Over the character limits', tooLong(s));
    if (x.gaps.has('mention')) row(dl, 'Only shown if the person mentions', list(s.requiresMention).slice(0, 8).join(', ') + (s.requiresMention.length > 8 ? ' and ' + (s.requiresMention.length - 8) + ' more' : ''));
    row(dl, 'Source', p.source);
    row(dl, 'Found via', p.foundVia);
    row(dl, 'Checked against', p.checkedUrl ? link(p.checkedUrl, p.checkedUrl) : null);
    row(dl, 'Last confirmed by the provider', p.providerChecked ? fmt(p.providerChecked) : null);
    row(dl, 'Evidence it\'s current', p.evidence);
    row(dl, 'Status in the October 2026 research', p.status);
    row(dl, 'Confidence', p.confidence ? p.confidence[0].toUpperCase() + p.confidence.slice(1) : 'Not rated');
    row(dl, 'Review cycle', s.reviewCycle);

    const file = 'data/services/' + s.id + '.json';
    const L = s.listing || {};
    return el('article', { class: 'entry svc' + (s.hwlFunded ? ' hwl' : '') + ' listing-' + x.listing, id: 'svc-' + s.id },
      el('h3', {}, el('a', { href: '#svc-' + s.id, class: 'anchor', text: s.name })),
      el('p', { class: 'org' }, el('a', { href: 'organisation.html?name=' + encodeURIComponent(s.organisation), text: s.organisation }), el('span', { class: 'id' }, el('code', { text: s.id }))),
      pills,
      L.reason ? el('p', { class: 'listing', text: lText + (x.listing === 'planned' ? ' (' + plannedText(L) + ')' : '') + ': ' + L.reason + (L.by ? ' (' + L.by + (L.date ? ', ' + fmt(L.date) : '') + ')' : '') }) : null,
      team ? decidePanel(x) : null,
      x.isNew ? el('div', { class: 'waiting' }, el('p', { class: 'mt0' }, el('strong', { text: 'New service waiting to be added' }), ' (last saved by ' + x.entry.by + ', ' + when(x.entry.t) + '): ' + x.entry.note),
        el('p', { class: 'hint', text: 'It becomes a file in the data, waiting for review, when the team\'s changes are next applied. If the team has decided to include it, it goes on the live list at the same time.' })) : null,
      edits && !x.isNew && editState(x) === 'pending' ? waitingChanges(x) : null,
      plinks && !x.isNew ? providerPanel(x) : null,
      edits && !x.isNew && reading.has(s.id) && !editing.has(s.id) ? readingPanel(x) : null,
      edits ? (editing.has(s.id) ? editForm(x, x.isNew ? 'new' : 'edit') : el('p', { class: 'edit-open' },
        el('button', { type: 'button', class: 'btn secondary small', text: 'Edit details', onclick: () => { editing.add(s.id); refreshOne(x); const f = document.getElementById('ed-' + s.id + '-name'); if (f) f.focus(); } }),
        !x.isNew && !reading.has(s.id) ? el('button', { type: 'button', class: 'btn secondary small', text: 'Update from text or a document', onclick: () => { reading.set(s.id, { text: '', source: '' }); refreshOne(x); const t = document.getElementById('ex-text-' + s.id); if (t) t.focus(); } }) : null,
        x.isNew ? el('button', { type: 'button', class: 'btn secondary small', text: 'Discard this new service', onclick: () => discardNew(x) }) : null)) : null,
      el('p', { class: 'meta', text: 'Last checked ' + fmt(s.lastUpdated) + ' (' + plural(days, 'day', 'days') + ' ago). Areas: ' + list(s.areas).join(', ') + '. ' + list(s.categories).join(', ') + '.' }),
      el('details', {},
        el('summary', { text: 'Full details' }),
        dl,
        x.isNew ? null : el('p', { class: 'links' },
          el('a', { href: REPO + '/edit/main/' + file, target: '_blank', rel: 'noopener noreferrer', text: 'Edit on GitHub' }),
          el('a', { href: REPO + '/blob/main/' + file, target: '_blank', rel: 'noopener noreferrer', text: 'View the file' }),
          el('a', { href: REPO + '/commits/main/' + file, target: '_blank', rel: 'noopener noreferrer', text: 'Change history' })))
    );
  }

  // ---------- decisions ----------
  function decidePanel(x) {
    const s = x.s;
    const t = team[s.id];
    const name = 'dec-' + s.id;
    const note = el('textarea', { rows: '2', maxlength: '1000', id: 'note-' + s.id, value: t ? t.note || '' : '' });
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const warn = el('p', { class: 'msg info', hidden: true, text: 'Its details still say "' + PLACEHOLDER + '". The decision will be saved, but it can\'t go on the live list until someone fills them in.' });
    // Planned: when it's expected (words or a date), and the day the morning email starts reminding the team.
    const cur = t && t.decision === 'planned' ? t : (s.listing && s.listing.decision === 'planned' ? s.listing : {});
    const expected = el('input', { type: 'text', id: 'exp-' + s.id, maxlength: '60', value: cur.expected || '', placeholder: 'For example: Spring 2027, or 1 April 2027' });
    const checkFrom = el('input', { type: 'date', id: 'chk-' + s.id, value: cur.checkFrom || '' });
    const plannedBox = el('div', { class: 'planned-fields', hidden: !(t ? t.decision === 'planned' : x.listing === 'planned') },
      el('label', { for: 'exp-' + s.id, text: 'Expected to start' }), expected,
      el('label', { for: 'chk-' + s.id, text: 'Remind us to check from (optional)' }), checkFrom,
      el('p', { class: 'hint', text: 'Planned services are never on the live list. From the "check from" day, the morning email asks the team to see whether it has started.' }));
    const radios = Object.keys(CHOICE).map((d) => el('label', {}, el('input', { type: 'radio', name, value: d, checked: t ? t.decision === d : false,
      onchange: () => { warn.hidden = !(d === 'include' && x.incomplete); plannedBox.hidden = d !== 'planned'; } }), CHOICE[d]));
    const save = el('button', { type: 'button', class: 'btn primary small', text: t ? 'Change decision' : 'Save decision', onclick: async () => {
      const picked = radios.map((l) => l.querySelector('input')).find((i) => i.checked);
      const by = $('#by').value.trim();
      const show = (text, kind) => { msg.className = 'msg ' + kind; msg.textContent = text; msg.hidden = false; };
      if (!picked) return show('Choose include, further review, exclude or planned.', 'err');
      if (!by) { $('#by').focus(); return show('Please put your name or initials at the top of the page first.', 'err'); }
      if (picked.value !== 'include' && note.value.trim().length < 3) { note.focus(); return show('Please say briefly why.', 'err'); }
      if (picked.value === 'planned' && !expected.value.trim()) { expected.focus(); return show('Please say when it\'s expected to start.', 'err'); }
      save.disabled = true;
      try {
        await putDecision(x, { decision: picked.value, note: note.value.trim(), by,
          ...(picked.value === 'planned' ? { expected: expected.value.trim(), checkFrom: checkFrom.value || '' } : {}) });
        const again = document.getElementById('svc-' + s.id);
        const m = again && again.querySelector('.decide .msg[role=status]');
        if (m) { m.className = 'msg ok'; m.textContent = 'Saved.'; m.hidden = false; }
      } catch (e) {
        save.disabled = false;
        if (e.status === 401) { signOut('Your session has ended. Please enter the passcode again.'); return; }
        show(e.message, 'err');
      }
    } });
    const history = t ? [{ decision: t.decision, note: t.note, by: t.by, t: t.t }, ...[...(t.history || [])].reverse()] : [];
    return el('fieldset', { class: 'decide' },
      el('legend', { text: 'Team decision' }),
      t ? el('p', { class: 'current', text: 'Decided: ' + CHOICE[t.decision] + (t.decision === 'planned' ? ', ' + plannedText(t) : '') + ' (' + (t.by || 'someone') + ', ' + when(t.t) + ').' + (teamTextApplied(x) ) }) : el('p', { class: 'current', text: 'Not yet decided by the team.' }),
      el('div', { class: 'choices' }, radios),
      warn,
      plannedBox,
      el('label', { class: 'note', for: 'note-' + s.id, text: 'Why (needed for further review, exclude or planned)' }),
      note,
      el('div', { class: 'row-end' }, save, msg),
      history.length > 1 ? el('details', {}, el('summary', { text: 'Earlier decisions' }),
        el('ul', { class: 'notes' }, history.slice(1).map((h) => el('li', {}, el('span', { class: 'when', text: when(h.t) + (h.by ? ' \u00b7 ' + h.by : '') }), CHOICE[h.decision] + (h.decision === 'planned' ? ' (' + plannedText(h) + ')' : '') + (h.note ? ': ' + h.note : ''))))) : null
    );
  }
  // Saves a team decision and redraws what shows it: the service's card, the figures and the review queue.
  async function putDecision(x, body) {
    const d = await api('PUT', '/log/decisions/' + encodeURIComponent(x.s.id), body);
    team[x.s.id] = d.item;
    refreshOne(x);
    summary();
    queueButton();
    return d.item;
  }

  // ---------- review queue ----------
  // Every service still waiting for review (in the data, or new and not yet added) that has no team decision waiting
  // to be applied, one after another, with what's known about why it's waiting and the four choices. It replaces
  // reviewing a batch in a separate spreadsheet: decisions saved here are the team's decisions, applied like any other.
  const inQueue = (x) => (x.listing === 'review' || x.isNew) && teamState(x) !== 'pending';
  const queueDone = new Set(); // decided in the queue since it was opened: kept in view, marked as saved
  function queueButton() {
    const b = $('#open-queue');
    if (!b) return;
    b.hidden = !team;
    b.textContent = 'Review queue (' + services.filter(inQueue).length + ')';
  }
  function openQueue() {
    queueDone.clear();
    const panel = $('#queue-panel');
    panel.hidden = false;
    drawQueue();
    panel.scrollIntoView({ block: 'start' });
    const first = panel.querySelector('.q-item:not(.done) .q-choices button');
    if (first) first.focus();
  }
  function drawQueue() {
    const panel = $('#queue-panel');
    const items = services.filter((x) => inQueue(x) || queueDone.has(x.s.id))
      .sort((a, b) => (b.isNew - a.isNew) || a.s.name.localeCompare(b.s.name));
    const left = items.filter((x) => !queueDone.has(x.s.id)).length;
    panel.replaceChildren(
      el('div', { class: 'q-head' },
        el('h2', { class: 'mt0', id: 'queue-h', text: 'Review queue' }),
        el('button', { type: 'button', class: 'btn secondary small', text: 'Close', onclick: () => { panel.hidden = true; $('#open-queue').focus(); } })),
      el('p', { class: 'hint', text: 'Every service waiting for review that nobody has decided on yet, with what we know about it. Choose include, further review, exclude or planned, say why (except for include) and save: the next one is ready straight away. Decisions are saved for the team at once and go live when the team\'s changes are applied, the same as deciding on a service\'s card below. Services you decide on here stay in the list, marked as saved, until you close it.' }),
      el('p', { class: 'count', role: 'status', 'aria-live': 'polite', text: left ? plural(left, 'service', 'services') + ' to decide' + (queueDone.size ? ', ' + queueDone.size + ' decided just now' : '') + '.' : (queueDone.size ? 'All done: ' + plural(queueDone.size, 'decision', 'decisions') + ' saved. They go live when the team\'s changes are applied.' : 'Nothing is waiting for review.') }),
      ...items.map(queueItem));
  }
  function queueItem(x) {
    const s = x.s;
    const p = s.provenance || {};
    const t = team[s.id];
    const done = queueDone.has(s.id);
    const box = el('article', { class: 'q-item' + (done ? ' done' : ''), id: 'q-' + s.id, 'aria-labelledby': 'qh-' + s.id });
    const facts = el('dl', { class: 'q-facts' });
    const fact = (label, value) => { if (value) facts.append(el('dt', { text: label }), el('dd', {}, value)); };
    fact('Why it\'s waiting', s.listing && s.listing.reason);
    fact('Team notes', s.notes);
    fact('What was found', [p.status, p.evidence].filter(Boolean).join('. '));
    fact('Who it\'s for', s.whoFor && !s.whoFor.startsWith(PLACEHOLDER) ? s.whoFor : '');
    if (x.isNew) fact('Added', 'By ' + x.entry.createdBy + ', ' + when(x.entry.created) + (x.entry.note ? ': ' + x.entry.note : ''));
    if (t) fact('Last decision', CHOICE[t.decision] + (t.note ? ': ' + t.note : '') + ' (' + (t.by || 'someone') + ', ' + when(t.t) + ')');
    const links = el('p', { class: 'q-links' },
      isUrl(s.webpage) ? link(s.webpage, 'Its website') : el('span', { class: 'gap', text: 'No website' }),
      isUrl(p.checkedUrl) && p.checkedUrl !== s.webpage ? [' · ', link(p.checkedUrl, 'Page checked')] : null,
      ' · ',
      el('button', { type: 'button', class: 'linklike', text: x.incomplete ? 'Open its card to fill in the details' : 'Open its card', onclick: () => goToService(s.id) }));
    const head = el('div', { class: 'q-title' },
      el('h3', { id: 'qh-' + s.id, text: s.name }),
      el('span', { class: 'hint', text: [s.organisation, LEVEL[s.level] || s.level].filter(Boolean).join(' · ') }),
      el('p', { class: 'badges' },
        x.isNew ? el('span', { class: 'pill blue', text: 'New: not yet in the data' }) : null,
        x.incomplete ? el('span', { class: 'pill warn', text: 'Details to be completed' }) : null,
        x.confidence === 'medium' || x.confidence === 'low' ? el('span', { class: 'pill warn', text: 'Confidence: ' + x.confidence }) : null,
        x.gaps.has('no-contact') ? el('span', { class: 'pill bad', text: 'No contact details' }) : null));
    if (done) {
      box.append(head, el('p', { class: 'msg ok', text: 'Saved: ' + CHOICE[t.decision] + (t.note ? ' (' + t.note + ')' : '') + '. Waiting to be applied.' }));
      return box;
    }
    let picked = '';
    const note = el('textarea', { rows: '2', maxlength: '1000', id: 'qn-' + s.id, 'aria-describedby': 'qnh-' + s.id });
    const expected = el('input', { type: 'text', id: 'qe-' + s.id, maxlength: '60', placeholder: 'For example: Spring 2027, or 1 April 2027' });
    const plannedBox = el('div', { class: 'planned-fields', hidden: true }, el('label', { for: 'qe-' + s.id, text: 'Expected to start' }), expected);
    const warn = el('p', { class: 'msg info', hidden: true, text: 'Its details still say "' + PLACEHOLDER + '". The decision is saved, but it can\'t go on the live list until someone fills them in: open its card to do that.' });
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const show = (text, kind) => { msg.className = 'msg ' + kind; msg.textContent = text; msg.hidden = false; };
    const buttons = Object.keys(CHOICE).map((d) => el('button', { type: 'button', class: 'q-choice q-' + d, 'aria-pressed': 'false', value: d, text: { include: 'Include', review: 'Further review', exclude: 'Exclude', planned: 'Planned' }[d],
      onclick: () => {
        picked = d;
        for (const b of buttons) b.setAttribute('aria-pressed', String(b.value === d));
        plannedBox.hidden = d !== 'planned';
        warn.hidden = !(d === 'include' && x.incomplete);
        msg.hidden = true;
        (d === 'planned' ? expected : note).focus();
      } }));
    const save = el('button', { type: 'button', class: 'btn primary small', text: 'Save and go to the next', onclick: async () => {
      const by = $('#by').value.trim();
      if (!picked) return show('Choose include, further review, exclude or planned.', 'err');
      if (!by) { $('#by').focus(); return show('Please put your name or initials at the top of the page first.', 'err'); }
      if (picked !== 'include' && note.value.trim().length < 3) { note.focus(); return show('Please say briefly why.', 'err'); }
      if (picked === 'planned' && !expected.value.trim()) { expected.focus(); return show('Please say when it\'s expected to start.', 'err'); }
      save.disabled = true;
      try {
        await putDecision(x, { decision: picked, note: note.value.trim(), by, ...(picked === 'planned' ? { expected: expected.value.trim(), checkFrom: '' } : {}) });
        queueDone.add(s.id);
        drawQueue();
        const next = $('#queue-panel .q-item:not(.done) .q-choices button');
        if (next) { next.closest('.q-item').scrollIntoView({ block: 'nearest' }); next.focus(); }
      } catch (e) {
        save.disabled = false;
        if (e.status === 401) { signOut('Your session has ended. Please enter the passcode again.'); return; }
        show(e.message, 'err');
      }
    } });
    box.append(head, facts, links,
      el('div', { class: 'q-choices', role: 'group', 'aria-label': 'Decision for ' + s.name }, buttons),
      warn, plannedBox,
      el('label', { class: 'note', for: 'qn-' + s.id, text: 'Why' }),
      el('p', { class: 'hint', id: 'qnh-' + s.id, text: 'Needed for further review, exclude or planned. Saved as the reason on the service.' }),
      note,
      el('div', { class: 'row-end' }, save, msg));
    return box;
  }

  const teamTextApplied = (x) => (teamState(x) === 'applied' ? ' The finder already reflects this.' : ' Waiting to be applied to the finder.');

  // ---------- editing details ----------
  const FIELD_LABEL = {
    name: 'Name of the service', organisation: 'Organisation', organisationOverview: 'Organisation overview', open: 'Taking new referrals', level: 'Level', whoFor: 'Who your service is for', age: 'Age',
    webpage: 'Website', email: 'Email', phone: 'Phone', social: 'Social media', locations: 'Places used by every project',
    areas: 'Where it runs', audience: 'Who do you work with?', categories: 'Categories', healthFocus: 'Health focus', eligibility: 'Who can use your service', exclusions: "Who you can't support",
    gate: 'Would turn someone away for not having', referralRoutes: 'How to get in', selfReferral: 'Self-referral', projects: 'Projects', workExperience: 'Work experience',
    cost: 'Cost', languages: 'Languages and formats', coachNotes: 'Anything coaches should know', notes: 'Team notes', reviewCycle: 'Review cycle',
    hwlFunded: 'Healthy Working Life funded', mapLinks: 'Map buttons', logo: 'Logo', requiresMention: 'Only shown when mentioned',
    partners: 'In partnership with', essential: 'Essential answers', residence: 'Who can use it, by where they live', work: 'Work situation', healthNote: 'Health conditions, in their words', ageMin: 'Age from', ageMax: 'Age up to',
    referral: 'Referral needed, and who can make it', answers: 'Where the answers came from', venues: 'Places used by every activity',
    // Older names, for changes saved before November 2026.
    status: 'Status', activities: 'What it offers',
  };

  // A value in words, for "old → new" in the changes waiting.
  function fmtVal(v, k) {
    if (k === 'projects' || k === 'activities') return projectWords(v) || '(none)';
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) return k === 'healthFocus' ? 'No health requirement' : '(none)';
    if (k === 'residence') return LL.residenceWords(v);
    if (k === 'essential') return list(v).map((x) => ({ residence: 'Where people live', work: 'Work situation', age: 'Age', health: 'Health' })[x] || x).join('; ');
    if (k === 'work') return v.needed === 'no' ? 'Any work situation' : LL.workWords(v);
    if (k === 'referral') return v.needed === 'no' ? 'No referral needed' : v.who === 'professional' ? 'Only from a professional' + (v.professionals ? ': ' + v.professionals : '') : 'Anyone can refer, including the person themselves';
    if (k === 'answers') return Object.entries(v).map(([f, a]) => (FIELD_LABEL[f] || f) + ': ' + (LL.LABELS[a.label] || a.label)).join('; ');
    if (k === 'venues') return list(v).map((x) => (typeof x === 'string' ? x : x.name)).join('; ');
    if (Array.isArray(v)) return v.join('; ');
    if (typeof v === 'object' && 'allowed' in v) return (SELF[v.allowed] || v.allowed) + '. ' + v.note + (v.url ? ' ' + v.url : '');
    if (typeof v === 'object') return JSON.stringify(v);
    return v === true ? 'Yes' : v === false ? 'No' : String(v);
  }
  // Text with its web addresses as links that open in a new tab, so they can be checked with one click.
  function linked(text) {
    const t = String(text == null ? '' : text);
    const out = [];
    let last = 0;
    for (const m of t.matchAll(/\b(https?:\/\/[^\s<>"')]+|www\.[^\s<>"')]+)/gi)) {
      const raw = m[0].replace(/[.,;:]+$/, '');
      out.push(t.slice(last, m.index), el('a', { href: /^https?:/i.test(raw) ? raw : 'https://' + raw, target: '_blank', rel: 'noopener noreferrer', text: raw }));
      last = m.index + raw.length;
    }
    out.push(t.slice(last));
    return out.filter((x) => x !== '');
  }

  // A project list in a few words, for "old → new" in the changes waiting.
  function projectWords(ps) {
    return list(ps).map((p) => {
      const d = LL.dateWords(LL.datesOf(p, null));
      const cs = list(p.sessions).map((c) => [c.name, LL.timeWords(c) || c.note, c.venue ? venueText(c.venue) : '', c.age ? 'age ' + c.age : '', ...LL.dateWords(LL.datesOf(p, c))].filter(Boolean).join(', '));
      return (p.name || '') + (p.overview || p.summary ? ': ' + (p.overview || p.summary) : '') + (p.where && p.where.length ? ' Where: ' + p.where.join('; ') + '.' : '') + (p.when ? ' When: ' + p.when + '.' : '') + (p.places ? ' ' + p.places + '.' : '') + (p.age ? ' Age ' + p.age + '.' : '') + (list(p.eligibility).length ? ' Extra criteria: ' + p.eligibility.join('; ') + '.' : '') + (list(p.gate).length ? ' Turned away without: ' + p.gate.join('; ') + '.' : '') + (d.length ? ' ' + d.join(', ') + '.' : '') + (cs.length ? ' Sessions: ' + cs.join('; ') + '.' : '');
    }).join(' | ');
  }

  function waitingChanges(x) {
    const e = edits[x.s.id];
    const discard = el('button', { type: 'button', class: 'btn secondary small', text: 'Discard these changes', onclick: async () => {
      if (!confirm('Discard the changes waiting for ' + x.s.name + '?')) return;
      try {
        await api('DELETE', '/log/edits/' + encodeURIComponent(x.s.id), { by: $('#by').value.trim() || 'someone' });
        delete edits[x.s.id];
        refreshOne(x);
        summary();
      } catch (err) {
        if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
        alert(err.message);
      }
    } });
    return el('div', { class: 'waiting' },
      el('p', { class: 'mt0' }, el('strong', { text: 'Changes waiting to be applied' }), ' (' + e.by + ', ' + when(e.t) + (e.checked ? ', checked as current' : '') + '): ' + e.note),
      Object.keys(e.changes).length ? null : el('p', { text: 'No changes to the details: the last-checked date moves on when applied.' }),
      el('dl', { class: 'facts' }, Object.keys(e.changes).flatMap((k) => [el('dt', { text: FIELD_LABEL[k] || k }),
        el('dd', {}, el('del', {}, ...linked(fmtVal(x.s[k], k))), ' → ', el('ins', {}, ...linked(fmtVal(e.changes[k], k))))])),
      discard);
  }

  // ---------- provider review links ----------
  // A private link for one named contact at a scheme (site/provider-check.html#<code>). They check every detail and
  // reply "all correct" or with changes. Replies wait here; the team saves them as an ordinary edit.
  const linksFor = (id) => (plinks || []).filter((l) => l.id === id).sort((a, b) => b.created.localeCompare(a.created));
  const linkUrl = (l) => new URL('../provider-check.html', location.href).href + '#' + l.token;
  const linkState = (l) => (l.cancelled ? 'cancelled' : Date.parse(l.expires) < Date.now() ? 'expired' : 'active');
  // The newest reply, and whether the team has dealt with it: marked as dealt with, or a check with the partner
  // saved for the service since (an unrelated later edit doesn't count). Same rule as newestReply in flow.js.
  // A listing the organisation has confirmed (live) on or after the reply's day counts as dealt with too.
  const confirmedSince = (s, r) => Boolean(s && s.provenance && s.provenance.providerChecked && s.provenance.providerChecked >= r.t.slice(0, 10));
  function newestReply(id) {
    const replies = linksFor(id).flatMap((l) => l.replies.map((r) => ({ ...r, link: l }))).sort((a, b) => b.t.localeCompare(a.t));
    const r = replies[0];
    const e = edits && edits[id];
    const x = services.find((y) => y.s.id === id);
    return { reply: r || null, handled: Boolean(r && (r.handled || (e && e.t > r.t && e.checkedWith === 'provider') || confirmedSince(x && x.s, r))), count: replies.length };
  }
  // Marks a reply as dealt with once it has been saved (same as markHandled in flow.js). Best effort: the saved check
  // with the provider already counts.
  async function markHandled(reply, by, note) {
    try {
      const d = await api('POST', '/log/provider-links/' + reply.token + '/handled', { t: reply.t, by, note: String(note || '').slice(0, 500) });
      const i = d.link && plinks ? plinks.findIndex((l) => l.token === d.link.token) : -1;
      if (i >= 0) plinks[i] = d.link;
    } catch { /* the saved edit still counts */ }
  }
  // Where a service is with the provider: not sent (live or not), sent with no reply, or replied (the newest reply
  // still waiting for the team, or dealt with). "Sent" means a review link was made, whatever its state now.
  function providerState(x) {
    if (!linksFor(x.s.id).length) return x.listing === 'include' ? 'live-not-sent' : 'not-sent-other';
    const { reply, handled } = newestReply(x.s.id);
    if (!reply) return 'no-reply';
    return handled ? 'replied-handled' : 'reply-waiting';
  }
  const PROVIDER_GROUP = {
    'not-sent': ['live-not-sent', 'not-sent-other'],
    sent: ['no-reply', 'reply-waiting', 'replied-handled'],
    replied: ['reply-waiting', 'replied-handled'],
  };
  function providerNews(x) {
    if (!plinks) return '';
    const { reply, handled } = newestReply(x.s.id);
    if (!reply || handled) return '';
    return reply.allCorrect ? 'all correct' : 'changes to review';
  }
  async function copy(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const was = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = was; }, 2000);
    } catch {
      prompt('Copy this:', text);
    }
  }
  const emailText = (x, l) => `Subject: Please check your details on the Kirklees Healthy Working Life Support Finder (${x.s.name})

Hi ${l.contact},

We're piloting the Healthy Working Life Support Finder with a very limited number of schemes at the moment. It's a tool that helps work and health coaches in Kirklees find the right support for the people they work with, and it includes ${x.s.name}.

Please could you check the details we hold about your service, and correct anything that's wrong or missing? It takes about 5 minutes. Use this link (it's just for you, so please don't share it):

${linkUrl(l)}

The link works until ${fmt(l.expires.slice(0, 10))}. We check any changes before they appear on the Support Finder.

Unless we've asked you to take part in the pilot, please don't use the Support Finder itself, or share it with anyone, until it's out of the pilot phase. It's crucial that we learn from the pilot sites first. We'll let you know when it's ready for everyone.

Thank you,
`;

  // Once a provider has replied, they can be invited to join the pilot (the email text is shared with the To do
  // pages, in flow.js). Whether their organisation is in the pilot is a switch on its Organisations page.
  function pilotInvite(s, r) {
    const F = window.FLOW;
    if (!F || !F.inviteText) return null;
    const org = organisations.find((o) => o.name === s.organisation || (o.aliases || []).includes(s.organisation));
    const on = org && pilotOrgs && pilotOrgs[org.id];
    return el('p', { class: 'hint' }, on ? s.organisation + ' is in the pilot. ' : 'Invite them to join the pilot: ',
      el('button', { type: 'button', class: 'btn secondary small', text: 'Copy a pilot invitation email', onclick: (ev) => copy(F.inviteText({ contact: r.name, service: s.name }), ev.currentTarget) }),
      ' Attach the quick guide before sending.', org ? ' ' : '', org ? el('a', { href: 'organisation.html?id=' + encodeURIComponent(org.id), text: on ? 'Organisation page' : 'Mark them as in the pilot' }) : null);
  }

  function providerPanel(x) {
    const s = x.s;
    const links = linksFor(s.id);
    const live = x.listing === 'include';
    const by = () => $('#by').value.trim();
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const say = (text, kind) => { msg.className = 'msg ' + kind; msg.textContent = text; msg.hidden = false; };
    const fail = (err) => { if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.'); say(err.message, 'err'); };
    const box = el('fieldset', { class: 'decide provider' }, el('legend', { text: 'Check with the provider' }));

    // The newest reply first, with what to do about it.
    const { reply: r, handled, count } = newestReply(s.id);
    if (r) {
      const keys = Object.keys(r.changes || {});
      const who = r.name + (r.name !== r.link.contact ? ' (link sent to ' + r.link.contact + ')' : '');
      const recordChecked = el('button', { type: 'button', class: 'btn primary small', text: 'Record as checked with the provider', onclick: async () => {
        if (!by()) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
        if (editState(x) === 'pending' && !confirm('There are changes waiting for this service already. Recording it as checked replaces them. Carry on?')) return;
        recordChecked.disabled = true;
        try {
          const d = await api('PUT', '/log/edits/' + encodeURIComponent(s.id), { changes: {}, before: {}, by: by(), checked: true, checkedUrl: '', checkedWith: 'provider',
            note: 'Checked with ' + r.name + ' (provider) using a review link, ' + fmt(r.t.slice(0, 10)) + ': everything correct.' + (r.note ? ' They added: ' + r.note : '') });
          edits[s.id] = d.item;
          await markHandled({ token: r.link.token, t: r.t }, by(), 'Recorded as checked with the provider.');
          refreshOne(x);
          summary();
        } catch (err) { recordChecked.disabled = false; fail(err); }
      } });
      const review = el('button', { type: 'button', class: 'btn primary small', text: 'Review their changes in Edit details', onclick: () => {
        prefill[s.id] = { changes: r.changes || {}, note: 'From ' + r.name + ' (provider) using a review link, ' + fmt(r.t.slice(0, 10)) + '.' + (r.note ? ' They said: ' + r.note : ''), reply: { token: r.link.token, t: r.t } };
        editing.add(s.id);
        refreshOne(x);
        const f = document.querySelector('#svc-' + CSS.escape(s.id) + ' .edit');
        if (f) { f.scrollIntoView({ block: 'start' }); const first = f.querySelector('input, textarea, select'); if (first) first.focus(); }
      } });
      // Remove a reply completely, for a test reply or one sent by mistake. The provider's page stops mentioning it too.
      const removeBtn = el('button', { type: 'button', class: 'btn secondary small', text: 'Remove this reply', onclick: async () => {
        if (!by()) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
        if (!confirm('Remove this reply from ' + r.name + ' (' + when(r.t) + ') completely? Use this for test replies or ones sent by mistake. It can\'t be undone.')) return;
        removeBtn.disabled = true;
        try {
          const d = await api('POST', '/log/provider-links/' + r.link.token + '/remove-reply', { t: r.t, by: by() });
          const i = plinks.findIndex((l) => l.token === r.link.token);
          if (i >= 0) plinks[i] = d.link;
          refreshOne(x);
          summary();
        } catch (err) { removeBtn.disabled = false; fail(err); }
      } });
      box.append(el('div', { class: 'reply' + (handled ? ' handled' : '') },
        el('p', { class: 'mt0' }, el('strong', { text: r.allCorrect ? 'Provider said everything is correct' : keys.length ? 'Provider sent changes' : 'Provider sent a comment' }),
          ' (' + who + ', ' + when(r.t) + ')' + (count > 1 ? '. ' + plural(count, 'reply', 'replies') + ' in all; this is the newest.' : '.')),
        r.note ? el('p', {}, el('em', { text: '"' + r.note + '"' })) : null,
        keys.length ? el('dl', { class: 'facts' }, keys.flatMap((k) => [el('dt', { text: FIELD_LABEL[k] || k }),
          el('dd', {}, el('del', {}, ...linked(fmtVal(r.before ? r.before[k] : s[k], k))), ' → ', el('ins', {}, ...linked(fmtVal(r.changes[k], k))))])) : null,
        handled ? el('p', { class: 'hint', text: (r.handled ? 'Dealt with by ' + r.handled.by + (r.handled.note ? ': ' + r.handled.note.replace(/\.?$/, '.') : '.') : 'Dealt with: the team has saved a check with the provider for this service since this reply.') + ' To change the listing now, use Edit details: it shows what the listing says today.' }) : null,
        // Once a reply has been dealt with, opening the form filled in with it would show its (older) values as if
        // they were current, so the button goes.
        handled ? null : el('div', { class: 'row-end' }, r.allCorrect ? recordChecked : keys.length ? review : null),
        el('div', { class: 'row-end' }, removeBtn),
        pilotInvite(s, r)));
    }

    // Links already made.
    if (links.length) {
      box.append(el('ul', { class: 'plinks' }, links.map((l) => {
        const st = linkState(l);
        const copyBtn = el('button', { type: 'button', class: 'btn secondary small', text: 'Copy link', onclick: (ev) => copy(linkUrl(l), ev.currentTarget) });
        const mailBtn = el('button', { type: 'button', class: 'btn secondary small', text: 'Copy an email to send', onclick: (ev) => copy(emailText(x, l), ev.currentTarget) });
        const cancelBtn = el('button', { type: 'button', class: 'btn secondary small', text: 'Cancel link', onclick: async () => {
          if (!by()) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
          if (!confirm('Cancel the link for ' + l.contact + '? It stops working straight away. Their replies are kept.')) return;
          try {
            const d = await api('POST', '/log/provider-links/' + l.token + '/cancel', { by: by() });
            Object.assign(l, d.link);
            refreshOne(x);
          } catch (err) { fail(err); }
        } });
        const stateText = st === 'active' ? 'works until ' + fmt(l.expires.slice(0, 10)) : st === 'expired' ? 'expired ' + fmt(l.expires.slice(0, 10)) : 'cancelled by ' + l.cancelled.by + ', ' + when(l.cancelled.t);
        return el('li', { class: 'plink ' + st },
          el('span', { text: 'Link for ' + l.contact + ' (made by ' + l.by + ', ' + when(l.created) + '): ' + stateText + '. ' + (l.replies.length ? plural(l.replies.length, 'reply', 'replies') + '.' : 'No reply yet.') }),
          st === 'active' ? el('span', { class: 'row-end' }, copyBtn, mailBtn, cancelBtn) : null);
      })));
    }

    // Making a new link.
    if (!live) {
      box.append(el('p', { class: 'hint', text: 'Provider links can only be made for services on the live list.' }));
    } else if (sending.has(s.id)) {
      const who = el('input', { type: 'text', id: 'pl-who-' + s.id, maxlength: '80', autocomplete: 'off' });
      const days = el('select', { id: 'pl-days-' + s.id }, [14, 30, 60, 90].map((d) => el('option', { value: String(d), text: d + ' days', selected: d === 30 })));
      const make = el('button', { type: 'button', class: 'btn primary small', text: 'Make the link', onclick: async () => {
        if (who.value.trim().length < 2) { who.focus(); return say("Give the name of the person you're sending it to.", 'err'); }
        if (!by()) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
        make.disabled = true;
        try {
          const d = await api('POST', '/log/provider-links', { id: s.id, contact: who.value.trim(), days: Number(days.value), by: by() });
          plinks.push(d.link);
          sending.delete(s.id);
          refreshOne(x);
          const again = document.querySelector('#svc-' + CSS.escape(s.id) + ' .provider');
          if (again) again.append(el('p', { class: 'msg ok', text: 'Link made. Use "Copy an email to send" (or "Copy link") and email it to ' + d.link.contact + ' yourself.' }));
        } catch (err) { make.disabled = false; fail(err); }
      } });
      box.append(el('div', { class: 'edit-grid' },
        el('div', { class: 'field' }, el('label', { for: who.id, text: 'Name of the person at the service' }), who, el('p', { class: 'hint', text: 'Just their name. Don\'t put their email address here.' })),
        el('div', { class: 'field' }, el('label', { for: days.id, text: 'Link works for' }), days)),
        el('div', { class: 'row-end' }, make, el('button', { type: 'button', class: 'btn secondary small', text: 'Cancel', onclick: () => { sending.delete(s.id); refreshOne(x); } })));
      setTimeout(() => who.focus(), 0);
    } else {
      box.append(el('p', { class: 'hint mt0', text: links.length ? '' : 'Send the provider a private link to check every detail of this service (including who it\'s for and who can\'t use it) and send corrections. Their reply comes back here for the team to check.' }),
        el('div', { class: 'row-end' }, el('button', { type: 'button', class: 'btn secondary small', text: links.length ? 'Make another link' : 'Send to provider for checking', onclick: () => { sending.add(s.id); refreshOne(x); } })));
    }
    box.append(msg);
    return box;
  }

  // ---------- "Update from text or a document" (worker/src/extract.js, site/extract-files.js) ----------
  // Paste new information or choose a document; Claude suggests changes to this listing. The ticked ones are put
  // into Edit details, where the team checks them and saves them as an ordinary edit. Nothing is saved before that.
  function readingPanel(x) {
    const s = x.s;
    const st = reading.get(s.id);
    const box = el('fieldset', { class: 'decide extract' }, el('legend', { text: 'Update from text or a document' }));
    const msg = el('p', { class: 'msg', role: 'status', hidden: !st.error });
    if (st.error) { msg.className = 'msg err'; msg.textContent = st.error; }
    const close = () => { reading.delete(s.id); refreshOne(x); };
    const goTo = (sel) => { const n = document.querySelector('#svc-' + CSS.escape(s.id) + ' ' + sel); if (n) { n.scrollIntoView({ block: 'nearest' }); if (n.focus) n.focus(); } };

    if (!st.result) {
      const text = el('textarea', { id: 'ex-text-' + s.id, rows: '7', maxlength: '30000', value: st.text || '', oninput: (ev) => { st.text = ev.target.value; } });
      const page = el('input', { type: 'url', id: 'ex-url-' + s.id, maxlength: '2000', value: st.url || '', placeholder: 'https://', oninput: (ev) => { st.url = ev.target.value; } });
      const file = el('input', { type: 'file', id: 'ex-file-' + s.id, accept: '.pdf,.docx,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*', onchange: (ev) => { st.file = ev.target.files[0] || null; } });
      const source = el('input', { type: 'text', id: 'ex-source-' + s.id, maxlength: '200', value: st.source || '', placeholder: 'For example: provider leaflet, Dec 2026', oninput: (ev) => { st.source = ev.target.value; } });
      const go = el('button', { type: 'button', class: 'btn primary small', text: st.busy ? 'Reading…' : 'Read it and suggest changes', disabled: st.busy, onclick: () => run(x) });
      box.append(
        el('p', { class: 'hint mt0', text: 'Paste new information about this service, give the address of a web page about it, or choose a document (a PDF leaflet or briefing note, a Word document, or a photo or screenshot). You can use more than one. Claude reads it against this listing and suggests changes for you to check. Nothing changes until you save them in Edit details.' }),
        el('div', { class: 'field' }, el('label', { for: text.id, text: 'Paste text (optional)' }), text),
        el('div', { class: 'field' }, el('label', { for: page.id, text: 'Or a web page about it (optional)' }), el('p', { class: 'hint mt0', text: 'Some sites, such as Facebook, can\u2019t be read this way: paste their text or upload a screenshot instead.' }), page),
        el('div', { class: 'field' }, el('label', { for: file.id, text: 'Or choose a document (optional, up to 5 MB)' }), file),
        el('div', { class: 'field' }, el('label', { for: source.id, text: 'Where it’s from (optional)' }), source),
        el('p', { class: 'hint', text: 'Please leave out anything about the people who use the service. The text and document are sent to Claude to read and aren’t kept.' }),
        el('div', { class: 'row-end' }, go, el('button', { type: 'button', class: 'btn secondary small', text: 'Cancel', disabled: st.busy, onclick: close })),
        st.busy ? el('p', { class: 'msg info', role: 'status', text: 'Claude is reading it. This usually takes 10 to 60 seconds; a long document can take a bit longer.' }) : msg);
      return box;
    }

    const r = st.result;
    const ticks = new Map();
    const put = el('button', { type: 'button', class: 'btn primary small', text: 'Put the ticked changes into Edit details', onclick: () => {
      const chosen = r.suggestions.filter((g) => ticks.get(g.field).checked);
      if (!chosen.length) { msg.className = 'msg err'; msg.textContent = 'Tick at least one change first.'; msg.hidden = false; return; }
      const from = r.source ? r.source : 'new information';
      prefill[s.id] = {
        changes: Object.fromEntries(chosen.map((g) => [g.field, g.value])),
        note: 'From ' + from + ' (read with Claude): ' + chosen.map((g) => g.label).join(', ') + '.',
        from: 'extract',
      };
      reading.delete(s.id);
      editing.add(s.id);
      refreshOne(x);
      goTo('.edit');
    } });
    const fixButton = () => { put.disabled = ![...ticks.values()].some((t) => t.checked); };

    box.append(el('p', { class: 'mt0' }, el('strong', { text: 'Claude has read ' + (r.source || 'it') + '.' }),
      ' ' + (r.suggestions.length ? plural(r.suggestions.length, 'change is', 'changes are') + ' suggested. Untick any you don’t want.' : 'It found nothing to change in this listing.')));
    if (r.sameService !== 'yes') box.append(el('p', { class: 'msg warn', text: (r.sameService === 'no' ? 'This doesn’t look like it’s about ' : 'It may not be about ') + s.name + (r.sameServiceNote ? ': ' + r.sameServiceNote : '.') }));
    if (r.truncated) box.append(el('p', { class: 'msg warn', text: 'The answer was cut short, so some changes may be missing. Try a shorter part of the document.' }));
    if (r.suggestions.length) {
      box.append(el('ul', { class: 'suggest' }, r.suggestions.map((g) => {
        const cb = el('input', { type: 'checkbox', id: 'ex-' + s.id + '-' + g.field, checked: true, onchange: fixButton });
        ticks.set(g.field, cb);
        return el('li', {},
          el('label', { class: 'inline', for: cb.id }, cb, el('strong', { text: g.label })),
          el('p', { class: 'was-now' }, el('del', {}, ...linked(fmtVal(g.before, g.field))), ' → ', el('ins', {}, ...linked(fmtVal(g.value, g.field)))),
          g.evidence ? el('p', { class: 'hint', text: 'From the source: “' + g.evidence + '”' }) : null);
      })));
    }
    if (r.notUsed.length) {
      box.append(el('p', {}, el('strong', { text: 'Couldn’t use' }), ' (check these yourself, and add them in Edit details if they’re right):'),
        el('ul', { class: 'not-used' }, r.notUsed.map((n) => el('li', {}, n.what ? el('span', { text: n.what + ': ' }) : null, n.why))));
    }
    box.append(el('div', { class: 'row-end' },
      r.suggestions.length ? put : null,
      el('button', { type: 'button', class: 'btn secondary small', text: 'Try again with something else', onclick: () => { st.result = null; st.file = null; refreshOne(x); } }),
      el('button', { type: 'button', class: 'btn secondary small', text: 'Close', onclick: close })), msg);
    return box;
  }

  async function run(x) {
    const s = x.s;
    const st = reading.get(s.id);
    if (!st || st.busy) return;
    st.error = '';
    let text = String(st.text || '').trim();
    const url = String(st.url || '').trim();
    let file = null;
    if (!text && !url && !st.file) { st.error = 'Paste some text, give a web address or choose a document first.'; return refreshOne(x); }
    if (!API) { st.error = 'This page has not been connected to the Worker yet.'; return refreshOne(x); }
    st.busy = true;
    refreshOne(x);
    try {
      if (st.file) {
        const f = await window.EXTRACT_FILES.prepare(st.file);
        if (f.kind === 'text') text = (text ? text + '\n\n' : '') + 'FROM THE WORD DOCUMENT "' + st.file.name + '":\n' + f.text;
        else file = f;
      }
      if (text.length > 30000) throw new Error('That’s too much text (at most 30,000 characters). Please use the part about this service.');
      // The listing as it will be once any changes already waiting are applied, so the suggestions build on them.
      const waitingNow = editState(x) === 'pending' && edits[s.id] && edits[s.id].changes ? edits[s.id].changes : {};
      const meta = {
        service: { ...s, ...waitingNow },
        venues: list(venues).map((v) => ({ id: v.id, name: v.name, address: v.address, postcode: v.postcode })),
        text,
        url: url || undefined,
        source: String(st.source || '').trim() || (st.file ? st.file.name : ''),
        file: file ? { kind: file.kind, mediaType: file.mediaType } : undefined,
      };
      let res;
      try {
        res = await fetch(API + '/extract', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-team-passcode': pass }, body: JSON.stringify(meta) + (file ? '\n' + file.data : '') });
      } catch {
        throw new Error('Could not reach the Worker. Please check your connection and try again.');
      }
      const d = await res.json().catch(() => ({}));
      if (res.status === 401) { reading.delete(s.id); return signOut('Your session has ended. Please enter the passcode again.'); }
      if (!res.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
      st.result = d;
    } catch (err) {
      st.error = err.message;
    } finally {
      st.busy = false;
    }
    if (reading.has(s.id)) refreshOne(x);
  }

  // mode: 'edit' a service in the data, 'new' a new service waiting to be added, or 'add' a brand new one.
  // The questions are the shared listing form (../listing-form.js), the same as the provider review page, plus the
  // team-only questions.
  function editForm(x, mode = 'edit') {
    const s = x.s;
    const teamPending = (mode === 'edit' && edits[s.id] && editState(x) === 'pending' && edits[s.id].changes) || {};
    const fromProvider = mode === 'edit' ? prefill[s.id] : null;
    const pending = fromProvider ? { ...teamPending, ...fromProvider.changes } : teamPending;
    const id = (k) => 'ed-' + s.id + '-' + k;
    const lf = LISTING_FORM.build({
      values: { ...s, ...pending }, original: s, mode: 'team', choices, organisations: orgNames(), venues, prefix: 'ed-' + s.id, headingLevel: mode === 'add' ? 3 : 5,
      onChange: () => lf && lf.mark(mode === 'edit' ? lf.changes() : {}),
    });
    if (mode === 'edit') lf.mark(lf.changes());
    const form = el('form', { class: 'edit-form lf', novalidate: true });
    let idBox = null;
    let idTouched = false;
    if (mode === 'add') {
      idBox = el('input', { id: id('newid'), type: 'text', maxlength: '50', value: '', oninput: () => { idTouched = true; } });
      form.append(el('div', { class: 'lf-field' }, el('label', { for: id('newid'), text: 'Id (used for the file name)' }), el('p', { class: 'hint', text: 'Made from the name. Lower-case letters, numbers and hyphens.' }), idBox));
      lf.node.querySelector('#' + CSS.escape(id('name'))).addEventListener('input', (ev) => { if (!idTouched) idBox.value = slug(ev.target.value); });
      if (s.name) idBox.value = slug(s.name);
    }
    form.append(lf.node);

    const checkedBox = el('input', { type: 'checkbox', id: id('checked'), checked: mode !== 'edit' || Boolean(fromProvider && fromProvider.from !== 'extract') });
    // Opened with the service's own "Edit details" while a partner's reply is waiting: ask whether this save deals with
    // it (ticked to start with), so the reply comes off the To do list and the save counts as checked with the partner.
    const open = mode === 'edit' && !fromProvider ? newestReply(s.id) : null;
    const waitingReply = open && open.reply && !open.handled ? open.reply : null;
    const replyBox = waitingReply ? el('input', { type: 'checkbox', id: id('deals'), checked: true }) : null;
    const where = el('input', { id: id('checked-url'), type: 'url', value: '' });
    const why = el('textarea', { id: id('why'), rows: '2', maxlength: '1000' });
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const say = (text, kind) => { msg.className = 'msg ' + kind; msg.textContent = text; msg.hidden = false; };
    if (mode !== 'edit') where.value = (added && added[s.id] && added[s.id].checkedUrl) || '';
    if (mode === 'new' && added[s.id]) why.value = added[s.id].note || '';
    if (mode === 'add' && x.why) why.value = x.why;
    if (fromProvider) why.value = fromProvider.note;
    const cancel = () => {
      delete prefill[s.id];
      if (mode === 'add') { $('#add-panel').replaceChildren(); $('#add-panel').hidden = true; $('#add-service').focus(); return; }
      editing.delete(s.id);
      refreshOne(x);
    };
    form.append(el('fieldset', { class: 'checks save-box' }, el('legend', { text: 'Save' }),
      mode === 'edit' ? el('label', { class: 'inline' }, checkedBox, 'I have checked these details are current (with the provider or its website)') : null,
      replyBox ? el('label', { class: 'inline' }, replyBox, 'This deals with ' + waitingReply.name + '’s reply from ' + fmt(waitingReply.t.slice(0, 10)) + ' (it comes off the To do list)') : null,
      el('div', { class: 'field' }, el('label', { for: id('checked-url'), text: mode === 'edit' ? 'Where you checked (optional web address)' : 'Where you checked the details (optional web address)' }), where),
      el('div', { class: 'field' }, el('label', { for: id('why'), text: mode === 'edit' ? 'What changed and why' : 'Where this service came from, and why add it' }), why),
      el('div', { class: 'row-end' },
        el('button', { type: 'submit', class: 'btn primary small', text: mode === 'add' ? 'Add this service for review' : 'Save changes' }),
        el('button', { type: 'button', class: 'btn secondary small', text: 'Cancel', onclick: cancel }),
        msg)));

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const out = lf.read();
      const problem = lf.check();
      if (problem) { if (problem.el && problem.el.focus) problem.el.focus(); return say(problem.message, 'err'); }
      const by = $('#by').value.trim();
      if (mode !== 'edit') return saveNew(out, by);

      // Only what differs from the data is sent, with what the data said, so a later change can be spotted.
      const changes = lf.changes();
      // For a change that was already waiting, keep what it replaced, so the apply step can still spot a newer fix
      // in the data; otherwise what the data says now.
      const before = {};
      const was = edits[s.id] && edits[s.id].before;
      for (const k of Object.keys(changes)) before[k] = k in teamPending && was && k in was ? was[k] : s[k] === undefined ? null : s[k];
      if (!Object.keys(changes).length) return say(edits[s.id] ? 'Nothing differs from the data. Use "Discard these changes" to drop the waiting changes.' : 'Nothing has changed.', 'err');
      if (!by) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
      if (why.value.trim().length < 3) { why.focus(); return say('Please say briefly what changed and why.', 'err'); }
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        // Dealing with a partner's reply counts as checked with the partner: they went through the whole listing.
        const dealsWithReply = Boolean(replyBox && replyBox.checked);
        const d = await api('PUT', '/log/edits/' + encodeURIComponent(s.id), { changes, before, note: why.value.trim(), by, checked: checkedBox.checked || dealsWithReply, checkedUrl: where.value.trim(),
          checkedWith: (checkedBox.checked && fromProvider && !['suggestion', 'extract'].includes(fromProvider.from)) || dealsWithReply ? 'provider' : null });
        edits[s.id] = d.item;
        if (fromProvider && fromProvider.reply) await markHandled(fromProvider.reply, by, 'Saved through Edit details.');
        if (dealsWithReply) await markHandled({ token: waitingReply.link.token, t: waitingReply.t }, by, 'Saved through Edit details.');
        editing.delete(s.id);
        delete prefill[s.id];
        refreshOne(x);
        summary();
        const again = document.getElementById('svc-' + s.id);
        const w = again && again.querySelector('.waiting');
        if (w) { w.prepend(el('p', { class: 'msg ok', text: 'Saved. The changes will reach the finder once they are applied.' })); w.scrollIntoView({ block: 'nearest' }); }
      } catch (err) {
        btn.disabled = false;
        if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
        say(err.message, 'err');
      }
    });

    // A new service (added now, or waiting to be added): the whole service is saved, not just what changed.
    let dupeWarned = '';
    async function saveNew(out, by) {
      const newId = mode === 'add' ? idBox.value.trim() : s.id;
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(newId) || newId.length > 50) { if (idBox) idBox.focus(); return say('The id must be lower-case letters, numbers and single hyphens (up to 50).', 'err'); }
      if (mode === 'add' && (services.some((y) => y.s.id === newId))) { idBox.focus(); return say('A service with that id already exists. Choose another id.', 'err'); }
      if (!by) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
      if (why.value.trim().length < 3) { why.focus(); return say('Please say briefly where this service came from and why it should be added.', 'err'); }
      if (mode === 'add') {
        const dupes = possibleDuplicates(out, newId);
        const key = dupes.map((y) => y.s.id).join();
        if (dupes.length && dupeWarned !== key) {
          dupeWarned = key;
          return say('This may already be listed: ' + dupes.slice(0, 4).map((y) => y.s.name + ' (' + y.s.organisation + ')').join('; ') + '. Check, then press "Add this service for review" again to add it anyway.', 'err');
        }
      }
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        const d = await api('PUT', '/log/new/' + encodeURIComponent(newId), { service: out, note: why.value.trim(), by, checkedUrl: where.value.trim() });
        added[newId] = d.item;
        editing.delete(newId);
        rebuild();
        if (mode === 'add') {
          $('#add-panel').replaceChildren();
          $('#add-panel').hidden = true;
          for (const f of FIELDS) if (f !== 'sort') input[f].value = '';
          input.listing.value = 'new';
        }
        summary();
        update();
        const again = document.getElementById('svc-' + newId);
        if (again) {
          again.querySelector('.waiting').prepend(el('p', { class: 'msg ok', text: mode === 'add' ? 'Added. The team can now review it, edit it and decide on it like any other service.' : 'Saved.' }));
          again.scrollIntoView({ block: 'nearest' });
        }
      } catch (err) {
        btn.disabled = false;
        if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
        say(err.message, 'err');
      }
    }

    const heading = mode === 'add' ? 'Add a service' : 'Edit details';
    const intro = mode === 'add'
      ? 'The new service is saved for the team straight away, as "New: not yet in the data". It is reviewed and decided on like any other, and becomes part of the data when the team\'s changes are next applied. It is never put live without a team decision to include it.'
      : (fromProvider && fromProvider.from === 'suggestion' ? 'The project from the suggestion is added at the end of "Projects" below. Check it with the service, add what is missing, then save. '
        : fromProvider && fromProvider.from === 'extract' ? 'The changes you ticked are filled in below (on top of any changes already waiting), and changed answers are marked. Check them against the source, adjust anything, then save. Tick "I have checked these details are current" if the source is the provider\'s own and up to date. '
        : fromProvider ? 'The provider\'s changes are filled in below (on top of any changes already waiting). Check them, adjust anything, then save. ' : '') + 'Changes are saved for the team straight away and reach the finder once applied. Boxes still marked "' + PLACEHOLDER + '" are highlighted.';
    return el('section', { class: 'edit', 'aria-label': mode === 'add' ? heading : 'Edit ' + s.name }, el(mode === 'add' ? 'h2' : 'h4', { text: heading }), el('p', { class: 'hint', text: intro }),
      x.fromNote ? el('p', { class: 'msg warn from-suggestion', text: x.fromNote }) : null, form);
  }

  const slug = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  const simple = (t) => String(t || '').toLowerCase().replace(/\b(the|and|of|for|in|ltd|cic|kirklees|service|services)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  // Services that look like the same thing: the same simplified name, or the same web site (bar big shared sites).
  function possibleDuplicates(out, newId) {
    const n = simple(out.name);
    const h = host(out.webpage);
    const shared = /^(gov\.uk|nhs\.uk|kirklees\.gov\.uk|facebook\.com|westyorks-ca\.gov\.uk)$/;
    return services.filter((y) => y.s.id !== newId && ((n && simple(y.s.name) === n) || (n.length > 6 && simple(y.s.name).includes(n)) || (h && !shared.test(h) && host(y.s.webpage) === h)));
  }

  function blankService() {
    return {
      id: 'new-service', name: '', organisation: '', open: true, hwlFunded: false, level: 'local', audience: ['individual'],
      categories: [], whoFor: '', age: null, webpage: null, email: null, phone: null, social: [], locations: [], areas: [], eligibility: [], exclusions: [],
      gate: [], healthFocus: [], groups: [], referralRoutes: [], selfReferral: { allowed: 'tbc', note: '' }, projects: [{ id: '', name: '', overview: '' }],
      workExperience: 'No', reviewCycle: 'Quarterly',
    };
  }

  // A "Suggest a service" form from the finder, turned into a draft listing. Only what the form asked is filled
  // in; everything is a starting point for the team to check with the service, never put live as it is.
  const DRAFT_KEY = 'hwl-listing-draft';
  const lines = (t) => String(t || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const STATUS_FROM = { now: 'Live - open to referrals', soon: 'Starting soon', paused: 'Paused', ended: 'Closed' };
  // The project a suggestion describes. Suggestions sent before November 2026 used "activities", "addresses",
  // "dates" and "running"; their words are kept (dates written as text go in "How long it lasts" for the team to
  // turn into real dates).
  // A place written in a suggestion: with a postcode, a venue (one we know with that address, or a new one written
  // out for the team to check); without, it stays as words.
  const PC_RE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;
  function placeOf(text) {
    const m = String(text || '').match(PC_RE);
    if (!m) return null;
    const postcode = (m[1] + ' ' + m[2]).toUpperCase();
    const address = text.slice(0, m.index + m[0].length).trim().replace(/[,\s]+$/, '');
    const name = (address.split(',')[0] || address).replace(PC_RE, '').trim() || address;
    return venueIdOf({ name, address, postcode });
  }
  // The projects a suggestion describes. From November 2026 a suggestion has "projects", each with its venues, days
  // and times. Older suggestions used one project ("projectName", "where", "when"), and before that "activities",
  // "addresses", "dates" and "running"; their words are kept (dates written as text go in "How long it lasts" for the
  // team to turn into real dates).
  function projectsFromSuggestion(d) {
    if (Array.isArray(d.projects) && d.projects.length) {
      return d.projects.map((x) => {
        const p = { id: '', name: x.name || d.name || '', overview: x.overview || d.whoFor || '' };
        const runs = [];
        const where = [];
        const sessions = [];
        for (const se of list(x.sessions)) {
          const v = placeOf(se.where);
          const one = { id: '' };
          if (se.group) one.name = se.group;
          if (se.age) one.age = se.age;
          if (v) one.venue = v;
          else if (se.where) where.push(se.where);
          if (se.day) one.days = [se.day];
          if (se.start) one.start = se.start;
          if (se.end) one.end = se.end;
          if (Object.keys(one).length > 1) sessions.push(one);
        }
        if (sessions.length) { runs.push('set'); p.sessions = sessions; }
        if (x.appointment) runs.push('appointment');
        if (x.online) { runs.push('online'); where.push('Online or by phone'); }
        if (runs.length) p.runs = runs;
        if (where.length) p.where = where;
        for (const k of ['duration', 'places', ...LL.DATE_KEYS]) if (x[k]) p[k] = x[k];
        return p;
      });
    }
    const p = { id: '', name: d.projectName || d.name || '', overview: d.projectOverview || d.activities || d.description || '' };
    const where = [];
    const sessions = [];
    for (const l of lines(d.where || d.addresses)) {
      const v = placeOf(l);
      if (v) sessions.push({ id: '', venue: v });
      else where.push(l);
    }
    if (where.length) p.where = where;
    if (sessions.length) p.sessions = sessions;
    for (const k of ['when', 'duration', 'places']) if (d[k]) p[k] = d[k];
    if (!d.duration && d.dates) p.duration = d.dates;
    for (const k of LL.DATE_KEYS) if (/^\d{4}-\d{2}-\d{2}$/.test(d[k] || '')) p[k] = d[k];
    return [p];
  }
  function fromSuggestion(d) {
    // The full service form (suggest.html) sends the whole listing, already in the data's shape: use it as it is,
    // over a blank service, with the team's own fields left at their defaults.
    if (d.listing && typeof d.listing === 'object') {
      const s = { ...blankService(), ...settleVenues(d.listing) };
      for (const k of ['hwlFunded', 'notes', 'areas', 'level', 'reviewCycle', 'answers', 'requiresMention', 'mapLinks', 'logo']) if (k in blankService()) s[k] = blankService()[k]; else delete s[k];
      return s;
    }
    const s = blankService();
    const ok = (k, v) => (choices[k] || []).includes(v);
    s.name = d.name || '';
    s.organisation = d.organisation || '';
    s.organisationOverview = d.organisationOverview || null;
    s.webpage = d.website || null;
    s.email = d.email || null;
    s.phone = d.phone || null;
    s.social = lines(d.social);
    s.areas = d.area && ok('areas', d.area) ? [d.area] : [];
    if (ok('level', d.level)) s.level = d.level;
    s.audience = (d.audience || []).filter((a) => ok('audience', a));
    if (!s.audience.length) s.audience = ['individual'];
    s.categories = (d.categories || []).filter((c) => ok('categories', c));
    s.whoFor = d.whoFor || d.description || '';
    s.age = d.age || null;
    s.eligibility = lines(d.eligibility);
    if (d.healthNeed === 'specific') s.eligibility.push('Has a health condition: ' + (d.conditions || 'to be checked with the service'));
    s.gate = lines(d.gate);
    s.groups = (d.groups || []).filter((g) => ok('groups', g));
    s.exclusions = lines(d.exclusions);
    s.healthFocus = d.healthNeed === 'any' ? ['any'] : [];
    s.referralRoutes = lines(d.referral);
    s.selfReferral = { allowed: ok('selfReferral', d.selfReferral) ? d.selfReferral : 'tbc', note: '' };
    s.cost = d.cost || null;
    s.languages = d.languages || null;
    s.coachNotes = d.coachNotes || null;
    s.workExperience = d.workExperience || 'Not stated';
    if (d.open) s.open = d.open === 'yes';
    if (d.running) {
      s.open = d.running === 'now';
      s.notes = 'From the suggestion: ' + STATUS_FROM[d.running] + (d.dates ? ', ' + d.dates : '');
    }
    if (d.noMap) s.mapLinks = false;
    s.projects = projectsFromSuggestion(d);
    return s;
  }
  function suggestionNote(d) {
    const by = d.role === 'provider' ? 'someone from the service' : d.role === 'suggester' ? 'someone who knows about it' : 'someone';
    const extra = [];
    if (d.listing) extra.push('They filled in the full service form' + (d.contactName ? ' (' + d.contactName + ')' : '') + ': choose the area, level and review cycle.');
    if (d.healthNeed === 'specific') extra.push('Needs a specific health condition (' + (d.conditions || 'not said') + '): choose the health focus.');
    if (d.noMap) extra.push('Online or phone only, with no venue to map: consider turning the map buttons off in the file.');
    if (d.logoOk) extra.push('They said we may use their logo: ask them for it.');
    return 'From "Suggest a service" (feedback #' + d.from + ', sent ' + d.date + ') by ' + by + '. Check every detail with the service before including it.' + (extra.length ? ' ' + extra.join(' ') : '');
  }
  // The Feedback and usage page leaves a draft in this tab; open it once, then forget it.
  function openDraft() {
    const raw = store.get(DRAFT_KEY);
    if (!raw) return;
    store.del(DRAFT_KEY);
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    const note = suggestionNote(d);
    // A new project for a service already listed: open that service's edit form with the project added.
    const target = d.addTo && services.find((y) => y.s.id === d.addTo && !y.isNew);
    if (target && edits) {
      const pending = (editState(target) === 'pending' && edits[target.s.id].changes) || {};
      prefill[target.s.id] = { changes: { projects: [...list(pending.projects || target.s.projects), ...projectsFromSuggestion(d)] }, note, from: 'suggestion' };
      editing.add(target.s.id);
      for (const f of FIELDS) if (f !== 'sort') input[f].value = '';
      input.q.value = target.s.id;
      update();
      const box = document.getElementById('svc-' + target.s.id);
      if (box) { box.scrollIntoView({ block: 'start' }); const f = box.querySelector('.lf-proj:last-of-type input'); if (f) f.focus(); }
      return;
    }
    openAdd({ s: fromSuggestion(d), why: note, fromNote: 'Filled in from a suggestion sent through the finder. Boxes it didn\'t answer are left blank or set to a default: check everything with the service, and add what is missing, before adding it for review.' });
    $('#add-panel').scrollIntoView({ block: 'start' });
  }

  function openAdd(prefill) {
    const panel = $('#add-panel');
    const x = { s: blankService(), listing: 'new', isNew: true, ...(prefill && prefill.s ? prefill : {}) };
    panel.replaceChildren(editForm(x, 'add'));
    panel.hidden = false;
    panel.querySelector('input').focus();
  }

  async function discardNew(x) {
    if (!confirm('Discard the new service ' + x.s.name + '? It has not been added to the data yet.')) return;
    try {
      await api('DELETE', '/log/new/' + encodeURIComponent(x.s.id), { by: $('#by').value.trim() || 'someone' });
      delete added[x.s.id];
      rebuild();
      summary();
      update();
    } catch (err) {
      if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
      alert(err.message);
    }
  }

  // A new service waiting to be added, shaped like the others so it can be listed, filtered and decided on.
  function newX(id, entry) {
    const s = { hwlFunded: false, ...entry.service, id, lastUpdated: String(entry.t).slice(0, 10), listing: { decision: 'review', reason: 'New service added on this page by ' + entry.createdBy + '.' },
      provenance: { source: 'Added on the All services page by ' + entry.createdBy, evidence: entry.note, ...(entry.checkedUrl ? { checkedUrl: entry.checkedUrl } : {}) } };
    for (const k of Object.keys(s)) if (s[k] === null && ['cost', 'languages', 'notes', 'coachNotes', 'logo', 'requiresMention'].includes(k)) delete s[k];
    return { s, isNew: true, entry, listing: 'new', incomplete: JSON.stringify(s).includes(PLACEHOLDER), review: review(s), confidence: confidence(s), gaps: gaps(s), text: haystack(s) };
  }
  function rebuild() {
    const inData = new Set(baseServices.map((x) => x.s.id));
    services = [...baseServices, ...Object.entries(added || {}).filter(([id]) => !inData.has(id)).map(([id, e]) => newX(id, e))];
  }

  function refreshOne(x) {
    const old = document.getElementById('svc-' + x.s.id);
    if (!old) return;
    const open = old.querySelector('details') && old.querySelector('details').open;
    const fresh = entry(x);
    if (open) fresh.querySelector('details').open = true;
    old.replaceWith(fresh);
  }

  async function api(method, path, body) {
    if (!API) throw Object.assign(new Error('This page has not been connected to the Worker yet.'), { status: 0 });
    let res;
    try {
      res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', 'x-team-passcode': pass }, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw Object.assign(new Error('Could not save. Please check your connection.'), { status: 0 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
    return data;
  }

  // ---------- "Apply changes now" (worker/src/applynow.js) ----------
  // Starts the Apply team changes workflow on GitHub, which checks the changes, merges them and deploys. The page then
  // follows the run and the two deploys it starts, and says when the changes are live.
  let applyOn = false;
  let applyTimer = null;
  let applyAsked = 0; // when this page asked for a run, so an older run isn't mistaken for it
  // What the latest run set aside: changes it couldn't apply, and why ({ kind, id, name, by, why }, from the
  // workflow's report). They aren't counted as waiting, because applying again won't put them live until they're fixed.
  let asideAll = []; // as the run reported them; currentAside() leaves out the ones fixed since
  let asideAt = '';
  // Something the last run set aside is only still a problem while the change it was about is still waiting, unchanged:
  // once the team discards it or saves it again, it drops off (a re-saved change is tried again at the next run).
  // Older reports have no `of` on service items: the placeholder one is about a decision, the rest about edits.
  // (The same rule as stillAside in flow.js, for the To do list: change both together.)
  function stillAside(a, at) {
    const store = a.kind === 'new' ? added : a.kind === 'org' ? orgChanges : a.kind === 'venue' ? venueChanges
      : (a.of || (/still say/.test(a.why || '') ? 'decision' : 'edit')) === 'decision' ? team : edits;
    const c = store && store[a.id];
    if (!c) return a.kind === 'service' && /isn't in the data any more/.test(a.why || '');
    return !at || !c.t || c.t <= at;
  }
  const currentAside = () => (edits ? asideAll.filter((a) => stillAside(a, asideAt)) : asideAll);
  const asideIds = (kinds) => new Set(currentAside().filter((a) => kinds.includes(a.kind)).map((a) => a.id));
  const hhmm = (iso) => {
    const d = new Date(iso);
    const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' + time;
  };
  const waiting = () => {
    const skip = asideIds(['service', 'new']);
    return services.filter((x) => !skip.has(x.s.id) && (x.isNew || teamState(x) === 'pending' || editState(x) === 'pending')).length;
  };

  function showApply() {
    $('#apply-now').hidden = !(team && applyOn);
    $('#apply-hint').hidden = Boolean(team && applyOn);
    if (!team || !applyOn) return;
    const aside = currentAside();
    const n = waiting();
    const skipOrg = asideIds(['org']);
    const skipVenue = asideIds(['venue']);
    const o = Object.keys(orgChanges || {}).filter((id) => !skipOrg.has(id) && orgPending(id)).length;
    const vc = Object.keys(venueChanges || {}).filter((id) => !skipVenue.has(id) && venuePending(id)).length;
    const parts = [n ? plural(n, 'service has', 'services have') + ' changes' : '', o ? plural(o, 'organisation change', 'organisation changes') : '', vc ? plural(vc, 'venue change', 'venue changes') : ''].filter(Boolean);
    $('#apply-pending').textContent = (parts.length ? parts.join(' and ') + ' waiting to be applied.' : 'Nothing waiting to be applied.') +
      (aside.length ? ' ' + plural(aside.length, 'change', 'changes') + ' couldn\u2019t be applied (below).' : '');
    showAside();
  }

  // The changes the latest run couldn't apply, each with why, and a link to the service where it can be fixed.
  const ASIDE_WHAT = { org: 'Organisation', venue: 'Venue', new: 'New service' };
  function showAside() {
    const box = $('#apply-aside');
    const aside = currentAside();
    if (!aside.length) { box.hidden = true; box.replaceChildren(); return; }
    const where = (a) => {
      if (a.kind === 'org' || a.kind === 'venue') return el('button', { type: 'button', class: 'linklike', text: a.name, onclick: a.kind === 'org' ? openOrgs : openVenues });
      if (!services.some((y) => y.s.id === a.id)) return el('strong', { text: a.name });
      return el('a', { href: '#svc-' + a.id, text: a.name, onclick: (ev) => { ev.preventDefault(); goToService(a.id); } });
    };
    box.replaceChildren(
      el('p', { class: 'mt0' }, el('strong', { text: plural(aside.length, 'change', 'changes') + ' couldn\u2019t be applied' }), asideAt ? ' (at the last apply, ' + hhmm(asideAt) + '). Fix these, then apply again:' : '. Fix these, then apply again:'),
      el('ul', {}, aside.map((a) => el('li', {}, ASIDE_WHAT[a.kind] ? ASIDE_WHAT[a.kind] + ': ' : '', where(a), ': ' + a.why + (a.by ? ' (' + a.by + ').' : '.')))));
    box.hidden = false;
  }
  // Shows one service in the list (clearing the filters so it's there) and opens its details.
  // A link to one service (services.html#svc-<id>), from the To do list, a reply or an organisation's page.
  // The hash is read once, at the start, and taken out of the address: otherwise the browser keeps scrolling to it
  // as the page grows, which lands on the wrong service.
  const startHash = location.hash;
  if (/^#svc-/.test(startHash)) history.replaceState(null, '', location.pathname + location.search);
  function goToHash() {
    const m = startHash.match(/^#svc-(.+)$/);
    if (!m) return;
    let id;
    try { id = decodeURIComponent(m[1]); } catch { return; }
    if (!services.some((x) => x.s.id === id)) return;
    goToService(id);
    // Parts of the page above the list still settle after this (panels filling in), which would move the service
    // out of view: keep it at the top for a couple of seconds, unless the person scrolls themselves.
    const box = document.getElementById('svc-' + id);
    if (!box || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => box.scrollIntoView({ block: 'start' }));
    const stop = () => ro.disconnect();
    ro.observe(document.body);
    setTimeout(stop, 2500);
    for (const ev of ['wheel', 'touchstart', 'keydown', 'mousedown']) addEventListener(ev, stop, { once: true, passive: true });
  }
  function goToService(id) {
    for (const f of FIELDS) input[f].value = f === 'sort' ? 'name' : '';
    input.q.value = id;
    update();
    const box = document.getElementById('svc-' + id);
    if (!box) return;
    const d = box.querySelector('details');
    if (d) d.open = true;
    box.scrollIntoView({ block: 'start' });
    const sum = box.querySelector('summary');
    if (sum) sum.focus();
  }

  function applyMessage(text, kind, link) {
    const m = $('#apply-status');
    m.className = 'msg ' + (kind || 'info');
    m.replaceChildren(text, ...(link ? [' ', el('a', { href: link, target: '_blank', rel: 'noopener', text: 'See the details on GitHub' }), '.'] : []));
    m.hidden = false;
  }

  // What the latest run means for the person looking at the page. Returns true while there's more to wait for.
  function showRun(st) {
    const a = st.apply;
    const ours = a && Date.parse(a.created) >= applyAsked - 30000;
    if (applyAsked && !ours) { applyMessage('Starting…'); return true; }
    if (!a) return false;
    // Only describe runs started with this button. A run started on GitHub's Actions tab just opens a pull request,
    // so a later deploy (from merging something else) mustn't be read as "the team's changes are live".
    if (!/put them live/.test(a.title || '')) { $('#apply-status').hidden = true; $('#apply-btn').disabled = a.status !== 'completed'; return a.status !== 'completed'; }
    // On opening the page, only mention a finished run from the last 12 hours.
    if (!applyAsked && a.status === 'completed' && Date.now() - Date.parse(a.updated) > 12 * 3600e3) { $('#apply-status').hidden = true; return false; }
    const busy = (r) => r && r.status !== 'completed';
    const failed = (r) => r && r.status === 'completed' && r.conclusion !== 'success';
    $('#apply-btn').disabled = busy(a) || busy(st.site) || busy(st.worker);
    if (busy(a)) { applyMessage('Applying: checking the changes and the data (started ' + hhmm(a.created) + '). This takes a minute or two.'); return true; }
    if (failed(a)) { applyMessage('Not applied: the check found a problem, so nothing went live (' + hhmm(a.updated) + '). Your changes are still saved. Please tell Phil.', 'err', a.url); return false; }
    if (!st.site && !st.worker) {
      // The run finished without starting a deploy: there was nothing new to apply.
      if (applyAsked) applyMessage('Nothing new to apply: the live finder already has all the team\u2019s changes.', 'ok');
      else $('#apply-status').hidden = true;
      return false;
    }
    if (busy(st.site) || busy(st.worker) || !st.site || !st.worker) { applyMessage('Checks passed and the changes are merged. Updating the live finder now…'); return true; }
    if (failed(st.site) || failed(st.worker)) { applyMessage('The changes are merged, but updating the live finder failed. Please tell Phil.', 'err', (failed(st.site) ? st.site : st.worker).url); return false; }
    const done = hhmm(st.site.updated > st.worker.updated ? st.site.updated : st.worker.updated);
    applyMessage('Live: the finder, the AI and the printable directory have the team\u2019s changes (' + done + ').', 'ok');
    return false;
  }

  async function checkApply() {
    clearTimeout(applyTimer);
    let st;
    try {
      st = await api('GET', '/log/apply/status');
    } catch (e) {
      applyOn = e.status !== 404 && e.status !== 401;
      showApply();
      if (applyOn && applyAsked) { applyMessage(e.message, 'err'); applyTimer = setTimeout(checkApply, 15000); }
      return;
    }
    applyOn = true;
    const done = st.apply && st.apply.status === 'completed';
    asideAt = done && st.report ? st.report.t || st.apply.updated : '';
    asideAll = done && st.report ? list(st.report.setAside) : [];
    showApply();
    if (showRun(st)) { applyTimer = setTimeout(checkApply, 8000); return; }
    // A run this page started has finished: load the data and the team's changes again, so the counts are current.
    if (applyAsked) await refreshData();
    applyAsked = 0;
    $('#apply-btn').disabled = false;
  }

  // Loads the data again (skipping any cached copy) and the team's saved changes, and redraws the page.
  async function refreshData() {
    try {
      await loadServices(true);
      const [d, e, nw, og, vg] = await Promise.all([api('GET', '/log/decisions'), api('GET', '/log/edits'), api('GET', '/log/new'), api('GET', '/log/orgs').catch(() => ({ orgs: orgChanges })), api('GET', '/log/venues').catch(() => ({ venues: venueChanges }))]);
      team = d.decisions || {};
      edits = e.edits || {};
      added = nw.added || {};
      orgChanges = og.orgs || {};
      venueChanges = vg.venues || {};
      rebuild();
      summary();
      update();
      showSignedIn();
    } catch {
      // Leave the page as it was. A reload shows the current figures.
    }
  }

  async function applyNow() {
    const by = $('#by').value.trim();
    if (!by) { applyMessage('Please put your name or initials in the box above first.', 'err'); $('#by').focus(); return; }
    const n = waiting();
    if (!window.confirm((n ? 'Put the changes to ' + plural(n, 'service', 'services') : 'Check for changes and put them') + ' live now?\n\nThey are checked first. If the check passes they go live on the finder in about 3 minutes; if not, nothing changes.')) return;
    $('#apply-btn').disabled = true;
    try {
      await api('POST', '/log/apply', { by });
    } catch (e) {
      applyMessage(e.message, 'err');
      $('#apply-btn').disabled = false;
      if (e.status === 409) checkApply();
      return;
    }
    applyAsked = Date.now();
    applyMessage('Starting…');
    applyTimer = setTimeout(checkApply, 5000);
  }

  function showSignedIn() {
    const by = $('#by').value.trim();
    $('#signin-form').hidden = Boolean(team);
    $('#signed-in').hidden = !team;
    $('#export-decisions').hidden = !team;
    $('#add-service').hidden = !team;
    $('#open-orgs').hidden = !team;
    $('#open-venues').hidden = !team;
    queueButton();
    if (!team) $('#queue-panel').hidden = true;
    showApply();
    $('#signed-in-text').textContent = team ? 'Signed in' + (by ? ' as ' + by : '') + '. ' + plural(Object.keys(team).length, 'decision', 'decisions') + ', ' + plural(Object.keys(edits || {}).length, 'edited service', 'edited services') + ' and ' + plural(services.filter((y) => y.isNew).length, 'new service', 'new services') + ' so far.' : '';
  }

  async function signIn(candidate) {
    pass = candidate;
    const msg = $('#signin-msg');
    msg.hidden = true;
    try {
      const [d, e, nw, pl, og, vg, pi] = await Promise.all([api('GET', '/log/decisions'), api('GET', '/log/edits'), api('GET', '/log/new'), api('GET', '/log/provider-links').catch(() => ({ links: [] })), api('GET', '/log/orgs').catch(() => ({ orgs: {} })), api('GET', '/log/venues').catch(() => ({ venues: {} })), api('GET', '/log/pilot').catch(() => ({ pilot: {} }))]);
      team = d.decisions || {};
      edits = e.edits || {};
      added = nw.added || {};
      plinks = list(pl.links);
      orgChanges = og.orgs || {};
      venueChanges = vg.venues || {};
      pilotOrgs = pi.pilot || {};
      rebuild();
    } catch (e) {
      team = null;
      edits = null;
      added = null;
      plinks = null;
      pass = '';
      store.del(PASS_KEY);
    AUTH.refresh();
      msg.textContent = e.status === 404 ? 'Admin has not been switched on yet (the TEAM_PASSCODE secret is not set). Ask Phil.' : e.status === 401 ? 'That passcode is not right.' : e.message;
      msg.hidden = false;
      showSignedIn();
      return;
    }
    store.set(PASS_KEY, pass);
    AUTH.refresh();
    $('#pass').value = '';
    showSignedIn();
    summary();
    update();
    checkApply();
    goToHash();
    openDraft();
    openEditPrefill();
    openAddForOrg();
  }

  // "Change it first" on a partner's reply (reply.html) leaves the changes in this tab: open that service's edit
  // form with them filled in, once.
  function openEditPrefill() {
    const raw = store.get('hwl-edit-prefill');
    if (!raw) return;
    store.del('hwl-edit-prefill');
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    const target = d && services.find((y) => y.s.id === d.id && !y.isNew);
    if (!target) return;
    const reply = d.reply && typeof d.reply.token === 'string' && typeof d.reply.t === 'string' ? { token: d.reply.token, t: d.reply.t } : null;
    prefill[target.s.id] = { changes: d.changes || {}, note: d.note || '', from: 'provider', reply };
    editing.add(target.s.id);
    goToService(target.s.id);
    const f = document.querySelector('#svc-' + CSS.escape(target.s.id) + ' .edit');
    if (f) f.scrollIntoView({ block: 'start' });
  }
  // "Add a service" on an organisation's page (organisation.html) opens services.html?add=<organisation name>.
  function openAddForOrg() {
    const orgs = new URLSearchParams(location.search).get('orgs');
    if (orgs) {
      history.replaceState(null, '', location.pathname);
      openOrgs();
      drawOrgs(orgs.slice(0, 150));
      const d = document.querySelector('#orgs-panel details');
      if (d) d.open = true;
      return;
    }
    const org = new URLSearchParams(location.search).get('add');
    if (!org) return;
    history.replaceState(null, '', location.pathname);
    const s = blankService();
    s.organisation = org.slice(0, 150);
    openAdd({ s, why: 'Added from the ' + s.organisation + ' organisation page.' });
    $('#add-panel').scrollIntoView({ block: 'start' });
  }

  function signOut(message) {
    clearTimeout(applyTimer);
    applyAsked = 0;
    asideAll = [];
    $('#apply-status').hidden = true;
    showAside();
    team = null;
    edits = null;
    added = null;
    plinks = null;
    editing.clear();
    sending.clear();
    rebuild();
    $('#add-panel').replaceChildren();
    $('#add-panel').hidden = true;
    $('#orgs-panel').replaceChildren();
    $('#orgs-panel').hidden = true;
    orgChanges = null;
    venueChanges = null;
    $('#venues-panel').replaceChildren();
    $('#venues-panel').hidden = true;
    pass = '';
    store.del(PASS_KEY);
    AUTH.refresh();
    showSignedIn();
    if (message) { $('#signin-msg').textContent = message; $('#signin-msg').hidden = false; }
    summary();
    update();
  }

  function exportDecisions() {
    const blob = new Blob([JSON.stringify({ exported: new Date().toISOString(), decisions: team || {}, edits: edits || {}, added: added || {} }, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: 'support-finder-team-changes-' + new Date().toISOString().slice(0, 10) + '.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Summary figures. Each one is a button that applies the matching filter.
  function summary() {
    const n = (f) => services.filter(f).length;
    const stats = [
      [services.length, 'services in total', {}],
      [n((x) => x.listing === 'include'), 'on the live list', { listing: 'include' }],
      [n((x) => x.listing === 'review'), 'waiting for review', { listing: 'review' }],
      [n((x) => x.listing === 'exclude'), 'excluded', { listing: 'exclude' }],
      [n((x) => x.listing === 'planned'), 'planned (not running yet)', { listing: 'planned' }],
      ...(team ? [
        [n((x) => teamState(x) === 'undecided'), 'not yet decided by the team', { decision: 'undecided' }],
        [n((x) => teamState(x) === 'pending'), 'decided, waiting to be applied', { decision: 'pending' }],
        [n((x) => editState(x) === 'pending'), 'with edited details waiting to be applied', { decision: 'edited' }],
        [n((x) => x.isNew), 'new services waiting to be added', { listing: 'new' }],
      ] : []),
      [n((x) => x.s.hwlFunded), 'Healthy Working Life schemes', { type: 'hwl' }],
      [n((x) => !x.s.hwlFunded), 'other services', { type: 'other' }],
      [n((x) => x.review === 'overdue'), 'overdue a check', { review: 'overdue' }],
      [n((x) => x.review === 'due'), 'due a check', { review: 'due' }],
      [n((x) => x.confidence === 'medium' || x.confidence === 'low'), 'medium or low confidence', { confidence: 'medium' }],
      [n((x) => x.gaps.has('no-contact')), 'with no contact details', { gap: 'no-contact' }],
      [n((x) => x.review === 'closed'), 'not open', { review: 'closed' }],
    ];
    const box = $('#summary');
    box.replaceChildren(...stats.map(([num, label, set]) =>
      el('button', { type: 'button', class: 'stat', title: 'Show these', onclick: () => {
        for (const f of FIELDS) if (f !== 'sort') input[f].value = '';
        for (const [k, v] of Object.entries(set)) input[k].value = v;
        update();
      } }, el('b', { text: String(num) }), label)));
    // The line beside "Apply changes now" counts the same things, so it changes with every save too.
    showApply();
  }

  let expanded = false;
  function update() {
    writeUrl();
    const rows = shown();
    const listEl = $('#list');
    listEl.replaceChildren(...rows.map(entry));
    if (expanded) listEl.querySelectorAll('details').forEach((d) => (d.open = true));
    $('#count').textContent = anyFilter()
      ? 'Showing ' + rows.length + ' of ' + plural(services.length, 'service', 'services') + '.'
      : 'Showing all ' + plural(services.length, 'service', 'services') + '.';
    $('#empty').hidden = rows.length > 0;
    $('#export').disabled = rows.length === 0;
  }

  // Fill a filter list from the data, most used first is less useful for scanning, so alphabetical with counts.
  function fill(select, values, label = (v) => v) {
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    const keys = [...counts.keys()].sort((a, b) => String(label(a)).localeCompare(String(label(b)), 'en-GB'));
    for (const k of keys) select.append(el('option', { value: k, text: label(k) + ' (' + counts.get(k) + ')' }));
  }

  // ---------- CSV ----------
  // A cell that starts like a formula (= + - @) gets a ' in front, so a spreadsheet shows it as text: this export
  // holds text from partners and suggestions. Same as team.js and commissioner.js.
  function csvCell(v) {
    let t = Array.isArray(v) ? v.join('; ') : v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
  }
  function exportCsv() {
    const head = ['ID', 'Name', 'Organisation', 'Live list', 'Why (in the data)', 'Team decision', 'Team note', 'Decided by', 'Decided on', 'Details edited (waiting)', 'HWL scheme', 'Level', 'Open', 'Review', 'Last checked', 'Days since check', 'Confidence',
      'Who it\'s for', 'Age', 'Audience', 'Health focus', 'Gate', 'Eligibility', 'Phone', 'Email', 'Web page', 'How to get in', 'Self-referral',
      'Areas', 'Categories', 'Locations', 'Cost', 'Languages', 'Source', 'Found via', 'Checked against', 'Evidence', 'File'];
    const lines = [head.map(csvCell).join(',')];
    for (const x of shown()) {
      const s = x.s, p = s.provenance || {};
      const t = (team && team[s.id]) || {};
      lines.push([s.id, s.name, s.organisation, LISTING[x.listing][0], s.listing && s.listing.reason, t.decision ? CHOICE[t.decision] : '', t.note, t.by, t.t ? t.t.slice(0, 10) : '', editState(x) === 'pending' ? Object.keys(edits[s.id].changes).map((k) => FIELD_LABEL[k] || k).join(', ') + ' (' + edits[s.id].by + ')' : '', s.hwlFunded ? 'Yes' : 'No', LEVEL[s.level], s.open ? 'Yes' : 'No', REVIEW[x.review][0], s.lastUpdated,
        daysSince(s.lastUpdated), p.confidence || '', s.whoFor, s.age, s.audience, s.healthFocus, s.gate, s.eligibility, s.phone, s.email, s.webpage,
        s.referralRoutes, s.selfReferral && s.selfReferral.allowed, s.areas, s.categories, s.locations, s.cost, s.languages, p.source, p.foundVia,
        p.checkedUrl, p.evidence, 'data/services/' + s.id + '.json'].map(csvCell).join(','));
    }
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: 'support-finder-services-' + new Date().toISOString().slice(0, 10) + '.csv' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- organisations ----------
  // One record per organisation (data/organisations.json). The team can give it an overview and website, rename it
  // (the old name is kept as an alias) or combine it into another record when the same organisation is listed under
  // two names. Nothing is combined automatically. Changes wait here until applied, like service edits. The
  // Healthy Working Life marker stays on each service: an organisation record never carries it.
  // An organisation change still waiting: not yet in data/organisations.json. (Applied changes stay in the team
  // store, like service edits, and are recognised by comparing with the data.)
  function orgPending(id) {
    const c = (orgChanges || {})[id];
    if (!c || !c.changes) return null;
    const o = organisations.find((x) => x.id === id);
    if (c.changes.mergeInto) return o ? c : null;
    if (!o) return null;
    const same = Object.entries(c.changes).every(([k, v]) => (k === 'name' ? o.name === v : (o[k] || null) === (v || null)));
    return same ? null : c;
  }
  function orgNames() {
    const names = new Set(organisations.map((o) => o.name));
    for (const id of Object.keys(orgChanges || {})) { const c = orgPending(id); if (c && c.changes.name) names.add(c.changes.name); }
    for (const y of services) if (y.s.organisation) names.add(y.s.organisation);
    return [...names].sort((a, b) => a.localeCompare(b, 'en-GB', { sensitivity: 'base' }));
  }
  const servicesOf = (o) => services.filter((y) => y.s.organisation === o.name || list(o.aliases).includes(y.s.organisation));
  const orgSimple = (t) => String(t || '').toLowerCase().replace(/\b(the|ltd|limited|cic|plc|charity|trust)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  function maybeSameOrgs() {
    const out = [];
    for (let i = 0; i < organisations.length; i++) for (let j = i + 1; j < organisations.length; j++) {
      const a = orgSimple(organisations[i].name);
      const b = orgSimple(organisations[j].name);
      if (a && b && (a === b || (a.length > 5 && b.startsWith(a + ' ')) || (b.length > 5 && a.startsWith(b + ' ')))) out.push([organisations[i], organisations[j]]);
    }
    return out;
  }

  function openOrgs() {
    const panel = $('#orgs-panel');
    panel.hidden = false;
    drawOrgs();
    panel.scrollIntoView({ block: 'start' });
    panel.querySelector('input').focus();
  }

  function drawOrgs(keepQuery) {
    const panel = $('#orgs-panel');
    const q = el('input', { id: 'org-q', type: 'search', autocomplete: 'off', value: keepQuery || '' });
    const listBox = el('div', { class: 'org-list' });
    const draw = () => {
      const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = organisations.filter((o) => words.every((w) => (o.name + ' ' + list(o.aliases).join(' ') + ' ' + (o.overview || '')).toLowerCase().includes(w)));
      listBox.replaceChildren(el('p', { class: 'count', text: plural(hits.length, 'organisation', 'organisations') }), ...hits.slice(0, 40).map(orgEntry));
    };
    q.addEventListener('input', draw);
    const pairs = maybeSameOrgs();
    const waiting = Object.keys(orgChanges || {}).map((id) => [id, orgPending(id)]).filter(([, c]) => c);
    panel.replaceChildren(
      el('h2', { class: 'mt0', text: 'Organisations' }),
      el('p', { class: 'hint', text: 'Each organisation has one record, shared by all its services. Give it a short overview (about two sentences, up to ' + LL.LIMITS.orgOverview + ' characters) and its website. If the same organisation is listed under two names, combine one into the other: its services move across and the old name is kept so it is still recognised. Nothing is combined automatically. The Healthy Working Life marker stays on each service, never on the organisation. Changes wait here until the team\'s changes are applied.' }),
      waiting.length ? el('div', { class: 'waiting' }, el('p', { class: 'mt0' }, el('strong', { text: 'Organisation changes waiting to be applied' })),
        el('ul', {}, waiting.map(([id, c]) => {
          const o = organisations.find((x) => x.id === id);
          const to = c.changes.mergeInto && organisations.find((x) => x.id === c.changes.mergeInto);
          return el('li', {}, (o ? o.name : id) + ': ' + [c.changes.mergeInto ? 'combine into ' + (to ? to.name : c.changes.mergeInto) : '', c.changes.name ? 'rename to "' + c.changes.name + '"' : '', 'overview' in c.changes ? 'new overview' : '', 'website' in c.changes ? 'website ' + (c.changes.website || '(none)') : ''].filter(Boolean).join(', ') + ' (' + c.by + ', ' + when(c.t) + ': ' + c.note + ') ',
            el('button', { type: 'button', class: 'btn secondary small', text: 'Discard', onclick: async () => {
              if (!confirm('Discard this organisation change?')) return;
              try { await api('DELETE', '/log/orgs/' + id, { by: $('#by').value.trim() || 'someone' }); delete orgChanges[id]; drawOrgs(q.value); showApply(); } catch (err) { if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.'); alert(err.message); }
            } }));
        }))) : null,
      pairs.length ? el('details', {}, el('summary', { text: plural(pairs.length, 'pair of names that may be the same organisation', 'pairs of names that may be the same organisation') }),
        el('p', { class: 'hint', text: 'Check each pair: some are different organisations with similar names. To combine, open the one to remove and choose the one to keep.' }),
        el('ul', {}, pairs.map(([a, b]) => el('li', {}, a.name + '  |  ' + b.name + ' ', el('button', { type: 'button', class: 'btn secondary small', text: 'Show both', onclick: () => { q.value = orgSimple(a.name).split(' ')[0]; draw(); } }))))) : null,
      el('div', { class: 'field' }, el('label', { for: 'org-q', text: 'Find an organisation' }), q),
      listBox,
      el('p', {}, el('button', { type: 'button', class: 'btn secondary small', text: 'Close organisations', onclick: () => { panel.replaceChildren(); panel.hidden = true; $('#open-orgs').focus(); } })));
    draw();
  }

  function orgEntry(o) {
    const c = orgPending(o.id);
    const val = (k) => (c && k in c.changes ? c.changes[k] : o[k]);
    const svcs = servicesOf(o);
    const id = (k) => 'org-' + o.id + '-' + k;
    const name = el('input', { id: id('name'), type: 'text', value: val('name') || '', maxlength: '150' });
    const ov = el('textarea', { id: id('ov'), rows: '3', value: val('overview') || '' });
    const count = el('p', { class: 'lf-count' });
    const upd = () => { const n = ov.value.trim().length; count.textContent = n + ' of ' + LL.LIMITS.orgOverview + ' characters' + (n > LL.LIMITS.orgOverview ? ' (too long)' : ''); count.classList.toggle('over', n > LL.LIMITS.orgOverview); };
    ov.addEventListener('input', upd);
    upd();
    const web = el('input', { id: id('web'), type: 'url', value: val('website') || '' });
    const merge = el('select', { id: id('merge') }, el('option', { value: '', text: 'No, keep it separate' }),
      organisations.filter((x) => x.id !== o.id).map((x) => el('option', { value: x.id, text: x.name })));
    merge.value = val('mergeInto') || '';
    const why = el('textarea', { id: id('why'), rows: '2', maxlength: '1000' });
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const say = (t, k) => { msg.className = 'msg ' + k; msg.textContent = t; msg.hidden = false; };
    const save = el('button', { type: 'button', class: 'btn primary small', text: 'Save organisation changes', onclick: async () => {
      const by = $('#by').value.trim();
      const changes = {};
      if (name.value.trim() !== o.name) changes.name = name.value.trim();
      if (ov.value.trim() !== (o.overview || '')) changes.overview = ov.value.trim() || null;
      if (web.value.trim() !== (o.website || '')) changes.website = web.value.trim() || null;
      if (merge.value) changes.mergeInto = merge.value;
      if (!Object.keys(changes).length) return say('Nothing has changed.', 'err');
      if (!name.value.trim()) { name.focus(); return say('The organisation needs a name.', 'err'); }
      if (changes.overview && changes.overview.length > LL.LIMITS.orgOverview) { ov.focus(); return say('The overview is too long: please keep it to ' + LL.LIMITS.orgOverview + ' characters.', 'err'); }
      if (/healthy working life|\bhwl\b/i.test(changes.overview || '')) { ov.focus(); return say('The organisation overview describes the organisation as a whole, so it shouldn\'t say it is a Healthy Working Life project: that goes on the services that are.', 'err'); }
      if (changes.website && !/^https?:\/\/\S+$/.test(changes.website)) { web.focus(); return say('The website must start with http:// or https://', 'err'); }
      if (!by) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
      if (why.value.trim().length < 3) { why.focus(); return say('Please say briefly what changed and why.', 'err'); }
      if (changes.mergeInto && !confirm('Combine ' + o.name + ' into ' + merge.selectedOptions[0].text + '? Its ' + plural(svcs.length, 'service moves', 'services move') + ' across when the changes are applied.')) return;
      save.disabled = true;
      try {
        const d = await api('PUT', '/log/orgs/' + o.id, { changes, before: { name: o.name, overview: o.overview || null, website: o.website || null }, note: why.value.trim(), by });
        orgChanges[o.id] = d.item;
        showApply();
        drawOrgs($('#org-q').value);
        const again = document.getElementById(id('name'));
        if (again) again.closest('details').open = true;
      } catch (err) {
        save.disabled = false;
        if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
        say(err.message, 'err');
      }
    } });
    return el('details', { class: 'entry org' },
      el('summary', {}, el('strong', { text: o.name }), ' (' + plural(svcs.length, 'service', 'services') + ')' + (o.overview ? '' : ', no overview yet') + (c ? ', changes waiting' : '')),
      el('p', { class: 'hint', text: 'Services: ' + (svcs.map((y) => y.s.name + (y.s.hwlFunded ? ' (HWL)' : '')).join('; ') || 'none') + (list(o.aliases).length ? '. Also known as: ' + o.aliases.join('; ') : '') }),
      el('div', { class: 'field' }, el('label', { for: id('name'), text: 'Name' }), name, el('p', { class: 'hint', text: 'Renaming keeps the old name, so services and suggestions using it are still recognised.' })),
      el('div', { class: 'field' }, el('label', { for: id('ov'), text: 'Organisation overview' }), el('p', { class: 'hint', text: "About two sentences on the organisation's wider work, shown with all its services. Not a description of one project, and no Healthy Working Life marker." }), ov, count),
      el('div', { class: 'field' }, el('label', { for: id('web'), text: 'Website' }), web),
      el('div', { class: 'field' }, el('label', { for: id('merge'), text: 'Combine into another organisation?' }), el('p', { class: 'hint', text: 'Only if this is the same organisation listed under another name. Its services move to the one you choose; its overview and website are kept on that one if it has none.' }), merge),
      el('div', { class: 'field' }, el('label', { for: id('why'), text: 'What changed and why' }), why),
      el('div', { class: 'row-end' }, save, msg));
  }

  // ---------- venues ----------
  // One record per place (data/venues.json), shared by every service that meets there. The ward and map position
  // come from the postcode (looked up when changes are applied), so they can't be typed in. The team can rename a
  // venue, correct its address or postcode, add notes, or combine two records for the same place. Nothing is
  // combined automatically. Changes wait here until applied, like service edits.
  function venuePending(id) {
    const c = (venueChanges || {})[id];
    if (!c || !c.changes) return null;
    const v = venueById(id);
    if (c.changes.mergeInto) return v ? c : null;
    if (!v) return null;
    return Object.entries(c.changes).every(([k, val]) => (v[k] || null) === (val || null)) ? null : c;
  }
  const venueUsers = (id) => services.filter((y) => !y.isNew && LL.venueIds(y.s).includes(id));

  function openVenues() {
    const panel = $('#venues-panel');
    panel.hidden = false;
    drawVenues();
    panel.scrollIntoView({ block: 'start' });
    panel.querySelector('input').focus();
  }

  function drawVenues(keepQuery) {
    const panel = $('#venues-panel');
    const q = el('input', { id: 'venue-q', type: 'search', autocomplete: 'off', value: keepQuery || '' });
    const listBox = el('div', { class: 'org-list' });
    const draw = () => {
      const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = venues.filter((v) => words.every((w) => [v.name, v.address, v.postcode, v.ward, ...list(v.aliases)].join(' ').toLowerCase().includes(w)));
      listBox.replaceChildren(el('p', { class: 'count', text: plural(hits.length, 'venue', 'venues') }), ...hits.slice(0, 40).map(venueEntry));
    };
    q.addEventListener('input', draw);
    const byPc = new Map();
    for (const v of venues) byPc.set(v.postcode, [...(byPc.get(v.postcode) || []), v]);
    const shared = [...byPc.values()].filter((xs) => xs.length > 1);
    const noWard = venues.filter((v) => !v.ward);
    const waiting = Object.keys(venueChanges || {}).map((vid) => [vid, venuePending(vid)]).filter(([, c]) => c);
    panel.replaceChildren(
      el('h2', { class: 'mt0', text: 'Venues' }),
      el('p', { class: 'hint', text: 'Each place has one record, shared by every session there. The ward and map position come from the postcode: they are looked up when changes are applied. If one place is listed twice (for example with two ways of writing the address), combine one into the other: its sessions move across and its name is kept. Nothing is combined automatically.' }),
      waiting.length ? el('div', { class: 'waiting' }, el('p', { class: 'mt0' }, el('strong', { text: 'Venue changes waiting to be applied' })),
        el('ul', {}, waiting.map(([vid, c]) => {
          const v = venueById(vid);
          const to = c.changes.mergeInto && venueById(c.changes.mergeInto);
          return el('li', {}, (v ? v.name : vid) + ': ' + [c.changes.mergeInto ? 'combine into ' + (to ? to.name : c.changes.mergeInto) : '', ...['name', 'address', 'postcode', 'notes'].filter((k) => k in c.changes).map((k) => k + ' ' + (c.changes[k] || '(none)'))].filter(Boolean).join(', ') + ' (' + c.by + ', ' + when(c.t) + ': ' + c.note + ') ',
            el('button', { type: 'button', class: 'btn secondary small', text: 'Discard', onclick: async () => {
              if (!confirm('Discard this venue change?')) return;
              try { await api('DELETE', '/log/venues/' + vid, { by: $('#by').value.trim() || 'someone' }); delete venueChanges[vid]; drawVenues(q.value); showApply(); } catch (err) { if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.'); alert(err.message); }
            } }));
        }))) : null,
      shared.length ? el('details', {}, el('summary', { text: plural(shared.length, 'postcode shared by more than one venue', 'postcodes shared by more than one venue') }),
        el('p', { class: 'hint', text: 'Some are the same place written differently; others are different buildings with one postcode. Combine only the same place.' }),
        el('ul', {}, shared.map((xs) => el('li', {}, xs[0].postcode + ': ' + xs.map((v) => v.name).join('  |  ') + ' ', el('button', { type: 'button', class: 'btn secondary small', text: 'Show them', onclick: () => { q.value = xs[0].postcode; draw(); } }))))) : null,
      noWard.length ? el('p', { class: 'hint', text: plural(noWard.length, 'venue has', 'venues have') + ' no ward yet: it is looked up from the postcode the next time changes are applied (or run "Look up venue wards" in GitHub).' }) : null,
      el('div', { class: 'field' }, el('label', { for: 'venue-q', text: 'Find a venue (name, address, postcode or ward)' }), q),
      listBox,
      el('p', {}, el('button', { type: 'button', class: 'btn secondary small', text: 'Close venues', onclick: () => { panel.replaceChildren(); panel.hidden = true; $('#open-venues').focus(); } })));
    draw();
  }

  function venueEntry(v) {
    const c = venuePending(v.id);
    const val = (k) => (c && k in c.changes ? c.changes[k] : v[k]);
    const users = venueUsers(v.id);
    const id = (k) => 'ven-' + v.id + '-' + k;
    const name = el('input', { id: id('name'), type: 'text', value: val('name') || '', maxlength: '150' });
    const addr = el('input', { id: id('addr'), type: 'text', value: val('address') || '', maxlength: '300' });
    const pc = el('input', { id: id('pc'), type: 'text', value: val('postcode') || '', maxlength: '10', size: '10' });
    const notes = el('textarea', { id: id('notes'), rows: '2', value: val('notes') || '' });
    const merge = el('select', { id: id('merge') }, el('option', { value: '', text: 'No, keep it separate' }),
      venues.filter((x) => x.id !== v.id).map((x) => el('option', { value: x.id, text: x.name + ' (' + x.postcode + ')' })));
    merge.value = val('mergeInto') || '';
    const why = el('textarea', { id: id('why'), rows: '2', maxlength: '1000' });
    const msg = el('p', { class: 'msg', role: 'status', hidden: true });
    const say = (t, k) => { msg.className = 'msg ' + k; msg.textContent = t; msg.hidden = false; };
    const save = el('button', { type: 'button', class: 'btn primary small', text: 'Save venue changes', onclick: async () => {
      const by = $('#by').value.trim();
      const changes = {};
      if (name.value.trim() !== v.name) changes.name = name.value.trim();
      if (addr.value.trim() !== v.address) changes.address = addr.value.trim();
      if (pc.value.trim().toUpperCase() !== v.postcode) changes.postcode = pc.value.trim();
      if (notes.value.trim() !== (v.notes || '')) changes.notes = notes.value.trim() || null;
      if (merge.value) changes.mergeInto = merge.value;
      if (!Object.keys(changes).length) return say('Nothing has changed.', 'err');
      if (!by) { $('#by').focus(); return say('Please put your name or initials at the top of the page first.', 'err'); }
      if (why.value.trim().length < 3) { why.focus(); return say('Please say briefly what changed and why.', 'err'); }
      if (changes.mergeInto && !confirm('Combine ' + v.name + ' into ' + merge.selectedOptions[0].text + '? Its sessions move across when the changes are applied.')) return;
      save.disabled = true;
      try {
        const d = await api('PUT', '/log/venues/' + v.id, { changes, before: { name: v.name, address: v.address, postcode: v.postcode, notes: v.notes || null }, note: why.value.trim(), by });
        venueChanges[v.id] = d.item;
        showApply();
        drawVenues($('#venue-q').value);
      } catch (err) {
        save.disabled = false;
        if (err.status === 401) return signOut('Your session has ended. Please enter the passcode again.');
        say(err.message, 'err');
      }
    } });
    return el('details', { class: 'entry org venue' },
      el('summary', {}, el('strong', { text: v.name }), ' ' + v.postcode + (v.ward ? ', ' + v.ward + ' ward' : ', ward not looked up yet') + ' (' + plural(users.length, 'service', 'services') + ')' + (c ? ', changes waiting' : '')),
      el('p', { class: 'hint', text: LL.venueLine(v) + '. Used by: ' + (users.map((y) => y.s.name).join('; ') || 'nothing yet') + (list(v.aliases).length ? '. Also known as: ' + v.aliases.join('; ') : '') }),
      el('div', { class: 'field' }, el('label', { for: id('name'), text: 'Name' }), name),
      el('div', { class: 'field' }, el('label', { for: id('addr'), text: 'Address' }), addr),
      el('div', { class: 'field' }, el('label', { for: id('pc'), text: 'Postcode' }), el('p', { class: 'hint', text: 'Changing it means the ward is looked up again.' }), pc),
      el('div', { class: 'field' }, el('label', { for: id('notes'), text: 'Team notes' }), el('p', { class: 'hint', text: 'For example access, parking or "confidential address: don\'t show on a map".' }), notes),
      el('div', { class: 'field' }, el('label', { for: id('merge'), text: 'Combine into another venue?' }), el('p', { class: 'hint', text: 'Only if this is the same place listed twice.' }), merge),
      el('div', { class: 'field' }, el('label', { for: id('why'), text: 'What changed and why' }), why),
      el('div', { class: 'row-end' }, save, msg));
  }

  // ---------- start ----------
  // services-all.json (every service) is published with the Admin pages; fall back to the live list if it's missing.
  const getJson = (u) => fetch(u, { cache: 'no-cache' }).then((r) => {
    if (!r.ok) throw new Error(r.status);
    return r.json();
  });
  // fresh: add a query string so a copy cached before the latest deploy isn't used (after "Apply changes now").
  async function loadServices(fresh) {
    const q = fresh ? '?t=' + Date.now() : '';
    const d = await getJson('services-all.json' + q).catch(() => getJson('../services.json' + q));
    choices = d.choices || {};
    organisations = list(d.organisations);
    venues = list(d.venues);
    baseServices = list(d.services).map((s) => ({ s, listing: listing(s), incomplete: JSON.stringify(s).includes(PLACEHOLDER), review: review(s), confidence: confidence(s), gaps: gaps(s), text: haystack(s) }));
  }
  loadServices(false)
    .then(() => {
      rebuild();
      const all = services.map((x) => x.s);
      fill(input.area, all.flatMap((s) => list(s.areas)));
      fill(input.category, all.flatMap((s) => list(s.categories)));
      fill(input.health, all.flatMap((s) => (list(s.healthFocus).length ? s.healthFocus : ['none'])), (h) => HEALTH[h] || h);
      fill(input.audience, all.flatMap((s) => list(s.audience)), (a) => a[0].toUpperCase() + a.slice(1));
      readUrl();
      summary();
      update();
      // Opening a link to one service (services.html#svc-<id>) shows just that service, open. Signed in, it's done
      // again once the team's changes have loaded, as they change the list above it.
      if (pass) signIn(pass);
      else goToHash();
    })
    .catch(() => {
      $('#load-error').hidden = false;
    });

  let timer = null;
  input.q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(update, 150);
  });
  for (const f of FIELDS) if (f !== 'q') input[f].addEventListener('change', update);
  $('#clear').addEventListener('click', () => {
    for (const f of FIELDS) input[f].value = f === 'sort' ? 'name' : '';
    update();
    input.q.focus();
  });
  $('#expand').addEventListener('click', (e) => {
    expanded = !expanded;
    e.currentTarget.textContent = expanded ? 'Hide all details' : 'Show all details';
    $('#list').querySelectorAll('details').forEach((d) => (d.open = expanded));
  });
  $('#export').addEventListener('click', exportCsv);
  $('#export-decisions').addEventListener('click', exportDecisions);
  $('#add-service').addEventListener('click', () => openAdd());
  $('#open-orgs').addEventListener('click', openOrgs);
  $('#open-queue').addEventListener('click', openQueue);
  $('#open-venues').addEventListener('click', openVenues);
  $('#by').value = store.get(BY_KEY);
  $('#by').addEventListener('change', () => { store.set(BY_KEY, $('#by').value.trim()); AUTH.refresh(); showSignedIn(); });
  $('#unlock').addEventListener('click', () => { if ($('#pass').value) signIn($('#pass').value); });
  $('#pass').addEventListener('keydown', (e) => { if (e.key === 'Enter' && $('#pass').value) signIn($('#pass').value); });
  // The Sign out button: end the sign-in on the Worker too (TEAM_AUTH.signOut), not only in this tab.
  $('#lock').addEventListener('click', () => { if (AUTH.signOut) AUTH.signOut(); signOut(''); });
  $('#apply-btn').addEventListener('click', applyNow);
})();
