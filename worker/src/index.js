// Kirklees HWL Support Finder - Cloudflare Worker proxy.
//
// The static page (GitHub Pages) calls this Worker. The Worker holds the Anthropic
// API key, sends the scheme data plus the conversation to Claude, and returns a
// short message and a list of scheme ids. It stores nothing about the conversation
// and logs nothing (observability is switched off in wrangler.toml).
//
// Abuse / spend protection, in layers:
//   1. Origin must be one of ALLOWED_ORIGIN (stops casual use from other sites).
//   2. Per-IP burst limit (Rate Limiting binding).
//   3. A hard global daily cap (one Durable Object holding a date and a number).
//   4. Set a monthly spend limit in the Anthropic Console as the real backstop.

import data from '../../data/services.json';
import SYSTEM_PROMPT from '../../prompt/system.md';
import schema from '../../data/schema.json';
import { handleLog, purgeTeamStore } from './teamlog.js';
import { handleProvider } from './providerlink.js';
import { makeChecker } from './serviceedit.js';
import { handleFeedback, feedbackOn, pilotOn, isTeamTest } from './feedback.js';
import { handleTeam, teamOn } from './teamauth.js';
import { handleUsage, usageOn, addUsage, chatKeys, addTokens, emptyTokens } from './usage.js';
import { sendReminders } from './reminders.js';
import { notifyLimit, limitWarnAt } from './notify.js';
import { makeExtract } from './extract.js';
import { makeSuggestRead } from './suggestread.js';
import DATA_DICTIONARY from '../../docs/data-dictionary.md';
// Projects, sessions, venues and their dates: the same rules as the page and the directory (site/listing-logic.js).
import '../../site/listing-logic.js';

const LISTING = globalThis.LISTING;

// The team issues log lives in its own Durable Object class (see teamlog.js).
export { LogStore } from './teamlog.js';
// User feedback has its own store, separate from the team log (see feedback.js).
export { FeedbackStore } from './feedback.js';
// Anonymous daily usage counts, also separate (see usage.js).
export { UsageStore } from './usage.js';

const MODE_NOTES = {
  public:
    'MODE: The person is looking for support for themselves or a family member. Use plain, friendly language (reading age around 11) and explain any jargon. Lead with how they can refer themselves.',
  staff:
    'MODE: The person is a frontline worker or partner helping someone else. Be concise and practical. In "reason" and "check_first", flag the key eligibility or exclusion points the referrer should check, and mention the best referral route.',
};

// The page can be shown in English, Polish or Urdu. For Polish and Urdu the model is told to reply in that
// language. Service names, organisation names and the scheme data stay in English.
const LANG_NOTES = {
  pl: 'LANGUAGE: The page is shown in Polish. Write "message", "reason", "check_first", "understood_needs" and "follow_up_questions" in clear, plain Polish, using the informal "Ty" form in public mode. This replaces the instruction to write in UK English. If the person is clearly writing in a different language, reply in their language instead. Keep service names, organisation names and place names exactly as they appear in the information you have. All the other rules, including the phone number rules, still apply.',
  ur: 'LANGUAGE: The page is shown in Urdu. Write "message", "reason", "check_first", "understood_needs" and "follow_up_questions" in clear, plain Urdu in Urdu script (not Roman Urdu), using the respectful "aap" form. This replaces the instruction to write in UK English. If the person is clearly writing in a different language, reply in their language instead. Keep service names, organisation names and place names exactly as they appear in the information you have, in English letters. All the other rules, including the phone number rules, still apply.',
};

// Backstop for the most obvious crisis wording, so the crisis panel never depends on the model alone.
// English first, then Polish (with and without accents, as people often type without them), then Urdu in
// Urdu script and Roman Urdu. The Polish and Urdu phrases are a first draft: have them checked by a
// translator, and add to them, before the wider test.
const CRISIS_RE = new RegExp(
  [
    // English
    "suicid|kill myself|killing myself|end my life|take my own life|want to die|wanna die|self[- ]harm|hurt myself|harm myself|better off dead|better off without me|can't see the point|cant see the point|don't want to be here|dont want to be here|no point (in )?(going on|living|anymore|any more)",
    // Polish
    'samob[oó]j|zabi(ć|c|ję|je) si[eę]|odebra(ć|c) sobie (ż|z)ycie|sko(ń|n)czy(ć|c) ze sob(ą|a)|nie chc(ę|e) (ju(ż|z) )?(ż|z)y(ć|c)|chc(ę|e) umrze(ć|c)|samookalecz|(robi(ę|e)|zrobi(ć|c|ę|e)) sobie krzywd',
    // Urdu script and Roman Urdu
    'خودکشی|خود کشی|مرنا چاہت|جینا نہیں چاہت|اپنی جان لے|خود کو نقصان|اپنے آپ کو نقصان|خود کو مار|اپنے آپ کو مار|khud ?kushi|marna chaht|jeena nahi chaht',
  ].join('|'),
  'iu'
);

