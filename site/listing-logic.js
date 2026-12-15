// Shared rules for a listing's projects, sessions, venues and dates. One copy, used by:
//   the finder page (site/app.js), the provider and Admin forms (site/listing-form.js), the Worker
//   (worker/src/index.js, which imports this file), the directory PDF (scripts/build-print.mjs), the data
//   checks (scripts/check-data.mjs), the commissioner page (admin/commissioner.js) and the "What's on" calendar
//   (site/whats-on.js).
// It is a plain script that sets globalThis.LISTING, so it works in a browser <script> tag and as an import.
//
// A service has projects; a project has sessions. A session is the project at a venue on a day and time, or for a
// group of its own (such as Raise Your Game's two age groups). Projects and sessions can have four optional dates.
// A session uses its project's date when it has none of its own. Blank dates mean ongoing.
//   - After "runsTo" or "referralsUntil": closed. Not suggested and not shown.
//   - "referralsFrom" in the future, within SOON_DAYS: suggested if it fits, marked "Referrals open from ...".
//   - "referralsFrom" further ahead: not suggested; the AI only mentions it if someone asks for it by name.
// A service is shown when it is taking referrals ("open") and at least one project or session is.
//
// A session "for a group" has its own age, eligibility or "essential" criteria: the AI says which of those fit the
// person, and only those are shown. Other sessions are times and places, all shown, the ones the AI named first.
(() => {
  'use strict';

  const SOON_DAYS = 31;
  const REMIND_DAYS = 30;
  // Character limits shown on the forms. Longer text already in the data is kept and flagged, never cut.
  const LIMITS = { whoFor: 300, projectOverview: 400, orgOverview: 300, coachNotes: 500 };
  const DATE_KEYS = ['runsFrom', 'runsTo', 'referralsFrom', 'referralsUntil'];

  // How a project runs. A project can do more than one.
  const RUNS = { set: 'At set times and places', appointment: 'By appointment, or around the person', online: 'Online or by phone' };
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
  const FREQUENCY = { weekly: 'every week', fortnightly: 'every other week', monthly: 'once a month', once: 'one time only', varies: 'dates vary' };
  // "Who it's for": the groups a service is specifically for, so services can be counted and filtered. Words as the
  // team agreed (November 2026); "everyone" means no restriction.
  const GROUPS = {
    everyone: 'Everyone (no restriction)',
    children: 'Children (0 to 11)',
    'young-people': 'Young people (12 to 18)',
    'young-adults': 'Young adults (16 to 25)',
    adults: 'Adults (18+)',
    'adults-50': 'Adults 50 and over',
    'older-people': 'Older people (65+)',
    families: 'Families',
    parents: 'Parents',
    mothers: 'Mothers',
    fathers: 'Fathers',
    women: 'Women',
    men: 'Men',
    carers: 'Carers',
    disabled: 'Disabled people',
    send: 'Young people with SEND (up to 25)',
    'health-condition': 'People with a health condition',
    'mental-health': 'People with mental ill health',
    refugees: 'Refugees and migrants',
    'ethnic-minority': 'Ethnic minority communities',
    lgbtq: 'LGBTQ+ people',
    students: 'Students',
    veterans: 'Veterans',
  };

  // Today's date in the UK (yyyy-mm-dd), not UTC: from midnight to 1am in British Summer Time, UTC is still on
  // yesterday. Falls back to UTC only where the time zone can't be read.
  const UK_DAY = (() => {
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { return null; }
  })();
  function today(now) {
    const d = now || new Date();
    if (UK_DAY) {
      const p = Object.fromEntries(UK_DAY.formatToParts(d).map((x) => [x.type, x.value]));
      if (p.year && p.month && p.day) return p.year + '-' + p.month + '-' + p.day;
    }
    return d.toISOString().slice(0, 10);
  }
  function addDays(iso, n) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const longDate = (iso) => (iso ? Number(iso.slice(8, 10)) + ' ' + MONTHS[Number(iso.slice(5, 7)) - 1] + ' ' + iso.slice(0, 4) : '');

  // A session's dates: its own, or its project's where it has none.
  function datesOf(project, session) {
    const d = {};
    for (const k of DATE_KEYS) {
      const v = (session && session[k]) || (project && project[k]);
      if (v) d[k] = v;
    }
    return d;
  }

  // 'open', 'soon' (referrals open within SOON_DAYS), 'later' (further ahead) or 'closed'.
  function state(dates, on) {
    const t = on || today();
    if ((dates.runsTo && dates.runsTo < t) || (dates.referralsUntil && dates.referralsUntil < t)) return 'closed';
    if (dates.referralsFrom && dates.referralsFrom > t) return dates.referralsFrom <= addDays(t, SOON_DAYS) ? 'soon' : 'later';
    return 'open';
  }
  const showable = (st) => st === 'open' || st === 'soon';
  // A session for a group of its own (rather than just a time and place).
  const forGroup = (s) => Boolean(s && (s.age || (s.eligibility || []).length || (s.gate || []).length));

  // Every project and session with its state. A project with sessions takes the best state of its sessions.
  const RANK = { open: 3, soon: 2, later: 1, closed: 0 };
  function parts(service, on) {
    return (service.projects || []).map((p) => {
      const sessions = (p.sessions || []).map((s) => {
        const dates = datesOf(p, s);
        return { session: s, dates, state: state(dates, on) };
      });
      const own = datesOf(p, null);
      const st = sessions.length ? sessions.reduce((best, s) => (RANK[s.state] > RANK[best] ? s.state : best), 'closed') : state(own, on);
      return { project: p, dates: own, state: st, sessions };
    });
  }

  // What can be suggested and shown today: projects (and their sessions) that are open or opening soon.
  function visible(service, on) {
    return parts(service, on)
      .filter((x) => showable(x.state))
      .map((x) => ({ ...x, sessions: x.sessions.filter((s) => showable(s.state)) }));
  }
  const isShown = (service, on) => service.open === true && visible(service, on).length > 0;

  // The ids of what is visible today (projects and sessions), for checking which ones the AI said fit.
  function visibleIds(service, on) {
    const ids = new Set();
    for (const x of visible(service, on)) {
      ids.add(x.project.id);
      for (const s of x.sessions) ids.add(s.session.id);
    }
    return ids;
  }

  // Of the parts the AI said fit, which projects and sessions to show. Nothing named (or nothing valid) shows all.
  // Naming a project shows it with all its sessions. Naming a session shows its project; sessions for a group of
  // their own that weren't named are left out (a 20-year-old doesn't see the 50+ group), times and places stay.
  // Named sessions come first, marked "named".
  function pick(service, ids, on) {
    const vis = visible(service, on);
    const want = new Set((ids || []).filter((id) => typeof id === 'string'));
    const named = vis.filter((x) => want.has(x.project.id) || x.sessions.some((s) => want.has(s.session.id)));
    if (!named.length) return vis;
    return named.map((x) => {
      if (want.has(x.project.id)) return x;
      const keep = x.sessions.filter((s) => want.has(s.session.id) || !forGroup(s.session)).map((s) => ({ ...s, named: want.has(s.session.id) }));
      return { ...x, sessions: [...keep.filter((s) => s.named), ...keep.filter((s) => !s.named)] };
    });
  }

  // Projects and sessions whose end date or referral close date is within REMIND_DAYS (today included). A session
  // with no dates of its own is covered by its project.
  function endingSoon(service, on, days = REMIND_DAYS) {
    const t = on || today();
    const out = [];
    const check = (project, session, dates) => {
      for (const [k, kind] of [['referralsUntil', 'referrals close'], ['runsTo', 'ends']]) {
        const d = dates[k];
        if (d && d >= t && daysBetween(t, d) <= days) out.push({ service, project, session, kind, date: d, daysLeft: daysBetween(t, d) });
      }
    };
    for (const p of service.projects || []) {
      check(p, null, datesOf(p, null));
      for (const s of p.sessions || []) {
        const own = {};
        for (const k of DATE_KEYS) if (s[k]) own[k] = s[k];
        check(p, s, own);
      }
    }
    return out;
  }
  // Projects and sessions that have closed (end or referral close date passed).
  function closedParts(service, on) {
    const out = [];
    for (const x of parts(service, on)) {
      if (x.state === 'closed') out.push({ project: x.project, session: null, dates: x.dates });
      else for (const s of x.sessions) if (s.state === 'closed') out.push({ project: x.project, session: s.session, dates: s.dates });
    }
    return out;
  }

  // Plain words for a set of dates, for cards, the directory and the AI.
  function dateWords(dates, on) {
    const t = on || today();
    const w = [];
    if (dates.referralsFrom && dates.referralsFrom > t) w.push('Referrals open from ' + longDate(dates.referralsFrom));
    if (dates.referralsUntil) w.push('Taking referrals until ' + longDate(dates.referralsUntil));
    if (dates.runsFrom && dates.runsTo) w.push((dates.runsFrom > t ? 'Runs ' : 'Running ') + longDate(dates.runsFrom) + ' to ' + longDate(dates.runsTo));
    else if (dates.runsFrom && dates.runsFrom > t) w.push('Starts ' + longDate(dates.runsFrom));
    else if (dates.runsTo) w.push('Runs until ' + longDate(dates.runsTo));
    return w;
  }

  // "1pm", "1.30pm", "10am" from "13:00", "13:30", "10:00".
  function clock(hhmm) {
    if (!/^\d\d:\d\d$/.test(hhmm || '')) return '';
    const h = Number(hhmm.slice(0, 2));
    const m = hhmm.slice(3);
    const h12 = h % 12 || 12;
    return h12 + (m === '00' ? '' : '.' + m) + (h < 12 ? 'am' : 'pm');
  }
  // "Tuesdays and Thursdays, 1pm to 3pm, every other week" (or "" when no day or time is given).
  function timeWords(s) {
    const days = (s.days || []).filter((d) => DAY_NAMES[d]);
    const parts2 = [];
    if (days.length === 5 && ['mon', 'tue', 'wed', 'thu', 'fri'].every((d) => days.includes(d))) parts2.push('Monday to Friday');
    else if (days.length) {
      const names = days.map((d) => DAY_NAMES[d] + (s.frequency === 'once' ? '' : 's'));
      parts2.push(names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0]);
    }
    if (s.start && s.end) parts2.push(clock(s.start) + ' to ' + clock(s.end));
    else if (s.start) parts2.push('from ' + clock(s.start));
    if (s.frequency && s.frequency !== 'weekly' && FREQUENCY[s.frequency]) parts2.push(FREQUENCY[s.frequency]);
    if (s.termTime) parts2.push('Kirklees school term time only');
    return parts2.join(', ');
  }
  // A venue's name and address on one line ("Jo Cox House, Market Square, Batley, WF17 5DR").
  function venueLine(v) {
    if (!v) return '';
    const addr = v.address && v.address.toLowerCase().startsWith(v.name.toLowerCase()) ? v.address : [v.name, v.address].filter(Boolean).join(', ');
    return v.postcode && !addr.toUpperCase().replace(/\s/g, '').includes(v.postcode.replace(/\s/g, '')) ? addr + ', ' + v.postcode : addr;
  }
  // Sort sessions by day then start time (sessions with no day last).
  function byDay(a, b) {
    const da = (a.days || [])[0];
    const db = (b.days || [])[0];
    const ia = da ? DAYS.indexOf(da) : 9;
    const ib = db ? DAYS.indexOf(db) : 9;
    return ia - ib || String(a.start || '').localeCompare(String(b.start || ''));
  }

  // ---------- the "What's on" calendar (site/whats-on.js) ----------
  // Only sessions with a clear timetable go on the calendar: at least one day and a start time, and a frequency that
  // says which weeks. Every week (or no frequency given) is clear. Every other week needs a start date to count from
  // (the first week is the week of the start date). One time only needs its date (the start date). "Once a month" and
  // "Dates vary" don't say which weeks, so they are left off.
  // A session ticked "Kirklees school term time only" (termTime) is left off in the school holidays, using
  // data/term-dates.json (from the council's page: scripts/build-term-dates.mjs). Past the last dates the council has
  // given, it shows, marked "term time only", as the page can't tell.
  const weekday = (iso) => DAYS[(new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7];
  const mondayOf = (iso) => addDays(iso, -DAYS.indexOf(weekday(iso)));
  function timetabled(project, session) {
    if (!session || !(session.days || []).some((d) => DAY_NAMES[d]) || !/^\d\d:\d\d$/.test(session.start || '')) return false;
    const f = session.frequency || 'weekly';
    if (f === 'weekly') return true;
    if (f === 'fortnightly' || f === 'once') return Boolean(datesOf(project, session).runsFrom);
    return false;
  }
  // Whether a timetabled session happens on a date (yyyy-mm-dd), within its start and end dates.
  // Whether a date is in Kirklees school term time: true, false (a holiday, or between school years), or null (not
  // known: outside the dates the council has given).
  // A holiday with no end date yet ("to be confirmed") is not known from its start until the next date the council
  // has given (the next holiday, the next school year or its own year's end); after that the other dates count again.
  // Of the single days in a year's list (days), a bank holiday ("May day") is a day off for every school, so it is not
  // term time. Other days ("Election day") are up to each school, so they still count as term time.
  const BANK_HOLIDAY_RE = /\bmay day\b|\bbank holiday\b/i;
  function inTerm(iso, terms) {
    const years = (terms && terms.years) || [];
    if (years.some((y) => (y.days || []).some((d) => d && d.on === iso && BANK_HOLIDAY_RE.test(d.name || '')))) return false;
    const holidays = years.flatMap((y) => (y.holidays || []).filter((h) => h && h.from));
    for (const h of holidays) {
      if (iso < h.from) continue;
      if (h.to) { if (iso <= h.to) return false; continue; }
      const next = [
        ...holidays.filter((o) => o.from > h.from).map((o) => o.from),
        ...years.filter((y) => y.start && y.start > h.from).map((y) => y.start),
        ...years.filter((y) => y.end && y.end >= h.from).map((y) => addDays(y.end, 1)),
      ].sort()[0];
      if (!next || iso < next) return null;
    }
    for (const y of years) if (y.start && y.end && iso >= y.start && iso <= y.end) return true;
    const sorted = years.filter((y) => y.start && y.end).sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 0; i + 1 < sorted.length; i++) if (iso > sorted[i].end && iso < sorted[i + 1].start) return false;
    return null;
  }
  function occursOn(project, session, iso, terms) {
    if (!timetabled(project, session)) return false;
    if (session.termTime && inTerm(iso, terms) === false) return false;
    const d = datesOf(project, session);
    if ((d.runsFrom && iso < d.runsFrom) || (d.runsTo && iso > d.runsTo)) return false;
    const f = session.frequency || 'weekly';
    if (f === 'once') return iso === d.runsFrom;
    if (!session.days.includes(weekday(iso))) return false;
    if (f === 'fortnightly') return (daysBetween(mondayOf(d.runsFrom), mondayOf(iso)) / 7) % 2 === 0;
    return true;
  }
  // Everything on the calendar on a date: [{ service, project, session }], earliest first. Only what the finder
  // would show today (isShown and visible): a session whose referrals have closed, or open later than SOON_DAYS
  // away, is gone, as is every session of a service the finder hides.
  function happeningOn(services, iso, on, terms) {
    const t = on || today();
    const out = [];
    for (const s of services) {
      if (!isShown(s, t)) continue;
      for (const x of visible(s, t)) {
        for (const c of x.sessions) {
          if (!occursOn(x.project, c.session, iso, terms)) continue;
          out.push({ service: s, project: x.project, session: c.session });
        }
      }
    }
    return out.sort((a, b) => a.session.start.localeCompare(b.session.start) || a.service.name.localeCompare(b.service.name));
  }
  // The sessions of a service that can still go on the calendar from a date on: shown today, timetabled, and not
  // over (a one-time session whose date has passed is over). [{ project, session }]
  function stillToCome(service, on) {
    const t = on || today();
    if (!isShown(service, t)) return [];
    const out = [];
    for (const x of visible(service, t)) {
      for (const c of x.sessions) {
        if (!timetabled(x.project, c.session)) continue;
        if ((c.session.frequency || 'weekly') === 'once' && c.dates.runsFrom < t) continue;
        out.push({ project: x.project, session: c.session });
      }
    }
    return out;
  }
  // Whether a service has anything that could ever go on the calendar.
  const hasTimetable = (s) => (s.projects || []).some((p) => (p.sessions || []).some((x) => timetabled(p, x)));
  // Where a postcode, or the start of one, is, from data/postcode-areas.json (the middle of each district and sector):
  // "HD9" is the middle of HD9; "HD9 3", "HD93" or "HD9 3AB" the middle of sector HD9 3. Worked out on the person's
  // device as they type. Returns { lat, lng, label, exact } (exact: a whole postcode), or null if it isn't known yet.
  function postcodePlace(typed, areas) {
    if (!areas || !areas.districts || !areas.sectors) return null;
    const raw = String(typed || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim();
    const s = raw.replace(/\s+/g, '');
    let out = s;
    let inward = '';
    if (/\s/.test(raw)) [out, inward] = raw.split(/\s+/);
    else if (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(s)) { out = s.slice(0, -3); inward = s.slice(-3); }
    else if (/\d$/.test(s) && !areas.districts[s] && areas.districts[s.slice(0, -1)]) { out = s.slice(0, -1); inward = s.slice(-1); }
    const sector = /^\d/.test(inward) ? areas.sectors[out + ' ' + inward[0]] : null;
    const at = sector || areas.districts[out];
    if (!at) return null;
    return { lat: at[0], lng: at[1], label: sector ? out + ' ' + inward : out, exact: Boolean(sector) && /^\d[A-Z]{2}$/.test(inward) };
  }
  // Whether what's typed is already a whole postcode, or a whole first half that isn't in the file (so it's not near).
  const unknownPostcode = (typed, areas) => {
    const s = String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return !postcodePlace(typed, areas) && (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(s) || (/^[A-Z]{1,2}\d/.test(s) && s.length >= 3));
  };
  // Straight-line distance in miles between two { lat, lng } points.
  function miles(a, b) {
    const r = (x) => (x * Math.PI) / 180;
    const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
    return 3958.8 * 2 * Math.asin(Math.sqrt(h));
  }

  // Every venue id a service uses (its own and its sessions').
  function venueIds(service) {
    const ids = new Set(service.venues || []);
    for (const p of service.projects || []) for (const s of p.sessions || []) if (s.venue) ids.add(s.venue);
    return [...ids];
  }

  // Checks a project list's ids and dates. Returns a list of plain-English problems (empty when fine).
  function checkParts(projects) {
    const problems = [];
    const seen = new Set();
    const id = (x, what) => {
      if (seen.has(x.id)) problems.push(`${what} id "${x.id}" is used twice in this service`);
      seen.add(x.id);
    };
    const order = (d, what) => {
      if (d.runsFrom && d.runsTo && d.runsFrom > d.runsTo) problems.push(`${what} ends before it starts`);
      if (d.referralsFrom && d.referralsUntil && d.referralsFrom > d.referralsUntil) problems.push(`${what} stops taking referrals before it starts`);
    };
    for (const p of projects || []) {
      id(p, 'Project');
      order(p, `"${p.name}"`);
      for (const s of p.sessions || []) {
        id(s, 'Session');
        const label = `"${p.name}: ${s.name || timeWords(s) || 'a session'}"`;
        order(datesOf(p, s), label);
        if (s.start && s.end && s.start >= s.end) problems.push(`${label} finishes before it starts`);
      }
    }
    return problems;
  }

  // The projects in a "Suggest a service" suggestion, one line each, for the team's email and the Feedback page.
  // [{ name, overview, online, appointment, duration, places, dates, sessions: [{ where, day, start, end }] }]
  function suggestedProjectLines(projects) {
    if (!Array.isArray(projects)) return [];
    return projects.filter((p) => p && typeof p === 'object').map((p, i) => {
      const bits = [];
      if (p.overview) bits.push(String(p.overview).replace(/\s*$/, '').replace(/([^.!?])$/, '$1.'));
      if (p.online) bits.push('Online or by phone.');
      if (p.appointment) bits.push('By appointment or around the person.');
      const sessions = (Array.isArray(p.sessions) ? p.sessions : []).map((x) => {
        const when = [x.day && DAY_NAMES[x.day] ? DAY_NAMES[x.day] + 's' : '', x.start || x.end ? [clock(x.start), clock(x.end)].filter(Boolean).join(' to ') : ''].filter(Boolean).join(' ');
        const grp = x.group || x.age ? [x.group, x.age ? 'age ' + x.age : ''].filter(Boolean).join(', ') + ': ' : '';
        return grp + [x.where, when].filter(Boolean).join(', ');
      }).filter(Boolean);
      if (sessions.length) bits.push('Where and when: ' + sessions.join('; ') + '.');
      if (p.duration) bits.push('How long: ' + p.duration + '.');
      if (p.cost) bits.push('Cost: ' + p.cost + '.');
      if (p.places) bits.push('Places: ' + p.places + '.');
      const d = (k, label) => (p[k] ? label + ' ' + longDate(p[k]) : '');
      const dates = [d('runsFrom', 'runs from'), d('runsTo', 'runs until'), d('referralsFrom', 'referrals from'), d('referralsUntil', 'referrals until')].filter(Boolean);
      if (dates.length) bits.push(dates.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.');
      return (p.name || 'Project ' + (i + 1)) + (bits.length ? ': ' + bits.join(' ') : '');
    });
  }
  // The funding rules of the Healthy Working Life grant projects: lives in Kirklees, economically inactive, right to
  // work, and a health condition or disability. Nothing is locked: when a partner's reply would take one of these
  // lines out, the team is shown "Check this" and checks it with the organisation. A grant project is a Healthy
  // Working Life service whose essential lines (gate) include the first three; there is no separate marker.
  const PROGRAMME_RULES = [/\blives? in kirklees\b/i, /economically inactive/i, /right to work/i, /health condition or disability/i];
  // The 15 Healthy Working Life grant projects (programme team, 2 Nov 2026), by id: the funding rules may be
  // written as lines or ticked as essential answers, so the id list is what says which they are.
  const GRANT_PROJECTS = ['audio-boost', 'edens-forest-woodland-pathways', 'empowerher-imws', 'growing-together-volunteering', 'happymoments-pathway-to-employment', 'lbt-future-creative', 'pathways-to-potential', 'pathways-to-potential-2', 'proper-progress', 'raise-your-game', 'shaping-healthy-working-life', 'shared-goods-shared-hope', 'sound-steps-2', 'tcd-healthy-futures', 'wellness-navigators'];
  const isGrantProject = (service) => Boolean(service && (GRANT_PROJECTS.includes(service.id) || (service.hwlFunded && PROGRAMME_RULES.slice(0, 3).every((r) => (service.gate || []).some((l) => r.test(l))))));
  function protectedLines(service) {
    if (!isGrantProject(service)) return [];
    return [...new Set([...(service.gate || []), ...(service.eligibility || [])])].filter((l) => PROGRAMME_RULES.some((r) => r.test(l)));
  }
  const groupNames = (ids) => (Array.isArray(ids) ? ids.map((g) => GROUPS[g] || g) : []);

  // ---------- Where each answer came from (November 2026) ----------
  // Every answer in a listing has one of four labels:
  //   found      found online (the service's website or another public source), by the team or a search agent
  //   unknown    looked for and not found: left blank for the organisation to answer, never guessed
  //   confirmed  the organisation checked it and left it as it was, or gave it to the team directly
  //   changed    the organisation corrected or filled it in, and the team accepted it
  // Most answers share the listing's label (labelOf works it out): a Healthy Working Life scheme's details came
  // from its delivery provider, so they start as confirmed; a listing the organisation has verified (its
  // provenance.providerChecked date) is confirmed; anything else was found online. "answers" holds only the
  // answers whose label differs, with the source link and the line it came from. A missing answer is unknown.
  // Unknown never hides a service: only the lines a service marks essential (gate) do.
  const LABELS = { found: 'Found online', unknown: 'Unknown', confirmed: 'Confirmed', changed: 'Changed' };
  const isVerified = (service) => Boolean(service && service.provenance && service.provenance.providerChecked);
  const listingLabel = (service) => (isVerified(service) || (service && service.hwlFunded) ? 'confirmed' : 'found');
  const emptyAnswer = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || /^to be completed/i.test(String(v));
  function labelOf(service, field) {
    const a = service && service.answers && service.answers[field];
    if (a && LABELS[a.label]) return a.label;
    const v = service ? service[field] : undefined;
    if (field === 'selfReferral' && v && v.allowed === 'tbc') return 'unknown';
    // An empty list is an answer for these ("no health requirement", "nobody is excluded"), not a gap.
    if (Array.isArray(v) && !v.length && ['healthFocus', 'exclusions', 'social', 'locations', 'gate'].includes(field)) return listingLabel(service);
    return emptyAnswer(v) ? 'unknown' : listingLabel(service);
  }
  // The order services are listed in when they fit about as well: Healthy Working Life schemes, then services the
  // organisation has verified, then the rest. (The AI applies this; it never puts a weaker fit first.)
  const priority = (service) => (service && service.hwlFunded ? 1 : isVerified(service) ? 2 : 3);

  // The structured "who can use it" answers, in words (for cards, the AI and the team).
  const RESIDENCE = { anyone: 'Anyone, wherever they live', 'west-yorkshire': 'People living in West Yorkshire', kirklees: 'People living in Kirklees', parts: 'People living in certain parts of Kirklees' };
  const WORK = {
    unemployed: 'Unemployed and looking for work',
    inactive: 'Economically inactive (not working and not looking for work)',
    active: 'Economically active (in work, or looking for work)',
    employed: 'Employed',
    'self-employed': 'Self-employed',
    'off-sick': 'In work but off sick',
    'at-risk': 'In work but at risk of leaving work because of ill health',
    progress: 'In work and wanting to progress or change role',
    neet: 'Not in education, employment or training (NEET)',
    education: 'In education or training',
    benefits: 'Claiming certain benefits',
    'low-paid': 'Low paid',
    other: 'Other',
  };
  // "Has a health condition or disability", or "Has mental health, or muscle, joint or back pain" (healthFocus).
  const HEALTH_WORDS = { 'mental-health': 'mental health', 'severe-mental-illness': 'severe mental illness', 'musculoskeletal-pain': 'muscle, joint or back pain', 'substance-use': 'drug or alcohol use', 'learning-disability-autism': 'a learning disability or autism', 'unpaid-caring': 'unpaid caring' };
  function healthWords(hf) {
    const l = Array.isArray(hf) ? hf : [];
    if (!l.length) return '';
    if (l.includes('any')) return 'Has a health condition or disability';
    return 'Has ' + l.map((h) => HEALTH_WORDS[h] || h).join(', or ');
  }
  function residenceWords(r) {
    if (!r || !RESIDENCE[r.scope]) return '';
    if (r.scope !== 'parts' || !(r.areas || []).length) return RESIDENCE[r.scope];
    const a = r.areas;
    return 'People living in ' + (a.length > 1 ? a.slice(0, -1).join(', ') + ' or ' + a[a.length - 1] : a[0]);
  }
  function workWords(w) {
    if (!w) return '';
    if (w.needed === 'no') return 'Any work situation';
    const bits = (w.situations || []).filter((k) => WORK[k] && k !== 'other').map((k) =>
      k === 'benefits' && (w.benefits || []).length ? 'Claiming ' + w.benefits.join(' or ') : WORK[k]);
    if (w.detail) bits.push(w.detail);
    return bits.join('; or ');
  }
  function ageWords(s) {
    if (!s) return '';
    if (Number.isInteger(s.ageMin) && Number.isInteger(s.ageMax)) return s.ageMin + ' to ' + s.ageMax;
    if (Number.isInteger(s.ageMin)) return s.ageMin + '+';
    if (Number.isInteger(s.ageMax)) return 'Up to ' + s.ageMax;
    return s.age || '';
  }

  globalThis.LISTING = {
    SOON_DAYS, REMIND_DAYS, LIMITS, DATE_KEYS, RUNS, DAYS, DAY_NAMES, FREQUENCY, GROUPS,
    today, addDays, daysBetween, longDate, datesOf, state, forGroup, parts, visible, isShown, visibleIds, pick, endingSoon, closedParts,
    dateWords, clock, timeWords, venueLine, byDay, weekday, mondayOf, timetabled, inTerm, occursOn, happeningOn, stillToCome, hasTimetable, miles, postcodePlace, unknownPostcode, venueIds, checkParts, suggestedProjectLines, groupNames, protectedLines, isGrantProject, GRANT_PROJECTS,
    LABELS, RESIDENCE, WORK, isVerified, listingLabel, labelOf, priority, residenceWords, workWords, ageWords, healthWords,
  };
})();
