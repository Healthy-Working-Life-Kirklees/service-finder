// Admin sign-in: a personal account for each member of the development team.
//
// Each person has a sign-in name (short, such as initials) and a passcode they chose themselves, from a one-off
// invite link made by a team manager on the Team members page (admin/team.html). Signing in gives the browser tab a
// sign-in token, which every Admin page sends in the X-Team-Passcode header in place of a passcode. The Worker then
// knows who is signed in, and stamps their sign-in name on what they do (decisions, edits, log entries, links).
//
// Everything is kept in the team store (LogStore, teamlog.js), under these keys:
//   tm:<name>      a team member: name, sign-in name, level, status, who added them, last sign-in, passcode hash
//   ti:<hash>      an invite or reset link (only a hash of its code is kept), for 7 days
//   ts:<hash>      a sign-in token (only a hash), for at most 12 hours
//   tn:<name>:<c>  wrong passcodes for a sign-in name from one connection (<c> is a keyed hash of the IP address)
//   tf:<name>      wrong passcodes for a sign-in name from all connections together; tip:<c> for one connection
//                  (all three last 15 minutes, and the daily clear-out deletes them once that's over)
//   th:<time>      the change history: who added, invited, reset, changed or switched off whom, and when
// Passcodes are kept only as a salted PBKDF2 hash. No email addresses are held.
//
// Switchover: while the old shared TEAM_PASSCODE secret is set it still works, as before (the person types their own
// name or initials). Signed in that way you can manage the team only while nobody has a team manager account, so it
// can be used once to set up the first one. When everyone has their own passcode, delete TEAM_PASSCODE. The
// TEAM_ACCOUNTS variable ("on" in wrangler.toml) keeps the Admin section on without it.
//
// The Apply team changes workflow and the scripts use their own key, the WORKFLOW_KEY secret. It isn't anyone's
// account and can only read (and send back the workflow's report), from outside a browser.

const SESSION_HOURS = 12;
const LINK_DAYS = 7;
const MAX_FAILS = 5; // wrong passcodes for one sign-in name from one connection...
// ...or for one sign-in name from all connections together. Much higher, so someone who only knows a sign-in name
// can't lock that person out from a different connection with a handful of guesses...
const MAX_NAME_FAILS = 50;
const MAX_IP_FAILS = 20; // ...or from one connection, whatever the name...
const FAIL_MINUTES = 15; // ...in this many minutes locks it for...
const LOCK_MINUTES = 15; // ...this many minutes.
// PBKDF2 rounds for each passcode. Each round costs CPU time, and the Workers Free plan allows very little per request
// (100,000 rounds, the most Workers allow, takes about 15 ms), so the default is set to fit it. On a paid plan, set the
// TEAM_HASH_ITERATIONS variable higher (up to 100,000): each person's passcode is hashed again with the new number the
// next time they sign in.
const DEFAULT_ITERATIONS = 20000;
export const hashIterations = (env) => Math.min(100000, Math.max(10000, Math.round(Number(env && env.TEAM_HASH_ITERATIONS) || DEFAULT_ITERATIONS)));
export const MIN_PASSCODE = 12;
// Removed team members and the change history are kept for 12 months (the same as the rest of the team store).
const RETENTION_MONTHS = 12;
const LEVELS = ['manager', 'member'];
const SHORT_RE = /^[A-Za-z][A-Za-z0-9-]{1,19}$/;
const TOKEN_PREFIX = 'hwlt_';
const TOKEN_RE = /^hwlt_[A-Za-z0-9_-]{40,60}$/;
const CODE_RE = /^[A-Za-z0-9_-]{40,60}$/;
// A few passcodes people choose often. Not a full list: the length rule does most of the work.
const COMMON = ['password1234', 'passwordpassword', 'qwertyuiopas', '123456789012', '1234567890123', 'iloveyou1234', 'letmeinletmein', 'healthyworkinglife', 'supportfinder', 'servicefinder', 'kirkleescouncil', 'huddersfield1', 'welcome12345'];

