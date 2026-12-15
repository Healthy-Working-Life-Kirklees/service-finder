// Team issues & actions log (Admin pages, development team only).
//
// Stored in one Durable Object (SQLite-backed). Every /log route needs an Admin sign-in (teamauth.js): a team
// member's own sign-in token, or the old shared TEAM_PASSCODE during the switchover. If the Admin section is off
// (no TEAM_PASSCODE and TEAM_ACCOUNTS not "on"), every /log route returns 404.
//
// It also holds the team members themselves (their accounts, links, sign-ins and change history: see teamauth.js).
// Free text only: the page tells people not to enter personal or identifying details.
//
// The same store also holds the team's listing decisions (include, review, exclude or planned) for each service, made on
// the All services page. A decision here doesn't change the live site by itself: scripts/apply-decisions.mjs
// writes the decisions into data/services/<id>.json, in a pull request, and the live list follows the data.
//
// It also holds changes to a service's details made on the All services page (one waiting change per service,
// checked by serviceedit.js), and new services the team adds there, waiting to become files in data/services/.
// Like decisions, they reach the data through scripts/apply-decisions.mjs (Actions > Apply team changes).
//
// And it holds provider review links (providerlink.js): a private link for one named contact at one scheme, so they
// can check its details and send changes. Their replies wait here for the team, who choose what to apply.
//
// And changes to organisations (one waiting change per organisation): its name, overview and website, or combining
// it into another organisation. They reach data/organisations.json the same way (scripts/apply-decisions.mjs).
//
// And which project end dates the morning reminder has already told the team about (reminders.js).
//
// And which organisations are taking part in the pilot: a switch on each organisation's page, kept here so it
// changes straight away and never appears in the public data.

import { teamLinks } from './providerlink.js';

import { handleApply } from './applynow.js';

import { authenticate, teamOn, teamStore, purgeTeam, hashIterations, safeEqual as safeEq } from './teamauth.js';

const TYPES = ['Issue', 'Action', 'Idea', 'Question'];
const AREAS = ['Matching quality', 'Data accuracy', 'Wording and content', 'Safety', 'Technical', 'Process and governance', 'Other'];
const PRIORITIES = ['High', 'Medium', 'Low'];
const STATUSES = ['Open', 'In progress', 'Done', "Won't do"];
const DECISIONS = ['include', 'review', 'exclude', 'planned'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_DECISIONS = 2000; // far more services than the data will hold; stops the store being filled with junk
// Staff details (names or initials, provider contacts' names) are kept for 12 months, the default until the DPIA
// confirms a period. purge() below runs each morning from the Worker's scheduled handler.
const RETENTION_MONTHS = 12;

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const pad = (id) => 'item:' + String(id).padStart(6, '0');

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  });
}

// Compare passcodes without leaking timing (kept here for the modules that import it from the team log).
export const safeEqual = safeEq;

function newItemFields(src) {
  return {
    type: pick(src.type, TYPES, 'Issue'),
    title: clean(src.title, 120),
    details: clean(src.details, 4000),
    area: pick(src.area, AREAS, 'Other'),
    priority: pick(src.priority, PRIORITIES, 'Medium'),
    owner: clean(src.owner, 40),
  };
}

// The oldest moment kept: anything last touched before this is deleted (an ISO time, compared as text).
export function teamCutoff(now = new Date()) {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - RETENTION_MONTHS);
  return d.toISOString();
}

