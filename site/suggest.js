// The service form for someone from a service we don't list yet (suggest.html, from "Suggest a service" on the
// main page when they say they are from the service). It is the same form organisations use to check a listing
// (listing-form.js, one part at a time), starting empty. What they send goes to the team as a suggested service,
// with the whole listing, so it can be added in Admin without retyping. Nothing goes on the Support Finder until
// the team has checked it.
//
// The answers are kept in this browser as a draft until they are sent (never sent anywhere before that).
//
// "Fill this in for me": they can give a web page, some text or a leaflet about the service instead of starting
// from a blank form. The Worker's /suggest/fill (worker/src/extract.js) has Claude fill in what it can, starting
// from what they've typed; the answers go back into the form, marked, for them to check and send as usual.
// English only for now, like the other forms for organisations.
(() => {
  'use strict';
  const cfg = window.FINDER_CONFIG || {};
  const API = String(cfg.apiBase || '').replace(/\/$/, '');
  const $ = (s) => document.querySelector(s);
  const q = new URLSearchParams(location.search);
  const DRAFT_KEY = 'hwl-suggest-draft';

  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'value') n.value = v;
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
    return n;
  }
  const date = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const draftGet = () => { try { const d = JSON.parse(localStorage.getItem(DRAFT_KEY)); return d && d.values ? d : null; } catch { return null; } };
  const draftSet = (d) => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch { /* private browsing: no draft */ } };
  const draftDrop = () => { try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ } };

  let data = null;
  let lf = null;
  let form = null;
  let timer = null;

  // A brand new service: only what the form needs to start (one empty activity is added by the form).
  const blank = (org) => ({ organisation: org || '', name: '', whoFor: '', projects: [] });

  // "Fill this in for me" (see the top of this file).
  function fillBox() {
    const status = el('div', { class: 'fb-read-status', role: 'status' });
    const urlBox = el('input', { id: 'sg-fill-url', type: 'url', maxlength: '2000', placeholder: 'https://', autocomplete: 'url' });
    const textBox = el('textarea', { id: 'sg-fill-text', rows: '4', maxlength: '15000' });
    const fileBox = el('input', { id: 'sg-fill-file', type: 'file', accept: '.pdf,.docx,.doc,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*' });
    const go = el('button', { type: 'button', class: 'btn primary', text: 'Fill in the form' });
    const say = (msg, bad) => { status.replaceChildren(el('p', { class: 'mt0', text: msg })); status.classList.toggle('fb-read-bad', Boolean(bad)); };
    go.addEventListener('click', async () => {
      const url = urlBox.value.trim();
      let text = textBox.value.trim();
      const chosen = fileBox.files[0];
      if (!url && !text && !chosen) return say('Give a web address, some text or a document first.', true);
      go.disabled = true;
      say('Reading it… this can take up to a minute.');
      try {
        let file = null;
        if (chosen) {
          const f = await window.EXTRACT_FILES.prepare(chosen);
          if (f.kind === 'text') text = (text ? text + '\n\n' : '') + f.text;
          else file = f;
        }
        if (text.length > 15000) return say("That's too much text. Please use the part about this service.", true);
        const before = lf.read();
        const meta = {
          service: before,
          venues: (data.venues || []).map((v) => ({ id: v.id, name: v.name, address: v.address, postcode: v.postcode })),
          text,
          url: url || undefined,
          file: file ? { kind: file.kind, mediaType: file.mediaType } : undefined,
        };
        let res;
        try {
          res = await fetch(API + '/suggest/fill', { method: 'POST', headers: { 'content-type': 'text/plain' }, referrerPolicy: 'no-referrer', body: JSON.stringify(meta) + (file ? '\n' + file.data : '') });
        } catch {
          return say('Could not connect. Please check your internet connection and try again.', true);
        }
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = res.status === 404 ? "This isn't switched on at the moment. Please fill in the form yourself."
            : d.code === 'page' || d.code === 'page-empty' ? "That web page couldn't be read. Some sites, such as Facebook, block this. Try pasting its text instead."
              : d.error || 'Sorry, that couldn’t be read. Please try again, or fill in the form yourself.';
          return say(msg, true);
        }
        const n = Object.keys(d.changes || {}).length;
        if (!n) return say("We couldn't find anything to fill in. Please fill in the form yourself.", true);
        // The form is drawn again with the answers filled in. "Your name" and "Anything else" aren't part of the
        // listing, so they are carried over by hand.
        const keep = ['#sg-yourname', '#sg-note'].map((sel) => form.querySelector(sel).value);
        start({ ...before, ...d.changes }, null, d);
        ['#sg-yourname', '#sg-note'].forEach((sel, i) => { form.querySelector(sel).value = keep[i]; });
        changed();
      } catch (err) {
        say(err.message || 'Sorry, that couldn’t be read. Please try again, or fill in the form yourself.', true);
      } finally {
        go.disabled = false;
      }
    });
    return el('details', { class: 'fb-read pc-fill' },
      el('summary', {}, el('span', { class: 'fb-read-title', text: 'Fill this in for me (optional)' }),
        el('span', { class: 'fb-read-sub', text: "Have a web link, leaflet or document about your service? Add it here and we'll fill in the form for you to check, instead of starting from scratch." })),
      el('div', { class: 'lf-field' }, el('label', { for: urlBox.id, text: 'Web address of a page about your service' }), urlBox),
      el('div', { class: 'lf-field' }, el('label', { for: textBox.id, text: 'Or paste some text about it' }), textBox),
      el('div', { class: 'lf-field' }, el('label', { for: fileBox.id, text: 'Or choose a leaflet or document (PDF, Word or a photo, up to 5 MB)' }), fileBox),
      el('p', { class: 'hint', text: "Please don't include anything about the people who use your service. What you give us is read by AI (Claude) to fill in the form, and isn't kept. Anything you've already typed is kept unless the source says something different." }),
      el('div', { class: 'pc-buttons' }, go), status);
  }

  // After "Fill this in for me": what was filled in (marked on the form), and anything that couldn't be used.
  function filledNote(d) {
    const n = Object.keys(d.changes).length;
    return el('div', { class: 'pc-filled', role: 'status', tabindex: '-1' },
      el('p', { class: 'mt0' }, el('strong', { text: `We've filled in ${n} ${n === 1 ? 'answer' : 'answers'} for you` }), ', marked "Filled in for you". Please check every part of the form before you send it, and add anything that’s missing.'),
      d.isService !== 'yes' ? el('p', { text: 'It may not be about a service, so please check the answers carefully.' }) : null,
      d.truncated ? el('p', { text: 'There was a lot to read, so some answers may be missing.' }) : null,
      d.notUsed && d.notUsed.length ? el('div', {}, el('p', { text: "These couldn't be filled in. Please add them yourself if they're right:" }),
        el('ul', {}, d.notUsed.map((x) => el('li', { text: (x.what ? x.what + ': ' : '') + x.why })))) : null);
  }

  function build(values, restored, filled) {
    lf = LISTING_FORM.build({ values, original: {}, mode: 'partner', choices: data.choices, organisations: data.organisations.map((o) => o.name), venues: data.venues, prefix: 'sg', headingLevel: 2, stepped: true, showLabels: false, onChange: changed });
    form = el('form', { class: 'pc-form lf', novalidate: true });
    const msg = el('p', { class: 'pc-msg', role: 'alert', hidden: true });
    const left = el('div', { class: 'pc-left', role: 'status', hidden: true });
    const sendBtn = el('button', { type: 'submit', class: 'btn primary', text: 'Send to the Healthy Working Life team' });
    const sendBox = el('section', { class: 'lf-section pc-send' },
      el('h2', { text: 'Send to the Healthy Working Life team' }),
      el('div', { class: 'lf-field' }, el('label', { for: 'sg-yourname', text: 'Your name' }), el('p', { class: 'hint', text: 'So we know who to ask if we have a question. We use the service\'s own email address or phone number from part 2 to get in touch.' }), el('input', { id: 'sg-yourname', type: 'text', autocomplete: 'name', maxlength: '100' })),
      el('div', { class: 'lf-field' }, el('label', { for: 'sg-note', text: 'Anything else you would like to tell us' }), el('textarea', { id: 'sg-note', rows: '3', maxlength: '2000' })),
      el('div', { class: 'pc-buttons' }, sendBtn), msg, left);
    const last = lf.parts[lf.parts.length - 1];
    last.insertBefore(sendBox, last.querySelector('.lf-partnav'));
    const draftNote = el('p', { class: 'pc-draft', role: 'status' },
      el('strong', { text: 'Your answers are saved on this device as you go' }), ', so you can close the page and carry on later. ',
      el('button', { type: 'button', class: 'linklike', text: 'Clear my answers', onclick: () => {
        if (!confirm("Clear everything you've typed? It can't be got back.")) return;
        draftDrop(); start(blank(q.get('org'))); window.scrollTo(0, 0);
      } }), ' (on a shared computer).',
      restored ? el('span', { text: " We've filled in the answers you saved on " + date(restored) + '.' }) : null);
    form.append(draftNote, filled ? filledNote(filled) : null, fillBox(), lf.node);
    // The answers that were filled in are marked (the same marking as "Changed" on the review page).
    if (filled) {
      lf.mark(filled.changes);
      for (const tag of lf.node.querySelectorAll('.changed-tag:not([hidden])')) tag.textContent = 'Filled in for you';
    }
    form._ui = { msg, left, sendBtn };
    form.addEventListener('submit', (e) => { e.preventDefault(); send(false); });
    return form;
  }

  function changed() {
    clearTimeout(timer);
    timer = setTimeout(() => draftSet({ t: new Date().toISOString(), values: lf.read() }), 400);
  }

  async function send(anyway) {
    const ui = form._ui;
    const say = (t) => { ui.msg.textContent = t; ui.msg.hidden = false; };
    ui.msg.hidden = true;
    ui.left.hidden = true;
    const p = lf.check();
    if (p) { say(p.message); if (p.el && p.el.focus) p.el.focus(); return; }
    const left = anyway ? [] : lf.unanswered();
    if (left.length) {
      ui.left.replaceChildren(
        el('p', { class: 'mt0' }, el('strong', { text: `You've left ${left.length} ${left.length === 1 ? 'question' : 'questions'} unanswered.` }), " The more coaches know, the better they can match people to your service, but it's fine to leave something out if it doesn't apply or you're not sure."),
        el('ul', {}, left.map((x) => el('li', {}, el('button', { type: 'button', class: 'linklike', text: x.label, onclick: x.go })))),
        el('p', {}, el('button', { type: 'button', class: 'btn primary', text: 'Send anyway', onclick: () => send(true) })));
      ui.left.hidden = false;
      ui.left.scrollIntoView({ block: 'nearest' });
      return;
    }
    // Check your answers, then send from there.
    const who = form.querySelector('#sg-yourname').value.trim();
    const note = form.querySelector('#sg-note').value.trim();
    lf.review({
      title: 'Check your answers before sending',
      intro: 'This is everything you have told us. Use "Change" to go back to a question. Nothing is sent until you press the button at the end.',
      extra: [who || note ? el('dl', { class: 'lf-review-list' }, el('div', { class: 'lf-review-part' }, el('h3', { text: 'From you' })),
        who ? el('div', { class: 'lf-review-row' }, el('dt', { text: 'Your name' }), el('dd', { text: who })) : null,
        note ? el('div', { class: 'lf-review-row' }, el('dt', { text: 'Anything else you told us' }), el('dd', { text: note })) : null) : null].filter(Boolean),
      sendText: 'Send to the Healthy Working Life team',
      onSend: post,
    });
  }

  async function post() {
    const listing = lf.read();
    const website = /^https?:\/\/[^\s/?#]+\.[^\s/?#]+\S*$/i.test(listing.webpage || '') ? listing.webpage : '';
    const ms = { role: 'provider', name: listing.name, organisation: listing.organisation, website, listing };
    const who = form.querySelector('#sg-yourname').value.trim();
    if (who) ms.contactName = who;
    const res = await fetch(API + '/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, referrerPolicy: 'no-referrer',
      body: JSON.stringify({ kind: 'gap', reasons: ['missing-service'], text: form.querySelector('#sg-note').value.trim(), missedService: ms, mode: 'staff', lang: 'en' }) })
      .catch(() => { throw new Error('Could not connect. Please check your internet connection and try again.'); });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(res.status === 404 ? 'Sending isn\'t switched on at the moment. Please try again later, or email the Healthy Working Life team.' : d.error || 'Something went wrong. Please try again.');
    clearTimeout(timer);
    draftDrop();
    thanks(listing);
  }

  function thanks(listing) {
    const panel = el('div', { class: 'pc-thanks', tabindex: '-1' },
      el('h2', { text: 'Thank you' }),
      el('p', { text: `We've sent ${listing.name} to the Healthy Working Life team. They'll check it before it appears on the Support Finder, and may get in touch if they have a question.` }),
      el('p', { text: "If you run another service, you can tell us about that too. Your organisation's name and description will be filled in for you." }),
      el('p', {}, el('button', { type: 'button', class: 'btn primary', text: 'Tell us about another service', onclick: () => { start({ ...blank(listing.organisation), organisationOverview: listing.organisationOverview || '' }); window.scrollTo(0, 0); } })),
      el('p', {}, el('a', { href: './', text: 'Back to the Support Finder' })));
    $('#pc-app').replaceChildren(panel);
    panel.focus();
    window.scrollTo(0, 0);
  }

  function start(values, restored, filled) {
    const intro = el('div', { id: 'pc-intro' },
      el('p', { text: 'Work and health coaches in Kirklees use the Healthy Working Life Support Finder to find the right support for the people they work with. Tell us about your service and the team will check it before it goes on.' }),
      el('ul', {},
        el('li', { text: 'The form has three parts: the service and who can join, contact and how people get in, then activities and timetable. You can move between them at any time.' }),
        el('li', { text: "Answer as much as you can: the more coaches know, the better they can match people to your service. It's fine to leave something out if it doesn't apply or you're not sure." }),
        el('li', { text: 'If your organisation runs more than one service (with different people it is for, a different way in or a different contact), send one form for each. Different activities, places and groups of the same service go in part 3.' })));
    $('#pc-app').replaceChildren(intro, build(values, restored, filled));
    const note = filled && document.querySelector('.pc-filled');
    if (note) { note.scrollIntoView({ block: 'start' }); note.focus({ preventScroll: true }); }
  }

  (async () => {
    try {
      if (!API && !location.hostname.endsWith('workers.dev')) throw new Error('This page has not been connected yet. Please contact the Healthy Working Life team.');
      const res = await fetch('services.json');
      if (!res.ok) throw new Error('The form could not be loaded. Please try again later.');
      data = await res.json();
      const d = draftGet();
      start(d ? d.values : blank(q.get('org')), d ? d.t : null);
      $('#pc-loading').hidden = true;
      $('#pc-app').hidden = false;
    } catch (err) {
      $('#pc-loading').hidden = true;
      const p = $('#pc-problem');
      p.replaceChildren(el('h2', { text: "Sorry, this form isn't working" }), el('p', { text: err.message }));
      p.hidden = false;
    }
  })();
})();
