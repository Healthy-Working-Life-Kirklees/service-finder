# Adding services found by research

New services found by research go **straight into the data, waiting for review**. The development team then decides on them in the **Review queue** on the All services page (Admin). There's no separate spreadsheet to keep in step with the site: the site is the one place the list lives.

## The route

1. **Research.** Save what was found as a CSV (or JSON) file, one service per row, with these columns. Only Service and Organisation are required; leave a column blank rather than guess.

   | Column | What goes in it |
   | --- | --- |
   | Level | Local, Regional or National |
   | Service | The service's name, as the provider writes it |
   | Organisation | Who runs it |
   | Categories | Separated by `;`, from the list in `data/schema.json` (others are kept in the notes) |
   | What it does | One or two plain sentences |
   | Who it's for | As the provider says |
   | How to access | Self-referral, referral, phone, form… |
   | Web page | The service's own page |
   | Phone, Email | From the provider's own page only |
   | Where | Places and venues (Kirklees towns become its areas) |
   | Cost, Languages | If stated |
   | Evidence it's current | What shows it's running now, with a date |
   | Confidence | High, Medium or Low |
   | Source checked | The page the details came from |
   | Found via | Web research, a directory's name, a partner… |

2. **Add it to the data.** From the repository:

       npm run add-research -- --input research.csv --source "web research, December 2026"

   Add `--dry-run` first to see what would happen. Each row becomes `data/services/<id>.json`, marked "waiting for review", with where it came from in `provenance`. New organisations are added to `data/organisations.json`. What the research didn't find says "To be completed".

3. **Duplicates are left out.** A row with the same name, web page or phone number as a service already listed (or as another row) isn't added; the script says which service it matches. If it really is different, add it with "Add a service" on the All services page, or run again with `--allow-duplicates`. Running the same file again doesn't add anything twice.

4. **Pull request.** Open a pull request with the files and the script's summary. Merging it publishes nothing to the finder: the services are all "waiting for review".

5. **Decide.** On the All services page, press **Review queue**. Each new service shows why it's waiting, what the research found and a link to its page. Include, further review, exclude or planned, with a reason. Fill in anything still "To be completed" on its card first if it's to go live. "Apply changes now" puts the decisions live.

## Why not a spreadsheet

The October 2026 research went into spreadsheets (v2 in Google Drive, v3 on a laptop) and was reviewed there. The sheets and the site then drifted apart, and nobody could tell which was current. Since December 2026 the data is the only list. Old research spreadsheets are history, not a source.