const SERVICES = data.services;
// Checks changes to a service's details made by the development team on the All services page.
// byId is also used by provider review links (providerlink.js), which only work for services on the live list.
const EDIT_CHECKER = {
  ...makeChecker(schema),
  liveIds: new Set(SERVICES.map((s) => s.id)),
  byId: new Map(SERVICES.map((s) => [s.id, s])),
  organisations: (data.organisations || []).map((o) => o.name),
  // Venues already listed, for the type-ahead on the provider review page.
  venues: (data.venues || []).map((v) => ({ id: v.id, name: v.name, address: v.address, postcode: v.postcode })),
};
// "Update from text or a document" on the All services page (extract.js): Claude suggests changes to one service.
const EXTRACT = makeExtract({ checker: EDIT_CHECKER, schema, dictionary: DATA_DICTIONARY });
// What Claude is sent about each scheme. Contact details are left out (the page draws them from the data, so the
// AI never writes them), as are fields only people or the Worker use: requiresMention is applied below by the
// Worker itself; provenance, logo, map buttons, review dates and the team's own notes are for maintaining the data.
// The organisation overview rarely changes who a service suits, so it is left out too. This keeps each request
// smaller.
// "answers" (where each answer came from) and "partners" don't change who a service suits either.
const NOT_FOR_AI = new Set(['webpage', 'email', 'phone', 'social', 'logo', 'mapLinks', 'requiresMention', 'provenance', 'lastUpdated', 'reviewCycle', 'notes', 'listing', 'organisationOverview', 'venues', 'groups', 'answers', 'partners']);
// Contact details also turn up in free text, such as referralRoutes ("Call 01484 ...") and selfReferral (note, url).
// Every piece of text the AI is sent has phone numbers, email addresses and web addresses swapped for a placeholder,
// so the AI can't repeat them: the only numbers it may write are 999, 111 and 01924 316830 (prompt/system.md). The
// card still shows the real details from the data.
const CONTACT_RE = new RegExp(
  [
    // Email addresses
    '[^\\s@<>()"\',;:]+@[a-z0-9-]+(\\.[a-z0-9-]+)+',
    // Web addresses
    '\\bhttps?://[^\\s<>"]+',
    '\\bwww\\.[^\\s<>"]+',
    // UK phone numbers: 0 or +44 followed by 9 or 10 more digits, with spaces, dashes or brackets between them
    '(\\+44\\s?(\\(0\\)\\s?)?|\\(?\\b0)\\d(?:[\\s\\-()]{0,2}\\d){8,9}\\b',
  ].join('|'),
  'giu'
);
const ALLOWED_NUMBER = /^01924[\s-]?316[\s-]?830$/;
const scrubText = (t) => t.replace(CONTACT_RE, (m) => (ALLOWED_NUMBER.test(m) ? m : '(contact details on the card)'));
function scrubContacts(v) {
  if (typeof v === 'string') return scrubText(v);
  if (Array.isArray(v)) return v.map(scrubContacts);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubContacts(x)]));
  return v;
}
const VENUES = new Map((data.venues || []).map((v) => [v.id, v]));
// A venue in words for the AI: "Jo Cox House, Market Square, Batley, WF17 5DR (Batley East ward)".
const venueWords = (id) => {
  const v = VENUES.get(id);
  return v ? LISTING.venueLine(v) + (v.ward ? ` (${v.ward} ward)` : '') : null;
};

