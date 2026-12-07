// User feedback: "Report a problem with this listing" on each card, "Was this helpful?" under each reply with
// cards, and "Tell us what's missing" under each reply and in the footer. The Worker stores it (worker/src/feedback.js).
//
// What is sent: the scheme id (and the date the listing was last checked), or the ids of the schemes shown in a
// reply, the boxes ticked, an optional short comment, and the page's mode and language. Never any of the
// conversation. Email addresses, phone numbers, postcodes and National Insurance numbers are taken out of the
// comment here before it is sent, and again by the Worker.
//
// During the pilot there is also a fuller "Give pilot feedback" form near the top of the page (section 4). It
// sends a choice, a comment, two optional questions, the ids of the schemes in the latest reply (never what was
// typed) and, only if the tester ticks the box, their own name and work email. It only appears when /health
// says pilot is on (PILOT_FEEDBACK in the Worker). Like the Admin pages it is English only.
//
// The links only appear when the Worker's /health says feedback is on. Like the rest of the page, this stores
// nothing in the browser.
(() => {
  'use strict';

  const t = (key, vars) => window.I18N.t(key, vars);
  const MAX_TEXT = 300;
  const DONT_KNOW = "Don't know";
  const SOMETHING_ELSE = 'Something else';

  // A copy of REDACT_PATTERNS in worker/src/feedback.js. Keep the two in step: worker/test/logic.mjs checks they match.
  const REDACT_PATTERNS = [
    /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi,
    /\b[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/gi,
    /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/gi,
    /(?:(?:\+|\b00)44[ -]?(?:\(0\)[ -]?)?|\(?\b0)\d{2,4}\)?(?:[ -]?\d){5,8}\b/g,
  ];
  function redact(text) {
    let out = String(text || '');
    for (const re of REDACT_PATTERNS) out = out.replace(re, '[removed]');
    return out;
  }
  const hasPersonal = (text) => redact(text) !== String(text || '');

  // Set by init() from app.js.
  let el = null;
  let announce = () => {};
  let api = '';
  let currentMode = () => 'public';
  let services = () => new Map();
  let organisations = () => [];
  let enabled = false;
  let pilot = false;
  let lastIds = []; // the schemes shown in the most recent reply, for the pilot form
  let n = 0;
  const uid = (p) => 'fb-' + p + '-' + ++n;

  // Areas and categories come from the data, so the choices always match what the Worker accepts.
  const fromData = (field) => [...new Set([...services().values()].flatMap((s) => s[field] || []))].sort();

  async function post(payload) {
    try {
      const r = await fetch(api + '/feedback', { method: 'POST', headers: { 'content-type': 'application/json', ...(window.HWL_TEAM_TEST ? { 'x-team-test': window.HWL_TEAM_TEST } : {}) }, body: JSON.stringify(payload) });
      return { ok: r.ok, status: r.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  // ---------- form pieces ----------
  // A group of tick boxes (or, with type 'radio', a choice of one). items: [{ value, label, lang }]. Each one
  // sits inside its own label.
  function ticks(legend, items, name, type = 'checkbox') {
    return el('fieldset', { class: 'fb-ticks' },
      el('legend', {}, ...legend),
      el('div', { class: name === 'category' || name === 'svccat' ? 'fb-grid' : 'fb-list' },
        items.map((x) => el('div', { class: 'fb-tick' },
          el('label', {}, el('input', { type, name, value: x.value }), el('span', x.lang ? { lang: x.lang, dir: 'auto', text: x.label } : { text: x.label })),
          x.extra || null))));
  }

  function select(id, label, choices) {
    return el('div', { class: 'fb-field' },
      el('label', { for: id, text: label }),
      el('select', { id },
        el('option', { value: '', text: t('fbChoose') }),
        choices.map((a) => el('option', { value: a, lang: 'en', text: a })),
        el('option', { value: DONT_KNOW, text: t('fbDontKnow') })));
  }

  function input(id, label, max, type = 'text') {
    return el('div', { class: 'fb-field' },
      el('label', { for: id, text: label }),
      el('input', { id, type, maxlength: String(max), dir: type === 'url' ? 'ltr' : 'auto', autocomplete: 'off', spellcheck: type === 'url' ? 'false' : null }));
  }

  function textarea(id, label, max, rows = 3) {
    return el('div', { class: 'fb-field' },
      el('label', { for: id, text: label }),
      el('textarea', { id, rows: String(rows), maxlength: String(max), dir: 'auto' }));
  }

  // A drop-down of fixed choices: [[value, labelKey], ...].
  function choice(id, label, options) {
    return el('div', { class: 'fb-field' },
      el('label', { for: id, text: label }),
      el('select', { id }, el('option', { value: '', text: t('fbChooseOne') }), options.map(([v, key]) => el('option', { value: v, text: t(key) }))));
  }

  function checkbox(id, label) {
    return el('div', { class: 'fb-tick' }, el('label', { for: id }, el('input', { id, type: 'checkbox' }), el('span', { text: label })));
  }

  // The comment box, the privacy note under its label, and the warning shown when it looks like it has
  // personal details in it.
  function comment() {
    const id = uid('text');
    return el('div', { class: 'fb-field' },
      el('label', { for: id, text: t('fbTextLabel') }),
      el('p', { id: id + '-note', class: 'fb-note', text: t('fbTextNote') }),
      el('textarea', { id, name: 'text', rows: '3', maxlength: String(MAX_TEXT), dir: 'auto', 'aria-describedby': id + '-note ' + id + '-warn' }),
      el('p', { id: id + '-warn', class: 'fb-warn', 'aria-live': 'polite', hidden: true }));
  }

  // The pilot form is English only, so its buttons are too.
  const PILOT_EN = { fbSend: 'Send feedback', fbSending: 'Sending…', fbCancel: 'Cancel' };
  function shell(className, onSubmit, onCancel, ...fields) {
    const L = (key) => (className.includes('fb-pilot-form') ? PILOT_EN[key] : t(key));
    const errorEl = el('p', { class: 'fb-error', role: 'alert', hidden: true });
    const sendBtn = el('button', { type: 'submit', class: 'btn primary small', text: L('fbSend') });
    const form = el('form', { class: 'fb-form ' + className, novalidate: true },
      ...fields,
      errorEl,
      el('div', { class: 'fb-actions' }, sendBtn, el('button', { type: 'button', class: 'btn secondary small', text: L('fbCancel'), onclick: onCancel })));
    const warnEl = form.querySelector('.fb-warn');
    // Warn as people type if the comment looks like it has personal details. (A suggested service's own phone,
    // email and address are about the service, so they are kept and not warned about.)
    form.addEventListener('input', () => {
      const found = [...form.querySelectorAll('textarea[name=text]')].some((x) => hasPersonal(x.value));
      if (warnEl && found !== !warnEl.hidden) {
        warnEl.hidden = !found;
        warnEl.textContent = found ? t('fbRedactWarn') : '';
      }
    });
    form.fail = (msg, focusEl) => {
      errorEl.textContent = msg;
      errorEl.hidden = false;
      // Jump back to the question that needs answering.
      if (focusEl) {
        focusEl.focus({ preventScroll: true });
        focusEl.scrollIntoView({ block: 'center' });
      }
    };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (sendBtn.disabled) return;
      errorEl.hidden = true;
      sendBtn.disabled = true;
      sendBtn.textContent = L('fbSending');
      try {
        await onSubmit(form);
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = L('fbSend');
      }
    });
    return form;
  }

  const ticked = (form, name) => [...form.querySelectorAll('input[name="' + name + '"]:checked')].map((x) => x.value);
  const textOf = (form) => redact((form.querySelector('textarea[name=text]').value || '').trim()).slice(0, MAX_TEXT);

  async function send(form, payload) {
    const r = await post(payload);
    if (!r.ok) form.fail(r.status === 429 ? t('fbRateLimited') : t('fbError'));
    return r.ok;
  }

  // Swap something for a short thank-you, move focus to it and announce it.
  function thank(target, key) {
    const p = el('p', { class: 'fb-thanks', tabindex: '-1', text: t(key) });
    target.replaceWith(p);
    p.focus();
    announce(t(key));
    return p;
  }

  // ---------- 1. "Report a problem with this listing" on a card ----------
  const CARD_REASONS = [['closed', 'fbReasonClosed'], ['contact-wrong', 'fbReasonContact'], ['eligibility-wrong', 'fbReasonEligibility'], ['no-reply', 'fbReasonNoReply'], ['not-in-area', 'fbReasonArea'], ['missing-details', 'fbReasonMissing'], ['other', 'fbReasonOther']];

  function cardControl(s) {
    if (!enabled) return null;
    const mode = currentMode();
    const lang = window.I18N.lang;
    const box = el('div', { class: 'fb-card' });
    const formId = uid('card');
    let form = null;
    const btn = el('button', { type: 'button', class: 'linkish', 'aria-expanded': 'false', text: t('fbCardLink'), onclick: () => (form ? close() : open()) });
    function close() {
      form.remove();
      form = null;
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('aria-controls');
      btn.focus();
    }
    function open() {
      form = shell('fb-card-form', submit, close,
        ticks([t('fbCardLegend'), el('span', { class: 'fb-name', lang: 'en', dir: 'auto', text: s.name })], CARD_REASONS.map(([value, key]) => ({ value, label: t(key) })), 'reason'),
        comment());
      form.id = formId;
      box.append(form);
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', formId);
    }
    async function submit(f) {
      const reasons = ticked(f, 'reason');
      if (!reasons.length) return f.fail(t('fbNeedReason'), f.querySelector('input[name=reason]'));
      if (await send(f, { kind: 'card', schemeIds: [s.id], recordLastUpdated: s.lastUpdated, reasons, text: textOf(f), mode, lang })) thank(box, 'fbThanksCard');
    }
    box.append(btn);
    return box;
  }

  // ---------- 3. "Tell us what's missing" / "Suggest a service" ----------
  // One gap form, used under replies, from the "Suggest a service" button in the header, and after
  // "It missed a service I know about". For a service, people first say whether they are from it or suggesting it
  // (needed), and nothing else shows until they do. Then:
  //  - suggesting it: the name and organisation (needed), website, phone and area, with the other listing
  //    questions folded under "Know more about it?" (closed until they open it);
  //  - from the service: a prompt to fill in as much as they can, then the full questionnaire in sections, in
  //    the same order and with the same questions as a listing (organisation, service, project, who it's for,
  //    getting in), so a suggestion can become a listing without retyping.
  // The organisation box suggests the organisations already listed. If the one typed is listed, they can say this
  // is a new project of one of its services rather than a new service ("addTo").
  // The same boxes are moved between the two layouts, so nothing typed is lost if they change their answer.
  const DATE_KEYS = ['runsFrom', 'runsTo', 'referralsFrom', 'referralsUntil'];
  const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  // "Who it's for" groups, in the order of site/listing-logic.js (the words are in i18n.js as fbGroup_<id>).
  const GROUPS = Object.fromEntries(['everyone', 'children', 'young-people', 'young-adults', 'adults', 'adults-50', 'older-people', 'families', 'parents', 'mothers', 'fathers', 'women', 'men', 'carers', 'disabled', 'health-condition', 'mental-health', 'refugees', 'ethnic-minority', 'lgbtq', 'students', 'veterans'].map((g) => [g, true]));
  function serviceQuestions(prefill = {}) {
    const areas = fromData('areas');
    const categories = fromData('categories');
    const ids = {};
    const id = (k) => (ids[k] = ids[k] || uid('svc-' + k));
    const roleName = uid('role');
    const hinted = (field, key) => {
      const hid = uid('hint');
      const box = field.querySelector('input, textarea, select');
      box.setAttribute('aria-describedby', hid);
      field.insertBefore(el('p', { id: hid, class: 'fb-hint', text: t(key) }), box);
      return field;
    };
    const conditions = input(id('conditions'), t('fbConditions'), 300);
    conditions.hidden = true;
    const health = choice(id('healthNeed'), t('fbHealth'), [['none', 'fbHealthNone'], ['any', 'fbHealthAny'], ['specific', 'fbHealthSpecific']]);
    // "Yes, a specific condition" opens a box to say which.
    health.querySelector('select').addEventListener('change', (e) => { conditions.hidden = e.target.value !== 'specific'; });

    // The organisation, with the names already listed as suggestions.
    const orgField = input(id('organisation'), t('fbOrg'), 150);
    hinted(orgField, 'fbOrgHint');
    const orgBox = orgField.querySelector('input');
    const listId = uid('orgs');
    orgBox.setAttribute('list', listId);
    const datalist = el('datalist', { id: listId });
    orgField.append(datalist);
    const fillOrgs = () => { if (!datalist.children.length) datalist.append(...organisations().map((o) => el('option', { value: o.name }))); };
    orgBox.addEventListener('focus', fillOrgs);
    // "Is this a new project of a service we already list?", only when the organisation is one we list.
    const addToName = uid('addto');
    const addTo = el('fieldset', { class: 'fb-ticks', hidden: true }, el('legend', { text: t('fbAddToLegend') }), el('div', { class: 'fb-list' }));
    const servicesOfOrg = (name) => {
      const low = name.trim().toLowerCase();
      const o = organisations().find((x) => x.name.toLowerCase() === low || (x.aliases || []).some((a) => a.toLowerCase() === low));
      if (!o) return [];
      const names = new Set([o.name, ...(o.aliases || [])]);
      return [...services().values()].filter((s) => names.has(s.organisation));
    };
    const showAddTo = () => {
      const svcs = servicesOfOrg(orgBox.value);
      addTo.hidden = !svcs.length;
      addTo.lastChild.replaceChildren(...(svcs.length ? [
        el('div', { class: 'fb-tick' }, el('label', {}, el('input', { type: 'radio', name: addToName, value: '' }), el('span', { text: t('fbAddToNew') }))),
        ...svcs.slice(0, 12).map((s) => el('div', { class: 'fb-tick' }, el('label', {}, el('input', { type: 'radio', name: addToName, value: s.id }), el('span', {}, t('fbAddToProject') + ' ', el('span', { lang: 'en', dir: 'auto', text: s.name }))))),
      ] : []));
    };
    orgBox.addEventListener('change', showAddTo);
    orgBox.addEventListener('input', showAddTo);

    // Projects: any number, each with where it runs (online, by appointment, or venues with a day and times) and dates.
    const projectList = el('div', { class: 'fb-projects' });
    const projects = el('div', { class: 'fb-projects-box' }, projectList,
      el('button', { type: 'button', class: 'btn secondary small', text: t('fbAddProject'), onclick: () => addProject().querySelector('input').focus() }));
    function addProject() {
      const n = projectList.children.length + 1;
      const pid = uid('proj');
      const name = input(pid + '-name', t('fbProjectName'), 150);
      if (n === 1) hinted(name, 'fbProjectHint');
      const overview = textarea(pid + '-ov', t('fbProjectOverview'), 400, 3);
      const online = checkbox(pid + '-online', t('fbOnline'));
      const appointment = checkbox(pid + '-appt', t('fbAppointment'));
      const venues = el('div', { class: 'fb-venues' });
      // A venue with a day and times, or a group of its own (such as an age cohort) with where and when it meets.
      const addVenue = (group) => {
        const vid = uid('ven');
        const gName = group ? input(vid + '-gname', t('fbGroupName'), 150) : null;
        const gAge = group ? input(vid + '-gage', t('fbGroupAge'), 60) : null;
        const where = input(vid + '-where', t('fbVenue'), 300);
        hinted(where, 'fbWhereHint');
        const day = el('div', { class: 'fb-field' }, el('label', { for: vid + '-day', text: t('fbDay') }),
          el('select', { id: vid + '-day' }, el('option', { value: '', text: t('fbChooseOne') }), WEEK.map((d) => el('option', { value: d, text: t('fbDay_' + d) }))));
        const from = el('div', { class: 'fb-field' }, el('label', { for: vid + '-from', text: t('fbFrom') }), el('input', { id: vid + '-from', type: 'time', dir: 'ltr', step: '300' }));
        const to = el('div', { class: 'fb-field' }, el('label', { for: vid + '-to', text: t('fbTo') }), el('input', { id: vid + '-to', type: 'time', dir: 'ltr', step: '300' }));
        const row = el('div', { class: 'fb-venue' + (group ? ' fb-group' : '') }, gName, gAge, where, el('div', { class: 'fb-grid fb-times' }, day, from, to),
          el('button', { type: 'button', class: 'btn secondary small', text: t(group ? 'fbRemoveGroup' : 'fbRemoveVenue'), onclick: () => row.remove() }));
        row._read = () => {
          const x = {};
          if (group) {
            const g = gName.querySelector('input').value.trim();
            const a = gAge.querySelector('input').value.trim();
            if (g) x.group = g;
            if (a) x.age = a;
          }
          const w = where.querySelector('input').value.trim();
          if (w) x.where = w;
          const d = day.querySelector('select').value;
          if (d) x.day = d;
          const a = from.querySelector('input').value;
          const b = to.querySelector('input').value;
          if (/^\d\d:\d\d$/.test(a)) x.start = a;
          if (/^\d\d:\d\d$/.test(b)) x.end = b;
          return x;
        };
        venues.append(row);
        return row;
      };
      addVenue();
      const dates = el('fieldset', { class: 'fb-ticks fb-dates' }, el('legend', { text: t('fbDatesLegend') }), el('p', { class: 'fb-hint', text: t('fbDatesHint') }),
        el('div', { class: 'fb-grid' }, DATE_KEYS.map((k) => el('div', { class: 'fb-field' }, el('label', { for: pid + '-' + k, text: t('fbDate_' + k) }), el('input', { id: pid + '-' + k, type: 'date', dir: 'ltr' })))));
      const duration = input(pid + '-dur', t('fbDuration'), 150);
      const places = input(pid + '-places', t('fbPlaces'), 60);
      const fs = el('fieldset', { class: 'fb-project' },
        el('legend', { text: t('fbProjectN', { n }) }),
        name, overview,
        el('div', { class: 'fb-where' }, el('p', { class: 'fb-where-head', text: t('fbWhereLegend') }), online, appointment, venues,
          el('div', { class: 'fb-add-row' },
            el('button', { type: 'button', class: 'btn secondary small', text: t('fbAddVenue'), onclick: () => addVenue().querySelector('input').focus() }),
            el('button', { type: 'button', class: 'btn secondary small', text: t('fbAddGroup'), onclick: () => addVenue(true).querySelector('input').focus() })),
          el('p', { class: 'fb-hint', text: t('fbGroupHint') })),
        duration, places, dates,
        n > 1 ? el('button', { type: 'button', class: 'btn secondary small', text: t('fbRemoveProject'), onclick: () => fs.remove() }) : null);
      // "Online or by phone only" means no venue to show: the venues fold away.
      online.querySelector('input').addEventListener('change', (e) => { venues.hidden = e.target.checked; venues.nextSibling.hidden = e.target.checked; venues.nextSibling.nextSibling.hidden = e.target.checked; });
      fs._read = () => {
        const p = {};
        const nm = name.querySelector('input').value.trim();
        const ov = overview.querySelector('textarea').value.trim();
        if (nm) p.name = nm;
        if (ov) p.overview = ov;
        if (online.querySelector('input').checked) p.online = true;
        if (appointment.querySelector('input').checked) p.appointment = true;
        for (const [k, box] of [['duration', duration], ['places', places]]) { const v = box.querySelector('input').value.trim(); if (v) p[k] = v; }
        for (const k of DATE_KEYS) { const v = fs.querySelector('#' + CSS.escape(pid + '-' + k)).value; if (/^\d{4}-\d{2}-\d{2}$/.test(v)) p[k] = v; }
        if (!p.online) {
          const ss = [...venues.children].map((r) => r._read()).filter((x) => Object.keys(x).length);
          if (ss.length) p.sessions = ss;
        }
        return p;
      };
      fs._dates = dates;
      projectList.append(fs);
      return fs;
    }
    addProject();

    // Eligibility: one point per line, each with an "Essential" tick (we'd turn people away without it).
    const eligRows = el('div', { class: 'fb-elig-rows' });
    const addElig = () => {
      const eid = uid('elig');
      const r = el('div', { class: 'fb-elig' },
        el('input', { id: eid, type: 'text', maxlength: '200', dir: 'auto', 'aria-label': t('fbElig') }),
        el('label', { for: eid + '-ess', class: 'fb-ess' }, el('input', { id: eid + '-ess', type: 'checkbox' }), el('span', { text: t('fbEssential') })));
      eligRows.append(r);
      return r;
    };
    addElig();
    const eligHint = uid('hint');
    const eligibility = el('div', { class: 'fb-field' }, el('p', { class: 'fb-label', text: t('fbElig') }), el('p', { id: eligHint, class: 'fb-hint', text: t('fbEligHint') }), eligRows,
      el('button', { type: 'button', class: 'btn secondary small', text: t('fbAddLine'), onclick: () => addElig().querySelector('input').focus() }));
    const exclusions = textarea(id('exclusions'), t('fbExcl'), 500, 2);
    hinted(exclusions, 'fbExclHint');
    const groupsBox = ticks([t('fbGroups')], Object.keys(GROUPS).map((g) => ({ value: g, label: t('fbGroup_' + g) })), 'svcgroup');
    const F = {
      name: input(id('name'), t('fbServiceName'), 100),
      organisation: orgField,
      addTo,
      organisationOverview: textarea(id('organisationOverview'), t('fbOrgOverview'), 300),
      website: input(id('website'), t('fbServiceWebsite'), 200, 'url'),
      phone: input(id('phone'), t('fbPhone'), 80, 'tel'),
      area: select(id('area'), t('fbServiceArea'), areas),
      whoFor: textarea(id('whoFor'), t('fbWhoFor'), 300),
      open: choice(id('open'), t('fbOpen'), [['yes', 'fbOpenYes'], ['no', 'fbOpenNo']]),
      projects,
      groups: groupsBox,
      audience: ticks([t('fbAudience')], [['individual', 'fbAudInd'], ['employer', 'fbAudEmp'], ['organisation', 'fbAudOrg'], ['student', 'fbAudStu']].map(([value, key]) => ({ value, label: t(key) })), 'audience'),
      age: input(id('age'), t('fbAge'), 60),
      eligibility,
      exclusions,
      healthNeed: health,
      conditions,
      categories: ticks([t('fbCats')], categories.map((c) => ({ value: c, label: c, lang: 'en' })), 'svccat'),
      level: choice(id('level'), t('fbLevel'), [['local', 'fbLevelLocal'], ['regional', 'fbLevelRegional'], ['national', 'fbLevelNational']]),
      email: input(id('email'), t('fbEmail'), 150, 'email'),
      social: input(id('social'), t('fbSocial'), 300),
      referral: textarea(id('referral'), t('fbReferral'), 600),
      selfReferral: choice(id('selfReferral'), t('fbSelf'), [['yes', 'fbSelfYes'], ['partly', 'fbSelfPartly'], ['no', 'fbSelfNo']]),
      cost: input(id('cost'), t('fbCost'), 200),
      languages: input(id('languages'), t('fbLanguages'), 200),
      workExperience: input(id('workExperience'), t('fbWorkExp'), 300),
      coachNotes: textarea(id('coachNotes'), t('fbCoachNotes'), 500, 2),
      logoOk: checkbox(id('logoOk'), t('fbLogo')),
      contactName: input(id('contactName'), t('fbContactName'), 100),
    };
    // "Fill this in for me": a web page, some text or a leaflet, read by Claude (worker/src/suggestread.js) to fill in
    // the boxes below. The person checks them and sends the suggestion as usual: nothing goes to the team from here.
    const READ_ERR = { 'bad-url': 'fbReadBadUrl', page: 'fbReadPage', 'page-empty': 'fbReadPage', 'page-pdf': 'fbReadPagePdf', busy: 'fbReadBusyAI', slow: 'fbReadErr', limit: 'fbReadLimit',
      'too-much-text': 'fbReadTooMuch', 'file-big': 'fbReadFileBig', 'file-type': 'fbReadFileType', 'file-doc': 'fbReadFileDoc', 'file-bad': 'fbReadFileBad', 'file-empty': 'fbReadFileBad', nothing: 'fbReadNeed' };
    const reader = (() => {
      const rid = uid('read');
      const urlF = input(rid + '-url', t('fbReadUrl'), 2000, 'url');
      const textF = textarea(rid + '-text', t('fbReadText'), 15000, 4);
      const fileBox = el('input', { id: rid + '-file', type: 'file', accept: '.pdf,.docx,.doc,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*' });
      const fileF = el('div', { class: 'fb-field' }, el('label', { for: fileBox.id, text: t('fbReadFile') }), fileBox);
      const status = el('p', { class: 'fb-read-status', role: 'status' });
      const go = el('button', { type: 'button', class: 'btn secondary small', text: t('fbReadGo') });
      const say = (key, vars, bad) => { status.textContent = t(key, vars); status.classList.toggle('fb-read-bad', Boolean(bad)); };
      go.addEventListener('click', async () => {
        const url = urlF.querySelector('input').value.trim();
        let text = textF.querySelector('textarea').value.trim();
        const chosen = fileBox.files[0];
        if (!url && !text && !chosen) return say('fbReadNeed', null, true);
        go.disabled = true;
        say('fbReadBusy');
        try {
          let file = null;
          if (chosen) {
            const f = await window.EXTRACT_FILES.prepare(chosen);
            if (f.kind === 'text') text = (text ? text + '\n\n' : '') + f.text;
            else file = f;
          }
          if (text.length > 15000) return say('fbReadTooMuch', null, true);
          const meta = { text, url: url || undefined, file: file ? { kind: file.kind, mediaType: file.mediaType } : undefined };
          let r;
          try {
            r = await fetch(api + '/suggest/read', { method: 'POST', headers: { 'content-type': 'text/plain', ...(window.HWL_TEAM_TEST ? { 'x-team-test': window.HWL_TEAM_TEST } : {}) }, body: JSON.stringify(meta) + (file ? '\n' + file.data : '') });
          } catch {
            return say('fbReadErr', null, true);
          }
          const d = await r.json().catch(() => ({}));
          if (!r.ok) return say(r.status === 429 ? 'fbReadBusyAI' : READ_ERR[d.code] || 'fbReadErr', null, true);
          const fields = d.fields || {};
          let filled = 0;
          for (const k of ['name', 'organisation', 'website', 'phone', 'email']) {
            if (!fields[k]) continue;
            box(k).value = fields[k];
            F[k].classList.add('fb-filled');
            mark(k, false);
            filled++;
          }
          if (fields.organisation) showAddTo();
          if (fields.area && [...box('area').options].some((o) => o.value === fields.area)) {
            box('area').value = fields.area;
            F.area.classList.add('fb-filled');
            filled++;
          }
          // What it offers goes in the comment box, if that's still empty.
          const commentBox = node.closest('form') && node.closest('form').querySelector('textarea[name=text]');
          if (fields.summary && commentBox && !commentBox.value.trim()) {
            commentBox.value = fields.summary.slice(0, MAX_TEXT);
            commentBox.closest('.fb-field').classList.add('fb-filled');
            commentBox.dispatchEvent(new Event('input', { bubbles: true }));
            filled++;
          }
          if (!filled) return say('fbReadNone', null, true);
          say('fbReadDone', { n: filled });
          if (d.isService !== 'yes') status.textContent += ' ' + t('fbReadNotService');
        } catch (err) {
          say(READ_ERR[err && err.code] || 'fbReadErr', null, true);
        } finally {
          go.disabled = false;
        }
      });
      return el('details', { class: 'fb-read' }, el('summary', {}, el('span', { class: 'fb-read-title', text: t('fbReadTitle') }), el('span', { class: 'fb-read-sub', text: t('fbReadSummary') })),
        el('p', { class: 'fb-hint', text: t('fbReadIntro') }), urlF, textF, fileF,
        el('p', { class: 'fb-note', text: t('fbReadPrivacy') }), el('div', { class: 'fb-add-row' }, go), status);
    })();
    const heading = (key) => el('h3', { class: 'fb-section', text: t(key) });
    const note = () => el('p', { class: 'fb-note', text: t('fbDetailsNote') });
    // From the service: the full service form (suggest.html), the same one organisations use to check a listing.
    const formLink = el('a', { class: 'btn primary', href: './suggest.html' + (prefill.org ? '?org=' + encodeURIComponent(prefill.org) : ''), target: '_blank', rel: 'noopener', text: t('fbOpenServiceForm') });
    const PROVIDER = [el('p', { class: 'fb-prompt', text: t('fbProviderGoForm') }), el('p', {}, formLink)];
    // Not from the organisation, or only a few details: the names and a way to find out more.
    const SUGGESTER_TOP = [el('p', { class: 'fb-prompt', text: t('fbSuggesterPrompt') }), reader, 'name', 'organisation', 'addTo', 'website', 'phone', 'email', 'area', note()];
    const nodes = (list) => list.map((x) => (typeof x === 'string' ? F[x] : x));
    const roleSet = el('fieldset', { class: 'fb-ticks' },
      el('legend', { text: t('fbRoleLegend') }),
      el('div', { class: 'fb-list' }, [['provider', 'fbRoleProvider'], ['suggester', 'fbRoleSuggester']].map(([v, key]) =>
        el('div', { class: 'fb-tick' }, el('label', {}, el('input', { type: 'radio', name: roleName, value: v }), el('span', { text: t(key) }))))));
    const rest = el('div', { class: 'fb-rest', hidden: true });
    const node = el('div', { class: 'fb-sub', hidden: true }, roleSet, rest);
    let role = '';
    roleSet.addEventListener('change', (e) => {
      role = e.target.value;
      if (role === 'provider') rest.replaceChildren(...nodes(PROVIDER));
      else rest.replaceChildren(...nodes(SUGGESTER_TOP));
      // The full form has its own Send button: this form's one is for the short version.
      const f = node.closest('form');
      if (f) f.dispatchEvent(new CustomEvent('fb-role', { bubbles: true }));
      rest.hidden = false;
    });
    const box = (k) => F[k].querySelector('input, textarea, select');
    // The service and organisation names are mandatory: if either is missing, it gets a red box and a message.
    function mark(k, on) {
      const b = box(k);
      F[k].classList.toggle('fb-invalid', on);
      let msg = F[k].querySelector('.fb-field-error');
      if (on && !msg) {
        msg = el('p', { id: b.id + '-err', class: 'fb-field-error', text: t('fbMandatory') });
        b.before(msg);
      }
      if (msg) msg.hidden = !on;
      if (!b.dataset.hint) b.dataset.hint = b.getAttribute('aria-describedby') || '';
      if (on) {
        b.setAttribute('aria-invalid', 'true');
        b.setAttribute('aria-describedby', (msg.id + ' ' + b.dataset.hint).trim());
      } else {
        b.removeAttribute('aria-invalid');
        if (b.dataset.hint) b.setAttribute('aria-describedby', b.dataset.hint);
        else b.removeAttribute('aria-describedby');
      }
    }
    for (const k of ['name', 'organisation']) box(k).addEventListener('input', () => { if (box(k).value.trim()) mark(k, false); });
    const val = (k) => box(k).value.trim();
    const showing = (k) => node.contains(F[k]);
    // Reads the answers. Returns { ms } or { error, focus }.
    function read(f) {
      if (!role) return { error: t('fbNeedRole'), focus: roleSet.querySelector('input') };
      if (role === 'provider') return { error: t('fbProviderUseForm'), focus: formLink };
      const name = redact(val('name'));
      const missing = [!name && 'name', !val('organisation') && 'organisation'].filter(Boolean);
      mark('name', missing.includes('name'));
      mark('organisation', missing.includes('organisation'));
      if (missing.length) return { error: t(missing.length === 2 ? 'fbNeedBoth' : missing[0] === 'name' ? 'fbNeedName' : 'fbNeedOrg'), focus: box(missing[0]) };
      let website = val('website');
      // "www.example.org" is fine: add the https:// for the person.
      if (website && !/^https?:\/\//i.test(website) && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(website)) website = 'https://' + website;
      if (website && !/^https?:\/\/[^\s/?#]+\.[^\s/?#]+\S*$/i.test(website)) return { error: t('fbBadWebsite'), focus: box('website') };
      if (val('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val('email'))) return { error: t('fbBadEmail'), focus: box('email') };
      // A way to find out more: a website, phone number or email address.
      if (!website && !val('phone') && !val('email')) return { error: t('fbNeedContact'), focus: box('website') };
      const ms = { name, website, area: val('area'), role };
      for (const k of ['organisation', 'organisationOverview', 'whoFor', 'open', 'age', 'exclusions', 'healthNeed', 'level', 'phone', 'email', 'social', 'referral', 'selfReferral', 'cost', 'languages', 'workExperience', 'coachNotes']) if (showing(k) && val(k)) ms[k] = val(k);
      if (showing('projects')) {
        const rows = [...projectList.children];
        for (const fs of rows) {
          const p = fs._read();
          if ((p.runsFrom && p.runsTo && p.runsFrom > p.runsTo) || (p.referralsFrom && p.referralsUntil && p.referralsFrom > p.referralsUntil)) return { error: t('fbBadDates'), focus: fs._dates.querySelector('input') };
          if ((p.sessions || []).some((x) => x.start && x.end && x.start >= x.end)) return { error: t('fbBadTimes'), focus: fs.querySelector('input[type=time]') };
        }
        const ps = rows.map((fs) => fs._read()).filter((p) => Object.keys(p).length);
        if (ps.length) ms.projects = ps;
      }
      if (showing('eligibility')) {
        const lines = [...eligRows.children].map((r) => ({ text: r.querySelector('input[type=text]').value.trim(), essential: r.querySelector('input[type=checkbox]').checked })).filter((x) => x.text);
        if (lines.length) ms.eligibility = lines.map((x) => x.text).join('\n');
        if (lines.some((x) => x.essential)) ms.gate = lines.filter((x) => x.essential).map((x) => x.text).join('\n');
      }
      const groups = ticked(f, 'svcgroup');
      if (showing('groups') && groups.length) ms.groups = groups;
      const pick = addTo.querySelector('input:checked');
      if (!addTo.hidden && pick && pick.value) ms.addTo = pick.value;
      if (ms.healthNeed === 'specific' && val('conditions')) ms.conditions = val('conditions');
      const aud = ticked(f, 'audience');
      if (aud.length) ms.audience = aud;
      const cats = ticked(f, 'svccat');
      if (cats.length) ms.categories = cats;
      // Online or by phone only, for every project: no venue to show on a map.
      if (ms.projects && ms.projects.every((p) => p.online)) ms.noMap = true;
      // Logo permission and a contact name only come from someone at the service.
      if (showing('logoOk') && box('logoOk').checked) ms.logoOk = true;
      if (showing('contactName') && val('contactName')) ms.contactName = val('contactName');
      return { ms };
    }
    // Opened from a provider's review page ("Add another service we run"): from the service, organisation filled in.
    if (prefill.org) {
      const r = roleSet.querySelector('input[value=provider]');
      r.checked = true;
      r.dispatchEvent(new Event('change', { bubbles: true }));
      orgBox.value = prefill.org;
      showAddTo();
    }
    return { node, read, rest, isProvider: () => role === 'provider', isSuggester: () => role === 'suggester', focusFirst: () => roleSet.querySelector('input').focus() };
  }

  function gapForm(getMode, onSent, onCancel, prefill = {}) {
    const areas = fromData('areas');
    const categories = fromData('categories');
    const supportAreaId = uid('sarea');
    const service = serviceQuestions(prefill);
    const commentBox = comment();
    const supportSub = el('div', { class: 'fb-sub', hidden: true },
      ticks([t('fbSupportLegend')], [...categories.map((c) => ({ value: c, label: c, lang: 'en' })), { value: SOMETHING_ELSE, label: t('fbSomethingElse') }], 'category'),
      select(supportAreaId, t('fbSupportArea'), areas));
    const form = shell('fb-gap-form', submit, onCancel,
      ticks([t('fbGapLegend')], [
        { value: 'missing-service', label: t('fbGapService'), extra: service.node },
        { value: 'missing-support', label: t('fbGapSupport'), extra: supportSub },
        { value: 'missing-other', label: t('fbGapOther') },
      ], 'gap', 'radio'),
      commentBox);
    // One kind of gap at a time: show the extra questions for the one chosen.
    form.addEventListener('change', (e) => {
      if (e.target.name !== 'gap') return;
      for (const r of form.querySelectorAll('input[name=gap]')) {
        const sub = r.closest('.fb-tick').querySelector('.fb-sub');
        if (sub) sub.hidden = !r.checked;
      }
      // The other two choices are short: back to the top of the form, so the next question is in view (the
      // service questions above may have been long).
      if (e.target.value !== 'missing-service') {
        const top = form.closest('.suggest-panel') || form;
        top.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    });
    // Someone from the service sends the full service form instead: this form's Send and comment box step aside.
    // Not from the service: the comment box goes straight under "Area it covers", with the other details.
    const sendOwn = () => {
      const svc = Boolean(form.querySelector('input[name=gap][value=missing-service]:checked'));
      const hide = svc && service.isProvider();
      const b = form.querySelector('.fb-actions button[type=submit]');
      if (b) b.hidden = hide;
      commentBox.hidden = hide;
      if (svc && service.isSuggester()) { if (commentBox.parentNode !== service.rest) service.rest.append(commentBox); }
      else if (commentBox.parentNode !== form) form.insertBefore(commentBox, form.querySelector(':scope > .fb-error'));
    };
    form.addEventListener('change', sendOwn);
    form.addEventListener('fb-role', sendOwn);
    if (prefill.org) {
      const r = form.querySelector('input[name=gap][value=missing-service]');
      r.checked = true;
      r.dispatchEvent(new Event('change', { bubbles: true }));
    }
    form.focusFirst = () => form.querySelector('input[name=gap]').focus();
    async function submit(f) {
      const reasons = ticked(f, 'gap');
      if (!reasons.length) return f.fail(t('fbNeedOne'), f.querySelector('input[name=gap]'));
      const payload = { kind: 'gap', reasons, text: textOf(f), mode: getMode(), lang: window.I18N.lang };
      if (reasons.includes('missing-service')) {
        const r = service.read(f);
        if (r.error) return f.fail(r.error, r.focus);
        payload.missedService = r.ms;
      }
      if (reasons.includes('missing-support')) {
        payload.gapCategories = ticked(f, 'category');
        const a = f.querySelector('#' + supportAreaId).value;
        if (a) payload.gapArea = a;
      }
      if (await send(f, payload)) onSent(f);
    }
    return form;
  }

  // The "Know a service that should be here? Tell us" link, with the gap form opening underneath it.
  function gapLink(getMode, wording) {
    const box = el('div', { class: 'fb-gap' });
    const slot = el('div', { class: 'fb-gap-slot' });
    let form = null;
    const btn = el('button', { type: 'button', class: 'linkish fb-gap-link', 'aria-expanded': 'false', onclick: () => (form ? close(true) : open()) });
    const label = () => { btn.textContent = t(wording() === 'staff' ? 'fbGapLinkStaff' : 'fbGapLinkSelf'); };
    label();
    function close(focus) {
      if (form) form.remove();
      form = null;
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('aria-controls');
      if (focus) btn.focus();
    }
    function open() {
      const id = uid('gap');
      form = gapForm(getMode, (f) => { form = null; btn.setAttribute('aria-expanded', 'false'); btn.removeAttribute('aria-controls'); thank(f, 'fbThanksGap'); }, () => close(true));
      form.id = id;
      slot.replaceChildren(form);
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', id);
    }
    box.append(el('p', { class: 'fb-gap-line' }, btn), slot);
    return { node: box, open: () => { if (!form) open(); }, isOpen: () => Boolean(form), relabel: label };
  }

  // ---------- 2. "Was this helpful?" under a reply ----------
  const NO_REASONS = [['none-fit', 'fbNoNone'], ['info-wrong', 'fbNoWrong'], ['hard-to-understand', 'fbNoHard'], ['missed-service', 'fbNoMissed']];

  // Under a reply. ids: the schemes shown (none for a "nothing fits" reply). The helpful buttons only appear
  // when at least one card was shown; the "Tell us what's missing" link appears under every result reply.
  function replyControls(ids) {
    lastIds = ids.slice(0, 5);
    if (!enabled) return null;
    const mode = currentMode();
    const lang = window.I18N.lang;
    const box = el('div', { class: 'fb-reply' });
    const gap = gapLink(() => mode, () => mode);

    if (ids.length) {
      const qId = uid('q');
      const noBtn = el('button', { type: 'button', class: 'btn secondary small', text: t('fbNo'), onclick: () => openNo() });
      const group = el('div', { class: 'fb-helpful', role: 'group', 'aria-labelledby': qId },
        el('span', { id: qId, class: 'fb-q', text: t('fbHelpful') }),
        el('button', { type: 'button', class: 'btn secondary small', text: t('fbYes'), onclick: (e) => yes(e.currentTarget) }),
        noBtn);
      const yes = async (btn) => {
        btn.disabled = true;
        const r = await post({ kind: 'reply', schemeIds: ids, helpful: true, mode, lang });
        btn.disabled = false;
        if (r.ok) thank(group, 'fbThanksHelpful');
        else announce(r.status === 429 ? t('fbRateLimited') : t('fbError'));
      };
      const openNo = () => {
        const form = shell('fb-no-form', submit, () => { form.replaceWith(group); noBtn.focus(); },
          ticks([t('fbNoLegend')], NO_REASONS.map(([value, key]) => ({ value, label: t(key) })), 'reason'),
          comment());
        // "It missed a service I know about" opens the gap form underneath.
        form.addEventListener('change', (e) => {
          if (e.target.value === 'missed-service' && e.target.checked && !gap.isOpen()) {
            gap.open();
            announce(t('fbGapOpened'));
          }
        });
        group.replaceWith(form);
        form.querySelector('input[name=reason]').focus();
      };
      async function submit(f) {
        if (await send(f, { kind: 'reply', schemeIds: ids, helpful: false, reasons: ticked(f, 'reason'), text: textOf(f), mode, lang })) thank(f, 'fbThanksNo');
      }
      box.append(group);
    }
    box.append(gap.node);
    return box;
  }

  // ---------- 4. "Give pilot feedback" (pilot testers, English only) ----------
  const PILOT_TOPICS = [
    ['found-useful', 'It found something useful'],
    ['missed-service', 'It missed a service I know about'],
    ['unsuitable', 'It suggested something that wasn\'t suitable'],
    ['hard-to-use', 'It was confusing, slow or hard to use'],
    ['broken', 'Something is broken or wrong'],
    ['idea', 'An idea or suggestion'],
    ['other', 'Something else'],
  ];
  const CONTACTED = [['yes', 'Yes'], ['no', 'No'], ['not-yet', 'Not yet'], ['not-applicable', 'Not applicable']];
  const EASE = [[1, '1 Very hard'], [2, '2'], [3, '3'], [4, '4'], [5, '5 Very easy']];
  const MAX_PILOT_TEXT = 1500;

  function radios(legend, name, items, { row = false, hint = '' } = {}) {
    const hintId = hint ? uid('hint') : null;
    return el('fieldset', { class: 'fb-ticks', 'aria-describedby': hintId },
      el('legend', { text: legend }),
      hint ? el('p', { id: hintId, class: 'fb-note', text: hint }) : null,
      el('div', { class: row ? 'fb-row' : 'fb-list' },
        items.map(([value, label]) => el('div', { class: 'fb-tick' },
          el('label', {}, el('input', { type: 'radio', name, value: String(value) }), el('span', { text: label }))))));
  }

  function pilotForm(onSent, onCancel) {
    const textId = uid('ptext');
    const nameId = uid('pname');
    const emailId = uid('pemail');
    const contactSub = el('div', { class: 'fb-sub', hidden: true },
      input(nameId, 'Your name', 100),
      el('div', { class: 'fb-field' },
        el('label', { for: emailId, text: 'Your work email' }),
        el('input', { id: emailId, type: 'email', maxlength: '200', dir: 'ltr', autocomplete: 'email', spellcheck: 'false' })));
    const shown = lastIds.length;
    const form = shell('fb-pilot-form', submit, onCancel,
      radios('Which best describes this feedback?', 'topic', PILOT_TOPICS),
      el('div', { class: 'fb-field' },
        el('label', { for: textId, text: 'What happened?' }),
        el('p', { id: textId + '-note', class: 'fb-note', text: 'Describe the situation in general terms. Please don\'t include names, addresses, dates of birth or anything else that could identify the person you were helping.' }),
        el('textarea', { id: textId, name: 'text', rows: '5', maxlength: String(MAX_PILOT_TEXT), dir: 'auto', 'aria-describedby': textId + '-note ' + textId + '-warn' }),
        el('p', { id: textId + '-warn', class: 'fb-warn', 'aria-live': 'polite', hidden: true })),
      radios('Did you or the person you were helping go on to contact a suggested service?', 'contacted', CONTACTED, { row: true, hint: 'Optional' }),
      radios('How easy was the tool to use this time?', 'ease', EASE, { row: true, hint: 'Optional. 1 is very hard, 5 is very easy.' }),
      el('fieldset', { class: 'fb-ticks' },
        el('legend', { text: 'Can we contact you about this?' }),
        el('div', { class: 'fb-list' },
          el('div', { class: 'fb-tick' },
            el('label', {}, el('input', { type: 'checkbox', name: 'contact-ok', value: 'yes' }), el('span', { text: 'Yes, you can contact me' })),
            contactSub))),
      el('p', { class: 'fb-note fb-pilot-sends', text: shown
        ? 'We\'ll also send the names of the ' + (shown === 1 ? 'service' : shown + ' services') + ' in your latest results, so we know what you were shown. We don\'t send what you typed.'
        : 'We don\'t send anything you typed into the Support Finder.' }));
    form.addEventListener('change', (e) => {
      if (e.target.name === 'contact-ok') {
        contactSub.hidden = !e.target.checked;
        if (e.target.checked) form.querySelector('#' + nameId).focus();
      }
    });
    const ids = lastIds.slice();
    async function submit(f) {
      const topic = f.querySelector('input[name=topic]:checked');
      if (!topic) return f.fail('Please choose what best describes your feedback.', f.querySelector('input[name=topic]'));
      const textEl = f.querySelector('#' + textId);
      const text = redact(textEl.value.trim()).slice(0, MAX_PILOT_TEXT);
      if (!text) return f.fail('Please tell us what happened.', textEl);
      const payload = { kind: 'pilot', reasons: [topic.value], text, lang: window.I18N.lang, mode: currentMode() };
      if (ids.length) payload.schemeIds = ids;
      const contacted = f.querySelector('input[name=contacted]:checked');
      if (contacted) payload.contacted = contacted.value;
      const ease = f.querySelector('input[name=ease]:checked');
      if (ease) payload.ease = Number(ease.value);
      if (f.querySelector('input[name=contact-ok]').checked) {
        const emailEl = f.querySelector('#' + emailId);
        const email = emailEl.value.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return f.fail('Please give an email address we can contact you on, or untick "Yes, you can contact me".', emailEl);
        payload.contact = { name: f.querySelector('#' + nameId).value.trim(), email };
      }
      if (await send(f, payload)) onSent(f);
    }
    return form;
  }

  // The pilot band near the top of the page: a line of text and a button that opens the form underneath.
  function pilotBand() {
    const spot = document.getElementById('fb-pilot');
    if (!spot) return;
    const slot = el('div', { class: 'fb-pilot-slot' });
    let form = null;
    const btn = el('button', { type: 'button', class: 'btn primary small', 'aria-expanded': 'false', text: 'Give pilot feedback', onclick: () => (form ? close(true) : open()) });
    function close(focus) {
      if (form) form.remove();
      form = null;
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('aria-controls');
      if (focus) btn.focus();
    }
    function open() {
      const id = uid('pilot');
      form = pilotForm((f) => {
        form = null;
        btn.setAttribute('aria-expanded', 'false');
        btn.removeAttribute('aria-controls');
        const p = el('p', { class: 'fb-thanks', tabindex: '-1', text: 'Thanks, we\'ve got that. Send more whenever something comes up.' });
        f.replaceWith(p);
        p.focus();
        announce(p.textContent);
        setTimeout(() => p.remove(), 8000);
      }, () => close(true));
      form.id = id;
      slot.replaceChildren(form);
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', id);
      form.querySelector('input[name=topic]').focus();
    }
    spot.replaceChildren(
      el('div', { class: 'fb-pilot-row' },
        el('p', { class: 'fb-pilot-text' }, el('strong', { text: 'Thanks for helping us test the Support Finder. ' }), 'Tell us how it went, as often as you like.'),
        btn),
      slot);
    spot.hidden = false;
    // "Start again" clears the results, so the form no longer refers to them.
    const reset = document.getElementById('reset');
    if (reset) reset.addEventListener('click', () => { lastIds = []; });
  }

  // ---------- setup ----------
  function init(o) {
    el = o.el;
    announce = o.announce;
    api = o.api;
    currentMode = o.mode;
    services = o.services;
    organisations = o.organisations || (() => []);
    if (!api) return Promise.resolve(false);
    // Feedback is shown only when the Worker says it is on.
    return fetch(api + '/health')
      .then((r) => r.json())
      .then((h) => {
        enabled = h && h.feedback === true;
        pilot = enabled && h.pilot === true;
        if (enabled) suggestButton();
        if (pilot) pilotBand();
        return enabled;
      })
      .catch(() => false);
  }

  // "Suggest a service" in the header: opens the form in a panel at the top of the page, at any time.
  function suggestButton() {
    const btn = document.getElementById('suggest-btn');
    const panel = document.getElementById('suggest-panel');
    if (!btn || !panel) return;
    btn.hidden = false;
    const close = () => {
      panel.hidden = true;
      panel.replaceChildren();
      btn.setAttribute('aria-expanded', 'false');
      btn.focus();
    };
    const openPanel = (prefill) => {
      if (!panel.hidden) return close();
      const form = gapForm(currentMode, (f) => {
        thank(f, 'fbThanksGap');
        panel.append(el('div', { class: 'fb-actions' }, el('button', { type: 'button', class: 'btn secondary small', text: t('fbClose'), onclick: close })));
      }, close, prefill || {});
      panel.replaceChildren(
        el('h2', { id: 'suggest-title', class: 'suggest-title', text: t('suggestTitle') }),
        el('p', { class: 'fb-note', text: t('suggestIntro') }),
        form);
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
      if (prefill && prefill.org) {
        const org = panel.querySelector('input[list]');
        if (org) org.focus();
      } else form.focusFirst();
    };
    btn.addEventListener('click', () => openPanel());
    // "?suggest=service&org=<name>": opened from a provider's review page to add another of their services.
    const q = new URLSearchParams(location.search);
    if (q.get('suggest') === 'service') openPanel({ org: (q.get('org') || '').slice(0, 150) });
  }

  window.FEEDBACK = { init, cardControl, replyControls, redact, get enabled() { return enabled; }, get pilot() { return pilot; } };
})();
