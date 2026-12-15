# Kirklees Healthy Working Life Support Finder (prototype)

A proof of concept: a chat page that matches people to Healthy Working Life schemes and other work and health support in Kirklees.

**It is a prototype. The scheme details come from a draft pathways document and from web research, and may be out of date.**

The tool's name is **Healthy Working Life Support Finder** (it was called the Service Finder until November 2026). The GitHub repo, the web address and the Cloudflare Worker (`hwl-service-finder`) still use the old name on purpose: renaming those would change the live addresses and lose the Worker's secrets.

## How it fits together

    browser  ->  GitHub Pages (site/)  ->  Cloudflare Worker (worker/)  ->  Claude API
                 static page + data         holds the API key, no storage

- `site/` is the page. GitHub Pages serves it. It is public.
- `data/services/` holds the scheme data, one file per scheme (215 at the moment: 31 Healthy Working Life schemes, 137 other services on the live list, and 47 waiting for the development team to review). Each has a `listing` decision: `include`, `review` or `exclude`. On deploy they are checked and combined into `services.json`, **the live list (only `include`)**, which is copied into the site and bundled into the Worker, so the page and the AI only ever see included services. Every service, whatever its decision, also goes into `services-all.json` for the All services page in Admin.
- `prompt/system.md` is the instructions Claude follows. Bundled into the Worker.
- `worker/` is a small Cloudflare Worker. It holds the Anthropic API key, sends the scheme data and the conversation to Claude, and returns a short message, a list of matches (scheme id, how well it fits, a short reason and what to check first) and flags for urgent support and identifying details. The page draws the cards from `services.json`, so contact details are never written by the AI, and unknown or closed schemes are dropped.
- Nothing about a conversation is stored or logged. Workers Logs are switched off.
- People can send short feedback on a listing or a reply, and tell us what's missing. That is stored on the Worker, without any of the conversation (see [User feedback](#user-feedback)).

## Spend and abuse protection

The page is public, so these matter:

1. The Worker only accepts requests from the site's own addresses (`ALLOWED_ORIGIN` in `worker/wrangler.toml`, a comma-separated list: the site's own domain and its GitHub Pages address).
2. Per-IP limit of 20 requests a minute, 10 on the preview (Rate Limiting binding).
3. A hard global cap of `MAX_PER_DAY` chat requests a day (a small Durable Object holding a date and a number). The feedback email list gets one email when the day's count reaches 80% of it and one when it's reached (only the numbers; see Feedback emails). The preview sends none.
4. **Set a monthly spend limit in the Anthropic Console.** That is the real backstop.

## One-off setup

1. **Repo and Pages.** Settings > Pages > Build and deployment > Source: GitHub Actions.
2. **Cloudflare API token.** Cloudflare dashboard > My Profile > API Tokens > Create Token > "Edit Cloudflare Workers" template. In this repo: Settings > Secrets and variables > Actions > Secrets, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. **Deploy the Worker.** Actions > "Deploy Worker to Cloudflare" > Run workflow. Note the `https://hwl-service-finder.<your-subdomain>.workers.dev` address it creates.
4. **API key.** Cloudflare dashboard > Workers & Pages > hwl-service-finder > Settings > Variables and Secrets > add a secret called `ANTHROPIC_API_KEY`.
5. **Point the page at the Worker.** Settings > Secrets and variables > Actions > Variables, add `WORKER_URL` with the workers.dev address (no trailing slash).
6. **Deploy the page.** Actions > "Deploy site to GitHub Pages" > Run workflow. The page appears at `https://<organisation>.github.io/<repo-name>/`. Share the address only with people in the pilot.

If the site's domain, the repo name or the organisation changes, update `ALLOWED_ORIGIN` in `worker/wrangler.toml`, or the page can't reach the Worker: searches fail and the feedback links don't appear.

## "Who is this for?"

There is no default: the person has to choose "for myself" or "helping someone else" before searching, so the reply is worded for the right person. If they don't, the page asks them to and sends nothing. Start again clears the choice. After every set of results there is an "other options" button; the prompt tells the AI not to repeat services already shown.

## Updating the data or prompt

Each scheme is its own file in `data/services/`, named after its id (for example `data/services/elevate.json`). To change a scheme, edit its file. To add one, add a file. The rules every file must follow are in `data/schema.json`, and the field-by-field guide is [`docs/data-dictionary.md`](docs/data-dictionary.md).

Before pushing, check and build:

    npm install          # once
    npm run check-data   # checks every scheme file against the schema and the other rules
    npm run build-data   # combines them into data/services.json (generated, not kept in the repository)

Push to a branch and open a pull request. The **Checks** workflow runs the data check and the Worker tests on every pull request. When it's merged to `main`, both deploys run the check again, build `services.json`, and publish. If the check fails, nothing is deployed. Editing `prompt/system.md` works the same way.

To make sure every change goes through a pull request, including changes made later by an automated maintenance agent: Settings > Branches > add a rule for `main` that requires a pull request and requires the **Checks** workflow to pass.