// What the AI is told about each service on a given day. Projects and sessions that have closed are left out. Ones
// opening to referrals later say so, and whether they may be suggested yet. "open" is true only when the service
// is taking referrals and has something open or opening soon today: only those can be shown as cards.
const STATE_WORDS = {
  open: 'open',
  soon: 'referrals open soon (see referralsFrom): you can suggest it if it fits; say when referrals open',
  later: "referrals open later (see referralsFrom): don't suggest it; only mention it if the person asks about it by name",
};
// A session for the AI: its venue and days and times in words, instead of ids and codes.
function sessionView(x) {
  const { venue, days, start, end, frequency, ...rest } = x.session;
  const out = { ...rest };
  const when = LISTING.timeWords(x.session);
  if (when) out.when = when;
  if (venue && venueWords(venue)) out.venue = venueWords(venue);
  out.status = STATE_WORDS[x.state];
  return out;
}
function aiView(s, today) {
  // An answer marked unknown is left out, so the AI treats it as not stated rather than as a fact.
  const v = Object.fromEntries(Object.entries(s).filter(([k]) => !NOT_FOR_AI.has(k) && !(s.answers && s.answers[k] && s.answers[k].label === 'unknown')));
  v.open = LISTING.isShown(s, today);
  // Essential answers: only the ones that are filled in (and not unknown) count.
  if (Array.isArray(v.essential)) {
    const has = { residence: v.residence, work: v.work && v.work.needed === 'yes' ? v.work : null, age: v.ageMin != null || v.ageMax != null || v.age ? true : null, health: (v.healthFocus || []).length ? true : null };
    v.essential = v.essential.filter((k) => has[k]);
    if (!v.essential.length) delete v.essential;
  }
  // Verified: the organisation has checked its listing. Used to order services that fit about as well.
  if (LISTING.isVerified(s)) v.verified = true;
  if ((s.groups || []).length) v.forGroups = s.groups.map((g) => LISTING.GROUPS[g] || g);
  const shared = (s.venues || []).map(venueWords).filter(Boolean);
  // v.locations, not s.locations: a locations answer marked unknown was left out above and stays out.
  if (shared.length) v.locations = [...(v.locations || []), ...shared];
  v.projects = LISTING.parts(s, today)
    .filter((x) => x.state !== 'closed')
    .map((x) => {
      const { sessions, runs, ...rest } = x.project;
      const p = { ...rest, status: STATE_WORDS[x.state] };
      if ((runs || []).length) p.runs = runs.map((r) => LISTING.RUNS[r] || r);
      const open = x.sessions.filter((y) => y.state !== 'closed').sort((a, b) => LISTING.byDay(a.session, b.session));
      if (open.length) p.sessions = open.map(sessionView);
      return p;
    });
  return scrubContacts(v);
}
// Worked out once a day (the dates only change what's open from one day to the next), so the AI's copy of the
// data stays the same all day and keeps benefiting from prompt caching.
let DAY = null;
function catalogue(today) {
  if (DAY && DAY.today === today) return DAY;
  DAY = {
    today,
    text: JSON.stringify(SERVICES.map((s) => aiView(s, today))),
    open: new Set(SERVICES.filter((s) => LISTING.isShown(s, today)).map((s) => s.id)),
  };
  return DAY;
}
const IDS = SERVICES.map((s) => s.id);
const BY_ID = new Map(SERVICES.map((s) => [s.id, s]));
const ID_SET = new Set(IDS);
// A near miss for a service id (a project or session id, or the service's name) finds the service, so a card isn't
// lost because the model used the wrong one.
const squashId = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const ID_ALIAS = new Map();
for (const s of SERVICES) {
  for (const p of s.projects || []) {
    if (p.id && !ID_SET.has(p.id)) ID_ALIAS.set(p.id, s.id);
    for (const c of p.sessions || []) if (c.id && !ID_SET.has(c.id) && !ID_ALIAS.has(c.id)) ID_ALIAS.set(c.id, s.id);
  }
}
for (const s of SERVICES) { const k = squashId(s.name); if (k && !ID_ALIAS.has(k)) ID_ALIAS.set(k, s.id); }
const serviceIdOf = (v) => (ID_SET.has(v) ? v : ID_ALIAS.get(v) || ID_ALIAS.get(squashId(v)) || v);
// What feedback may refer to: the scheme ids, and the areas and categories already used in the data.
const FEEDBACK_DATA = {
  ids: ID_SET,
  names: new Map(SERVICES.map((s) => [s.id, s.name])),
  areas: [...new Set(SERVICES.flatMap((s) => s.areas || []))].sort(),
  categories: [...new Set(SERVICES.flatMap((s) => s.categories || []))].sort(),
  // A whole listing from the service form is checked like the team's edits.
  checker: EDIT_CHECKER,
};
// "Fill this in for me" in Suggest a service (suggestread.js): Claude fills in the suggestion form.
const SUGGEST_READ = makeSuggestRead({ areas: FEEDBACK_DATA.areas });

// Counts one AI use against the global daily limit (as the chat does). Returns false once the limit is reached.
async function hitDailyCap(env, ctx) {
  const max = Number(env.MAX_PER_DAY || 100);
  const stub = env.CAP_COUNTER.get(env.CAP_COUNTER.idFromName('global'));
  const cap = await (await stub.fetch('https://cap/hit', { method: 'POST', body: JSON.stringify({ max }) })).json();
  if ((cap.n === max || cap.n === limitWarnAt(max)) && ctx) ctx.waitUntil(notifyLimit(env, cap.n, max));
  return cap.allowed;
}
// Schemes built for a specific circumstance are only shown if the person's own words mention it.
const MENTION = new Map(
  SERVICES.filter((s) => Array.isArray(s.requiresMention) && s.requiresMention.length).map((s) => [s.id, new RegExp(s.requiresMention.join('|'), 'i')])
);

