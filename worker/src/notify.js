// Emails the team inbox when feedback arrives, so nobody has to keep checking the review page.
//
// Sent through a Cloudflare send_email binding called FEEDBACK_EMAIL, to FEEDBACK_EMAIL_TO (a secret: one or more
// addresses, comma-separated, each a verified destination address in Cloudflare Email Routing, which keeps it
// free), from FEEDBACK_EMAIL_FROM (an address on the domain with Email Routing on). If any of the three is
// missing, nothing is sent and feedback is still stored as normal. See "Feedback emails" in README.md.
//
// The email holds only what was stored for the entry (already checked and with personal details removed),
// plus scheme names. Nothing from the conversation. A plain "Yes, it was helpful" is not emailed, as it would
// only be noise; it still shows in the totals on the review page.
//
// Errors are swallowed on purpose: a failed email must never stop feedback being saved, and nothing about the
// entry is logged.

const KIND_LABELS = {
  pilot: 'Pilot feedback',
  card: 'Problem with a listing',
  reply: 'Results not helpful',
  gap: "Something's missing",
};

// Plain-English labels, matching the wording people saw on the page.
export const LABELS = {
  // pilot
  'found-useful': 'Found something useful',
  'missed-service': 'Missed a service',
  unsuitable: 'Suggested something unsuitable',
  'hard-to-use': 'Hard to use',
  broken: "Something's broken or wrong",
  idea: 'Idea or suggestion',
  // reply "No"
  'none-fit': 'None of these fit',
  'info-wrong': 'The information looked wrong',
  'hard-to-understand': 'It was hard to understand',
  // card
  closed: "It has closed or isn't running",
  'contact-wrong': 'Phone, email or website is wrong',
  'eligibility-wrong': "Who it's for or eligibility is wrong",
  'no-reply': "Couldn't get through or got no reply",
  'not-in-area': "It isn't available in my area",
  'missing-details': 'Something useful is missing from the listing',
  other: 'Something else',
  // gap
  'missing-service': "A service that isn't listed",
  'missing-support': "A kind of support they couldn't find",
  'missing-other': 'Something else missing',
};
const ROLE_LABELS = { provider: 'Someone from the service', suggester: 'Someone who knows the service' };
// Projects and groups are written out in words with the same rules as the Feedback page (site/listing-logic.js).
import '../../site/listing-logic.js';

const SERVICE_LABELS = {
  organisation: 'Organisation', organisationOverview: 'About the organisation', addTo: 'New project of (service id)', whoFor: 'Who it is for', open: 'Taking referrals now',
  projectName: 'Project', projectOverview: 'What happens', where: 'Where', when: 'Days and times', duration: 'How long', places: 'Places',
  runsFrom: 'Runs from', runsTo: 'Runs until', referralsFrom: 'Referrals from', referralsUntil: 'Referrals until',
  age: 'Age range', eligibility: 'Who can join', gate: 'Turn away if they do not have', exclusions: "Who it can't help", healthNeed: 'Health need', conditions: 'Conditions',
  audience: 'Works with', categories: 'Kinds of support', noMap: 'No map', level: 'Level', phone: 'Phone',
  email: 'Email', social: 'Social media', referral: 'How people get referred', selfReferral: 'Self-referral', cost: 'Cost',
  languages: 'Languages', workExperience: 'Work experience', coachNotes: 'Coaches should know', logoOk: 'OK to use their logo', contactName: 'Contact name',
  groups: "Who it's for (ticked)", projects: 'Projects',
  // Older names, from a page loaded before November 2026.
  description: 'Description', activities: 'What happens', running: 'Running', dates: 'Dates', addresses: 'Addresses',
};
const CONTACTED_LABELS = { yes: 'Yes', no: 'No', 'not-yet': 'Not yet', 'not-applicable': 'Not applicable' };
const LANG_LABELS = { en: 'English', pl: 'Polish', ur: 'Urdu' };
const MODE_LABELS = { public: 'For themselves', staff: 'Helping someone else' };

// Whether an entry is worth an email.
export const shouldEmail = (entry) => !(entry.kind === 'reply' && entry.helpful === true);

