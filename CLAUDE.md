# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This is a Healthy Working Life Kirklees project. Programme and scheme background:

@C:/Users/phill/brain/context/hwl/AGENTS.md

## What this is

A public prototype chat page that matches people to Healthy Working Life schemes in Kirklees. No build step and no framework: plain HTML/JS/CSS on GitHub Pages, plus one Cloudflare Worker that holds the Anthropic API key and calls Claude.

    browser -> GitHub Pages (site/, + admin/) -> Cloudflare Worker (worker/) -> Claude API

`README.md` has the one-off setup, the Admin section and its sign-in, and the response shape. `docs/data-dictionary.md` is the field-by-field guide to `data/services.json`.

## Commands

    node worker/test/logic.mjs          # main test: Worker logic offline, mocked fetch, no spend
    bash test/run-ui.sh                 # headless Playwright test of the main page and Admin pages (needs Docker, or a local Playwright)
    python3 worker/test/live_chat.py 4 7   # live scenarios against the deployed Worker; spends real credit
    REPEAT=3 python3 worker/test/live_chat.py 4

Local Worker with a mock Anthropic API (no key, no spend):

    cd worker && npm install
    node test/mock-anthropic.mjs &
    npx wrangler dev --port 8787 --var ANTHROPIC_API_KEY:test-key --var ANTHROPIC_API_URL:http://127.0.0.1:9999
    bash test/smoke.sh

There is no linter or single-test runner. `logic.mjs` is one script of `check(...)` calls; to focus on one case, run it and read the PASS/FAIL lines. Ask before running `live_chat.py`, as it costs money and hits the per-IP limit of 20 requests a minute.

Deploys happen on push to `main` via `.github/workflows/`: `pages.yml` (site/, admin/, data/) and `worker.yml` (worker/, data/, prompt/). A change to `data/` redeploys both. Pushes to `experimental` deploy a separate preview instead (`preview.yml`: one Worker, `[env.preview]` in `worker/wrangler.toml`, serving the pages and `/chat` together); it never touches the live site or Worker.

## Architecture that spans files

- **One data file, two consumers.** `data/services.json` is bundled into the Worker (sent to Claude on every request, with prompt caching) and copied into the site as `services.json`. The model only returns scheme ids; the page draws the cards, including contact details, from `services.json`. The AI never writes contact details.
- **The Worker is the guardrail, not the prompt.** `worker/src/index.js` post-processes the model's `respond` tool call: it drops unknown ids, schemes with `open: false`, duplicates, and `requiresMention` schemes the person's own words don't match. It also runs a `CRISIS_RE` backstop that forces `safety_concern` with no cards, whatever the model said. Rules that matter for safety belong in the Worker; `prompt/system.md` is the soft layer.
- **Follow-up question limit is counted from the transcript.** The page appends `(Follow-up questions asked: N)` to assistant turns; the Worker sums these (`ASKED_RE`, `MAX_QUESTIONS = 2`) and narrows the tool schema when none are left. Changing either side means changing both.
- **Model-dependent request shape.** For `claude-(sonnet|opus)-5*` the Worker sets `thinking: { type: 'between_tools' }` and does not force `tool_choice`; other models get a forced tool call. The model is `ANTHROPIC_MODEL` in `worker/wrangler.toml`. If the model answers in plain text, the Worker shows it as a message with no cards.
- **Bundler imports.** The Worker imports `.json` and `.md` directly (wrangler `[[rules]]` Text rule). `logic.mjs` rewrites those two exact import lines into file reads and writes `worker/src/.under-test.mjs` (git-ignored). If you change those import lines, update the `.replace(...)` calls in `logic.mjs` too.
- **Site config is generated.** `site/config.js` in the repo is a placeholder. The Pages workflow (and `test/run-ui.sh`) overwrite it with `{ apiBase }` from the `WORKER_URL` repo variable.
- **Admin and the team log.** `worker/src/teamlog.js` is a separate Durable Object (`LogStore`) behind `/log/*`. Each member of the development team has their own account (`worker/src/teamauth.js`, kept in `LogStore`): a sign-in name and a passcode they set from an invite link, managed on `admin/team.html` by team managers. Signing in gives the tab a token, sent in `X-Team-Passcode`; `authenticate()` in `teamauth.js` is the one check for `/log/*`, reading `/feedback/*` and `/usage/*`, and `/extract`, and the Worker stamps the signed-in name on what's saved (`body.by`), whatever the page sent. The old shared `TEAM_PASSCODE` still works during the switchover; the `WORKFLOW_KEY` secret is for the Apply team changes workflow and scripts (read-only, no Origin). Everything returns 404 unless the Admin section is on (`teamOn`: `TEAM_PASSCODE` set, or `TEAM_ACCOUNTS = "on"`). The Admin pages (`admin/`, for the development team) share one sign-in through `admin/team-auth.js`: every Admin page sends you to the Admin home (`admin/index.html`) to sign in first, and a 401 for the tab's own sign-in sends you back there. The main page has one "Admin" link at the bottom. Admin is always deployed; the old `/mvp/` addresses redirect to it.
- **Provider review links.** `worker/src/providerlink.js`: the team makes a private link for one scheme on All services (Admin); `site/provider-check.html#<code>` lets that scheme's contact check and change its details with no passcode. Links and replies live in `LogStore` with the team log (off when the Admin section is off). Replies never change data directly: the team saves them as an ordinary edit (an edit with no changes and `checked: true` records "checked as current"; `scripts/apply-decisions.mjs` moves `lastUpdated` on for it).
- **Listings are organisation > service > project > session, with shared venues.** `data/organisations.json` holds one record per organisation and `data/venues.json` one per place (ward and map position from the postcode, `scripts/lookup-venues.mjs`); each service file has `projects` with optional `sessions` (venue, days, times, or a group of its own such as an age cohort) and four dates, and ticked `groups`. The date rules live once, in `site/listing-logic.js` (a plain script setting `globalThis.LISTING`), used by the page, the forms, the Worker (side-effect import), `build-print.mjs` and `check-data.mjs`. Change them there only. The partner review page and Admin's edit/add form share `site/listing-form.js`, so their questions can't drift apart. An organisation record never carries the Healthy Working Life marker; `hwlFunded` stays on each service.
- **"What's on near me".** A second tab on the main page (`site/whats-on.js`) draws a week calendar of sessions with a clear timetable, using `timetabled`/`occursOn`/`happeningOn` in `site/listing-logic.js`, and opens the same card as the chat (`window.FINDER` from `app.js`). Postcodes are looked up on the device as they're typed, in `data/postcode-areas.json` (district and sector middles from the ONS Postcode Directory, rebuilt quarterly by `scripts/build-postcode-areas.mjs`); nothing is sent. Sessions ticked "Kirklees school term time only" (`termTime`) are left off in school holidays from `data/term-dates.json`, read monthly from the council's page by `scripts/build-term-dates.mjs`.
- **Where answers came from, and partners.** Every answer is labelled found online, unknown, confirmed or changed (`LISTING.labelOf`); a listing's own label comes from `hwlFunded` and `provenance.providerChecked`, and `answers` records only the exceptions. Unknown never hides a service (only `gate` does), and the AI orders equal fits Healthy Working Life, then verified, then the rest (`prompt/system.md`). A partnership's lead is `organisation`; the others are in `partners` on the service, never joined into the organisation's name.
- **The team's To do list.** `admin/flow.js` loads the team store, feedback and data for the To do list (`todo.html`, `todo.js`), the reply and suggestion checks (`reply.js`, `suggestion.js`) and the organisation pages (`organisation.js`). `admin/services.js` has its own copy of the "waiting or live" rules (`editState`, `teamState`, `newestReply`): change both together.
- **Spend and abuse layers:** origin check (`ALLOWED_ORIGIN`), per-IP rate limit, `DailyCap` Durable Object (`MAX_PER_DAY`), then the Anthropic Console spend limit.