// ---------- the store ----------
export class LogStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
  }

  // Remove staff details older than 12 months:
  // - provider review links (with their contact's name and replies) with no activity for 12 months, and older
  //   replies on links still in use;
  // - team log items that are closed (Done or Won't do) and unchanged for 12 months, and older updates on the rest;
  // - older history entries on decisions and waiting changes (the current entry stays: it is the live state);
  // - morning reminder marks older than 12 months.
  // Open log items and the current decision or waiting change for each service are kept: they are work in hand.
  async purge(now = new Date()) {
    const s = this.ctx.storage;
    const cutoff = teamCutoff(now);
    const fresh = (x) => x && x.t && x.t >= cutoff;
    const out = { links: 0, replies: 0, items: 0, history: 0, reminders: 0 };

    const links = await s.list({ prefix: 'plink:' });
    for (const [k, link] of links) {
      const replies = link.replies || [];
      const times = [link.created, link.cancelled && link.cancelled.t, ...replies.flatMap((r) => [r.t, r.handled && r.handled.t])].filter(Boolean);
      const last = times.sort().at(-1) || '';
      if (last < cutoff) {
        await s.delete(k);
        out.links += 1;
        continue;
      }
      const kept = replies.filter((r) => r.t >= cutoff);
      if (kept.length < replies.length) {
        out.replies += replies.length - kept.length;
        await s.put(k, { ...link, replies: kept });
      }
    }

    const items = await s.list({ prefix: 'item:' });
    for (const [k, item] of items) {
      const closed = item.status === 'Done' || item.status === "Won't do";
      if (closed && (item.updated || '') < cutoff) {
        await s.delete(k);
        out.items += 1;
        continue;
      }
      const updates = (item.updates || []).filter(fresh);
      if (updates.length < (item.updates || []).length) await s.put(k, { ...item, updates });
    }

    for (const prefix of ['dec:', 'edit:', 'new:', 'org:', 'venue:']) {
      const m = await s.list({ prefix });
      for (const [k, v] of m) {
        const history = (v.history || []).filter(fresh);
        if (history.length < (v.history || []).length) {
          out.history += (v.history || []).length - history.length;
          await s.put(k, { ...v, history });
        }
      }
    }

    const marks = await s.list({ prefix: 'remind:' });
    const oldMarks = [...marks].filter(([, t]) => typeof t !== 'string' || t < cutoff).map(([k]) => k);
    for (const k of oldMarks) await s.delete(k);
    out.reminders = oldMarks.length;

    Object.assign(out, await purgeTeam(s, now));
    return out;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = await request.json();
    const s = this.ctx.storage;
    const now = new Date().toISOString();

    const create = async (fields, status) => {
      const id = ((await s.get('seq')) || 0) + 1;
      const item = { ...fields, id, status: pick(status, STATUSES, 'Open'), created: now, updated: now, updates: [] };
      await s.put('seq', id);
      await s.put(pad(id), item);
      return item;
    };

    // Team members, their links, sign-ins and change history (teamauth.js).
    if (url.pathname.startsWith('/team/')) return teamStore(s, url.pathname, body, now, hashIterations(this.env));

    if (url.pathname === '/purge') {
      return Response.json({ purged: await this.purge() });
    }

    if (url.pathname === '/list') {
      const m = await s.list({ prefix: 'item:' });
      return Response.json({ items: [...m.values()] });
    }

    if (url.pathname === '/create') {
      return Response.json({ item: await create(body.fields) });
    }

    if (url.pathname === '/import') {
      if (((await s.get('seq')) || 0) > 0) return Response.json({ imported: 0, reason: 'The log already has entries.' });
      let n = 0;
      for (const f of body.items) {
        await create(f.fields, f.status);
        n += 1;
      }
      return Response.json({ imported: n });
    }

    // What the latest Apply team changes run set aside (applynow.js shows it on the All services page).
    if (url.pathname === '/apply/report/put') {
      await s.put('apply-report', { ...body, t: now });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/apply/report/get') {
      return Response.json({ report: (await s.get('apply-report')) || null });
    }

    if (url.pathname === '/decisions/list') {
      const m = await s.list({ prefix: 'dec:' });
      const decisions = {};
      for (const [k, v] of m) decisions[k.slice(4)] = v;
      return Response.json({ decisions });
    }

    if (url.pathname === '/decisions/set') {
      const key = 'dec:' + body.id;
      const prev = await s.get(key);
      if (!prev && ((await s.get('decCount')) || 0) >= MAX_DECISIONS) return Response.json({ error: 'Too many decisions stored.' }, { status: 400 });
      const planned = (x) => (x.decision === 'planned' ? { expected: x.expected, ...(x.checkFrom ? { checkFrom: x.checkFrom } : {}) } : {});
      const history = prev ? [...(prev.history || []), { decision: prev.decision, note: prev.note, by: prev.by, t: prev.t, ...planned(prev) }].slice(-20) : [];
      const item = { decision: body.decision, note: body.note, by: body.by, t: now, ...planned(body), history };
      await s.put(key, item);
      if (!prev) await s.put('decCount', ((await s.get('decCount')) || 0) + 1);
      return Response.json({ id: body.id, item });
    }

    if (url.pathname === '/edits/list') {
      const m = await s.list({ prefix: 'edit:' });
      const edits = {};
      for (const [k, v] of m) edits[k.slice(5)] = v;
      return Response.json({ edits });
    }

    if (url.pathname === '/edits/set') {
      const key = 'edit:' + body.id;
      const prev = await s.get(key);
      if (!prev && ((await s.get('editCount')) || 0) >= MAX_DECISIONS) return Response.json({ error: 'Too many changes stored.' }, { status: 400 });
      const history = prev ? [...(prev.history || []), { changes: prev.changes, note: prev.note, by: prev.by, t: prev.t }].slice(-10) : [];
      const item = { changes: body.changes, before: body.before, note: body.note, by: body.by, checked: body.checked, checkedUrl: body.checkedUrl, t: now, history };
      if (body.checkedWith === 'provider') item.checkedWith = 'provider';
      await s.put(key, item);
      if (!prev) await s.put('editCount', ((await s.get('editCount')) || 0) + 1);
      return Response.json({ id: body.id, item });
    }

    if (url.pathname === '/new/list') {
      const m = await s.list({ prefix: 'new:' });
      const added = {};
      for (const [k, v] of m) added[k.slice(4)] = v;
      return Response.json({ added });
    }

    if (url.pathname === '/new/set') {
      const key = 'new:' + body.id;
      const prev = await s.get(key);
      if (!prev && ((await s.get('newCount')) || 0) >= 500) return Response.json({ error: 'Too many new services waiting.' }, { status: 400 });
      const history = prev ? [...(prev.history || []), { note: prev.note, by: prev.by, t: prev.t }].slice(-10) : [];
      const item = { service: body.service, note: body.note, by: body.by, checkedUrl: body.checkedUrl, created: prev ? prev.created : now, createdBy: prev ? prev.createdBy : body.by, t: now, history };
      await s.put(key, item);
      if (!prev) await s.put('newCount', ((await s.get('newCount')) || 0) + 1);
      return Response.json({ id: body.id, item });
    }

    if (url.pathname === '/new/delete') {
      const key = 'new:' + body.id;
      if (!(await s.get(key))) return Response.json({ error: 'Not found.' }, { status: 404 });
      await s.delete(key);
      await s.put('newCount', Math.max(0, ((await s.get('newCount')) || 1) - 1));
      return Response.json({ id: body.id, deleted: true });
    }

    if (url.pathname === '/edits/delete') {
      const key = 'edit:' + body.id;
      if (!(await s.get(key))) return Response.json({ error: 'Not found.' }, { status: 404 });
      await s.delete(key);
      await s.put('editCount', Math.max(0, ((await s.get('editCount')) || 1) - 1));
      return Response.json({ id: body.id, deleted: true });
    }

    // ----- organisation changes -----
    if (url.pathname === '/orgs/list') {
      const m = await s.list({ prefix: 'org:' });
      const orgs = {};
      for (const [k, v] of m) orgs[k.slice(4)] = v;
      return Response.json({ orgs });
    }

    if (url.pathname === '/orgs/set') {
      const key = 'org:' + body.id;
      const prev = await s.get(key);
      if (!prev && ((await s.get('orgCount')) || 0) >= 500) return Response.json({ error: 'Too many organisation changes waiting.' }, { status: 400 });
      const history = prev ? [...(prev.history || []), { changes: prev.changes, note: prev.note, by: prev.by, t: prev.t }].slice(-10) : [];
      const item = { changes: body.changes, before: body.before, note: body.note, by: body.by, t: now, history };
      await s.put(key, item);
      if (!prev) await s.put('orgCount', ((await s.get('orgCount')) || 0) + 1);
      return Response.json({ id: body.id, item });
    }

    if (url.pathname === '/orgs/delete') {
      const key = 'org:' + body.id;
      if (!(await s.get(key))) return Response.json({ error: 'Not found.' }, { status: 404 });
      await s.delete(key);
      await s.put('orgCount', Math.max(0, ((await s.get('orgCount')) || 1) - 1));
      return Response.json({ id: body.id, deleted: true });
    }

    // ----- which organisations are taking part in the pilot (team-only, never in the public data) -----
    if (url.pathname === '/pilot/list') {
      const m = await s.list({ prefix: 'pilot:' });
      const pilot = {};
      for (const [k, v] of m) pilot[k.slice(6)] = v;
      return Response.json({ pilot });
    }

    if (url.pathname === '/pilot/set') {
      const key = 'pilot:' + body.id;
      const prev = await s.get(key);
      if (!body.on) {
        if (prev) await s.delete(key);
        return Response.json({ id: body.id, item: null });
      }
      if (!prev && (await s.list({ prefix: 'pilot:', limit: 1001 })).size >= 1000) return Response.json({ error: 'Too many organisations in the pilot.' }, { status: 400 });
      const item = prev || { by: body.by, t: now };
      if (!prev) await s.put(key, item);
      return Response.json({ id: body.id, item });
    }

    // ----- To do items the team has noted ("checked, it closes then", "they're different"): gone for everyone -----
    if (url.pathname === '/noted/list') {
      const m = await s.list({ prefix: 'noted:' });
      const noted = {};
      for (const [k, v] of m) noted[k.slice(6)] = v;
      return Response.json({ noted });
    }

    if (url.pathname === '/noted/set') {
      const key = 'noted:' + body.key;
      if (!body.on) { await s.delete(key); return Response.json({ key: body.key, item: null }); }
      const prev = await s.get(key);
      if (!prev && (await s.list({ prefix: 'noted:', limit: 3001 })).size >= 3000) return Response.json({ error: 'Too many noted items.' }, { status: 400 });
      const item = prev || { by: body.by, t: now };
      if (!prev) await s.put(key, item);
      return Response.json({ key: body.key, item });
    }

    // ----- venue changes (the same shape as organisation changes) -----
    if (url.pathname === '/venues/list') {
      const m = await s.list({ prefix: 'venue:' });
      const venues = {};
      for (const [k, v] of m) venues[k.slice(6)] = v;
      return Response.json({ venues });
    }

    if (url.pathname === '/venues/set') {
      const key = 'venue:' + body.id;
      const prev = await s.get(key);
      if (!prev && ((await s.get('venueCount')) || 0) >= 500) return Response.json({ error: 'Too many venue changes waiting.' }, { status: 400 });
      const history = prev ? [...(prev.history || []), { changes: prev.changes, note: prev.note, by: prev.by, t: prev.t }].slice(-10) : [];
      const item = { changes: body.changes, before: body.before, note: body.note, by: body.by, t: now, history };
      await s.put(key, item);
      if (!prev) await s.put('venueCount', ((await s.get('venueCount')) || 0) + 1);
      return Response.json({ id: body.id, item });
    }

    if (url.pathname === '/venues/delete') {
      const key = 'venue:' + body.id;
      if (!(await s.get(key))) return Response.json({ error: 'Not found.' }, { status: 404 });
      await s.delete(key);
      await s.put('venueCount', Math.max(0, ((await s.get('venueCount')) || 1) - 1));
      return Response.json({ id: body.id, deleted: true });
    }

    // ----- morning reminders (see reminders.js) -----
    if (url.pathname === '/remind/check') {
      const keys = (Array.isArray(body.keys) ? body.keys : []).slice(0, 500);
      const got = await s.get(keys.map((k) => 'remind:' + k));
      return Response.json({ unseen: keys.filter((k) => !got.get('remind:' + k)) });
    }

    if (url.pathname === '/remind/mark') {
      const keys = (Array.isArray(body.keys) ? body.keys : []).slice(0, 500);
      const entries = {};
      for (const k of keys) entries['remind:' + k] = now;
      if (keys.length) await s.put(entries);
      return Response.json({ marked: keys.length });
    }

    // ----- provider review links (see providerlink.js) -----
    if (url.pathname === '/plinks/list') {
      const m = await s.list({ prefix: 'plink:' });
      return Response.json({ links: [...m.values()] });
    }

    if (url.pathname === '/plinks/create') {
      // Only links that still work count towards the limit: cancelled and expired ones stay stored (with their
      // replies) until the 12-month purge, but they shouldn't stop the team making new ones.
      const live = [...(await s.list({ prefix: 'plink:' })).values()].filter((l) => !l.cancelled && Date.parse(l.expires) > Date.now()).length;
      if (live >= 500) return Response.json({ error: 'Too many provider links open. Cancel some you no longer need.' }, { status: 400 });
      const link = { token: body.token, id: body.id, contact: body.contact, by: body.by, created: now, expires: body.expires, cancelled: null, sent: 0, replies: [] };
      await s.put('plink:' + body.token, link);
      return Response.json({ link });
    }

    if (url.pathname === '/plinks/get') {
      return Response.json({ link: (await s.get('plink:' + body.token)) || null });
    }

    if (url.pathname === '/plinks/cancel') {
      const key = 'plink:' + body.token;
      const link = await s.get(key);
      if (!link) return Response.json({ error: 'Not found.' }, { status: 404 });
      if (!link.cancelled) link.cancelled = { by: body.by, t: now };
      await s.put(key, link);
      return Response.json({ link });
    }

    // The team has dealt with a reply without saving an edit (for example none of its changes were used).
    if (url.pathname === '/plinks/handled') {
      const key = 'plink:' + body.token;
      const link = await s.get(key);
      if (!link) return Response.json({ error: 'Not found.' }, { status: 404 });
      const r = link.replies.find((x) => x.t === body.t);
      if (!r) return Response.json({ error: 'That reply was not found.' }, { status: 404 });
      r.handled = { by: body.by, t: now, note: body.note };
      await s.put(key, link);
      return Response.json({ link });
    }

    // Remove one reply completely (a test reply, or one sent by mistake). Its count against the link's limit goes too.
    if (url.pathname === '/plinks/remove-reply') {
      const key = 'plink:' + body.token;
      const link = await s.get(key);
      if (!link) return Response.json({ error: 'Not found.' }, { status: 404 });
      const left = link.replies.filter((x) => x.t !== body.t);
      if (left.length === link.replies.length) return Response.json({ error: 'That reply was not found.' }, { status: 404 });
      link.replies = left;
      link.sent = Math.max(0, (link.sent || 0) - 1);
      await s.put(key, link);
      return Response.json({ link });
    }

    if (url.pathname === '/plinks/reply') {
      const key = 'plink:' + body.token;
      const link = await s.get(key);
      if (!link) return Response.json({ error: 'Not found.' }, { status: 404 });
      if (link.sent >= 30) return Response.json({ error: 'This link has been used too many times. Please contact the Healthy Working Life team.' }, { status: 429 });
      link.sent += 1;
      // Each reply's time is unique (a reply is found by it), even if two arrive in the same millisecond.
      const lastT = link.replies.length ? link.replies[link.replies.length - 1].t : '';
      const t = now > lastT ? now : new Date(Date.parse(lastT) + 1).toISOString();
      link.replies = [...link.replies, { ...body.reply, t }].slice(-10);
      await s.put(key, link);
      return Response.json({ reply: link.replies[link.replies.length - 1] });
    }

    if (url.pathname === '/update') {
      const key = pad(body.id);
      const item = await s.get(key);
      if (!item) return Response.json({ error: 'Not found.' }, { status: 404 });
      const p = body.patch || {};
      if (p.status && p.status !== item.status) item.updates.push({ t: now, by: p.by || '', text: 'Status changed from ' + item.status + ' to ' + p.status + '.' });
      for (const k of ['type', 'title', 'details', 'area', 'priority', 'owner', 'status']) if (p[k] !== undefined) item[k] = p[k];
      if (p.update) item.updates.push({ t: now, by: p.by || '', text: p.update });
      item.updates = item.updates.slice(-100);
      item.updated = now;
      await s.put(key, item);
      return Response.json({ item });
    }

    return Response.json({ error: 'Not found.' }, { status: 404 });
  }
}

