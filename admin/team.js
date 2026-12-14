// The Team members page (team managers only): who has Admin access, add people, invite and reset links, levels,
// switching people off and on, and the change history. The Worker side is worker/src/teamauth.js (/team/members).
(() => {
  'use strict';

  const AUTH = window.TEAM_AUTH;
  if (!AUTH) return;
  const API = AUTH.API;
  const $ = (s) => document.querySelector(s);

  const LEVEL = { manager: 'Team manager', member: 'Team member' };
  let data = { members: [], history: [], me: null };

  function el(tag, attrs = {}, kids = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const k of [].concat(kids)) if (k != null) n.append(k);
    return n;
  }

  const day = (iso) => {
    if (!iso) return '';
    const d = new Date(iso.length === 10 ? iso + 'T12:00:00Z' : iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const when = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  function say(text, kind = 'info') {
    const m = $('#status-msg');
    m.className = 'msg ' + kind;
    m.textContent = text || '';
    m.hidden = !text;
  }

  async function api(method, path, body) {
    if (!API) throw new Error('This page has not been connected to the Worker yet.');
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: { 'content-type': 'application/json', 'x-team-passcode': AUTH.pass() },
        body: body ? JSON.stringify({ ...body, by: AUTH.by() }) : undefined,
      });
    } catch {
      throw new Error('Could not reach the Support Finder service. Please check your connection.');
    }
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(d.error || 'Something went wrong.'), { status: res.status });
    return d;
  }

  function showLink(member, code) {
    const url = new URL('join.html#' + code, location.href).href;
    const reset = member.link && member.link.kind === 'reset';
    $('#link-title').textContent = reset ? 'Reset link for ' + member.name : 'Invite link for ' + member.name;
    $('#link-what').textContent = reset
      ? `Send this to ${member.name} directly. Their old passcode has stopped working; they choose a new one from this link.`
      : `Send this to ${member.name} directly. They choose their own passcode from it, then sign in as ${member.short}.`;
    $('#link-url').value = url;
    $('#link-box').hidden = false;
    $('#link-box').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function status(m) {
    if (m.status === 'off') return 'Switched off';
    if (m.link && m.link.kind === 'reset') return 'Reset link sent (until ' + day(m.link.expires) + ')';
    if (m.status === 'invited') return m.link ? 'Invited (link until ' + day(m.link.expires) + ')' : 'Invited (no link yet)';
    return 'Active';
  }

  async function act(fn, done) {
    say('');
    try {
      const res = await fn();
      if (res && res.code && res.member) showLink(res.member, res.code);
      if (done) say(done, 'ok');
      await load();
    } catch (e) {
      say(e.message, 'err');
    }
  }

  function row(m) {
    const me = data.me && data.me.toLowerCase() === m.short.toLowerCase();
    const path = '/team/members/' + encodeURIComponent(m.short);
    const btn = (text, onclick) => el('button', { type: 'button', class: 'btn secondary small', text, onclick });
    const actions = [];
    if (m.status !== 'off') {
      if (!me) {
        actions.push(btn(m.hasPasscode ? 'Send a reset link' : 'Make a new invite link', () => {
          if (m.hasPasscode && !confirm(`Reset ${m.name}'s passcode? Their current passcode stops working straight away, and they set a new one from the link.`)) return;
          act(() => api('POST', path + '/link', {}));
        }));
      }
      if (m.link) actions.push(btn('Cancel the link', () => act(() => api('DELETE', path + '/link?by=' + encodeURIComponent(AUTH.by())), 'Link cancelled.')));
      if (!me) {
        actions.push(btn(m.level === 'manager' ? 'Make a team member' : 'Make a team manager', () => act(() => api('PATCH', path, { level: m.level === 'manager' ? 'member' : 'manager' }), 'Level changed.')));
        actions.push(btn('Switch off', () => {
          if (!confirm(`Switch ${m.name} off? Any sign-in they have open ends straight away. Their name stays on what they've done.`)) return;
          act(() => api('PATCH', path, { on: false }), m.name + ' is switched off.');
        }));
      }
    } else {
      actions.push(btn('Switch back on', () => act(() => api('PATCH', path, { on: true }))));
    }
    return el('tr', { class: m.status === 'off' ? 'team-off' : '' }, [
      el('td', { text: m.name + (me ? ' (you)' : '') }),
      el('td', { text: m.short }),
      el('td', { text: LEVEL[m.level] || m.level }),
      el('td', { text: status(m) }),
      el('td', { text: day(m.added) + (m.addedBy ? ', by ' + m.addedBy : '') }),
      el('td', { text: m.lastSignIn ? day(m.lastSignIn) : 'Not yet' }),
      el('td', {}, actions),
    ]);
  }

  function draw() {
    $('#members').replaceChildren(...(data.members.length ? data.members.map(row) : [el('tr', {}, el('td', { colspan: '7', text: 'Nobody yet. Add the first team manager below (yourself, if you are signed in with the old team passcode).' }))]));
    $('#history').replaceChildren(...(data.history.length
      ? data.history.map((h) => el('tr', {}, [el('td', { text: when(h.t) }), el('td', { text: h.action + (h.detail ? ' (' + h.detail + ')' : '') }), el('td', { text: h.name ? `${h.name} (${h.who})` : h.who }), el('td', { text: h.by })]))
      : [el('tr', {}, el('td', { colspan: '4', text: 'No changes yet.' }))]));
  }

  async function load() {
    try {
      data = await api('GET', '/team/members');
    } catch (e) {
      $('#app').hidden = true;
      say(e.status === 403 ? 'Only team managers can open this page. Ask Phil or Lewis if you need someone added or reset.' : e.status === 404 ? 'Admin accounts have not been switched on yet.' : e.message, 'err');
      return;
    }
    $('#app').hidden = false;
    draw();
  }

  $('#add').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#add-name').value.trim();
    const short = $('#add-short').value.trim();
    act(async () => {
      const res = await api('POST', '/team/members', { name, short, level: $('#add-level').value });
      $('#add').reset();
      return res;
    });
  });

  $('#link-copy').addEventListener('click', async () => {
    const box = $('#link-url');
    try {
      await navigator.clipboard.writeText(box.value);
      say('Link copied.', 'ok');
    } catch {
      box.select();
      say('Select the link and copy it.', 'info');
    }
  });

  $('#history-csv').addEventListener('click', () => {
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const lines = [['When', 'What', 'Detail', 'Name', 'Sign-in name', 'By'].map(cell).join(',')]
      .concat(data.history.map((h) => [h.t, h.action, h.detail, h.name, h.who, h.by].map(cell).join(',')));
    const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' });
    const a = el('a', { href: URL.createObjectURL(blob), download: 'team-access-history.csv' });
    document.body.append(a);
    a.click();
    a.remove();
  });

  load();
})();