// Builds { subject, text } for an entry. names: Map of scheme id -> name.
export function buildEmail(entry, names = new Map(), reviewUrl = '') {
  const label = (r) => LABELS[r] || r;
  const scheme = (id) => (names.get(id) ? `${names.get(id)} (${id})` : id);
  const lines = [];
  const add = (k, v) => {
    if (v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)) lines.push(`${k}: ${v}`);
  };

  const kind = KIND_LABELS[entry.kind] || entry.kind;
  const about = entry.kind === 'pilot' || entry.kind === 'gap' ? entry.reasons.map(label).join(', ') : entry.schemeIds.map((id) => names.get(id) || id).join(', ');
  const site = (entry.site === 'preview' ? ' [preview]' : '') + (entry.team ? ' [team test]' : '');
  const subject = `Support Finder feedback #${entry.id}${site}: ${kind}${about ? ' – ' + about : ''}`.slice(0, 200);

  add('Type', kind);
  add('Date', entry.date);
  add('Site', entry.site === 'preview' ? 'Preview (experimental)' : 'Live');
  if (entry.kind !== 'pilot' && entry.kind !== 'gap') add('Scheme(s)', entry.schemeIds.map(scheme).join('; '));
  if (entry.kind === 'card') add('Listing last checked', entry.recordLastUpdated);
  if (entry.kind === 'pilot' || entry.kind === 'card' || entry.kind === 'gap' || entry.kind === 'reply') add(entry.kind === 'pilot' ? 'Best describes it' : 'Reasons', entry.reasons.map(label).join('; '));
  if (entry.kind === 'pilot') {
    add('Results shown at the time', entry.schemeIds.map(scheme).join('; '));
    add('Went on to contact a suggested service', CONTACTED_LABELS[entry.contacted]);
    add('Ease of use this time (1–5)', entry.ease);
  }
  if (entry.missedService) {
    const ms = entry.missedService;
    add('Missed service', [ms.name, ms.website, ms.area].filter(Boolean).join(', '));
    add('Sent in by', ROLE_LABELS[ms.role]);
    // The fuller details from "Suggest a service", in the order the form asks for them.
    const L = globalThis.LISTING;
    for (const [k, v] of Object.entries(ms)) {
      if (['name', 'website', 'area', 'role', 'projects', 'listing'].includes(k)) continue;
      add(SERVICE_LABELS[k] || k, v === true ? 'Yes' : k === 'groups' ? L.groupNames(v).join(', ') : Array.isArray(v) ? v.join(', ') : v);
    }
    // Last, one project to a line, as they are the longest part.
    if (ms.listing) {
      const l = ms.listing;
      add('Filled in the full service form', 'Yes: open it in Admin to add it as a new service');
      add('Who it\'s for', l.whoFor);
      add('Who can use it, by where they live', l.residence && L.residenceWords(l.residence));
      add('Work situation', l.work && (l.work.needed === 'no' ? 'Any' : L.workWords(l.work)));
      add('Activities', (l.projects || []).map((p) => p.name).join('; '));
    }
    const projects = L.suggestedProjectLines(ms.projects);
    if (projects.length) lines.push(SERVICE_LABELS.projects + ':', ...projects.map((p, i) => `  ${i + 1}. ${p}`));
  }
  add('Kinds of support looked for', entry.gapCategories);
  add('Area', entry.gapArea);
  add('Mode', MODE_LABELS[entry.mode]);
  add('Language', LANG_LABELS[entry.lang]);
  if (entry.redacted) lines.push('Note: some personal details were removed from the comment before it was saved.');

  const body = [
    ...lines,
    '',
    entry.text ? 'Comment:\n' + entry.text : 'No comment was added.',
    '',
    entry.contact ? `Happy to be contacted: ${[entry.contact.name, entry.contact.email].filter(Boolean).join(', ')}` : 'Not asked to be contacted.',
    '',
    reviewUrl ? `Review, set a status or add a note: ${reviewUrl}` : 'Review it on the Feedback and usage page.',
    '',
    '— Sent automatically by the HWL Support Finder.',
  ].join('\n');

  return { subject, text: body };
}

// Sends the email. Never throws.
export async function notifyFeedback(env, entry, names, reviewUrl) {
  try {
    const to = String(env.FEEDBACK_EMAIL_TO || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10);
    if (!env.FEEDBACK_EMAIL || !to.length || !env.FEEDBACK_EMAIL_FROM || !shouldEmail(entry)) return false;
    const { subject, text } = buildEmail(entry, names, reviewUrl);
    const msg = {
      to: to.length === 1 ? to[0] : to,
      from: { email: env.FEEDBACK_EMAIL_FROM, name: 'HWL Support Finder' },
      subject,
      text,
    };
    // Replying goes straight to a pilot tester who asked to be contacted.
    if (entry.contact && entry.contact.email) msg.replyTo = entry.contact.name ? { email: entry.contact.email, name: entry.contact.name } : entry.contact.email;
    await env.FEEDBACK_EMAIL.send(msg);
    return true;
  } catch {
    return false;
  }
}

// Daily limit warnings: one email when the day's count reaches 80% of MAX_PER_DAY, and one when it reaches the
// limit. The count goes up by one on every /chat request (allowed or not), so each number is reached once a day
// and no extra record is kept. Only the numbers are sent: nothing about any conversation. Same recipients and
// switch as the feedback emails; the preview has no email binding, so it never sends these. Never throws.
export const limitWarnAt = (max) => Math.max(1, Math.ceil(max * 0.8));
export async function notifyLimit(env, n, max) {
  try {
    const to = String(env.FEEDBACK_EMAIL_TO || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10);
    if (!env.FEEDBACK_EMAIL || !to.length || !env.FEEDBACK_EMAIL_FROM) return false;
    if (n !== max && n !== limitWarnAt(max)) return false;
    const reached = n === max;
    const subject = reached ? `Support Finder: today's limit of ${max} messages has been reached` : `Support Finder: ${n} of today's ${max} messages used`;
    const text = (reached
      ? `The Support Finder has used all ${max} messages it allows today. Until midnight (UK time in winter, 1am in summer), anyone who searches will see "The prototype has reached its daily limit. Please try again tomorrow."`
      : `The Support Finder has used ${n} of the ${max} messages it allows today (80%). When it reaches ${max}, people will see a message saying the daily limit has been reached, until midnight (UK time in winter, 1am in summer).`)
      + `\n\nThe limit is MAX_PER_DAY in worker/wrangler.toml. Raising it means more Anthropic spend, so check the spend limit in the Anthropic Console too.\n\nToday's searches are in Admin, under Feedback and usage.\n`;
    await env.FEEDBACK_EMAIL.send({ to: to.length === 1 ? to[0] : to, from: { email: env.FEEDBACK_EMAIL_FROM, name: 'HWL Support Finder' }, subject, text });
    return true;
  } catch {
    return false;
  }
}