// An organisation change: { name?, overview?, website?, mergeInto? }. null removes the overview or website.
// mergeInto is another organisation's id: its services move to that organisation and this one's name is kept
// as an alias (other name) there.
export function checkOrgChanges(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Nothing to change.' };
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'name') {
      const t = clean(v, 200);
      if (t.length < 2 || t.length > 150) return { error: 'The organisation name must be 2 to 150 characters.' };
      out.name = t;
    } else if (k === 'overview') {
      const t = v === null ? '' : clean(v, 1000);
      if (t.length > 300) return { error: 'The organisation overview is too long (at most 300 characters).' };
      if (/healthy\s+working\s+life|\bhwl\b/i.test(t)) return { error: "The organisation overview describes the whole organisation, so it mustn't say it is Healthy Working Life: that is marked on each service that is." };
      out.overview = t || null;
    } else if (k === 'website') {
      const t = v === null ? '' : clean(v, 600);
      if (t && !/^https?:\/\/\S+$/.test(t)) return { error: 'The website must start with http:// or https://.' };
      out.website = t || null;
    } else if (k === 'mergeInto') {
      if (typeof v !== 'string' || !ID_RE.test(v)) return { error: 'Choose the organisation to combine it into.' };
      out.mergeInto = v;
    } else return { error: `"${k}" can't be changed here.` };
  }
  if (!Object.keys(out).length) return { error: 'Nothing has changed.' };
  return { changes: out };
}