**Listing decisions.** A service's `listing.decision` says whether it's on the live list. Only `include` reaches the page and the AI. `review` (needs further review) and `exclude` (left out completely) stay in the data, so the reasons and research aren't lost, and show only on the All services page in Admin. A service whose file still says "To be completed" can't be `include`: the check fails until someone fills in its details. The development team records decisions on the All services page (see [Reviewing which services are live](#reviewing-which-services-are-live)).

Keep `lastUpdated` honest: the page flags entries older than about 4.5 months, and `npm run check-data` lists them. Entries with `"open": false` are never recommended. Each scheme's `provenance` records where its details came from, so they can be rechecked.

The Worker sends Claude every scheme with each message, but without contact details, trigger words or provenance (`NOT_FOR_AI` in `worker/src/index.js`), which is about 45,000 tokens. The data block is cached between messages. If the list grows to several hundred schemes, the Worker should filter it (by area and audience, say) before sending it.

### What the Worker sends back to the page

`{ status, message, recommendations: [{ id, why, fit, check_first, parts }], safety_concern, urgent_types, pii_detected, understood_needs, follow_up_questions, question_options: [{ question, options }], date }`

- `parts` lists the project or session ids that fit the person (checked by the Worker against what is open that day); the card shows only those, or all of a service's open projects when it's empty. `date` is the day the Worker used for the project dates, so the page and the Worker agree (`site/listing-logic.js`).

- `status` is `results` or `needs_more_info`. A reply that asks questions has no cards.
- At most two follow-up questions are asked in a whole chat. The page adds `(Follow-up questions asked: N)` to the history after a reply that asked questions, and the Worker counts it.
- `question_options` has the same questions with two to four short answers each. The page shows them as tap-to-answer buttons and adds "Prefer not to say" itself; the person can still type instead. A question with fewer than two usable answers comes back with `options: []` and is shown as plain text.
- Before the first cards in a chat, the page shows `understood_needs` as "Have we understood you?". The cards are held in the page until the person says yes, so that costs no extra AI call. If they say something is wrong, their correction is sent with a note in the history that the summary was not right and no services were shown.
- When `safety_concern` is true there are never cards or questions. The crisis wording backstop in the Worker sets it even if the model doesn't.

### Urgent support contacts

The red panel always shows 999 and NHS 111, and the Single Point of Access number for mental health. For domestic abuse, child safeguarding and adult safeguarding there are no specific helplines yet. Add them to `URGENT_CONTACTS` at the top of the crisis panel code in `site/app.js` (one whole sentence each) once the programme team has checked them from an official source. Don't copy them from a general web search.

## "What's on near me" (the calendar tab)

The main page has two tabs: "Find support" (the chat, always the one that opens) and "What's on near me" (`site/whats-on.js`; `#whats-on` in the address opens it). The calendar shows, week by week, every session with a clear timetable: at least one day and a start time, and every week, or every other week or one time only with a start date. "Once a month" and "Dates vary" don't say which weeks, so those sessions are left off, as are services with no set times. The rules are `timetabled`, `occursOn` and `happeningOn` in `site/listing-logic.js`. A session ticked "Kirklees school term time only" on the service form (`termTime` in the data) is left off in the school holidays, using `data/term-dates.json`: the term dates for community, voluntary controlled and community special schools, read from Kirklees Council's school term dates page by `scripts/build-term-dates.mjs`. The "Refresh term dates" workflow reads the page on the 1st of each month and opens a pull request when the dates change; if the page changes in a way the reader doesn't understand, the run fails instead of guessing. Past the last dates the council has given, ticked sessions still show, marked "Term time only".

Filters: near a postcode (or "Use my location") within a distance, area (ward), time of day and kind of support. The postcode is looked up on the person's own device as it is typed, in `postcode-areas.json` (copied from `data/postcode-areas.json` by the Pages and preview workflows): the middle of each postcode district ("HD9") and sector ("HD9 3") in and around Kirklees, from the ONS Postcode Directory. "HD9" measures from the middle of HD9; "HD9 3" or a whole postcode from the middle of its sector (usually within half a mile, and within about a mile and a half in the countryside). The rule is `postcodePlace` in `site/listing-logic.js`. Distances are straight lines to the venue's map position (`data/venues.json`). Neither the postcode nor the location is sent anywhere or stored. The page shows the directory's credit line, as its licence asks.

The postcode file is built by `scripts/build-postcode-areas.mjs`. The "Refresh postcode areas" workflow runs it early in March, June, September and December (after each quarterly ONS release) and opens a pull request if anything changed; merge it to put it live. If it can't find the newest directory, run it by hand with the zip's address from the ONS Open Geography Portal.

Pressing an activity opens the same card as the chat's results.

## "What's changed" page

`site/changes.html` lists the changes coaches testing the prototype might notice, newest first. It's linked from the prototype notice at the top of the main page ("See what's changed"). When you make a change they'll notice, add a plain-English line to the top of it in the same commit. Leave out behind-the-scenes and Admin-only work. The page is in English only; the link says "(EN)" in Polish and Urdu.

## Languages (English, Polish, Urdu)

The page has a language switcher in the header: English, Polski and اردو (Urdu). Urdu switches the page to right-to-left.

- All the page's own wording is in `site/i18n.js`, one block per language. To change a translation, edit it there and keep the keys the same in every language.
- **The Polish and Urdu text is a first draft. Have a qualified translator check it before the wider test**, especially the urgent support wording (the `crisis...` and `footer...` lines) and the feedback wording (the `fb...` lines: `fbCardLink`, `fbCardLegend`, the `fbReason...`, `fbNo...` and `fbGap...` lines, `fbTextLabel`, `fbTextNote`, `fbRedactWarn`, the `fbThanks...` lines, `fbServiceName`, `fbServiceWebsite`, `fbServiceArea`, `suggest...`, `fbRole...`, `fbNeedRole`, `fbProviderPrompt` and the other service-detail lines, `fbSupportLegend`, `fbSupportArea` and the button and error wording).
- The chosen language goes in the address (`?lang=pl` or `?lang=ur`), not in browser storage, so the page still stores nothing. A link ending `?lang=ur` opens the page in Urdu, which is handy for posters or leaflets.
- The page sends the language to the Worker, and the Worker tells Claude to reply in that language (`LANG_NOTES` in `worker/src/index.js`).
- Scheme details on the cards (names, who it is for, eligibility, routes) come from `services.json` and stay in English. They are marked as English so screen readers read them correctly.
- The crisis wording backstop (`CRISIS_RE`) and the `requiresMention` words in the scheme files include Polish and Urdu phrases, so the safety panel and the condition-specific schemes still work when someone writes in those languages. These lists are also a first draft for a translator to check and add to.
- Fonts for Polish letters and for Urdu (Noto Nastaliq Urdu) are in `site/fonts/`. A browser only downloads them when the page shows those characters.
- Switching language part-way through a chat leaves earlier messages and cards as they were. New replies come back in the new language.
- The Admin pages are English only.

## Accessibility options (text size, high contrast, read aloud)

A bar under the header lets people choose a larger text size (A, A+, A++) and switch on high contrast. The code is in `site/access.js`, the styles at the end of `site/style.css`, and the wording in `site/i18n.js` (`textSize`, `sizeNormal`, `sizeLarge`, `sizeLarger`, `contrast`, `listen`, `stop`, `listenTo`).

- The choices go in the address (`?size=2`, `?size=3`, `?contrast=high`), like the language, not in browser storage, so the page still stores nothing. A link such as `?size=3&contrast=high` opens the page that way.
- Each AI reply and each scheme card has a **Listen** button that reads it aloud using the voices built into the person's own device (the browser's speech synthesis). There is no extra service or cost. Device voices are preferred; some browsers (for example Chrome on a desktop) also offer online voices, which send the text to the browser maker to be spoken, and are only used when the device has no voice of its own for that language.
- Replies are read in the page's language and cards in English. If a device has no voice for a language (Urdu voices are often missing), the Listen buttons for that language are hidden.

## Preview site (trying changes before they go live)

Pushing to the `experimental` branch deploys a separate preview through `.github/workflows/preview.yml`. It is one Cloudflare Worker, `hwl-service-finder-preview` (`[env.preview]` in `worker/wrangler.toml`), that serves both the pages and `/chat`, so the live GitHub Pages site and the live Worker are not touched. The preview's address is on the run's summary page in the Actions tab, and every page shows a "Preview version" label.

- It has its own daily cap (`MAX_PER_DAY` = 60), team log, feedback and usage counts, kept apart from live.
- It accepts requests only from its own address (`ALLOW_SELF_ORIGIN`). The live Worker never sets this.
- Secrets belong to each Worker. The workflow copies `ANTHROPIC_API_KEY` (or `PREVIEW_ANTHROPIC_API_KEY`, if you want a separate key with its own spend limit) and `TEAM_PASSCODE` from GitHub secrets when they exist. Otherwise add them to `hwl-service-finder-preview` in the Cloudflare dashboard.
- The Admin section is built in, as on the live site, with the preview Worker's own team accounts (set up the first one with the preview Worker's own `TEAM_PASSCODE`; see [One sign-in for Admin](#one-sign-in-for-admin)).
- To preview another branch, run the workflow by hand and pick the branch. There is one preview at a time.
- Anyone with the address can use it, so share it only with testers. To lock it down, put Cloudflare Access in front of the preview Worker.

## Local test of the Worker

    npm install && npm run build-data
    cd worker && npm install
    node test/mock-anthropic.mjs &
    npx wrangler dev --port 8787 --var ANTHROPIC_API_KEY:test-key --var ANTHROPIC_API_URL:http://127.0.0.1:9999
    # in another terminal
    bash test/smoke.sh

The mock stands in for the Anthropic API, so no real key or spend is involved.

## Admin (for the development team)

The Admin section (`admin/`) is for the Support Finder development team (Phil, Lewis and anyone else a team manager has added). The main page has one small **Admin** link at the bottom, which goes to the Admin home page, `admin/index.html`. Every Admin page needs you to sign in with your own sign-in name and passcode first: see [One sign-in for Admin](#one-sign-in-for-admin).

- `admin/index.html` is the Admin home: the sign-in, then links to the pages below and test mode.
- `admin/todo.html` is the **To do** list (`admin/todo.js`). It gathers everything waiting for the team, each with its next step: **To check** (partner replies, suggested services, changes the last apply couldn't put live, projects ending or closing to referrals within 30 days), **Ready to go live** (saved edits, decisions, new services and organisation or venue changes, with one "Put … live" button that runs the same apply as All services), **Waiting on a partner** (verify links with no reply, with a reminder email to copy; suggestions where we've asked them something) and **Recently live**. It stores nothing new: it reads the same team store, feedback and data as All services (`admin/flow.js`, which keeps its own copy of the "is this waiting or live" rules in `services.js`: change both together).
- `admin/reply.html?id=<service>` checks a partner's newest reply: only the questions they changed, "we had" next to "they say", each with **Use this**, **Change it first** (opens the edit form on All services with those changes filled in) or **Don't use**. On one of the 15 Healthy Working Life grant projects, a change that would remove a grant funding rule (lives in Kirklees, economically inactive, right to work, health condition or disability, the "any health condition or disability" health focus, or an essential answer) is flagged "Check this" for the team to check with the organisation. Nothing is locked: "Use this" uses the whole change. A grant project is a Healthy Working Life service with the first three ticked Essential (`isGrantProject` and `protectedLines` in `site/listing-logic.js`). Other Healthy Working Life services describe their own criteria, so partners can change them. Saving adds the changes used to the service's edit, marked as checked with the partner. Using none of them marks the reply as dealt with (`POST /log/provider-links/<token>/handled`).
- `admin/suggestion.html?id=<feedback id>` checks a suggested service: it matches the organisation to one already listed (so there's no duplicate) and offers to update that record's name and description, lists the things to ask them (answers that disagree or are too short to match on), drafts the email, and then starts the listing under that organisation, marks the suggestion as waiting on them (feedback status "Reviewed") or not added ("Not actioned").
- `admin/organisation.html` lists every organisation; `?id=<organisation id>` (or `?name=`) shows one with everything it runs, down to each time, place and group, where each service is up to (live, verify link sent, partner replied, changes ready) and what's missing, with "Add a service" under it.
- `admin/help.html` is a help page for testers: how to use the finder, scenarios to try, what good looks like, known limits, and a table of the scheme data with overdue entries flagged.
- `admin/services.html` lists every scheme and service, including those not on the live list, with search and filters (live list, team decision, type, level, area, category, health focus, audience, self-referral, review status, confidence, and gaps such as no phone). Each one links to its file on GitHub to edit it. Filters are kept in the address, so a filtered view can be shared as a link, and the list can be downloaded as CSV. Signed in, it's also where the team decides which services are live and edits a service's details (below).
- `admin/log.html` is a shared issues and actions log. Entries are stored on the Worker (one Durable Object), not in the repo, and are protected by the Admin sign-in. Add, filter, search, change status and priority, set an owner, add notes, and download everything as CSV. If the log is empty it offers to load the starter list in `admin/seed-log.json`.
- `admin/suggested-entries.json` holds packs of suggested log entries (for example the data-freshness options). The log page offers to add any whose title isn't already in the log, using the signed-in person's own session, and can append a note to an existing entry. To suggest more entries, add a pack to that file and push.
- `admin/feedback.html` shows the anonymous usage counts and the feedback people sent (below).
- The Admin pages are always deployed with the site. Until November 2026 they were at `/mvp/` and only deployed when the repository variable `MVP_TOOLS` was `true`. That variable is no longer used and can be deleted; the old `/mvp/` addresses redirect to Admin.

### Reviewing which services are live, editing details and adding services

For each service, the development team decides one of four things on the All services page:

- **Include on the live list**: shown on the finder and given to the AI.
- **Needs further review**: kept off the live list until someone checks it. A reason is required.
- **Exclude completely**: kept off the live list for good (closed, out of area, not a service, a duplicate). A reason is required.
- **Planned**: announced or being planned, but not running yet (the Planned services list: filter "Live list: Planned"). Kept off the live list. A reason and when it's expected to start ("Spring 2027" or a date) are required; a "check from" day is optional. From that day the morning reminder email lists it, once, so the team can see whether it has started: if it has, fill in its details and include it; if not, set a later day. A service that already has a firm start date and full details doesn't need to be planned: include it with its `referralsFrom` date, and the AI starts suggesting it 31 days before.

How it works:

1. Sign in on the Admin home page with your sign-in name and passcode (see [One sign-in for Admin](#one-sign-in-for-admin)), then open **All services**.
2. To work through a batch, press **Review queue** (above the list). It shows every service waiting for review (in the data, or new) that has no decision waiting to be applied, one after another, with why it's waiting, the team notes, what the research found and links to its website and full card. Choose with one button, say why, and "Save and go to the next" moves on. This is the place to review new research, rather than a separate spreadsheet that can drift out of step with the data. To work any other way, use the filters: "Team changes: Not yet decided by the team" shows everything nobody has decided on yet.
3. For each service, choose include, further review, exclude or planned, add a reason, and save. Decisions are stored on the Worker with the team log, so everyone sees them straight away, and a changed decision keeps the earlier ones as history. Nothing about a person is stored, only the service, the decision, the reason, the name or initials given and the time.
4. **Editing details.** "Edit details" on any service opens a form with its details: name, contact details, who it's for, areas, categories, eligibility, how to get in, self-referral, what it offers and so on. Boxes still saying "To be completed" are highlighted. Say what changed and why, and tick "I have checked these details are current" if you checked them with the provider or its website (that sets the "last checked" date when applied). Only the fields that differ from the data are saved, with what the data said at the time. The changes show on the service, old and new, until they are applied, and can be discarded. One set of waiting changes is kept per service; editing again replaces it. The Worker checks every value against the same rules as the data (`worker/src/serviceedit.js`, using `data/schema.json`). The id, logo, trigger words (`requiresMention`), HWL flag and listing decision can't be changed this way.
5. **Adding services found by research.** Research goes straight into the data, waiting for review, not into a spreadsheet: `npm run add-research -- --input research.csv --source "web research, December 2026"` turns a CSV of found services into service files (leaving out any that look like one already listed), and they appear in the Review queue once the pull request is merged. See [docs/adding-researched-services.md](docs/adding-researched-services.md).
6. **Adding a new service.** "Add a service" (above the list, once signed in) opens the same form, empty, plus an id for its file (made from the name). Say where the service came from and why it should be added. Before saving, the page checks for a service with the same or a very similar name, or the same web site, and asks you to confirm if it finds one. A new service is listed as **"New: not yet in the data"** (the "Live list" filter has an option for these). The team reviews it exactly like any other: anyone can edit it, decide include, further review or exclude, or discard it. It is stored on the Worker until the team's changes are next applied, when it becomes `data/services/<id>.json`, as "waiting for review" unless the team has already decided. **A new service never goes live without a team decision to include it.**
7. **Applying them.** New services, decisions and edits don't change the live finder by themselves. To apply them, on GitHub go to **Actions > Apply team changes > Run workflow** (tick "Preview only" first to see what would change). It fetches the team's new services, decisions and edits from the Worker, creates a file for each new service, writes the edited details and then each decision, reason, name and date into `data/services/<id>.json`, runs the data check and the Worker tests, and opens a pull request whose description lists every change, with old and new values. Merge that pull request and the deploys rebuild the live list. Until then the page shows "waiting to be applied". Running it again when nothing is new opens nothing.

   One-off setup for the button: in Settings > Secrets and variables > Actions, add a **secret** called `WORKFLOW_KEY` with the same value as the Worker's `WORKFLOW_KEY` (see [One sign-in for Admin](#one-sign-in-for-admin)) (the `WORKER_URL` variable is already there for the Pages deploy). In Settings > Actions > General > Workflow permissions, tick **Allow GitHub Actions to create and approve pull requests**. Pull requests opened by the workflow don't trigger the Checks workflow (GitHub doesn't let one workflow's pull request start another), which is why the workflow runs the same checks itself; both deploys check the data again on merge.

   **Apply changes now (the quick way).** Once it's switched on (below), anyone signed in on the All services page can press **Apply changes now** under the sign-in box. The Worker (`worker/src/applynow.js`) starts this same workflow with `auto_merge` on: if the data check and Worker tests pass, it opens the pull request, merges it straight away and starts both deploys (a merge made by the workflow doesn't start them by itself), so the changes are live on the finder, the AI and the printable directory in about 3 minutes. The page follows the run and says when the changes are live, or that the check failed and nothing changed, with a link to the run. When the run finishes, the page loads the data again so the counts are current. Anything the run couldn't apply (a service chosen for the live list that still says "To be completed", an edit to details someone has changed since, an edit that wouldn't pass the data check, or an organisation or venue change it couldn't make) is listed under the button with the reason and a link to fix it, and isn't counted as waiting. The workflow sends that list to the Worker (`POST /log/apply/report`, with the passcode) and the status includes it for the latest run only. If the check fails nothing is merged, and the team's changes stay saved. The merged pull request stays on GitHub as the record of what changed and who asked. Run from GitHub's Actions tab, the workflow still opens a pull request and waits for you to merge it (unless you tick "Put the changes live straight away").

   This means anyone signed in to Admin can put changes live without a review on GitHub. To switch it off, delete the `GH_ACTIONS_TOKEN` secret: the button disappears and the page goes back to saying "Phil: Actions > Apply team changes".

   One-off setup to switch it on:
   1. On GitHub, create a fine-grained personal access token (your picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token). Resource owner: **Healthy-Working-Life-Kirklees**. Repository access: **Only select repositories** > `service-finder`. Permissions: **Repository permissions > Actions: Read and write**, nothing else. It can start and read workflow runs in this repository only; it can't change code or data itself. Pick an expiry (up to a year) and note when it runs out: the button stops working then, and says GitHub wouldn't start the update. If the organisation needs to approve fine-grained tokens, an owner approves it under the organisation's Settings > Personal access tokens.
   2. In Cloudflare: Workers > hwl-service-finder > Settings > Variables and Secrets > Add, type **Secret**, name `GH_ACTIONS_TOKEN`, value the token. Save and deploy.
   3. "Allow GitHub Actions to create and approve pull requests" (above) needs to be ticked, as it already is for the workflow.

   The repository is the `GH_REPO` variable in `worker/wrangler.toml`.

   The same thing can be run from a copy of the repository: `WORKER_URL=... WORKFLOW_KEY='...' npm run apply-decisions`, or `npm run apply-decisions -- --input <file>` with the file from "Download the team's changes" (add `--dry-run` to preview). It prints the same summary.

   It holds back, and lists in the summary: a new service whose id is already taken, or with the same name and organisation as one already in the data; an edit to a field that has been changed in the data since the edit was made (so nobody's change is overwritten), an edit that wouldn't pass the data check, and a service chosen for the live list whose details still say "To be completed".

### One sign-in for Admin

Each member of the development team has **their own account**: a short sign-in name (such as their initials) and a passcode they chose themselves. You sign in on the Admin home page; the Worker gives that browser tab a sign-in token, and the other Admin pages then open without asking again. Opening any Admin page without signing in takes you to the Admin home to sign in, and then back to that page. The token is kept in that browser tab only (sessionStorage) until it's closed, for 12 hours at most, and "Sign out" in the Admin bar, or on any page, signs you out of all of them and ends the token on the Worker. Everything you do (decisions, edits, new services, log entries, provider links, Apply changes now) is saved under your sign-in name by the Worker, whatever the page sends, so the record of who did what can be relied on. The browser side is `admin/team-auth.js`, loaded in the `<head>` of every Admin page; the Worker side is `worker/src/teamauth.js`.

**Team members page** (`admin/team.html`, team managers only): add someone (their name, sign-in name and level), and send them the one-off **invite link** it shows; they choose their passcode on `admin/join.html` and are signed straight in. A **reset link** stops their old passcode straight away and lets them set a new one. **Switch off** ends their access, and any open sign-in, at once; their name stays on what they did. Links work once, for 7 days, and are shown only when made. There are two levels: team managers can do all of this, team members can use every other Admin page. There must always be at least one team manager, and you can't switch yourself off or reset yourself. Keep at least two team managers, so that one can send the other a reset link: a team manager who forgets their passcode can't reset it themselves. The page keeps a change history (who added, invited, reset, changed or switched off whom, and when), which can be downloaded as CSV. No email addresses are held.

**Security:** passcodes must be at least 12 characters (a few ordinary words together works well), not an obvious one, and not the old shared passcode. They are kept only as a salted PBKDF2 hash: nobody, including team managers, can see one. The hash uses 20,000 rounds, set to fit the Workers Free plan's small CPU allowance per request; on a paid plan, set the `TEAM_HASH_ITERATIONS` variable higher (up to 100,000) and each passcode is hashed again at its owner's next sign-in. Five wrong passcodes for a sign-in name from one connection in 15 minutes lock that name on that connection for 15 minutes, so someone who only knows your sign-in name can't lock you out from elsewhere; fifty for one name across all connections lock it everywhere, and one connection gets twenty whatever the name. Connections are counted by a keyed hash of the IP address (the `IP_HASH_KEY` secret if set, otherwise the Anthropic API key), which can't be turned back into the address, and the counts are deleted once the 15 minutes are over. Invite and reset links and sign-in tokens are long random codes, and only a hash of each is kept. The pages themselves are plain files on GitHub Pages (and the code is public), so the sign-in is a front door rather than a lock: what actually protects the team's data (the log, decisions, edits, feedback and usage) is that the Worker only sends it to someone signed in. The Help page and the list of every service hold nothing that isn't already in the public repository. The Worker checks the sign-in on `/log/*`, `/feedback/*` (reading), `/usage/*` (reading) and `/extract`; it takes it in an `X-Team-Passcode` header, or `X-Feedback-Passcode` for older scripts.

**Kept for:** team members switched off are deleted 12 months later, and change history older than 12 months is deleted, by the daily clear-out. Ended sign-ins and links go the same day.

**The workflow key:** the Apply team changes workflow and the scripts (`apply-decisions`, `feedback-digest`) use the Worker secret `WORKFLOW_KEY`, which isn't anyone's account. It only works from outside a browser, and can only read (and send back the workflow's report). Add it to the Worker (Cloudflare dashboard > Workers & Pages > hwl-service-finder > Settings > Variables and Secrets) and, with the same value, as a GitHub Actions secret (Settings > Secrets and variables > Actions). Use a long random value.

**Switching over from the shared passcode** (`TEAM_PASSCODE`, the one passcode everyone used until December 2026):
1. While `TEAM_PASSCODE` is set it still works: type your name or initials as the sign-in name, with the shared passcode, as before.
2. Signed in that way, open **Team members** and add yourself as a team manager, then open your invite link and set your own passcode. From then on the shared passcode can't manage the team.
3. Add everyone else and send them their invite links. Both ways of signing in work in the meantime.
4. Add the `WORKFLOW_KEY` secret to the Worker and to GitHub (above).
5. Once everyone has signed in with their own passcode, delete `TEAM_PASSCODE` from the Worker and from GitHub (and from the preview Worker, `hwl-service-finder-preview`). The `TEAM_ACCOUNTS = "on"` variable in `worker/wrangler.toml` keeps the Admin section on without it.

The preview Worker has its own team store, so accounts there are separate from the live site's.

Until November 2026 feedback and usage had a separate `FEEDBACK_PASSCODE`. It is no longer used: delete it from the Worker's secrets.

**Switch off:**
1. Set `TEAM_ACCOUNTS` to anything other than "on" in `worker/wrangler.toml` and delete the `TEAM_PASSCODE` secret if it's still there. The log, decision, edit, new-service, feedback-reading and usage-reading routes then return 404 (people can still send feedback).
2. Apply any outstanding new services, decisions and edits first (Actions > Apply team changes), as they are stored with the log.
3. Export the log first if you want to keep it (Download as CSV on the log page).

The log must never hold personal or identifying information.

### Checking a scheme's details with its provider (review links)

A private link lets one named contact at a scheme check everything the Support Finder holds about it and send corrections, without an Admin sign-in and without seeing any other service, the log, feedback or usage.

1. On **All services**, signed in, find the service and press **Send to provider for checking** (under "Check with the provider"). Type the contact's name (just their name, not their email address), choose how long the link works (30 days unless you change it) and press **Make the link**. Only services on the live list can have a link.
2. Press **Copy an email to send** (a ready-written email with the link in it) or **Copy link**, and email it to them yourself. Nothing is emailed from the site.
3. The link opens `provider-check.html` on the Support Finder. The contact sees every detail, including the ones the AI uses for matching that the public never sees (eligibility, what they'd turn someone away for, who they can't support, how to get in), as boxes they can change, in the order organisation, service, contact details and how people get in, who it's for (ticked groups, and eligibility lines each with an "Essential" tick), then what happens, where and when: each project, how it runs, and its sessions (a venue picked from the shared list or written out, days, times, how often). At the end, "Do you run anything else?" adds another project, or opens Suggest a service with the organisation filled in. The questions are the shared listing form (`site/listing-form.js`), the same as the team's form in Admin. They press **Everything is correct**, or change things and press **Send my changes**, with a comment if they like. They can send again while the link works. They can't change the team-only details: level, review cycle, areas, categories, Healthy Working Life funding, map buttons, logo, trigger words, team notes or the listing decision.

**Morning reminders:** every morning (the Worker's cron, 06:40 UTC) the Worker looks for projects and sessions that end, or stop taking referrals, in the next 30 days. If there are any, it emails the team once (the same `FEEDBACK_EMAIL` settings as feedback emails, plus `SITE_URL`), with a fresh 60-day review link for each service and a ready-to-send email to forward to the organisation. Each date is reminded about once. Nothing is emailed to organisations directly. The All services page also flags projects ending within 30 days and those that have closed (Gaps and flags filter).

**Venues:** "Venues" on All services lists every venue (`data/venues.json`) with its ward and the services that use it. The team can rename one, correct its address or postcode (its ward is then looked up again) or combine two records for the same place. Wards and map positions come from the postcode: `scripts/lookup-venues.mjs` asks postcodes.io (the ONS postcode directory; only postcodes are sent) when "Apply team changes" runs, and the **Look up venue wards** workflow does the same on its own.

**Across Kirklees** (`admin/commissioner.html`): the live list as a map (venues on OpenStreetMap, via Leaflet in `admin/vendor/leaflet/`), a weekly timetable, counts by ward and a list, with filters for ward, who it's for, kind of support, day, time of day and how it runs, a "Data still to collect" view, and a spreadsheet download of the timetable. Services by appointment, online or with no venue yet are counted separately, never as a gap.

**Organisations:** "Organisations" on All services lists every organisation record (`data/organisations.json`) with its services. The team can add an overview and website, rename one (the old name is kept as an alias) or combine one into another when it's listed under two names. Nothing is combined automatically. The organisation overview must not mention Healthy Working Life: that is marked on each service (`hwlFunded`), as an organisation may run other work too. These changes wait with the other team changes and are applied by `apply-decisions.mjs`.
4. Their reply shows on the service on All services ("Provider replied" at the top of the card):
   - **All correct:** press **Record as checked with the provider**. That saves a "checked as current" change with no edits, which moves the last-checked date on when applied.
   - **Changes:** they're shown old and new. Press **Review their changes in Edit details** to open the edit form with their changes filled in, adjust anything, and save. It's then an ordinary waiting change. Once a reply has been dealt with, the button goes, so the form isn't opened with older values; use **Edit details**, which shows the listing as it is now.
   Either way nothing reaches the finder until the team's changes are applied (Apply changes now, or Actions > Apply team changes).
5. **Cancel link** stops a link working straight away. Links also stop at their expiry date. Replies are kept for 12 months (see "Retention of staff details" below).

How it works: `worker/src/providerlink.js`. Links and replies are stored with the team log (`LogStore`), so the feature is off unless the Admin section is on, and the links stop working if it's removed. The link's code is a long random string after the `#`, so it isn't sent to GitHub Pages; the Worker only answers for a link that exists, hasn't been cancelled and hasn't expired, and only from the site's own address. Each link takes at most 30 replies. Stored about the contact: the name the team typed in and the name they give when replying, nothing else. Note this on the DTAC form as personal data about provider contacts (work contacts, not people using the finder).

### Updating a service from text or a document

When the team finds new or updated information about a service (a paragraph from its website, an email from the provider, a leaflet, a flyer or a briefing note), they don't have to type it into Edit details field by field.

1. On **All services**, signed in, press **Update from text or a document** on the service.
2. Paste the text, give the address of a web page about it (the Worker fetches the page; some sites, such as Facebook, refuse, so paste their text or upload a screenshot), choose a document, or any mix of these. Documents can be a PDF (up to 5 MB), a Word document (.docx), or a photo or screenshot (JPEG, PNG, GIF or WebP; large photos are made smaller in the browser first). Optionally say where it's from ("Provider leaflet, Dec 2026"). Press **Read it and suggest changes**.
3. Claude reads it against the listing (including any changes already waiting) and suggests changes, each shown old and new with the line it came from, and ticked. Anything it couldn't turn into a change (a social media name with no web address, a session with no time, a new organisation name) is listed under **Couldn't use**, with the reason. If it may be about a different service, it says so.
4. Untick anything you don't want and press **Put the ticked changes into Edit details**. The edit form opens with them filled in and marked, and "What changed and why" says where they came from. Check them, adjust anything and save. It's then an ordinary waiting change, applied with the others.

Nothing is saved before step 4, and Claude can't change the team-only details (level, review cycle, notes, logo, where the answers came from), the organisation's name or the id. Every suggestion goes through the same check as an edit first (`worker/src/serviceedit.js`), and venues must be ones already in the data or written out with a full postcode.

How it works: the page (`admin/services.js`, with `site/extract-files.js` for documents: Word files are turned into text in the browser) sends the service, the venue list, the text and the file to the Worker's `/extract` route (`worker/src/extract.js`), with the Admin sign-in. The Worker sends them to Claude (`ANTHROPIC_MODEL`, or `EXTRACT_MODEL` if set) with the schema and `docs/data-dictionary.md`, checks what comes back and returns the suggestions. The file is streamed straight through to Anthropic, so a large PDF doesn't use the Worker's CPU time. Nothing is stored; the AI tokens are added to the usage totals as Admin test use. Please leave anything about the people who use the service out of what you paste.

### Retention of staff details

The team store holds staff details: team members' names or initials on Admin actions, and provider contacts' names on review links. They are kept for 12 months by default (to be confirmed in the DPIA). Each morning, after the reminders, the Worker's scheduled run clears out (`purge()` in `worker/src/teamlog.js`):

- review links with no activity (made, cancelled, replied to or dealt with) for 12 months, with their contact's name and replies; on links still in use, replies older than 12 months;
- team log items that are Done or Won't do and haven't changed for 12 months; on other items, updates older than 12 months;
- history entries older than 12 months on decisions and waiting changes (the current decision or change stays, as it is the live state);
- morning reminder marks older than 12 months.

Open log items and each service's current decision are kept because they are work in hand. Suggestions sent with "Suggest a service" are feedback entries, so they follow the feedback retention (12 months). To change the period, change `RETENTION_MONTHS` in `worker/src/teamlog.js`.

## Anonymous usage counts

The Worker keeps **daily tallies only**, for the review team to see how the finder is used: page visits, conversations started, searches (and whether they found services, found none, asked a question or showed urgent support), which services were shown, which links on a card were opened (referral, website, phone, email, directions, map), "Copy details", Listen, text size and high contrast, "other options", and the answers to "Did you get in touch?". The code is `worker/src/usage.js` (Worker) and `site/usage.js` (page).

**What is not collected:** IP addresses, any user or session id, cookies or browser storage, times of day, browser details, or anything anyone typed. Each count is just a date, the kind of event, and where relevant a scheme id, the kind of link or answer, the page language and "who is this for". The Worker checks every event against fixed lists and the scheme ids and rejects anything else. Searches are counted by the Worker itself when it answers, not by the page. The privacy note under the chat box says these counts are kept.

**AI token use and cost (for the pilot budget):** the Worker also adds up, per day and per model, the AI calls it made and the tokens Anthropic reports for them (input, output, cache reads and cache writes), plus a count of searches where the AI call failed (`ai-error`). These are daily totals only and can't be linked to a search or a person. The Feedback and usage page turns them into an estimated cost, cost per conversation and per search, and how much of the input came from the cheaper prompt cache. The prices are in `PRICES` at the top of `admin/usage-view.js` (Anthropic list prices, US dollars); update them if Anthropic's prices or the model change. It's an estimate for trends: the Anthropic Console's Cost page (KHWL organisation, filtered by workspace) is the official figure. In the CSV export the token totals are rows with event `ai-calls`, `ai-input-tokens`, `ai-output-tokens`, `ai-cache-read-tokens` and `ai-cache-write-tokens`, and the model in the detail column.

**Unique users:** the site deliberately doesn't recognise returning visitors, so it can't count unique people. "Conversations started" (a first message) is the nearest honest measure; "page visits" counts every page load.

**"Did you get in touch?":** when someone comes back to the page after opening a card's referral, website, phone or email link, that card asks (once) "Did you get in touch with ...?" (staff: "Did you make a referral to ...?") with Yes / Not yet / No. Nothing stops them on the way out.

**Where and how long:** its own Durable Object (`UsageStore`, binding `USAGE_STORE`). Tallies older than 24 months are deleted. A daily cap (`MAX_USAGE_PER_DAY`, 20,000 by default) and a per-address limit (`USAGE_LIMITER`, 60 a minute) stop the counts being flooded.

**Reading:** on the Feedback and usage page, signed in to Admin, or `GET /usage/days` (optionally `?since=YYYY-MM-DD`) and `GET /usage/export.csv` with the workflow key (`WORKFLOW_KEY`) in an `X-Team-Passcode` header, from a script.

**Switch off:** set `USAGE_ENABLED` in `worker/wrangler.toml` to `"false"` and merge. The page then sends nothing.

**Live testing period:** the Feedback and usage page opens on "Since partner testing started (13 Nov 2026)", so the development team's testing before then (including the tests on the live site up to 12 Nov) is hidden from the usage counts and the feedback. Nothing was deleted: "Everything, including development testing" shows it all, including the AI cost figures (which only start from when token tracking went live, so they don't cover all the early testing). To change the date, change `data-since` on that option in `admin/feedback.html`.

**Admin test mode (testing without counting):** on the Admin home page, "Open the finder in test mode" marks the browser tab (sessionStorage `hwlTeamTest`, alongside the Admin sign-in) and opens the finder with a purple "Test mode" bar and a "Stop test mode" button (`site/team-test.js`). In test mode the page sends the tab's Admin sign-in (its sign-in token) with each search (`X-Team-Test` header), usage event (a `t` field) and piece of feedback (`X-Team-Test` header). The Worker checks it is a current sign-in (`isTeamTest` in `worker/src/feedback.js`) and then keeps the counts and AI tokens in separate daily tallies (`t:` records rather than `d:` in `UsageStore`) and labels the feedback `team: true`. A wrong or missing passcode is simply counted as real use, so nobody outside the team can hide their use. On the Feedback and usage page, "Whose use" switches between "Delivery partners and the public" and "Admin team testing"; the real-use view also notes the AI cost of team testing in the same period. Read them with `GET /usage/days?source=team` and `GET /usage/export.csv?source=team`. Test-mode feedback is marked "Team test", its email subject says `[team test]`, and the weekly digest leaves it out. Test searches still use AI credit and still count towards the rate limits and daily cap. Test mode ends when the tab closes, on "Stop test mode", or on signing out of Admin.

## User feedback

People who use the finder are often the first to notice that a listing is out of date, and coaches and frontline staff know services we haven't heard of. The page gives them three short ways to tell us:

1. **"Report a problem with this listing"** at the bottom of every scheme card. Tick boxes for what's wrong (closed, wrong contact details, wrong eligibility, no reply, not in my area, something useful missing, something else) and an optional comment.
2. **"Was this helpful?"** with Yes and No under every reply that shows cards. Not under urgent support replies or replies that ask questions. No opens a few tick boxes; "It missed a service I know about" opens the form below.
3. **"Know a service that should be here? Tell us"** under every result reply. In staff mode it says "Do you refer people to a service that isn't listed? Tell us". It asks about a service that isn't listed, a kind of support someone looked for and couldn't find (a category and an area), or something else.
4. **"Suggest a service"** in the header bar, so it can be used at any time (an icon button at phone width). It opens the same form in a panel at the top of the page, with nothing chosen. "What's missing?" is a choice of one: a service, a kind of support, or something else. It is not in the emergency footer. At laptop widths (about 1150 to 1500 pixels) the logo is a little smaller, "Text size" is read out but not shown, and below 1300 pixels the high contrast button shows its icon only, so the logo and all the header buttons fit on one line.

**Suggesting a service:** three things are needed: whether the person is from the service or suggesting it, the service's name, and the organisation that runs it. The form first asks only "Are you from this service, or suggesting it?"; nothing else shows until they answer, and the Worker refuses a suggestion without all three. The two names are labelled "(mandatory)"; if either is left empty, the form puts a red box and "This is mandatory" on it and jumps back to the first one. Nothing on the form is labelled "optional". Someone **suggesting** a service sees five boxes (name of the service, name of organisation, website, phone number, area it covers), then "Know more about it? Add what you know (optional)", folded and closed until they open it, with the other listing questions. Someone **from the service** sees a prompt to fill in as much as they can, then the full questionnaire in five sections, in the order of a listing: About the service (name, organisation, website, what it does, what happens and where, running now, dates); Who it's for (who it is for, age range, who can use it with two examples, who it isn't for, whether a health condition is needed, and "Which conditions?" when they choose "Yes, a specific condition", kinds of support); Where it runs (area, area covered, addresses, online or phone only); Contact and referral (phone, email, social media, how to get referred, self-referral, cost, languages, work experience or volunteering); And finally (permission to use the logo, an optional work contact name). The same boxes are moved between the two layouts, so nothing typed is lost if someone changes their answer.

**"Fill this in for me":** someone suggesting a service (not from it) can open "Fill this in for me (optional)" above the boxes, and give a web address, some text or a leaflet (a PDF up to 5 MB, a Word document or a photo). Claude reads it and fills in the service's name, the organisation, website, phone, email, the area (only one of the form's areas) and a line about what it offers (in the comment box, if it's empty). Filled answers are highlighted; the person checks them and sends the suggestion as usual. Nothing goes to the team from here and nothing is kept. How it works: the page (`site/feedback.js`, with `site/extract-files.js` for documents) sends the text, web address and file to the Worker's `/suggest/read` route (`worker/src/suggestread.js`, using `worker/src/reading.js` like Admin's "Update from text or a document"). It only works while feedback is on, only from the site's own address, within the feedback rate limit (5 a minute per IP), and each use counts towards the chat's daily limit (`MAX_PER_DAY`). The Worker fetches web pages itself (ordinary public addresses only, 1.5 MB at most, 15 seconds); some sites, such as Facebook, refuse, and the form then asks for the text instead. The model is `ANTHROPIC_MODEL`, or `SUGGEST_READ_MODEL` if set.

**"Fill this in for me" on the service form:** someone **from** the service gets the same option at the top of the service form (`site/suggest.html`, `site/suggest.js`). They give a web address, some text or a leaflet, and Claude fills in as much of the whole form as it supports, starting from what they've typed: the service and organisation, who it's for, eligibility, contact details, how to get in, and activities with places and times. Filled answers are marked "Filled in for you", a note says how many were filled and lists anything that couldn't be (with the reason), and the answers are saved as the draft. They check every part and send as usual. It uses the Worker's `/suggest/fill` route (`handlePublicFill` in `worker/src/extract.js`): the same instructions, schema and checks as Admin's "Update from text or a document", limited to the fields the service form asks (no team-only ones), with the same public limits as above (feedback on, the site's own address, the feedback rate limit, the daily limit).

**From suggestion to listing:** suggestions show in full on the Feedback and usage page, which can filter to "Services sent in by the service itself" or "Services suggested by someone who knows them". **Start a new listing from this** opens "Add a service" on All services with the boxes filled in from the suggestion (name, organisation, website, contact details, who it's for, the project and its dates, eligibility, areas, categories, self-referral and so on) and a note saying where it came from and what to check. The details pass through this browser tab only and are removed as soon as the form opens; the contact name is never passed on. The team checks everything with the service and finishes the listing; it is added for review like any other, never put live automatically. If the person said it's a new project of a service already listed, the button reads **Add this project to …** and opens that service's edit form with the project added under Projects, to check and save.

The code is in `site/feedback.js` (the page) and `worker/src/feedback.js` (the Worker). The wording is in `site/i18n.js` (the `fb...` keys).

During the pilot there is a fourth, fuller form for testers:

4. **"Give pilot feedback"**, a band near the top of the page with a button that opens the form. It asks which best describes the feedback (found something useful, missed a service, suggested something unsuitable, hard to use, something broken, an idea, something else), what happened (required, up to 1,500 characters), whether they or the person went on to contact a suggested service, how easy the tool was to use this time (1 to 5), and, only if they tick "Yes, you can contact me", their name and work email. It also sends the ids of the schemes in the latest reply (never what was typed), so we know what they were shown. It is English only, like the Admin pages. It appears only when `PILOT_FEEDBACK` is `"true"`, which is set in `[vars]` in `worker/wrangler.toml`. To hide it after the pilot, change it to `"false"` and merge. Testers can send as many as they like: feedback is ongoing, not a survey at the end.

**What is collected:** which kind of feedback it is, the date (no time), the scheme id (and the date the listing shown had last been checked), or the ids of the schemes shown in a reply, the boxes ticked, a comment of up to 300 characters, the details of a suggested service (including the service's own phone, email and address, and an optional work contact name for someone from the service), the categories and area of a gap, the page's mode and language, and whether anything was removed from the text. Each entry also has a status (`New`, `Reviewed`, `Actioned`, `Not actioned`) and a reviewer note.

**What is deliberately not collected:** any of the conversation (no messages, no "what I have understood", nothing the AI wrote), IP addresses, browser details, times of day, or the names or contact details of the people using the finder. The page asks people not to include names, contact details or anything about their own situation. Even so, email addresses, UK phone numbers, UK postcodes and National Insurance numbers are replaced with `[removed]` in the comment and the suggested service's name, first in the page before sending (the page tells the person it will do this) and again in the Worker before storing. The patterns are `REDACT_PATTERNS` in `worker/src/feedback.js`, with a copy in `site/feedback.js`; the tests check the two match. They can't catch everything (a person's name, for example), so read comments with that in mind. A suggested service's contact details are kept as written, since they are the service's own work details; the form asks people not to give anyone's personal details. The page still stores nothing in the browser: no cookies, no local storage, no analytics. The one exception is a pilot tester's own name and work email, kept only when they tick "Yes, you can contact me". Those are about the tester, not anyone they were helping, and are not removed. They show on the review page and in the CSV, but not in the digest.

**Protection:** sending feedback has the same checks as the chat: the Pages origin only, a 4 KB size limit (16 KB for a "what's missing" entry, so a full service suggestion fits), 5 a minute from one address (`FEEDBACK_LIMITER`), and a global cap of `MAX_FEEDBACK_PER_DAY` a day (300 by default, in `worker/wrangler.toml`). The Worker checks every value against fixed lists and the data (scheme ids, areas and categories), and rejects anything else.

**Where it is stored:** its own Durable Object (`FeedbackStore`, binding `FEEDBACK_STORE`), separate from the team log, so it keeps working when the log is switched off for the wider test.

**Retention:** entries older than 12 months are deleted. The check runs every time feedback is written or read.

**Switch on and off:** feedback is on unless `FEEDBACK_ENABLED` in `worker/wrangler.toml` is `"false"`. To switch it off, change it to `"false"` and merge (the Worker redeploys). Sending then returns 404, `/health` says `feedback: false`, and the page hides all the feedback links. Change it back to `"true"` to switch it on again. Entries already stored are kept, and can still be read.

**Feedback emails:** each new entry, apart from a plain "Yes, it was helpful", is also emailed to the admins after it is stored, with a link to the review page. The email holds only what was stored (with personal details already removed) plus scheme names, and replying to a pilot entry goes straight to the tester if they asked to be contacted. A failed email never loses the feedback. The code is `worker/src/notify.js`. It needs three things: the `FEEDBACK_EMAIL` binding and `FEEDBACK_EMAIL_FROM` (a feedback@ address on the site's domain), both in `worker/wrangler.toml`, and the `FEEDBACK_EMAIL_TO` **secret**: the admins' addresses, comma-separated. It is a secret so personal addresses stay out of this public repo. If any of the three is missing, nothing is sent. The same list gets the daily limit warnings: one email at 80% of `MAX_PER_DAY` and one when it is reached, each once a day, with only the numbers (`notifyLimit`).

The emails go straight to the admins' own addresses, not to the shared admin mailbox. Sending to **verified destination addresses** is free on the Workers Free plan, even with only Email Routing switched on; sending anywhere else needs Email Sending, which is only on Workers Paid. One-off setup in Cloudflare:

1. Email Service > Email Routing > Destination addresses: add each admin's address. Each admin clicks the link in Cloudflare's verification email.
2. Workers & Pages > hwl-service-finder > Settings > Variables and Secrets: add a **secret** called `FEEDBACK_EMAIL_TO` with the addresses, comma-separated (for example `first@example.org,second@example.org`).
3. Send a test from the "Give pilot feedback" form on the live page, and check it arrives for everyone (and isn't in spam).

To add or remove an admin, verify the new address (step 1) and edit the secret. To stop emails without touching feedback, delete the secret.

**The Feedback and usage page (for the development team):** `admin/feedback.html`, linked from the Admin home page. The top part shows the anonymous usage counts with charts (see [Anonymous usage counts](#anonymous-usage-counts)); the rest is the feedback. Like the other Admin pages it needs an Admin sign-in. It shows, for the last 7, 30 or 90 days or everything: how many people said results were helpful (split by who it was for and by language), why people said No, which services have problem reports, and what people said was missing. Below that is the feedback to read (plain "Yes" answers are hidden by default), with a status and a reviewer note on each entry, and a button to download everything as CSV. The code is `admin/feedback.js`; it uses the same routes as below, so the Worker needs no change.

**Reading the feedback:** needs an Admin sign-in, or the workflow key from a script (see [One sign-in for Admin](#one-sign-in-for-admin)). Without it the read routes return 404, but people can still send feedback. The routes, with the passcode in an `X-Team-Passcode` header:

- `GET /feedback/items`, optionally `?status=New` and `?since=YYYY-MM-DD`
- `PATCH /feedback/items/<id>` with `{"status": "Actioned", "note": "Fixed in PR 23"}`
- `GET /feedback/export.csv`

**The digest:** a Markdown summary of the `New` entries, for the weekly triage (and later for the maintenance agent). It only reads; it changes nothing.

    WORKER_URL=https://hwl-service-finder.<subdomain>.workers.dev WORKFLOW_KEY='...' npm run feedback-digest > digest.md

It has two parts. **What's wrong**: reports grouped by scheme, most reported first, with the reasons, the comments and the path to the scheme's file, and schemes with 2 or more reports in 30 days flagged at the top. **What's missing**: suggested services (grouped and counted, and checked against the names and websites of existing schemes, with likely duplicates marked), listings missing useful details, and the kinds of support people couldn't find, counted by category and area and compared with how many open schemes the data has for each category, so thin areas stand out. Then a count of Yes and No by mode and language. `--input <file>` works from a saved copy of `/feedback/items` instead.

**Weekly triage:**

1. Run the digest.
2. Decide what to do with each entry. Check the details with the service or its website; feedback is a lead, not a fact.
3. For a problem with a listing, change `data/services/<id>.json` (and its `lastUpdated` and `provenance`) in a pull request. For a suggested service, research it, and if it checks out add a new scheme file in a pull request (see `docs/data-dictionary.md`). Nothing is ever applied to the data automatically.
4. On the Feedback and usage page, mark each entry `Actioned` (with the pull request in the note) or `Not actioned` (with the reason), or `Reviewed` if it needs more time. (The workflow key can only read, so this isn't done from a script.)

**Before the wider test, the information governance lead should review this approach** (what is collected, the removal of personal details, the 12-month retention, and who has Admin access: see the Team members page).

## Hidden from search engines during the pilot

While the pilot runs, the site is kept out of Google and other search engines in two ways:

1. **A tag on every page.** `<meta name="robots" content="noindex, nofollow">` is in `site/index.html`, `site/changes.html`, the printable directory (built by `scripts/build-print.mjs`), every Admin page and the old `/mvp/` redirect pages (written by `.github/workflows/pages.yml`).
2. **A Cloudflare header on everything else.** Files that can't carry a tag, such as `services.json`, images and fonts, get an `X-Robots-Tag: noindex, nofollow` header from a Cloudflare rule: dashboard > the site's domain > Rules > Response Header Transform Rules > "Pilot – hide from search engines". This only works because the site's DNS records (the four `A` records and the `www` CNAME) are **Proxied** (orange cloud). SSL/TLS mode must stay on Full, not Flexible, or GitHub Pages gives a "too many redirects" error.

There is no `robots.txt`, on purpose: blocking crawlers there would stop them seeing the noindex tag.

To check: search Google for `site:` followed by the site's domain. If anything shows up, use the Removals tool in Google Search Console.

### At go-live

When the Support Finder is launched publicly and should appear in search results:

- [ ] Remove the robots meta tag from `site/index.html` and `site/changes.html`.
- [ ] Remove it from the printable directory in `scripts/build-print.mjs` (the `<meta name="robots" ...>` line in the `SITE_DIR` page).
- [ ] Turn off or delete the "Pilot – hide from search engines" rule in Cloudflare.
- [ ] **Keep** the tag on the Admin pages and the `/mvp/` redirects. Those should never be in search results.
- [ ] Leave the DNS records Proxied.
- [ ] Optional: register the site in Google Search Console and submit the main page, so it's picked up sooner.

## Tests

    npm run check-data             # the scheme data
    node worker/test/logic.mjs     # Worker logic, offline (model handling, guards, crisis backstop, team log, feedback, digest)
    bash test/run-ui.sh            # headless-browser test of the main page, the Admin pages and the feedback forms (Docker, or a local Playwright)
    python3 worker/test/live_chat.py   # real conversations against the live Worker (spends a few pence)