// The model may ask at most this many follow-up questions across a whole conversation. The page writes
// "(Follow-up questions asked: N)" into the history after a reply that asked questions, and the Worker
// counts those, so the limit does not depend on the model keeping count.
const MAX_QUESTIONS = 2;
const ASKED_RE = /\(Follow-up questions asked: (\d+)\)/g;
const URGENT_TYPES = ['medical', 'mental_health_crisis', 'domestic_abuse', 'child_safeguarding', 'adult_safeguarding'];

// True when a reply says it is asking questions but none are written: status needs_more_info with an empty list,
// or no cards, no questions and a message that talks about questions without asking any (no question mark).
// Covers English, Polish and Urdu wording.
const QUESTION_WORD_RE = /question|pytani|pytań|سوال/i;
const QUESTION_MARK_RE = /[?؟]/;

// A follow-up question comes from the model as { question, options } so the page can show the answers as
// buttons. A plain string is still accepted (older replies, or the model ignoring the schema): it is shown
// with no buttons and the person types their answer. Options are short, at most four, with no duplicates.
// The page adds "Prefer not to say" itself, so the model's own version of that is dropped.
const MAX_OPTIONS = 4;
const OWN_OPTION_RE = /^(prefer not to say|i'?d rather not say|rather not say|other|something else|wol(ę|e) nie m(ó|o)wi(ć|c)|inne|کچھ اور|نہیں بتانا چاہت)/i;
function questionText(q) {
  if (typeof q === 'string') return q.trim();
  return q && typeof q.question === 'string' ? q.question.trim() : '';
}
function cleanQuestion(q) {
  const question = questionText(q).slice(0, 300);
  if (!question) return null;
  const seen = new Set();
  const options = (q && Array.isArray(q.options) ? q.options : [])
    .map((o) => String(o == null ? '' : o).replace(/\s+/g, ' ').trim().slice(0, 80))
    .filter((o) => o && !OWN_OPTION_RE.test(o) && !seen.has(o.toLowerCase()) && seen.add(o.toLowerCase()))
    .slice(0, MAX_OPTIONS);
  return { question, options: options.length >= 2 ? options : [] };
}

// The message offers a card ("I've put it below as a card") but no match names a service that can be shown.
const CARD_WORD_RE = /\b(cards?|below)\b/i;
function promisesMissingCards(input, openIds) {
  if (input.urgent_support === true || input.status === 'needs_more_info') return false;
  const ok = Array.isArray(input.matches) && input.matches.some((x) => x && openIds.has(serviceIdOf(x.service_id)));
  return !ok && CARD_WORD_RE.test(String(input.message || ''));
}
function promisesMissingQuestions(input) {
  const qs = Array.isArray(input.follow_up_questions) ? input.follow_up_questions.filter((q) => questionText(q)) : [];
  if (qs.length || input.urgent_support === true) return false;
  if (input.status === 'needs_more_info') return true;
  const msg = String(input.message || '');
  const hasCards = Array.isArray(input.matches) && input.matches.length > 0;
  return !hasCards && QUESTION_WORD_RE.test(msg) && !QUESTION_MARK_RE.test(msg);
}

function questionsAsked(messages) {
  let n = 0;
  for (const m of messages) if (m.role === 'assistant') for (const x of m.content.matchAll(ASKED_RE)) n += Number(x[1]) || 0;
  return Math.min(n, MAX_QUESTIONS);
}

// ---------- global daily counter (holds a date and a number, nothing else) ----------
export class DailyCap {
  constructor(ctx) {
    this.ctx = ctx;
  }
  async fetch(request) {
    const { max } = await request.json();
    const today = new Date().toISOString().slice(0, 10);
    let day = await this.ctx.storage.get('day');
    let n = (await this.ctx.storage.get('n')) || 0;
    if (day !== today) {
      day = today;
      n = 0;
    }
    n += 1;
    await this.ctx.storage.put({ day, n });
    return Response.json({ allowed: n <= max, n });
  }
}

// ---------- helpers ----------
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 24) return null;
  const out = [];
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return null;
    const max = m.role === 'user' ? 1500 : 4000;
    const content = m.content.trim();
    if (!content || content.length > max) return null;
    out.push({ role: m.role, content });
  }
  if (out[0].role !== 'user' || out[out.length - 1].role !== 'user') return null;
  for (let i = 1; i < out.length; i++) if (out[i].role === out[i - 1].role) return null;
  return out;
}