// A venue change: { name?, address?, postcode?, notes?, mergeInto? }. mergeInto is another venue's id: every session
// there moves to that venue, and this one's name is kept as an alias there. A new postcode means the ward is looked
// up again when the change is applied.
export function checkVenueChanges(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Nothing to change.' };
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'name') {
      const t = clean(v, 200);
      if (t.length < 2 || t.length > 150) return { error: 'The venue name must be 2 to 150 characters.' };
      out.name = t;
    } else if (k === 'address') {
      const t = clean(v, 400);
      if (t.length < 5 || t.length > 300) return { error: 'The address must be 5 to 300 characters.' };
      out.address = t;
    } else if (k === 'postcode') {
      const t = clean(v, 20).toUpperCase().replace(/\s+/g, '');
      if (!/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(t)) return { error: 'Give the full postcode, such as WF17 5DR.' };
      out.postcode = t.slice(0, -3) + ' ' + t.slice(-3);
    } else if (k === 'notes') {
      const t = v === null ? '' : clean(v, 1000);
      out.notes = t || null;
    } else if (k === 'mergeInto') {
      if (typeof v !== 'string' || !ID_RE.test(v)) return { error: 'Choose the venue to combine it into.' };
      out.mergeInto = v;
    } else return { error: `"${k}" can't be changed here.` };
  }
  if (!Object.keys(out).length) return { error: 'Nothing has changed.' };
  return { changes: out };
}

