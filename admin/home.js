// The Admin home page: sign in with your sign-in name and passcode, then the list of Admin pages.
// The Worker checks them (POST /team/signin) and gives this browser tab a sign-in token (team-auth.js keeps it).
// During the switchover the old shared team passcode also works, with your name or initials.
(() => {
  'use strict';

  const cfg = window.FINDER_CONFIG || {};
  const API = String(cfg.apiBase || '').replace(/\/$/, '');
  const AUTH = window.TEAM_AUTH;
  const $ = (s) => document.querySelector(s);

  // Where to go after signing in, if you were sent here from another Admin page. Only the Admin pages are allowed.
  const NEXT_RE = /^(help|services|log|feedback|commissioner|organisation|reply|suggestion|todo|team)\.html([?#][^]*)?$/;
  const next = (() => {
    const v = new URLSearchParams(location.search).get('next') || '';
    return NEXT_RE.test(v) ? v : '';
  })();

  function show() {
    const signedIn = Boolean(AUTH.pass());
    $('#gate').hidden = signedIn;
    $('#app').hidden = !signedIn;
    $('#team-link').hidden = !AUTH.canManage();
    if (!signedIn) ($('#by').value ? $('#pass') : $('#by')).focus();
  }

  function say(msg, kind = 'err') {
    const m = $('#gate-msg');
    m.className = 'msg ' + kind;
    m.textContent = msg || '';
    m.hidden = !msg;
  }

  const offMsg = 'Admin has not been switched on yet. Ask Phil.';

  async function post(path, body) {
    if (!API) throw Object.assign(new Error('This page has not been connected to the Worker yet.'), { status: 0 });
    let res;
    try {
      res = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      throw Object.assign(new Error('Could not reach the Support Finder service. Please check your connection.'), { status: 0 });
    }
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(d.error || 'Something went wrong.'), { status: res.status });
    return d;
  }

  $('#signin').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#by').value.trim();
    const pass = $('#pass').value;
    if (!name) {
      say('Please give your sign-in name.');
      $('#by').focus();
      return;
    }
    if (!pass) return;
    say('');
    $('#unlock').disabled = true;
    let res;
    try {
      res = await post('/team/signin', { name, passcode: pass });
    } catch (err) {
      say(err.status === 404 ? offMsg : err.message);
      return;
    } finally {
      $('#unlock').disabled = false;
    }
    if (res.shared) {
      // The old shared passcode: keep it, with the name typed, as before.
      AUTH.setBy(name);
      AUTH.signedIn({ who: res.who, canManage: res.canManage }, pass.trim());
    } else {
      AUTH.signedIn(res, res.token);
    }
    $('#pass').value = '';
    if (next) location.href = next;
    else show();
  });

  $('#lock').addEventListener('click', () => {
    AUTH.signOut();
    try { sessionStorage.removeItem('hwlTeamTest'); } catch { /* ignore */ }
    show();
  });

  // Admin test mode: marks this tab, then opens the finder (site/team-test.js shows the bar and sends the marker).
  $('#test-mode').addEventListener('click', () => {
    try { sessionStorage.setItem('hwlTeamTest', '1'); } catch { /* ignore */ }
    location.href = '../';
  });

  $('#by').value = AUTH.by();
  if (AUTH.ended() && !AUTH.pass()) say('Your sign-in has ended. Please sign in again.', 'info');
  else if (next && !AUTH.pass()) say('Please sign in to open that page.', 'info');
  if (next && AUTH.pass()) location.replace(next);
  else show();
})();
