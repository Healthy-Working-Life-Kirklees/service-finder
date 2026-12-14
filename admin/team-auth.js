// One sign-in for the whole Admin section (Help, All services, Issues and actions log, Feedback and usage, ...).
//
// Each member of the development team has their own account: a sign-in name and a passcode they chose from an invite
// link (Team members page, worker/src/teamauth.js). You sign in on the Admin home page (admin/index.html); the
// Worker gives this browser tab a sign-in token, which is kept for this tab only (sessionStorage), so moving between
// the Admin pages in the same tab keeps you signed in, and closing the tab signs you out. The token lasts at most
// 12 hours. Signing out on any page signs you out of all of them, and ends the token on the Worker.
//
// During the switchover the old shared team passcode still works: you type your own name or initials with it, as
// before, and the passcode itself is kept in this tab instead of a token.
//
// Every Admin page sends what's kept here (token or shared passcode) in the X-Team-Passcode header. If the Worker
// says it's no longer right (the sign-in ended, or a team manager reset or switched you off), this file signs you
// out and takes you to the Admin home to sign in again.
//
// This file is loaded in the <head> of every Admin page, before anything is drawn. On every page except the
// Admin home and the invite page (join.html), if nobody is signed in in this tab, it sends you to the Admin home to
// sign in, and brings you back afterwards. It also shows "Signed in as ..." and "Sign out" in the Admin bar.
//
// The pages are plain files on GitHub Pages, so this is a front door, not a lock: the team's data (the log,
// decisions, edits, feedback and usage) is only ever sent by the Worker to someone signed in.
(() => {
  'use strict';

  const PASS_KEY = 'hwlTeamPass';
  const BY_KEY = 'hwlLogBy';
  const WHO_KEY = 'hwlTeamWho';
  const ENDED_KEY = 'hwlTeamEnded';
  const OLD_KEYS = ['hwlLogPass', 'hwlFeedbackPass']; // from when there were two passcodes

  // The Worker's address (site/config.js). Some pages load it after this file, so it's read when needed.
  const api = () => String((window.FINDER_CONFIG || {}).apiBase || '').replace(/\/$/, '');

  const ss = {
    get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } },
    set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* ignore */ } },
    del: (k) => { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
  };
  for (const k of OLD_KEYS) ss.del(k);

  // The Admin home page marks itself with <html data-admin="home">, the invite page with "join". Every other Admin
  // page needs a sign-in.
  const kind = document.documentElement.getAttribute('data-admin');
  const isHome = kind === 'home';
  const open = isHome || kind === 'join';

  const who = () => {
    try {
      return JSON.parse(ss.get(WHO_KEY) || 'null');
    } catch {
      return null;
    }
  };
  const isToken = (v) => /^hwlt_/.test(v || '');

  function toHome() {
    const page = location.pathname.split('/').pop() || '';
    const next = page + location.search + location.hash;
    document.documentElement.style.visibility = 'hidden';
    location.replace('./' + (page ? '?next=' + encodeURIComponent(next) : ''));
  }

  function clear() {
    ss.del(PASS_KEY);
    ss.del(WHO_KEY);
  }

  if (!open && !ss.get(PASS_KEY)) {
    toHome();
    return;
  }

  // A 401 for the sign-in this tab holds means it has ended: sign out and go back to the Admin home.
  if (!open && window.fetch) {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const res = await realFetch(input, init);
      if (res.status === 401) {
        const h = (init && init.headers) || {};
        const sent = typeof h.get === 'function' ? h.get('x-team-passcode') : h['x-team-passcode'] || h['X-Team-Passcode'];
        const mine = ss.get(PASS_KEY);
        if (sent && mine && sent === mine) {
          clear();
          ss.set(ENDED_KEY, '1');
          toHome();
        }
      }
      return res;
    };
  }

  // Signed in with their own account: the name saved with what they do is their sign-in name, so lock the
  // "Your name or initials" boxes on the pages that have one.
  function lockNameBoxes() {
    const w = who();
    if (!w || w.kind !== 'member') return;
    for (const box of document.querySelectorAll('input#by')) {
      box.value = w.short;
      box.readOnly = true;
      box.title = 'Saved with your sign-in name';
    }
  }

  let box = null;

  function refresh() {
    // Signed out (here or on another page in this tab): back to the Admin home to sign in again.
    if (!open && !ss.get(PASS_KEY)) return toHome();
    lockNameBoxes();
    const bar = document.querySelector('.teambar .wrap');
    if (!bar) return;
    if (!box) {
      box = document.createElement('span');
      box.className = 'team-auth';
      bar.append(box);
    }
    const pass = ss.get(PASS_KEY);
    const by = ss.get(BY_KEY);
    box.replaceChildren();
    if (pass) {
      box.append('Signed in' + (by ? ' as ' + by : ''));
      const out = document.createElement('button');
      out.type = 'button';
      out.className = 'linklike';
      out.textContent = 'Sign out';
      out.addEventListener('click', () => {
        signOut();
        location.reload();
      });
      box.append(' ', out);
    } else {
      box.append('Not signed in');
    }
  }

  function signOut() {
    const pass = ss.get(PASS_KEY);
    const API = api();
    if (isToken(pass) && API) {
      // End the token on the Worker too. Nothing waits for this.
      try {
        fetch(API + '/team/signout', { method: 'POST', headers: { 'x-team-passcode': pass }, keepalive: true }).catch(() => {});
      } catch { /* ignore */ }
    }
    clear();
    try { sessionStorage.removeItem('hwlTeamTest'); } catch { /* ignore */ }
    refresh();
  }

  // After signing in (home.js) or setting a passcode (join.js). res is the Worker's answer from /team/signin or
  // /team/join; pass is what to send from now on (a token, or the old shared passcode).
  function signedIn(res, pass) {
    const w = { ...(res.who || {}), canManage: Boolean(res.canManage) };
    ss.set(WHO_KEY, JSON.stringify(w));
    if (w.short) ss.set(BY_KEY, w.short);
    ss.set(PASS_KEY, pass);
    ss.del(ENDED_KEY);
    refresh();
  }

  window.TEAM_AUTH = {
    PASS_KEY,
    BY_KEY,
    get API() { return api(); },
    pass: () => ss.get(PASS_KEY),
    by: () => ss.get(BY_KEY),
    who,
    isMember: () => (who() || {}).kind === 'member',
    canManage: () => Boolean((who() || {}).canManage),
    ended: () => ss.get(ENDED_KEY) === '1',
    setPass: (v) => { ss.set(PASS_KEY, v); refresh(); },
    setBy: (v) => { ss.set(BY_KEY, String(v || '').trim()); refresh(); },
    signedIn,
    signOut,
    refresh,
    // Shown under every sign-in box, so it's clear it is the same sign-in everywhere.
    note: 'One sign-in for all the Admin pages. You stay signed in on these pages until you close this browser tab (12 hours at most). No account yet? Ask Phil or Lewis.',
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
  else refresh();
})();
