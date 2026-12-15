# Review instructions

These instructions are for Claude Code Review on the Healthy Working Life Support Finder. `CLAUDE.md` holds the project background, the architecture and the rules for this repo. Treat a clear breach of any rule in its "Rules for this repo" section as Important.

The people who merge pull requests here are a small programme team, not full-time developers. Write each finding in plain English: say what would go wrong for a member of the public, a coach or the team, then say where in the code. Keep jargon to a minimum.

## What Important means here

Keep Important for findings that would cause real harm or break the live site. In order of priority:

1. **Personal data.** Anything that stores, logs or sends on what a member of the public typed, or any personal data about them (names, ages, phone numbers, email addresses, postcodes, IP addresses kept past rate limiting). Conversations must stay in the browser's memory only. Look for new `console.log` of request bodies, Worker logging, `[observability]` switched on, user text written to a Durable Object, KV, `localStorage` or the team log, or user text sent to any third party other than the Claude API. An email address used to send service details or a referral may be used once and must not be kept. Staff and tester details (team accounts, invite links, feedback senders) must stay inside the Admin side and never reach public responses.
2. **Safety guardrails.** Any change that weakens `CRISIS_RE`, the post-processing of the model's `respond` tool call (dropping unknown ids, closed schemes, duplicates and `requiresMention` schemes), or the rule that the model returns only scheme ids and never writes contact details. Also any phone number the model could write other than 999, 111 and 01924 316830, and any new entry in `URGENT_CONTACTS` that doesn't say it was checked from an official source.
3. **Admin access.** Every route under `/log/*`, reading `/feedback/*` and `/usage/*`, `/extract` and anything new on the Admin side must go through `authenticate()` in `worker/src/teamauth.js`, and must return 404 while the Admin section is off. The Worker must take the signed-in name from the token, never from the page (`body.by`). A provider review link must reach only its own scheme. Team-manager-only actions must check the role on the Worker, not just hide a button. Watch for passcodes or tokens compared in a way that leaks timing, stored in plain text, or written to logs.
4. **Unsafe HTML.** Service data, provider replies, feedback text, model output or anything from the URL put into the page with `innerHTML`, `insertAdjacentHTML` or template strings without escaping. Provider replies and suggested entries come from people outside the team, so treat them as untrusted.
5. **Spend and abuse controls.** Changes that weaken the origin check (`ALLOWED_ORIGIN`, `ALLOW_SELF_ORIGIN`), the per-IP rate limit, the `DailyCap` Durable Object, `max_tokens`, or that switch `ANTHROPIC_MODEL` without saying so in the pull request.
6. **Secrets and private addresses.** API keys, passcodes, `WORKFLOW_KEY`, or the live site's or Worker's real web addresses written into code, comments, docs or tests. The repo is public and the pilot is invite-only. The only place real addresses belong is `worker/wrangler.toml`.
7. **Broken deploys or broken results.** Logic errors that would stop the page loading, stop cards showing, show a closed service, hide an open one, or break the GitHub workflows that deploy `main`.

Everything else is Nit at most: style, naming, refactoring, comments, small performance gains, and "you could also" suggestions.

## Cap the nits

Report at most three Nits per review. Pick the ones most likely to save the team trouble later.

## Always check

- **Paired changes.** Some rules live in two places and must change together. Flag a pull request that changes one side only:
  - `MAX_QUESTIONS` and `ASKED_RE` in the Worker, and the `(Follow-up questions asked: N)` marker that `site/app.js` adds
  - `STALE_DAYS` in `site/app.js` and in every Admin file that has its own copy (currently `admin/help.js`, `admin/services.js` and `admin/organisation.js`)
  - the "waiting or live" rules (`editState`, `teamState`, `newestReply`) in `admin/services.js`, `admin/flow.js` and any other Admin file that keeps its own copy
  - the `.json` and `.md` import lines in `worker/src/index.js`, and the `.replace(...)` calls in `worker/test/logic.mjs` that rewrite them
- **One home for listing rules.** Date and session rules belong in `site/listing-logic.js` only. Flag a copy of that logic anywhere else.
- **Scheme ids.** Flag any renamed or removed `id` in `data/services/`, since the model, `logic.mjs` and `test/smoke.sh` depend on them.
- **"What's changed" page.** If a change is something coaches would notice on the public page or in its results, `site/changes.html` should get a plain-English line at the top in the same pull request. Admin-only and behind-the-scenes changes don't need one.
- **Accessibility on the public page.** For changes to `site/index.html` and what it shows (`site/app.js`, `site/whats-on.js`, `site/style.css`, `site/access.js`, `site/i18n.js`): form controls need labels, everything must work with a keyboard, focus must stay visible, new chat messages should be announced to screen readers, and text and buttons need enough contrast. The team tests with a visual impairment charity, so treat a change that locks out keyboard or screen reader users as Important.
- **Wording on the public page.** User-facing text should be plain, informal, UK spelling, aimed at a reading age of about 11, and call the tool the "Healthy Working Life Support Finder" or "Support Finder". Mention problems as Nits.
- **Service data.** For changes under `data/`, including the automatic `team-changes/...` pull requests:
  - no contact details, eligibility or scheme names that look invented or "tidied" rather than taken from a source
  - phone numbers, email addresses and web addresses in a sensible format
  - `lastUpdated` moved on only when the entry was actually checked
  - no personal contact details for a private individual (a personal mobile or personal email) where an organisation's published contact is expected
  - Don't comment on wording choices in service descriptions unless they're wrong or unsafe.
- **Staying portable.** The team wants to be able to move off GitHub Pages and Cloudflare later. Mention as a Nit any new dependency on a paid Cloudflare feature or a new hosted service, so it's a conscious choice.

## Do not report

- Anything the Checks workflow already enforces: data schema errors caught by `npm run check-data`, and failures in `worker/test/logic.mjs`.
- Generated or built files: `data/services.json`, `data/services-all.json`, `print/out/`, `worker/preview-site/`, `worker/src/.under-test.mjs`.
- Lockfiles (`package-lock.json`), fonts in `site/fonts/`, images in `print/assets/`, and Office files in `docs/`.
- `docs/background/`. It is history, not a spec.
- Test code that breaks production rules on purpose, such as the mock API in `worker/test/` and the fixtures in `test/fixtures/`.
- Missing translation or public accessibility options on Admin pages (`admin/`), the provider review page or other internal pages. They are English only by design.
- Suggestions to add a framework, a build step, TypeScript, a bundler or a database. The team chose plain HTML, JavaScript and CSS with one JSON file per scheme.

## Evidence

- Back every claim about how the code behaves with a file and line in the source, not a guess from a function's name.
- For a personal data finding, show where the data is stored, logged or sent, not only where it's read.
- For an Admin access finding, name the route and show the path through the Worker that skips `authenticate()`.