// The reply format is the same on every call. It is sent to Anthropic ahead of the service data, so if it
// changed from call to call (as it used to, with the number of follow-up questions left) the cached copy of
// the service data could not be re-used and each change was paid for at the full price. How many questions
// are left is given in the last system block instead, and the Worker enforces it on the reply.
function respondTool() {
  const properties = {
    status: {
      type: 'string',
      enum: ['results', 'needs_more_info'],
      description: 'results = you are giving your answer (matches may be empty). needs_more_info = you are asking a follow-up question and returning no matches. Only allowed while you have follow-up questions left.',
    },
    message: { type: 'string', description: 'Your reply to the person in plain text (no markdown). Short. If you are asking questions, this is a one or two sentence lead-in only: the questions go in follow_up_questions, which the page shows under it with answer buttons.' },
    urgent_support: { type: 'boolean', description: 'True only if the text suggests a medical emergency, suicidal thoughts, self-harm, abuse, domestic violence, or anyone at risk of serious harm.' },
    urgent_types: { type: 'array', items: { type: 'string', enum: URGENT_TYPES }, description: 'The kinds of urgent support. Empty unless urgent_support is true.' },
    pii_detected: { type: 'boolean', description: 'True if the text contains a name, address, phone number, date of birth or NHS number.' },
    understood_needs: { type: 'array', maxItems: 5, items: { type: 'string' }, description: 'Two to five short phrases on what you took from the conversation. No identifying details.' },
    matches: {
      type: 'array',
      maxItems: 5,
      description: 'Services to show as cards, best fit first (specialist before general). Empty if none fit, if you are asking a question, or if urgent_support is true.',
      items: {
        type: 'object',
        properties: {
          service_id: { type: 'string', enum: IDS },
          fit: { type: 'string', enum: ['strong', 'possible'] },
          reason: { type: 'string', description: 'Plain English, under 30 words, neutral wording.' },
          check_first: { type: 'string', description: 'What to check before relying on this match. Empty for a strong match with nothing to check.' },
          parts: { type: 'array', items: { type: 'string' }, description: 'When only some of the service\'s projects or sessions fit the person (for example by age, or the session nearest to them or at a time they can make), the ids of those that fit. Empty when they all fit or you can\'t tell.' },
        },
        required: ['service_id', 'fit', 'reason', 'check_first'],
      },
    },
    follow_up_questions: {
      type: 'array',
      maxItems: MAX_QUESTIONS,
      description: 'Each question you are asking, with answers the person can tap. Never more than the number of follow-up questions you are told are left. Required whenever status is needs_more_info. Empty when you are giving results or have no questions left.',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question written out in full. Shown to the person under your message.' },
          options: { type: 'array', minItems: 2, maxItems: MAX_OPTIONS, items: { type: 'string' }, description: 'Two to four short answers (a few words each) covering the likely replies, in the language of the page. Do not include "Prefer not to say" or "Something else": the page adds those.' },
        },
        required: ['question', 'options'],
      },
    },
  };
  const required = ['status', 'message', 'urgent_support', 'urgent_types', 'pii_detected', 'understood_needs', 'matches', 'follow_up_questions'];
  return {
    name: 'respond',
    description: 'Give your reply to the person. Always answer by calling this tool.',
    input_schema: { type: 'object', properties, required },
  };
}
const RESPOND_TOOL = respondTool();