// The daily clear-out (called from the Worker's scheduled handler). Does nothing when the team store is off.
export async function purgeTeamStore(env) {
  if (!teamOn(env) || !env.LOG_STORE) return { purged: null };
  try {
    const stub = env.LOG_STORE.get(env.LOG_STORE.idFromName('team-log'));
    return await (await stub.fetch('https://log/purge', { method: 'POST', body: '{}' })).json();
  } catch {
    return { purged: null };
  }
}

// ---------- the HTTP side (called from the Worker's fetch) ----------
export async function handleLog(request, env, url, cors, checker) {
  if (!teamOn(env) || !env.LOG_STORE) return json({ error: 'Not found.' }, 404, cors);

  if (env.LOG_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.LOG_LIMITER.limit({ key: ip });
    if (!success) return json({ error: 'Too many requests. Please wait a minute.' }, 429, cors);
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) return json({ error: auth.error }, 401, cors);
  const who = auth.who;

  const stub = env.LOG_STORE.get(env.LOG_STORE.idFromName('team-log'));
  const call = async (path, payload) => (await stub.fetch('https://log' + path, { method: 'POST', body: JSON.stringify(payload || {}) })).json();

  let body = {};
  if (request.method !== 'GET') {
    const text = await request.text();
    if (text.length > 60000) return json({ error: 'That request was too large.' }, 413, cors);
    try {
      body = JSON.parse(text || '{}');
    } catch {
      return json({ error: 'That request could not be read.' }, 400, cors);
    }
    // Signed in with their own account: what they do is saved under their sign-in name, whatever the page sent.
    if (who.kind === 'member' && body && typeof body === 'object' && !Array.isArray(body)) body.by = who.short;
  }

  const path = url.pathname;

  // "Apply changes now" (applynow.js): starts the Apply team changes workflow, and reports how it's going.
  // The workflow sends what it set aside (not applied, and why) here; the status includes it.
  if (request.method === 'POST' && path === '/log/apply/report') {
    const run = Number(body.run);
    if (!Number.isSafeInteger(run) || run < 1 || !Array.isArray(body.setAside)) return json({ error: 'That report could not be read.' }, 400, cors);
    const setAside = body.setAside.slice(0, 200).map((x) => ({
      kind: pick(x && x.kind, ['service', 'new', 'org', 'venue'], 'service'),
      id: clean(x && x.id, 80), name: clean(x && x.name, 200), by: clean(x && x.by, 80), why: clean(x && x.why, 400),
    })).filter((x) => x.id);
    return json(await call('/apply/report/put', { run, setAside }), 200, cors);
  }
  if (path === '/log/apply' || path === '/log/apply/status') {
    const report = request.method === 'GET' ? async () => (await call('/apply/report/get')).report : null;
    return handleApply(request, env, path, body, cors, report);
  }

  if (request.method === 'GET' && path === '/log/items') {
    return json(await call('/list'), 200, cors);
  }

  if (request.method === 'GET' && path === '/log/check') {
    return json({ ok: true, who, types: TYPES, areas: AREAS, priorities: PRIORITIES, statuses: STATUSES }, 200, cors);
  }

  if (request.method === 'POST' && path === '/log/items') {
    const fields = newItemFields(body);
    if (fields.title.length < 3) return json({ error: 'Please give the entry a title (at least 3 characters).' }, 400, cors);
    return json(await call('/create', { fields }), 201, cors);
  }

  if (request.method === 'POST' && path === '/log/import') {
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 60) return json({ error: 'Nothing to import.' }, 400, cors);
    const items = body.items.map((x) => ({ fields: newItemFields(x), status: pick(x.status, STATUSES, 'Open') })).filter((x) => x.fields.title.length >= 3);
    return json(await call('/import', { items }), 200, cors);
  }

  if (request.method === 'GET' && path === '/log/decisions') {
    return json(await call('/decisions/list'), 200, cors);
  }

  const d = path.match(/^\/log\/decisions\/([a-z0-9-]{1,50})$/);
  if (request.method === 'PUT' && d) {
    if (!ID_RE.test(d[1])) return json({ error: 'Unknown service.' }, 400, cors);
    if (!DECISIONS.includes(body.decision)) return json({ error: 'The decision must be include, review, exclude or planned.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    const note = clean(body.note, 1000);
    if (body.decision !== 'include' && note.length < 3) return json({ error: 'Please say briefly why (at least 3 characters).' }, 400, cors);
    // Planned: announced or coming, not running yet. Needs when it's expected; a "check from" date is optional.
    const expected = clean(body.expected, 60);
    const checkFrom = DATE_RE.test(String(body.checkFrom || '')) && !Number.isNaN(Date.parse(body.checkFrom)) ? body.checkFrom : '';
    if (body.decision === 'planned' && !expected) return json({ error: 'Please say when it\'s expected to start (for example "Spring 2027").' }, 400, cors);
    if (body.checkFrom && !checkFrom) return json({ error: 'The "check from" date must be a real date.' }, 400, cors);
    const res = await call('/decisions/set', { id: d[1], decision: body.decision, note, by, ...(body.decision === 'planned' ? { expected, checkFrom } : {}) });
    return json(res, res.error ? 400 : 200, cors);
  }

  if (request.method === 'GET' && path === '/log/edits') {
    return json(await call('/edits/list'), 200, cors);
  }

  const e = path.match(/^\/log\/edits\/([a-z0-9-]{1,50})$/);
  if (e && (request.method === 'PUT' || request.method === 'DELETE')) {
    if (!ID_RE.test(e[1])) return json({ error: 'Unknown service.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    if (request.method === 'DELETE') {
      const res = await call('/edits/delete', { id: e[1] });
      return json(res, res.error ? 404 : 200, cors);
    }
    if (!checker) return json({ error: 'Editing is not available.' }, 503, cors);
    // No changes at all is allowed only to record that the details were checked and are still right
    // (for example a provider said everything is correct).
    const noChanges = body.changes && typeof body.changes === 'object' && !Array.isArray(body.changes) && !Object.keys(body.changes).length;
    const checked = noChanges && body.checked === true ? { changes: {} } : checker.checkChanges(body.changes, checker.byId && checker.byId.get(e[1]));
    if (checked.error) return json({ error: checked.error }, 400, cors);
    const note = clean(body.note, 1000);
    if (note.length < 3) return json({ error: 'Please say briefly what changed and why.' }, 400, cors);
    // What the fields said when the change was made, so a later change to the data can be spotted when applying.
    const before = {};
    if (body.before && typeof body.before === 'object') for (const k of Object.keys(checked.changes)) if (k in body.before) before[k] = body.before[k];
    if (JSON.stringify(before).length > 20000) return json({ error: 'That change is too large.' }, 413, cors);
    const checkedUrl = clean(body.checkedUrl, 500);
    if (checkedUrl && !/^https?:\/\/\S+$/.test(checkedUrl)) return json({ error: 'Where you checked must be a web address starting with http:// or https://.' }, 400, cors);
    // checkedWith: 'provider' marks a check the provider made themselves (a review or verify link), so the data can
    // record when the provider last confirmed it.
    const checkedWith = body.checked === true && body.checkedWith === 'provider' ? 'provider' : null;
    const res = await call('/edits/set', { id: e[1], changes: checked.changes, before, note, by, checked: body.checked === true, checkedUrl: checkedUrl || null, checkedWith });
    return json(res, res.error ? 400 : 200, cors);
  }

  if (request.method === 'GET' && path === '/log/new') {
    return json(await call('/new/list'), 200, cors);
  }

  const nw = path.match(/^\/log\/new\/([a-z0-9-]{1,50})$/);
  if (nw && (request.method === 'PUT' || request.method === 'DELETE')) {
    if (!ID_RE.test(nw[1])) return json({ error: 'The id must be lower-case letters, numbers and single hyphens.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    if (request.method === 'DELETE') {
      const res = await call('/new/delete', { id: nw[1] });
      return json(res, res.error ? 404 : 200, cors);
    }
    if (!checker) return json({ error: 'Adding services is not available.' }, 503, cors);
    // A live service already uses this id. (The apply step also checks against every file, live or not.)
    if (checker.liveIds && checker.liveIds.has(nw[1])) return json({ error: 'A service with that id already exists. Choose another id.' }, 409, cors);
    const checked = checker.checkNew(body.service);
    if (checked.error) return json({ error: checked.error }, 400, cors);
    const note = clean(body.note, 1000);
    if (note.length < 3) return json({ error: 'Please say briefly where this service came from and why it should be added.' }, 400, cors);
    const checkedUrl = clean(body.checkedUrl, 500);
    if (checkedUrl && !/^https?:\/\/\S+$/.test(checkedUrl)) return json({ error: 'Where you checked must be a web address starting with http:// or https://.' }, 400, cors);
    const res = await call('/new/set', { id: nw[1], service: checked.service, note, by, checkedUrl: checkedUrl || null });
    return json(res, res.error ? 400 : 200, cors);
  }

  if (path.startsWith('/log/provider-links')) return teamLinks(request, path, body, call, cors, checker);

  // ----- organisations: rename, overview, website, or combine into another -----
  if (request.method === 'GET' && path === '/log/orgs') {
    return json(await call('/orgs/list'), 200, cors);
  }
  const o = path.match(/^\/log\/orgs\/([a-z0-9-]{1,50})$/);
  if (o && (request.method === 'PUT' || request.method === 'DELETE')) {
    if (!ID_RE.test(o[1])) return json({ error: 'Unknown organisation.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    if (request.method === 'DELETE') {
      const res = await call('/orgs/delete', { id: o[1] });
      return json(res, res.error ? 404 : 200, cors);
    }
    const r = checkOrgChanges(body.changes);
    if (r.error) return json({ error: r.error }, 400, cors);
    if (r.changes.mergeInto === o[1]) return json({ error: "An organisation can't be combined into itself." }, 400, cors);
    const note = clean(body.note, 1000);
    if (note.length < 3) return json({ error: 'Please say briefly what changed and why.' }, 400, cors);
    const before = {};
    if (body.before && typeof body.before === 'object') for (const k of Object.keys(r.changes)) if (k in body.before) before[k] = body.before[k];
    const res = await call('/orgs/set', { id: o[1], changes: r.changes, before, note, by });
    return json(res, res.error ? 400 : 200, cors);
  }

  // ----- which organisations are in the pilot: a switch on each organisation's page -----
  if (request.method === 'GET' && path === '/log/pilot') {
    return json(await call('/pilot/list'), 200, cors);
  }
  const pm = path.match(/^\/log\/pilot\/([a-z0-9-]{1,50})$/);
  if (pm && request.method === 'PUT') {
    if (!ID_RE.test(pm[1])) return json({ error: 'Unknown organisation.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    if (typeof body.on !== 'boolean') return json({ error: 'Say whether the organisation is in the pilot.' }, 400, cors);
    const res = await call('/pilot/set', { id: pm[1], on: body.on, by });
    return json(res, res.error ? 400 : 200, cors);
  }

  // ----- To do items noted by the team (taken off the list for everyone) -----
  if (request.method === 'GET' && path === '/log/noted') {
    return json(await call('/noted/list'), 200, cors);
  }
  if (request.method === 'POST' && path === '/log/noted') {
    const key = String(body.key || '');
    if (!/^[a-z]+:[A-Za-z0-9 |:._'’&()+,\/-]{1,200}$/.test(key)) return json({ error: 'That item could not be noted.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    const res = await call('/noted/set', { key, on: body.on !== false, by });
    return json(res, res.error ? 400 : 200, cors);
  }

  // ----- venues: rename, address, postcode, notes, or combine into another -----
  if (request.method === 'GET' && path === '/log/venues') {
    return json(await call('/venues/list'), 200, cors);
  }
  const vm = path.match(/^\/log\/venues\/([a-z0-9-]{1,50})$/);
  if (vm && (request.method === 'PUT' || request.method === 'DELETE')) {
    if (!ID_RE.test(vm[1])) return json({ error: 'Unknown venue.' }, 400, cors);
    const by = clean(body.by, 40);
    if (!by) return json({ error: 'Please give your name or initials.' }, 400, cors);
    if (request.method === 'DELETE') {
      const res = await call('/venues/delete', { id: vm[1] });
      return json(res, res.error ? 404 : 200, cors);
    }
    const r = checkVenueChanges(body.changes);
    if (r.error) return json({ error: r.error }, 400, cors);
    if (r.changes.mergeInto === vm[1]) return json({ error: "A venue can't be combined into itself." }, 400, cors);
    const note = clean(body.note, 1000);
    if (note.length < 3) return json({ error: 'Please say briefly what changed and why.' }, 400, cors);
    const before = {};
    if (body.before && typeof body.before === 'object') for (const k of Object.keys(r.changes)) if (k in body.before) before[k] = body.before[k];
    const res = await call('/venues/set', { id: vm[1], changes: r.changes, before, note, by });
    return json(res, res.error ? 400 : 200, cors);
  }

  const m = path.match(/^\/log\/items\/(\d{1,9})$/);
  if (request.method === 'PATCH' && m) {
    const patch = { by: clean(body.by, 40) };
    if (body.status !== undefined) {
      if (!STATUSES.includes(body.status)) return json({ error: 'Unknown status.' }, 400, cors);
      patch.status = body.status;
    }
    if (body.type !== undefined) patch.type = pick(body.type, TYPES, 'Issue');
    if (body.area !== undefined) patch.area = pick(body.area, AREAS, 'Other');
    if (body.priority !== undefined) patch.priority = pick(body.priority, PRIORITIES, 'Medium');
    if (body.owner !== undefined) patch.owner = clean(body.owner, 40);
    if (body.title !== undefined) {
      patch.title = clean(body.title, 120);
      if (patch.title.length < 3) return json({ error: 'The title is too short.' }, 400, cors);
    }
    if (body.details !== undefined) patch.details = clean(body.details, 4000);
    if (body.update !== undefined) patch.update = clean(body.update, 2000);
    const res = await call('/update', { id: Number(m[1]), patch });
    return json(res, res.error ? 404 : 200, cors);
  }

  return json({ error: 'Not found.' }, 404, cors);
}
