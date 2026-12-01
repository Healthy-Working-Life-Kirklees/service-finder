---
name: add-researched-services
description: Research new work-and-health services for the Support Finder and add them to the data as "waiting for review", for the team's Review queue. Use instead of producing a research spreadsheet.
---

# Add researched services to the Support Finder

Use this when asked to find, research or add new services for the Healthy Working Life Support Finder. The output is **files in the data, waiting for review, in a pull request**, never a spreadsheet for the team to review separately. `docs/adding-researched-services.md` is the full guide.

## 1. Research

- Search the provider's own pages first. Directories (Kirklees Community Directory, NHS, GOV.UK, MECC Link, the DWP District Provision Tool) are for finding services; take details from the provider.
- Never take phone numbers, emails or eligibility from aggregators, forums or AI summaries. Leave a column blank rather than guess. "To be completed" is better than wrong.
- Before writing a row, search `data/services/` for the service (name, web page, phone). The script also checks, but a service under a different name won't be caught.
- Closed services, crisis lines and directories don't go in. Report them in the pull request instead.

## 2. Write the CSV

Use the columns in `docs/adding-researched-services.md` (Level, Service, Organisation, Categories, What it does, Who it's for, How to access, Web page, Phone, Email, Where, Cost, Languages, Evidence it's current, Confidence, Source checked, Found via). Categories from `data/schema.json`, separated by `;`. Evidence says what shows it's current, with a date. Plain UK English, as the provider describes it: don't tidy names or eligibility.

## 3. Add, check, open a pull request

    npm run add-research -- --input <file>.csv --source "<what the research was, e.g. web research, January 2027>" --dry-run
    npm run add-research -- --input <file>.csv --source "<same>"
    npm run check-data
    node worker/test/logic.mjs

Don't commit the CSV. Open a pull request on a `data/research-<date>` branch with the script's summary, the rows left out as duplicates and why, and anything found closed. Tell the person the services will be in the Review queue on the All services page once it's merged, and that none goes live without a team decision.