const enc = new TextEncoder();
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomCode = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

// A connection's IP address, for counting wrong passcodes, as a keyed hash (HMAC-SHA-256). A plain hash could be
// turned back into the address by trying every IPv4 address; without the key it can't. The key is the IP_HASH_KEY
// secret if set, otherwise the Anthropic API key (a secret every deployment has, never stored). Changing the key
// only resets the wrong-passcode counts.
export async function ipTag(ip, env) {
  const secret = String(env.IP_HASH_KEY || env.ANTHROPIC_API_KEY || '');
  if (!secret) return sha256('ip:' + ip);
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode('ip:' + ip)));
}
const keyOf = (short) => String(short || '').toLowerCase();

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  });
}

// Compare secrets without leaking timing: hash both, then compare the hashes.
export async function safeEqual(a, b) {
  const [da, db] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(String(a))), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function pbkdf2(pass, saltHex, iterations) {
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

// Is the Admin section on? With the old shared passcode, or with accounts switched on (TEAM_ACCOUNTS = "on").
export const teamOn = (env) => Boolean(env.TEAM_PASSCODE) || (env.TEAM_ACCOUNTS === 'on' && Boolean(env.LOG_STORE));
// Can people have their own accounts? They live in the team store.
export const accountsOn = (env) => teamOn(env) && Boolean(env.LOG_STORE);

const credential = (request) => request.headers.get('X-Team-Passcode') || request.headers.get('X-Feedback-Passcode') || '';

async function storeCall(env, path, payload) {
  const stub = env.LOG_STORE.get(env.LOG_STORE.idFromName('team-log'));
  return (await stub.fetch('https://log' + path, { method: 'POST', body: JSON.stringify(payload || {}) })).json();
}

// Who is making this request? { ok: true, who: { kind, short, name, level } } or { ok: false, status, error }.
// kind is 'member' (their own account), 'shared' (the old TEAM_PASSCODE) or 'workflow' (WORKFLOW_KEY).
export async function authenticate(request, env) {
  const cred = credential(request);
  const no = (error = 'Wrong passcode.') => ({ ok: false, status: 401, error });
  if (!cred || cred.length > 300) return no();
  if (cred.startsWith(TOKEN_PREFIX)) {
    if (!accountsOn(env) || !TOKEN_RE.test(cred)) return no('Your sign-in has ended. Please sign in again.');
    const r = await storeCall(env, '/team/session/check', { th: await sha256(cred) });
    if (!r.who) return no('Your sign-in has ended. Please sign in again.');
    return { ok: true, who: { kind: 'member', ...r.who } };
  }
  if (env.WORKFLOW_KEY && (await safeEqual(cred, env.WORKFLOW_KEY))) {
    // Only from a script (no Origin: browsers always send one on these requests), only to read, or to send back the
    // workflow's report.
    const path = new URL(request.url).pathname;
    const script = !request.headers.get('Origin') && (request.method === 'GET' || (request.method === 'POST' && path === '/log/apply/report'));
    if (script) return { ok: true, who: { kind: 'workflow', short: 'workflow', name: 'Apply team changes workflow', level: 'workflow' } };
    // Not from a script: carry on, in case the old shared passcode was set to the same value.
  }
  if (env.TEAM_PASSCODE && (await safeEqual(cred, env.TEAM_PASSCODE))) {
    return { ok: true, who: { kind: 'shared', short: '', name: '', level: 'shared' } };
  }
  return no();
}

// Admin test mode: the finder sends the tab's sign-in token (or the old shared passcode) in X-Team-Test.
export async function isTeamCredential(value, env) {
  if (typeof value !== 'string' || !value || value.length > 300 || !teamOn(env)) return false;
  if (value.startsWith(TOKEN_PREFIX)) {
    if (!accountsOn(env) || !TOKEN_RE.test(value)) return false;
    try {
      return Boolean((await storeCall(env, '/team/session/check', { th: await sha256(value) })).who);
    } catch {
      return false;
    }
  }
  return Boolean(env.TEAM_PASSCODE) && safeEqual(value, env.TEAM_PASSCODE);
}

// Can this person add, reset and switch off team members?
async function canManage(env, who) {
  if (who.kind === 'member') return who.level === 'manager';
  if (who.kind === 'shared') return !(await storeCall(env, '/team/has-manager')).yes;
  return false;
}

// A passcode someone chose: long enough, not an obvious one, and not the old shared passcode.
export async function checkPasscode(pass, member, env) {
  if (typeof pass !== 'string' || pass.length < MIN_PASSCODE) return `Your passcode must be at least ${MIN_PASSCODE} characters. Three or four words together works well.`;
  if (pass.length > 200) return 'That passcode is too long (200 characters at most).';
  if (new Set(pass.toLowerCase()).size < 5) return 'That passcode is too easy to guess. Try three or four words together.';
  const plain = pass.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (COMMON.some((c) => plain.startsWith(c))) return 'That passcode is too easy to guess. Try three or four words together.';
  if (member && (plain === keyOf(member.short).replace(/[^a-z0-9]/g, '') || plain === String(member.name || '').toLowerCase().replace(/[^a-z0-9]/g, ''))) return "Your passcode can't be your name.";
  if (env.TEAM_PASSCODE && (await safeEqual(pass, env.TEAM_PASSCODE))) return "Please choose your own passcode, not the old team passcode.";
  return '';
}

// ---------- the HTTP side: /team/* (called from the Worker's fetch) ----------
export async function handleTeam(request, env, url, cors, originOk) {
  if (!accountsOn(env)) return json({ error: 'Not found.' }, 404, cors);
  if (!originOk) return json({ error: 'Not allowed.' }, 403, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.LOG_LIMITER) {
    const { success } = await env.LOG_LIMITER.limit({ key: ip });
    if (!success) return json({ error: 'Too many requests. Please wait a minute.' }, 429, cors);
  }

  let body = {};
  if (request.method !== 'GET' && request.method !== 'DELETE') {
    const text = await request.text();
    if (text.length > 5000) return json({ error: 'That request was too large.' }, 413, cors);
    try {
      body = JSON.parse(text || '{}');
    } catch {
      return json({ error: 'That request could not be read.' }, 400, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  }
  const path = url.pathname;
  const reply = (res, okStatus = 200) => json(res, res.error ? res.status || 400 : okStatus, cors);

  // ----- signing in (no sign-in needed) -----
  if (request.method === 'POST' && path === '/team/signin') {
    const name = clean(body.name, 40);
    const pass = typeof body.passcode === 'string' ? body.passcode : '';
    if (!name || !pass) return json({ error: 'Please give your sign-in name and passcode.' }, 400, cors);
    if (pass.length > 200) return json({ error: "That name and passcode don't match." }, 401, cors);
    // The old shared passcode, during the switchover: the name is just what goes on your changes, as before.
    if (env.TEAM_PASSCODE && (await safeEqual(pass.trim(), env.TEAM_PASSCODE))) {
      return json({ shared: true, who: { kind: 'shared', short: name, name, level: 'shared' }, canManage: await canManage(env, { kind: 'shared' }) }, 200, cors);
    }
    if (!SHORT_RE.test(name)) return json({ error: "That name and passcode don't match." }, 401, cors);
    const res = await storeCall(env, '/team/signin', { key: keyOf(name), pass, ip: await ipTag(ip, env) });
    if (res.error) return reply(res);
    return json({ token: res.token, who: { kind: 'member', ...res.who }, canManage: res.who.level === 'manager', expires: res.expires }, 200, cors);
  }

  // ----- invite and reset links (no sign-in needed: the link is the key) -----
  if (request.method === 'POST' && (path === '/team/join/check' || path === '/team/join')) {
    const code = String(body.code || '');
    if (!CODE_RE.test(code)) return json({ error: "This link isn't working. It may have been used, cancelled or have expired. Ask a team manager for a new one." }, 404, cors);
    const ch = await sha256(code);
    if (path === '/team/join/check') return reply(await storeCall(env, '/team/join/check', { ch }));
    const look = await storeCall(env, '/team/join/check', { ch });
    if (look.error) return reply(look);
    const problem = await checkPasscode(body.passcode, look, env);
    if (problem) return json({ error: problem }, 400, cors);
    const res = await storeCall(env, '/team/join', { ch, salt: hex(crypto.getRandomValues(new Uint8Array(16))), hash: null, pass: body.passcode });
    if (res.error) return reply(res);
    return json({ token: res.token, who: { kind: 'member', ...res.who }, canManage: res.who.level === 'manager', expires: res.expires }, 200, cors);
  }

  // ----- everything else needs a sign-in -----
  const auth = await authenticate(request, env);
  if (!auth.ok || auth.who.kind === 'workflow') return json({ error: auth.error || 'Wrong passcode.' }, 401, cors);
  const who = auth.who;
  const by = who.kind === 'member' ? who.short : clean(body.by || url.searchParams.get('by'), 40) || 'Team passcode';

  if (request.method === 'GET' && path === '/team/me') {
    return json({ who, canManage: await canManage(env, who) }, 200, cors);
  }
  if (request.method === 'POST' && path === '/team/signout') {
    if (who.kind === 'member') await storeCall(env, '/team/session/end', { th: await sha256(credential(request)) });
    return json({ ok: true }, 200, cors);
  }

  // ----- the Team members page: team managers only -----
  if (!path.startsWith('/team/members')) return json({ error: 'Not found.' }, 404, cors);
  if (!(await canManage(env, who))) return json({ error: 'Only team managers can do this.' }, 403, cors);

  if (request.method === 'GET' && path === '/team/members') {
    return json({ ...(await storeCall(env, '/team/members/list')), me: who.kind === 'member' ? who.short : null }, 200, cors);
  }
  if (request.method === 'POST' && path === '/team/members') {
    const name = clean(body.name, 80);
    const short = clean(body.short, 20);
    if (name.length < 2) return json({ error: "Please give the person's name." }, 400, cors);
    if (!SHORT_RE.test(short)) return json({ error: 'The sign-in name must be 2 to 20 letters, numbers or hyphens, starting with a letter (for example PL or Lewis).' }, 400, cors);
    const level = LEVELS.includes(body.level) ? body.level : 'member';
    const code = randomCode();
    const res = await storeCall(env, '/team/members/add', { name, short, level, by, ch: await sha256(code) });
    if (res.error) return reply(res);
    return json({ member: res.member, code }, 201, cors);
  }
  const m = path.match(/^\/team\/members\/([A-Za-z0-9-]{1,20})(\/link)?$/);
  if (!m || !SHORT_RE.test(m[1])) return json({ error: 'Not found.' }, 404, cors);
  const key = keyOf(m[1]);
  const self = who.kind === 'member' && keyOf(who.short) === key;

  if (m[2] && request.method === 'POST') {
    // A new invite link (for someone who hasn't set a passcode yet) or a reset link (their passcode stops working now).
    const code = randomCode();
    const res = await storeCall(env, '/team/members/link', { key, by, ch: await sha256(code), self });
    if (res.error) return reply(res);
    return json({ member: res.member, code }, 200, cors);
  }
  if (m[2] && request.method === 'DELETE') {
    return reply(await storeCall(env, '/team/members/unlink', { key, by }));
  }
  if (!m[2] && request.method === 'PATCH') {
    const patch = {};
    if (body.level !== undefined) {
      if (!LEVELS.includes(body.level)) return json({ error: 'Unknown level.' }, 400, cors);
      patch.level = body.level;
    }
    if (body.on !== undefined) {
      if (typeof body.on !== 'boolean') return json({ error: 'Say whether to switch them on or off.' }, 400, cors);
      patch.on = body.on;
    }
    if (!Object.keys(patch).length) return json({ error: 'Nothing has changed.' }, 400, cors);
    if (self && (patch.on === false || patch.level === 'member')) return json({ error: "You can't switch yourself off or remove your own team manager level. Ask the other team manager." }, 400, cors);
    const code = patch.on === true ? randomCode() : null;
    const res = await storeCall(env, '/team/members/patch', { key, by, patch, ch: code ? await sha256(code) : null });
    if (res.error) return reply(res);
    return json({ member: res.member, ...(res.linked && code ? { code } : {}) }, 200, cors);
  }
  return json({ error: 'Not found.' }, 404, cors);
}

// ---------- the team store side (called from LogStore.fetch for paths starting /team/) ----------
// s is the Durable Object's storage; nowIso the time of the request; iterations the PBKDF2 rounds for new hashes.
export async function teamStore(s, path, body, nowIso, iterations = DEFAULT_ITERATIONS) {
  const nowMs = Date.parse(nowIso);
  const out = (x) => Response.json(x);
  const err = (error, status = 400) => Response.json({ error, status });
  const expiresIso = (ms) => new Date(nowMs + ms).toISOString();
  const public_ = (mbr) => {
    if (!mbr) return null;
    const { hash, salt, iter, ...rest } = mbr; // eslint-disable-line no-unused-vars
    return { ...rest, hasPasscode: Boolean(hash) };
  };
  const whoOf = (mbr) => ({ short: mbr.short, name: mbr.name, level: mbr.level });
  const history = async (action, by, mbr, detail = '') => {
    const t = nowIso;
    await s.put('th:' + t + ':' + randomCode(4), { t, by, action, who: mbr ? mbr.short : '', name: mbr ? mbr.name : '', detail });
  };
  const endSessions = async (key) => {
    const all = await s.list({ prefix: 'ts:' });
    for (const [k, v] of all) if (v.key === key) await s.delete(k);
  };
  const dropLink = async (mbr) => {
    if (mbr && mbr.link && mbr.link.ch) await s.delete('ti:' + mbr.link.ch);
    if (mbr) mbr.link = null;
  };
  const newSession = async (mbr) => {
    const token = TOKEN_PREFIX + randomCode();
    const expires = expiresIso(SESSION_HOURS * 3600e3);
    await s.put('ts:' + (await sha256(token)), { key: keyOf(mbr.short), expires });
    return { token, expires };
  };
  const activeManagers = async () => [...(await s.list({ prefix: 'tm:' })).values()].filter((x) => x.status !== 'off' && x.level === 'manager');

  if (path === '/team/session/check') {
    const k = 'ts:' + body.th;
    const sess = await s.get(k);
    if (!sess) return out({ who: null });
    if (sess.expires <= nowIso) {
      await s.delete(k);
      return out({ who: null });
    }
    const mbr = await s.get('tm:' + sess.key);
    if (!mbr || mbr.status !== 'active' || !mbr.hash) return out({ who: null });
    return out({ who: whoOf(mbr) });
  }

  if (path === '/team/session/end') {
    await s.delete('ts:' + body.th);
    return out({ ok: true });
  }

  if (path === '/team/has-manager') {
    return out({ yes: (await activeManagers()).some((x) => x.status === 'active' && x.hash) });
  }

  if (path === '/team/signin') {
    const no = () => err("That name and passcode don't match.", 401);
    const locked = () => err(`Too many wrong passcodes. Please wait ${LOCK_MINUTES} minutes and try again, or ask a team manager for a reset link.`, 429);
    const nk = 'tn:' + body.key + ':' + body.ip;
    const fk = 'tf:' + body.key;
    const ik = 'tip:' + body.ip;
    const [nameConnFails, fails, ipFails] = [(await s.get(nk)) || null, (await s.get(fk)) || null, (await s.get(ik)) || null];
    if ([nameConnFails, fails, ipFails].some((f) => f && f.lockedUntil > nowMs)) return locked();
    const mbr = await s.get('tm:' + body.key);
    // Always work out a hash, so a name that doesn't exist takes as long as one that does.
    const hash = await pbkdf2(String(body.pass), (mbr && mbr.salt) || '00'.repeat(16), (mbr && mbr.iter) || iterations);
    const ok = mbr && mbr.status === 'active' && mbr.hash && (await safeEqual(hash, mbr.hash));
    if (!ok) {
      const bump = (f, max) => {
        const fresh = f && nowMs - f.first < FAIL_MINUTES * 60e3;
        const n = fresh ? f.n + 1 : 1;
        return { n, first: fresh ? f.first : nowMs, lockedUntil: n >= max ? nowMs + LOCK_MINUTES * 60e3 : 0 };
      };
      await s.put(nk, bump(nameConnFails, MAX_FAILS));
      await s.put(fk, bump(fails, MAX_NAME_FAILS));
      await s.put(ik, bump(ipFails, MAX_IP_FAILS));
      return no();
    }
    await s.delete(nk);
    await s.delete(fk);
    if (mbr.iter !== iterations) {
      // The number of rounds has changed (TEAM_HASH_ITERATIONS): hash the passcode again, now we have it.
      mbr.salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      mbr.iter = iterations;
      mbr.hash = await pbkdf2(String(body.pass), mbr.salt, iterations);
    }
    mbr.lastSignIn = nowIso.slice(0, 10);
    await s.put('tm:' + body.key, mbr);
    return out({ ...(await newSession(mbr)), who: whoOf(mbr) });
  }

  if (path === '/team/join/check' || path === '/team/join') {
    const gone = () => err("This link isn't working. It may have been used, cancelled or have expired. Ask a team manager for a new one.", 404);
    const ik = 'ti:' + body.ch;
    const link = await s.get(ik);
    if (!link) return gone();
    if (link.expires <= nowIso) {
      await s.delete(ik);
      return gone();
    }
    const mbr = await s.get('tm:' + link.key);
    if (!mbr || mbr.status === 'off' || !mbr.link || mbr.link.ch !== body.ch) return gone();
    if (path === '/team/join/check') return out({ name: mbr.name, short: mbr.short, kind: link.kind });
    mbr.salt = body.salt;
    mbr.iter = iterations;
    mbr.hash = await pbkdf2(String(body.pass), mbr.salt, mbr.iter);
    mbr.status = 'active';
    mbr.lastSignIn = nowIso.slice(0, 10);
    await dropLink(mbr);
    await s.put('tm:' + link.key, mbr);
    await s.delete('tf:' + link.key);
    for (const k of (await s.list({ prefix: 'tn:' + link.key + ':' })).keys()) await s.delete(k);
    await history(link.kind === 'reset' ? 'Set a new passcode' : 'Set their passcode', mbr.short, mbr);
    return out({ ...(await newSession(mbr)), who: whoOf(mbr) });
  }

  if (path === '/team/members/list') {
    const members = [...(await s.list({ prefix: 'tm:' })).values()].map(public_).sort((a, b) => a.name.localeCompare(b.name));
    const hist = [...(await s.list({ prefix: 'th:' })).values()].reverse();
    return out({ members, history: hist });
  }

  if (path === '/team/members/add') {
    const key = keyOf(body.short);
    if (await s.get('tm:' + key)) return err('Someone already has that sign-in name. Choose another.', 409);
    const mbr = { short: body.short, name: body.name, level: body.level, status: 'invited', added: nowIso.slice(0, 10), addedBy: body.by, lastSignIn: null, link: null };
    mbr.link = { ch: body.ch, kind: 'invite', expires: expiresIso(LINK_DAYS * 86400e3) };
    await s.put('ti:' + body.ch, { key, kind: 'invite', expires: mbr.link.expires });
    await s.put('tm:' + key, mbr);
    await history('Added and invited', body.by, mbr, body.level === 'manager' ? 'Team manager' : 'Team member');
    return out({ member: public_(mbr) });
  }

  const mbr = body.key ? await s.get('tm:' + body.key) : null;
  if (path.startsWith('/team/members/') && !mbr) return err('Unknown team member.', 404);

  if (path === '/team/members/link') {
    if (mbr.status === 'off') return err('Switch them back on first.');
    if (body.self) return err('Use the reset link from another team manager to change your own passcode.');
    const kind = mbr.hash ? 'reset' : 'invite';
    await dropLink(mbr);
    if (kind === 'reset') {
      // Their old passcode stops working straight away, and any open sign-in ends.
      mbr.hash = null;
      mbr.salt = null;
      await endSessions(body.key);
    }
    mbr.link = { ch: body.ch, kind, expires: expiresIso(LINK_DAYS * 86400e3) };
    await s.put('ti:' + body.ch, { key: body.key, kind, expires: mbr.link.expires });
    await s.put('tm:' + body.key, mbr);
    await history(kind === 'reset' ? 'Sent a reset link' : 'Sent a new invite link', body.by, mbr);
    return out({ member: public_(mbr) });
  }

  if (path === '/team/members/unlink') {
    if (!mbr.link) return err('There is no link to cancel.', 404);
    await dropLink(mbr);
    await s.put('tm:' + body.key, mbr);
    await history('Cancelled a link', body.by, mbr);
    return out({ member: public_(mbr) });
  }

  if (path === '/team/members/patch') {
    const p = body.patch || {};
    const managers = await activeManagers();
    const lastManager = mbr.level === 'manager' && mbr.status !== 'off' && managers.length <= 1;
    if (lastManager && (p.on === false || p.level === 'member')) return err('There must always be at least one team manager. Make someone else a team manager first.');
    let linked = false;
    if (p.level && p.level !== mbr.level) {
      mbr.level = p.level;
      await history(p.level === 'manager' ? 'Made a team manager' : 'Made a team member', body.by, mbr);
    }
    if (p.on === false && mbr.status !== 'off') {
      mbr.status = 'off';
      mbr.offAt = nowIso;
      mbr.hash = null;
      mbr.salt = null;
      await dropLink(mbr);
      await endSessions(body.key);
      await history('Switched off', body.by, mbr);
    } else if (p.on === true && mbr.status === 'off') {
      // Back on: they set a new passcode from a new invite link.
      mbr.status = 'invited';
      mbr.offAt = null;
      mbr.link = { ch: body.ch, kind: 'invite', expires: expiresIso(LINK_DAYS * 86400e3) };
      await s.put('ti:' + body.ch, { key: body.key, kind: 'invite', expires: mbr.link.expires });
      linked = true;
      await history('Switched back on and invited', body.by, mbr);
    }
    await s.put('tm:' + body.key, mbr);
    return out({ member: public_(mbr), linked });
  }

  return err('Not found.', 404);
}

// The oldest moment kept for removed team members and the change history.
function cutoffIso(now) {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - RETENTION_MONTHS);
  return d.toISOString();
}

// The daily clear-out (from LogStore.purge): ended sign-ins and links, old wrong-passcode counts, team members
// switched off more than 12 months ago, and change history older than 12 months.
export async function purgeTeam(s, now = new Date()) {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const cutoff = cutoffIso(now);
  const out = { teamMembers: 0, teamHistory: 0, teamExpired: 0 };
  for (const prefix of ['ts:', 'ti:']) {
    for (const [k, v] of await s.list({ prefix })) {
      if (!v || !v.expires || v.expires <= nowIso) {
        await s.delete(k);
        out.teamExpired += 1;
      }
    }
  }
  for (const prefix of ['tn:', 'tf:', 'tip:']) {
    for (const [k, v] of await s.list({ prefix })) {
      if (!v || (nowMs - v.first > FAIL_MINUTES * 60e3 && !(v.lockedUntil > nowMs))) {
        await s.delete(k);
        out.teamExpired += 1;
      }
    }
  }
  for (const [k, v] of await s.list({ prefix: 'tm:' })) {
    if (v.status === 'off' && v.offAt && v.offAt < cutoff) {
      await s.delete(k);
      out.teamMembers += 1;
    }
  }
  for (const [k, v] of await s.list({ prefix: 'th:' })) {
    if (!v || !v.t || v.t < cutoff) {
      await s.delete(k);
      out.teamHistory += 1;
    }
  }
  return out;
}