## Rules for this repo

- Nothing about a conversation is stored or logged. Keep `[observability] enabled = false`, keep the page's state in memory only, and don't add logging of user text. The team log must never hold identifying details.
- The only phone numbers the model may write are 999, 111 and 01924 316830 (in `prompt/system.md`). Extra helplines go in `URGENT_CONTACTS` in `site/app.js`, and only once the programme team has checked them from an official source. Never add one from a web search.
- Scheme content comes from `docs/programme/Kirklees HWL Pathways Aug 26 v2.1.docx`. Don't invent or "tidy" scheme names, eligibility or contacts. Flag gaps instead.
- Keep `lastUpdated` honest. The page and `admin/help.js` both flag entries older than `STALE_DAYS = 135`; if you change the threshold, change it in both.
- Scheme `id`s are what the model returns and what `test/smoke.sh` and `logic.mjs` assert on. Don't rename them casually.
- User-facing text follows the house style: plain, informal, UK spelling. The public mode aims for a reading age of about 11 (`MODE_NOTES` in the Worker).
- Don't write the site's or the Worker's real web addresses in docs, comments or tests: the repo is public and the pilot is invite-only. Use descriptions or placeholders (`https://<organisation>.github.io/<repo-name>/`, `example.org`). The few settings that need them live in `worker/wrangler.toml`.
- The tool is called the **Healthy Working Life Support Finder** ("Support Finder" for short) in all user-facing text and docs. It was the Service Finder until Nov 2026. The repo name, Pages URL, `hwl-service-finder` Worker name and package names keep `service-finder` on purpose; don't rename them without a planned migration.
- `site/changes.html` is the "What's changed" page for coaches testing the prototype. When a change is something they'll notice on the public page or in the results, add a plain-English line at the top (newest day first) in the same commit. Leave out behind-the-scenes and Admin-only work.
- `docs/background/` holds the option appraisals and source prompt (.docx/.pptx). They are history, not specs.

## Accessibility and translation scope

- Only the public-facing page (`site/index.html`) and the results it shows need accessibility features and translation / language options.
- Everything else, including review tools, commenting, admin and internal pages, is English only
  and doesn't need translation or the public accessibility options.