// ---------- worker ----------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // ALLOWED_ORIGIN can list more than one address, separated by commas (the site's own domain and GitHub Pages).
    const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((x) => x.trim()).filter(Boolean);
    const origin = request.headers.get('Origin') || '';
    // The preview Worker (see [env.preview] in wrangler.toml) serves its own pages, so it accepts requests from
    // its own address. The live Worker never sets ALLOW_SELF_ORIGIN and only accepts ALLOWED_ORIGIN.
    // Browsers leave Origin off same-site GET requests, so Sec-Fetch-Site (set by the browser) is accepted too.
    const sameSite = origin ? origin === url.origin : request.headers.get('Sec-Fetch-Site') === 'same-origin';
    const selfOk = env.ALLOW_SELF_ORIGIN === 'true' && sameSite;
    const originOk = allowed.includes(origin) || selfOk;
    const cors = originOk
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type, x-team-passcode, x-feedback-passcode, x-team-test',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        }
      : { Vary: 'Origin' };

    if (request.method === 'OPTIONS') return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    if (url.pathname === '/health') return json({ ok: true, aiConfigured: Boolean(env.ANTHROPIC_API_KEY), teamLog: teamOn(env), feedback: feedbackOn(env), pilot: pilotOn(env), usage: usageOn(env) }, 200, cors);
    // Admin sign-in and the Team members page (teamauth.js): each member of the development team has their own account.
    if (url.pathname.startsWith('/team/')) return handleTeam(request, env, url, cors, originOk);
    // Team issues log (Admin pages): off unless the Admin section is on (teamauth.js).
    // Reading the team's listing decisions is also allowed with no Origin at all (not from a browser), so
    // scripts/apply-decisions.mjs can fetch them with the workflow key (WORKFLOW_KEY), like the feedback digest does.
    // The Apply team changes workflow also sends back what it couldn't apply (POST /log/apply/report), the same way.
    // Browsers always send Origin with a POST, so this can't be used from another site.
    const scriptRead = !origin && ((request.method === 'GET' && ['/log/decisions', '/log/edits', '/log/new', '/log/orgs', '/log/venues'].includes(url.pathname)) || (request.method === 'POST' && url.pathname === '/log/apply/report'));
    // While the Admin section is off, its addresses don't exist for anyone (404), whatever the origin.
    if (url.pathname.startsWith('/log/') && !teamOn(env)) return json({ error: 'Not found.' }, 404, cors);
    if (url.pathname.startsWith('/log/')) return originOk || scriptRead ? handleLog(request, env, url, cors, EDIT_CHECKER) : json({ error: 'Not allowed.' }, 403, cors);
    // Provider review links: a scheme's named contact checks its details. Off unless the Admin section is on.
    if (url.pathname.startsWith('/provider/')) return handleProvider(request, env, url, cors, originOk, EDIT_CHECKER, schema);
    // User feedback: sending is public (with the same checks as /chat); reading needs an Admin sign-in (teamauth.js).
    if (url.pathname === '/feedback' || url.pathname.startsWith('/feedback/')) return handleFeedback(request, env, url, cors, originOk, FEEDBACK_DATA, ctx);
    // Anonymous usage counts: the page sends events; reading the tallies needs an Admin sign-in (teamauth.js).
    if (url.pathname === '/usage' || url.pathname.startsWith('/usage/')) return handleUsage(request, env, url, cors, originOk, ID_SET);
    // "Update from text or a document" (Admin, team passcode): suggestions only, nothing is saved. See extract.js.
    if (url.pathname === '/extract') return EXTRACT.handleExtract(request, env, cors, originOk, ctx);
    // "Fill this in for me" in Suggest a service (public): fills in the form, nothing is saved. See suggestread.js.
    // "Fill this in for me" on the service form for someone from the service (public): see extract.js.
    if (url.pathname === '/suggest/fill') return EXTRACT.handlePublicFill(request, env, cors, originOk, ctx, { on: feedbackOn(env), hitCap: () => hitDailyCap(env, ctx), isTest: () => isTeamTest(request.headers.get('X-Team-Test'), env) });
    if (url.pathname === '/suggest/read') return SUGGEST_READ.handleSuggestRead(request, env, cors, originOk, ctx, { on: feedbackOn(env), hitCap: () => hitDailyCap(env, ctx) });
    if (url.pathname !== '/chat' || request.method !== 'POST') return json({ error: 'Not found.' }, 404, cors);
    if (!originOk) return json({ error: 'Not allowed.' }, 403, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'The AI service is not configured yet.' }, 503, cors);

    // Size limit before parsing.
    const text = await request.text();
    if (text.length > 65536) return json({ error: 'That request was too large.' }, 413, cors);

    // Per-IP burst limit.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (env.IP_LIMITER) {
      const { success } = await env.IP_LIMITER.limit({ key: ip });
      if (!success) return json({ error: 'You are sending messages quite quickly. Please wait a minute and try again.' }, 429, cors);
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: 'That request could not be read.' }, 400, cors);
    }
    const mode = body.mode === 'staff' ? 'staff' : 'public';
    const lang = Object.hasOwn(LANG_NOTES, body.lang) ? body.lang : 'en';
    const messages = validateMessages(body.messages);
    if (!messages) return json({ error: 'That message was empty, too long, or in the wrong order.' }, 400, cors);

    // Global daily cap.
    const max = Number(env.MAX_PER_DAY || 100);
    const stub = env.CAP_COUNTER.get(env.CAP_COUNTER.idFromName('global'));
    const cap = await (await stub.fetch('https://cap/hit', { method: 'POST', body: JSON.stringify({ max }) })).json();
    // Email the team at 80% of the limit and when it's reached (once each a day; only the numbers).
    if ((cap.n === max || cap.n === limitWarnAt(max)) && ctx) ctx.waitUntil(notifyLimit(env, cap.n, max));
    if (!cap.allowed) return json({ error: 'The prototype has reached its daily limit. Please try again tomorrow.' }, 503, cors);

    const questionsLeft = MAX_QUESTIONS - questionsAsked(messages);
    const today = LISTING.today(); // UK date, the same as the page's
    const day = catalogue(today);
    const OPEN_SET = day.open;
    const payload = {
      model: env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
      max_tokens: 1500,
      system: [
        { type: 'text', text: SYSTEM_PROMPT.trim() },
        {
          type: 'text',
          text: `SERVICE DATA (JSON) for ${today}. Source: ${data.source}.\n${day.text}`,
          // Kept for an hour rather than five minutes: in a quiet spell the next person's call still re-uses it
          // (a tenth or less of the price), and each re-use restarts the hour.
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
        { type: 'text', text: `${MODE_NOTES[mode]}${lang === 'en' ? '' : '\n' + LANG_NOTES[lang]}
Today's date: ${today}.
FOLLOW-UP QUESTIONS LEFT: ${questionsLeft} (of ${MAX_QUESTIONS} across the whole conversation).${questionsLeft > 0 ? '' : ' You have none left: do not ask anything more. Set status to "results", leave follow_up_questions empty and give your best results now.'}` },
      ],
      tools: [RESPOND_TOOL],
      messages,
    };
    // Sonnet/Opus 5.x reject a forced tool call and think up front by default. For those, let the model
    // choose (the prompt tells it to always call `respond`) and turn up-front thinking off. Other models
    // (e.g. Haiku) keep the forced tool call.
    if (/^claude-(sonnet|opus)-5/.test(payload.model)) payload.thinking = { type: 'between_tools' };
    else payload.tool_choice = { type: 'tool', name: 'respond' };

    // AI token use for this answer, added to the day's totals (usage.js). Only numbers from Anthropic's replies.
    const tokens = { model: payload.model, ...emptyTokens() };
    // Admin test mode: counted apart from real use (the AI is still called and paid for as normal).
    const teamTest = await isTeamTest(request.headers.get('X-Team-Test'), env);
    // Records the day's AI error count and any tokens already spent, without holding up the reply.
    const countFailure = () => {
      const p = addUsage(env, ['ai-error|' + lang + '|' + mode], tokens.calls ? tokens : null, teamTest);
      if (ctx && typeof ctx.waitUntil === 'function') return ctx.waitUntil(p);
      return p;
    };

    let r;
    try {
      r = await fetch(`${env.ANTHROPIC_API_URL || 'https://api.anthropic.com'}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(40_000),
      });
    } catch {
      await countFailure();
      return json({ error: 'Could not reach the AI service. Please try again.' }, 502, cors);
    }

    if (!r.ok) {
      const busy = r.status === 429 || r.status === 529 || r.status === 503;
      // Only the status code goes back. Anthropic's own error text (such as "credit balance is too low") is about
      // the account, not for the public page.
      await countFailure();
      return json({ error: busy ? 'The AI service is busy. Please try again in a moment.' : 'Something went wrong on our side. Please try again.', upstream: r.status }, busy ? 503 : 502, cors);
    }

    let out = await r.json();
    addTokens(tokens, out.usage);
    let block = (out.content || []).find((b) => b.type === 'tool_use' && b.name === 'respond');

    // Everything the person has written in this chat, not only the latest message: crisis wording earlier on still
    // counts, so a later "ok, what about jobs?" doesn't bring the cards back.
    const allUser = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n').split(String.fromCharCode(8217)).join("'");
    const crisisWords = CRISIS_RE.test(allUser);
    // A retry below is a second paid call, so it counts against the daily limit like a new chat. It's skipped once
    // the limit is reached (the first answer is used), and for an urgent reply, whose cards and questions are dropped anyway.
    const mayRetry = async (inp) => inp.urgent_support !== true && !crisisWords && (await hitDailyCap(env, ctx));

    // The model sometimes says it has questions ("Two quick questions...") without writing them anywhere. When that
    // happens, ask it once more to write them out. This costs a second call only in that case.
    if (block && block.input && questionsLeft > 0 && promisesMissingQuestions(block.input) && (await mayRetry(block.input))) {
      try {
        const retry = await fetch(`${env.ANTHROPIC_API_URL || 'https://api.anthropic.com'}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            ...payload,
            messages: [
              ...messages,
              { role: 'assistant', content: out.content },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'Your reply says you have questions but does not include them. Call respond again. If you are asking, put each question, with its answer options, in "follow_up_questions", with status "needs_more_info". If you do not need to ask, give your results instead and do not mention questions.' }] },
            ],
          }),
          signal: AbortSignal.timeout(40_000),
        });
        if (retry.ok) {
          const out2 = await retry.json();
          addTokens(tokens, out2.usage); // billed whether or not the second answer is used
          const block2 = (out2.content || []).find((b) => b.type === 'tool_use' && b.name === 'respond');
          if (block2 && block2.input && typeof block2.input.message === 'string') { out = out2; block = block2; }
        }
      } catch {}
    }
    // The same for a card the message promises but no match gives (a wrong or missing service id): ask once more.
    if (block && block.input && promisesMissingCards(block.input, day.open) && (await mayRetry(block.input))) {
      try {
        const retry = await fetch(`${env.ANTHROPIC_API_URL || 'https://api.anthropic.com'}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            ...payload,
            messages: [
              ...messages,
              { role: 'assistant', content: out.content },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'Your reply mentions a card, but "matches" has no service the page can show. Call respond again with each service you mean in "matches", using its exact "id" from the service data as "service_id". If none fits, do not mention a card.' }] },
            ],
          }),
          signal: AbortSignal.timeout(40_000),
        });
        if (retry.ok) {
          const out2 = await retry.json();
          addTokens(tokens, out2.usage);
          const block2 = (out2.content || []).find((b) => b.type === 'tool_use' && b.name === 'respond');
          if (block2 && block2.input && typeof block2.input.message === 'string') { out = out2; block = block2; }
        }
      } catch {}
    }
    let input = block && block.input && typeof block.input.message === 'string' ? block.input : null;
    if (!input) {
      // The model answered in plain text instead of calling the tool: show it as the message, with no cards.
      const text = (out.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (!text) {
        await countFailure();
        return json({ error: 'Something went wrong on our side. Please try again.' }, 502, cors);
      }
      input = { status: 'results', message: text, urgent_support: false, matches: [] };
    }
    const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const list = (v) => (Array.isArray(v) ? v : []);
    const userText = messages.filter((m) => m.role === 'user').map((m) => m.content).join(' ');
    // Urgent support: the model's flag, or the crisis wording backstop (crisisWords, above). Either way no cards and no questions.
    const urgent = input.urgent_support === true || crisisWords;
    const urgentTypes = list(input.urgent_types).filter((t, i, a) => URGENT_TYPES.includes(t) && a.indexOf(t) === i);
    if (crisisWords && !urgentTypes.includes('mental_health_crisis')) urgentTypes.push('mental_health_crisis');

    // Follow-up questions: at most the number left, and only when the model is really asking.
    // A reply with questions and no cards is a question reply, even if the model labelled it "results".
    let questions = list(input.follow_up_questions).map(cleanQuestion).filter(Boolean).slice(0, Math.max(questionsLeft, 0));
    const asking = input.status === 'needs_more_info' || !list(input.matches).some((x) => x && OPEN_SET.has(serviceIdOf(x.service_id)));
    let status = asking && questions.length && !urgent ? 'needs_more_info' : 'results';
    if (status === 'results') questions = [];

    // Cards: only real, open schemes; condition-specific schemes only if the person mentioned the circumstance.
    const seen = new Set();
    const recommendations =
      urgent || status === 'needs_more_info'
        ? []
        : list(input.matches)
            .map((x) => (x && typeof x === 'object' ? { ...x, service_id: serviceIdOf(x.service_id) } : x))
            .filter((x) => x && ID_SET.has(x.service_id) && OPEN_SET.has(x.service_id) && (!MENTION.has(x.service_id) || MENTION.get(x.service_id).test(userText)) && !seen.has(x.service_id) && seen.add(x.service_id))
            .slice(0, 5)
            .map((x) => {
              // Which projects or sessions fit: only ones that exist and are open (or opening soon) today.
              const ok = LISTING.visibleIds(BY_ID.get(x.service_id), today);
              const parts = list(x.parts).filter((id, i, a) => typeof id === 'string' && ok.has(id) && a.indexOf(id) === i).slice(0, 20);
              return { id: x.service_id, why: clean(x.reason, 600), fit: x.fit === 'strong' ? 'strong' : 'possible', check_first: clean(x.check_first, 400), parts };
            });

    // Anonymous usage counts for this answer (search, results or not, services shown). Nothing from the
    // conversation is counted. Done after the reply is sent where the platform allows it.
    const counting = addUsage(env, chatKeys({ lang, mode, firstMessage: messages.filter((m) => m.role === 'user').length === 1, status, urgent, ids: recommendations.map((x) => x.id) }), tokens, teamTest);
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(counting);
    else await counting;

    return json(
      {
        status,
        message: input.message.slice(0, 3000),
        recommendations,
        // The date the reply was worked out for, so the page shows the same projects and sessions.
        date: today,
        safety_concern: urgent,
        urgent_types: urgent ? urgentTypes : [],
        pii_detected: input.pii_detected === true,
        understood_needs: urgent ? [] : list(input.understood_needs).map((x) => clean(x, 100)).filter(Boolean).slice(0, 5),
        // The questions as plain text (as before), and the same questions with their tap-to-answer options.
        follow_up_questions: questions.map((q) => q.question),
        question_options: questions,
      },
      200,
      cors
    );
  },

  // Each morning (the cron in wrangler.toml): emails the team about projects and sessions that end or close to
  // referrals in the next 30 days, with a ready-written message and a fresh review link to forward (reminders.js).
  // Then clears staff details older than 12 months out of the team store (teamlog.js).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReminders(env, SERVICES, new Date().toISOString().slice(0, 10), data.planned || []).then(() => purgeTeamStore(env)));
  },
};
