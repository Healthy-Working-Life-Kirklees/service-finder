// The invite and reset page: admin/join.html#<code>, from a link a team manager made on the Team members page.
// The code after the # isn't sent to the web server. The Worker (worker/src/teamauth.js, /team/join) checks it,
// saves only a hash of the chosen passcode, and signs the person straight in.
(() => {
  'use strict';

  const AUTH = window.TEAM_AUTH;
  const API = AUTH ? AUTH.API : '';
  const $ = (s) => document.querySelector(s);
  const code = location.hash.slice(1);
  // Take the code out of the address bar and history, so it isn't left behind.
  try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }

  function msg(text, kind = 'info') {
    const m = $('#join-msg');
    m.className = 'msg ' + kind;
    m.textContent = text;
    m.hidden = !text;
  }
  function err(text) {
    const m = $('#join-err');
    m.textContent = text || '';
    m.hidden = !text;
  }

  async function post(path, body) {
    let res;
    try {
      res = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      throw new Error('Could not reach the Support Finder service. Please check your connection.');
    }
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Something went wrong.');
    return d;
  }

  async function start() {
    if (!API) return msg('This page has not been connected to the Worker yet.', 'err');
    if (!code) return msg("This link isn't complete. Copy the whole link from the message you were sent, or ask a team manager for a new one.", 'err');
    let who;
    try {
      who = await post('/team/join/check', { code });
    } catch (e) {
      return msg(e.message, 'err');
    }
    msg('');
    $('#join-who').textContent = who.kind === 'reset'
      ? `Hello ${who.name}. Choose a new passcode. You sign in as ${who.short}.`
      : `Hello ${who.name}. Choose your passcode for the Admin pages. You'll sign in as ${who.short}.`;
    $('#join-name').value = who.short;
    $('#join').hidden = false;
    $('#pass1').focus();
  }

  $('#join').addEventListener('submit', async (e) => {
    e.preventDefault();
    err('');
    const p1 = $('#pass1').value;
    if (p1 !== $('#pass2').value) return err("The two passcodes don't match.");
    if (p1.length < 12) return err('Your passcode must be at least 12 characters.');
    $('#join-go').disabled = true;
    try {
      const res = await post('/team/join', { code, passcode: p1 });
      AUTH.signedIn(res, res.token);
      $('#join').hidden = true;
      msg('Your passcode is set and you are signed in. Taking you to the Admin pages…', 'ok');
      setTimeout(() => location.replace('./'), 1200);
    } catch (e2) {
      err(e2.message);
    } finally {
      $('#join-go').disabled = false;
    }
  });

  start();
})();
