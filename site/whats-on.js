// "What's on near me": a week-by-week calendar of the sessions on the Support Finder that have a clear timetable,
// with filters (near a postcode, area, time of day, kind of support). Pressing an activity opens the service's card,
// the same card the Support Finder shows (app.js, through window.FINDER).
//
// Which sessions go on the calendar, and on which dates, is decided in listing-logic.js (timetabled, occursOn,
// happeningOn). This file only draws them.
//
// Nothing is stored or sent. A postcode is looked up as it is typed, on the person's own device, in postcode-areas.json
// (the middle of each postcode district and sector, from the ONS Postcode Directory: scripts/build-postcode-areas.mjs).
// "Use my location" uses the browser's own location. Neither leaves the page.
(() => {
  'use strict';

  const F = window.FINDER;
  const L = window.LISTING;
  const panel = document.getElementById('panel-whatson');
  const tabs = [...document.querySelectorAll('.tabs [role="tab"]')];
  if (!F || !L || !panel || tabs.length !== 2) return;

  const t = (key, vars) => window.I18N.t(key, vars);
  const el = F.el;
  const EN = { lang: 'en', dir: 'auto' };
  const DISTANCES = [1, 2, 5, 10];

  // ---------- tabs ----------
  // The Support Finder is the main tab. #whats-on in the address opens this one (so it can be linked to).
  let built = false;
  function select(tab, focus) {
    for (const x of tabs) {
      const on = x === tab;
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
      document.getElementById(x.getAttribute('aria-controls')).hidden = !on;
    }
    if (focus) tab.focus();
    const whatsOn = tab.id === 'tab-whatson';
    const url = new URL(location.href);
    url.hash = whatsOn ? 'whats-on' : '';
    history.replaceState(null, '', url.hash ? url : url.pathname + url.search);
    if (whatsOn && !built) build();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', (e) => {
      const rtl = document.documentElement.dir === 'rtl';
      const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[e.key];
      if (step) { e.preventDefault(); select(tabs[(i + step + tabs.length) % tabs.length], true); }
      if (e.key === 'Home') { e.preventDefault(); select(tabs[0], true); }
      if (e.key === 'End') { e.preventDefault(); select(tabs[tabs.length - 1], true); }
    });
  });
  // The logo goes back to the Support Finder.
  window.addEventListener('hashchange', () => select(location.hash === '#whats-on' ? tabs[1] : tabs[0]));
  // "Skip to the message box" goes to the Support Finder tab. Its panel has to be showing before the browser moves
  // there, or the first press does nothing.
  const skip = document.querySelector('a.skip');
  if (skip) skip.addEventListener('click', () => { if (tabs[0].getAttribute('aria-selected') !== 'true') select(tabs[0]); });

  // ---------- state (memory only) ----------
  const today = L.today();
  const state = {
    week: L.mondayOf(today),
    ward: '',
    time: '',
    kind: '',
    near: null, // { lat, lng, label } once a postcode or location is given
    within: 2,
    view: 'calendar',
  };
  let services = [];
  let venues = new Map();
  let areas = null; // postcode-areas.json, once loaded
  let terms = null; // term-dates.json (Kirklees school term dates), once loaded

  // ---------- words in the page's language ----------
  const locale = () => window.I18N.locale || 'en-GB';
  const fmt = (iso, opts) => {
    try { return new Date(iso + 'T12:00:00Z').toLocaleDateString(locale(), { timeZone: 'UTC', ...opts }); } catch { return iso; }
  };
  // English follows the house style ("9.30am"); Polish and Urdu use their own way of writing times.
  const clockOf = (hhmm) => {
    if (window.I18N.lang === 'en') return L.clock(hhmm);
    const [h, m] = hhmm.split(':').map(Number);
    try { return new Date(2000, 0, 1, h, m).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' }); } catch { return hhmm; }
  };
  const timeOf = (se) => (se.end ? t('timeRange', { from: clockOf(se.start), to: clockOf(se.end) }) : clockOf(se.start));
  const withinWords = (n) => (n === 1 ? t('woMile') : t('woMiles', { n }));
  const awayWords = (m) => (m < 1 ? t('woMileAway') : t('woMilesAway', { n: m.toFixed(1).replace(/\.0$/, '') }));
  const TERM_RE = /\bterm[ -]?time\b/i;

  // ---------- controls (built once; text follows the language switch through data-i18n) ----------
  const ui = {};
  const optionEl = (value, key, text) => el('option', { value, ...(key ? { 'data-i18n': key } : EN), text: key ? t(key) : text });
  function field(id, key, control) {
    return el('div', { class: 'wo-field' }, el('label', { for: id, 'data-i18n': key, text: t(key) }), control);
  }

  function build() {
    built = true;
    panel.append(el('p', { class: 'wo-loading', text: t('woLoading') }));
    const postcodes = fetch('postcode-areas.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const termDates = fetch('term-dates.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    Promise.all([F.loaded, postcodes, termDates]).then(([d, a, td]) => {
      terms = td;
      services = d.services || [];
      venues = new Map((d.venues || []).map((v) => [v.id, v]));
      areas = a;
      panel.replaceChildren(...controls());
      draw();
    }).catch(() => panel.replaceChildren(el('p', { class: 'wo-error', role: 'alert', text: t('loadFailed') })));
  }

  // Wards and kinds of support that something still to come on the calendar has, so no choice leads to an empty
  // calendar.
  function choices() {
    const wards = new Set();
    const kinds = new Set();
    for (const s of services) {
      const coming = L.stillToCome(s, today);
      if (!coming.length) continue;
      for (const k of s.categories || []) kinds.add(k);
      for (const x of coming) {
        const v = venues.get(x.session.venue);
        if (v && v.ward) wards.add(v.ward);
      }
    }
    return { wards: [...wards].sort(), kinds: [...kinds].sort() };
  }

  function controls() {
    const { wards, kinds } = choices();

    // Near a postcode, with a distance.
    ui.postcode = el('input', { id: 'wo-postcode', type: 'text', autocomplete: 'postal-code', inputmode: 'text', spellcheck: 'false', maxlength: '8', 'data-i18n-placeholder': 'woPostcodePh', placeholder: t('woPostcodePh'), dir: 'ltr', 'aria-describedby': 'wo-place-status wo-privacy' });
    // The calendar follows the postcode as it is typed. What it shows is announced once typing pauses.
    ui.postcode.addEventListener('input', () => fromPostcode(false));
    ui.locate = 'geolocation' in navigator ? el('button', { type: 'button', class: 'btn secondary small', 'data-i18n': 'woMyLocation', text: t('woMyLocation'), onclick: useLocation }) : null;
    ui.within = el('select', { id: 'wo-within' }, el('option', { value: '', 'data-i18n': 'woAnyDistance', text: t('woAnyDistance') }), DISTANCES.map((n) => el('option', { value: String(n), text: withinWords(n) })));
    ui.within.value = String(state.within);
    ui.within.disabled = true; // until a postcode or location is given
    ui.within.addEventListener('change', () => { state.within = Number(ui.within.value) || 0; draw(); });
    ui.placeStatus = el('p', { id: 'wo-place-status', class: 'wo-place-status', role: 'status' });
    const placeForm = el('form', { class: 'wo-place', onsubmit: (e) => { e.preventDefault(); fromPostcode(true); } },
      el('div', { class: 'wo-field wo-postcode' },
        el('label', { for: 'wo-postcode', 'data-i18n': 'woNear', text: t('woNear') }),
        el('div', { class: 'wo-inline' }, ui.postcode, ui.locate)),
      field('wo-within', 'woWithin', ui.within));

    ui.ward = el('select', { id: 'wo-ward' }, optionEl('', 'woAllAreas'), wards.map((w) => optionEl(w, null, w)));
    ui.time = el('select', { id: 'wo-time' }, optionEl('', 'woAnyTime'), optionEl('morning', 'woMorning'), optionEl('afternoon', 'woAfternoon'), optionEl('evening', 'woEvening'));
    ui.kind = el('select', { id: 'wo-kind' }, optionEl('', 'woAllKinds'), kinds.map((k) => optionEl(k, null, k)));
    for (const k of ['ward', 'time', 'kind']) ui[k].addEventListener('change', () => { state[k] = ui[k].value; draw(); });

    // The week: previous, this week, next, and a date to jump to (as far ahead as wanted).
    ui.prev = el('button', { type: 'button', class: 'btn secondary small', onclick: () => go(L.addDays(state.week, -7)) }, el('span', { 'aria-hidden': 'true', text: '‹ ' }), el('span', { 'data-i18n': 'woPrev', text: t('woPrev') }));
    ui.thisWeek = el('button', { type: 'button', class: 'btn secondary small', 'data-i18n': 'woThisWeek', text: t('woThisWeek'), onclick: () => go(L.mondayOf(today)) });
    ui.next = el('button', { type: 'button', class: 'btn secondary small', onclick: () => go(L.addDays(state.week, 7)) }, el('span', { 'data-i18n': 'woNext', text: t('woNext') }), el('span', { 'aria-hidden': 'true', text: ' ›' }));
    ui.date = el('input', { id: 'wo-date', type: 'date', min: today });
    ui.date.addEventListener('change', () => { if (/^\d{4}-\d\d-\d\d$/.test(ui.date.value)) go(L.mondayOf(ui.date.value < today ? today : ui.date.value)); });

    // Calendar (a week of columns) or List (one day under another). On a phone both are a list.
    ui.views = ['calendar', 'list'].map((v) => el('button', { type: 'button', class: 'wo-view', 'aria-pressed': String(state.view === v), 'data-i18n': v === 'calendar' ? 'woCalendar' : 'woList', text: t(v === 'calendar' ? 'woCalendar' : 'woList'), onclick: () => { state.view = v; draw(); } }));

    ui.heading = el('h3', { class: 'wo-week-title', id: 'wo-week-title' });
    ui.count = el('p', { class: 'wo-count', role: 'status' });
    ui.week = el('div', { class: 'wo-week', 'aria-labelledby': 'wo-week-title' });

    return [
      el('h2', { class: 'wo-title', 'data-i18n': 'woHeading', text: t('woHeading') }),
      el('p', { class: 'notice wo-note', role: 'note', 'data-i18n': 'woNote', text: t('woNote') }),
      el('div', { class: 'wo-filters' },
        placeForm,
        ui.placeStatus,
        el('p', { id: 'wo-privacy', class: 'wo-privacy', 'data-i18n': 'woPrivacy', text: t('woPrivacy') }),
        areas && areas.attribution ? el('p', { class: 'wo-credit', ...EN, text: areas.attribution }) : null,
        el('div', { class: 'wo-selects' }, field('wo-ward', 'woArea', ui.ward), field('wo-time', 'woTime', ui.time), field('wo-kind', 'woKind', ui.kind))),
      el('div', { class: 'wo-nav' },
        el('div', { class: 'wo-steps' }, ui.prev, ui.thisWeek, ui.next),
        field('wo-date', 'woGoTo', ui.date),
        el('div', { class: 'wo-views', role: 'group', 'aria-label': t('woViewLabel') }, ui.views)),
      ui.heading,
      ui.count,
      ui.week,
    ];
  }

  function go(monday) {
    state.week = monday < L.mondayOf(today) ? L.mondayOf(today) : monday;
    draw();
  }

  // ---------- near a postcode, or the person's location ----------
  const clearPlace = () => el('button', { type: 'button', class: 'linklike', 'data-i18n': 'woClearPlace', text: t('woClearPlace'), onclick: () => { ui.postcode.value = ''; setNear(null); ui.postcode.focus(); } });
  function setNear(near, quiet) {
    state.near = near;
    ui.within.disabled = !near;
    // The distance stays as chosen (0 is "Any distance"); it starts at 2 miles.
    ui.placeStatus.replaceChildren(near ? el('span', { class: 'wo-near' }, el('span', { text: near.label }), clearPlace()) : '');
    draw(quiet);
  }
  // While the calendar is still narrowed to a place, the problem shows with the button to clear it.
  function placeError(key) {
    ui.placeStatus.replaceChildren(el('span', { class: 'wo-error', text: t(key) }), state.near ? ' ' : '', state.near ? clearPlace() : '');
  }
  // As the postcode is typed: "HD9" measures from the middle of HD9, "HD9 3" from the middle of that sector.
  // Until it is known (just "H" or "HD"), the calendar isn't narrowed. Pressing Enter announces straight away.
  function fromPostcode(now) {
    const typed = ui.postcode.value;
    if (!typed.trim()) return setNear(null, !now);
    if (!areas) {
      // The postcode can't be looked up, so the calendar stops measuring from an earlier place or location.
      state.near = null;
      ui.within.disabled = true;
      placeError('woPostcodeOff');
      return draw(!now);
    }
    const p = L.postcodePlace(typed, areas);
    if (p) return setNear({ lat: p.lat, lng: p.lng, label: t('woNearPlace', { place: p.label }) + (p.exact ? '' : ' ' + t('woRoughly')) }, !now);
    state.near = null;
    ui.within.disabled = true;
    if (L.unknownPostcode(typed, areas)) placeError('woPostcodeBad');
    else ui.placeStatus.replaceChildren('');
    draw(!now);
  }
  function useLocation() {
    navigator.geolocation.getCurrentPosition(
      (p) => { ui.postcode.value = ''; setNear({ lat: p.coords.latitude, lng: p.coords.longitude, label: t('woNearYou') }); },
      () => placeError('woLocFail'),
      { maximumAge: 600000, timeout: 15000 });
  }

  // ---------- what's on ----------
  function timeBand(hhmm) {
    const h = Number(hhmm.slice(0, 2));
    return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
  }
  // One day's activities after the filters. Sessions of the same project at the same time are one entry, with
  // their places together (and, near a postcode, the nearest first).
  function dayEntries(iso) {
    const groups = new Map();
    for (const x of L.happeningOn(services, iso, today, terms)) {
      const v = x.session.venue ? venues.get(x.session.venue) : null;
      if (state.ward && !(v && v.ward === state.ward)) continue;
      if (state.time && timeBand(x.session.start) !== state.time) continue;
      if (state.kind && !(x.service.categories || []).includes(state.kind)) continue;
      let dist = null;
      if (state.near) {
        dist = v && typeof v.lat === 'number' ? L.miles(state.near, v) : null;
        if (state.within && (dist === null || dist > state.within)) continue;
      }
      // Only sessions with the same labels go together, so "every other week" or "term time only" is never shown
      // for a place that runs every week or in the holidays.
      const tags = tagsOf(x.session, x.project);
      const key = [x.service.id, x.project.id, x.session.start, x.session.end || '', tags.join(',')].join('|');
      if (!groups.has(key)) groups.set(key, { ...x, tags, places: [], ids: [] });
      const g = groups.get(key);
      g.ids.push(x.session.id);
      if (v) g.places.push({ v, dist });
    }
    const out = [...groups.values()];
    for (const g of out) {
      g.places.sort((a, b) => (a.dist ?? 1e9) - (b.dist ?? 1e9));
      g.dist = g.places.length && g.places[0].dist !== null ? g.places[0].dist : null;
    }
    return out;
  }

  // The labels a session gets on the calendar, as i18n keys.
  function tagsOf(se, project) {
    const tags = [];
    if (se.frequency === 'fortnightly') tags.push('freq_fortnightly');
    if (se.frequency === 'once') tags.push('freq_once');
    if (se.termTime || TERM_RE.test(se.note || '') || TERM_RE.test(project.when || '')) tags.push('woTermTime');
    return tags;
  }

  function entryNode(g) {
    const se = g.session;
    const tags = g.tags.map((k) => t(k));
    const where = g.places.length === 1 ? g.places[0].v.name + (g.places[0].v.ward ? ', ' + g.places[0].v.ward : '') : g.places.length ? t('woPlaces', { n: g.places.length }) : '';
    const name = g.project.name && g.project.name !== g.service.name && (g.service.projects || []).length > 1 ? g.service.name + ': ' + g.project.name : g.service.name;
    return el('li', {},
      el('button', { type: 'button', class: 'wo-entry', 'aria-label': t('woOpenCard', { name, time: timeOf(se) }) + (where ? '. ' + where : ''), onclick: (e) => openCard(g, e.currentTarget) },
        el('span', { class: 'wo-time', text: timeOf(se) }),
        el('span', { class: 'wo-name', ...EN, text: name }),
        where ? el('span', { class: 'wo-where', ...(g.places.length === 1 ? EN : {}), text: where }) : null,
        g.dist !== null ? el('span', { class: 'wo-dist', text: awayWords(g.dist) }) : null,
        tags.length ? el('span', { class: 'wo-tags' }, tags.map((x) => el('span', { class: 'badge', text: x }))) : null));
  }

  // The count is the page's spoken update. While a postcode is being typed it waits for a pause, so a screen reader
  // isn't read every keystroke.
  let countTimer = null;
  function draw(quiet) {
    if (!ui.week) return;
    const monday = state.week;
    ui.heading.textContent = t('woWeekOf', { date: fmt(monday, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) });
    ui.prev.disabled = monday <= L.mondayOf(today);
    ui.thisWeek.disabled = monday === L.mondayOf(today);
    for (const b of ui.views) b.setAttribute('aria-pressed', String((b.dataset.i18n === 'woCalendar') === (state.view === 'calendar')));
    ui.week.className = 'wo-week ' + (state.view === 'calendar' ? 'wo-grid' : 'wo-list');
    let total = 0;
    const days = [];
    for (let i = 0; i < 7; i++) {
      const iso = L.addDays(monday, i);
      const past = iso < today;
      const entries = past ? [] : dayEntries(iso);
      total += entries.length;
      days.push(el('section', { class: 'wo-day' + (iso === today ? ' today' : '') + (past ? ' past' : '') + (entries.length ? '' : ' empty'), 'aria-label': fmt(iso, { weekday: 'long', day: 'numeric', month: 'long' }) },
        el('h4', {}, el('span', { class: 'wo-dayname', text: fmt(iso, { weekday: 'short' }) }), ' ', el('span', { class: 'wo-daydate', text: fmt(iso, { day: 'numeric', month: 'short' }) })),
        entries.length ? el('ul', {}, entries.map(entryNode)) : el('p', { class: 'wo-none', 'aria-hidden': 'true', text: '–' })));
    }
    ui.week.replaceChildren(...days);
    const count = total === 1 ? t('woCountOne') : total ? t('woCountMany', { n: total }) : t('woNothingWeek');
    clearTimeout(countTimer);
    const show = () => { ui.count.textContent = count; ui.count.classList.toggle('wo-empty-week', !total); };
    if (quiet) countTimer = setTimeout(show, 800); else show();
    // Distances follow the language too.
    [...ui.within.options].slice(1).forEach((o, i) => { o.textContent = withinWords(DISTANCES[i]); });
  }

  // ---------- the card ----------
  let dialog = null;
  let opener = null;
  function openCard(g, from) {
    const node = F.card({ id: g.service.id, parts: g.ids }, { open: true });
    if (!node) return;
    if (!dialog) {
      dialog = el('dialog', { class: 'wo-dialog' });
      dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
      dialog.addEventListener('close', () => { if (opener) opener.focus(); });
      document.body.append(dialog);
    }
    opener = from;
    const heading = node.querySelector('h3');
    if (heading) { heading.id = 'wo-dialog-title'; dialog.setAttribute('aria-labelledby', 'wo-dialog-title'); }
    dialog.replaceChildren(
      el('div', { class: 'wo-dialog-bar' }, el('button', { type: 'button', class: 'btn secondary small', text: t('woClose'), onclick: () => dialog.close() })),
      node);
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
    dialog.querySelector('.wo-dialog-bar button').focus();
  }

  window.I18N.onChange(() => {
    if (!ui.week) return;
    document.querySelector('.wo-views').setAttribute('aria-label', t('woViewLabel'));
    draw();
  });

  if (location.hash === '#whats-on') select(tabs[1]);
})();
