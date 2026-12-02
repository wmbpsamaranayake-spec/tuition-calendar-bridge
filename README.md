# Tuition Calendar Bridge

Express + MongoDB server (hosted on Render) that serves:

- `/app` – the team operations dashboard
- `/app/calls.html` – **Enrolment Call Desk** for the coordinator
- `/` – status page / Google Calendar connect

## Enrolment Call Desk

Registrations collected in a Google Sheet are pulled into the app automatically.
The coordinator opens `/app/calls.html` (phone or laptop), taps **Call** or **WhatsApp**,
and records the outcome: *No answer*, *Call back*, *Enrolled* or *Not interested*, plus a note.

- The server checks the sheet every `SHEET_POLL_SECONDS` (default 60). New rows show up within about a minute.
- **Subjects needed**: each registration has subject buttons. Tapping one saves straight away; "Other subject" adds a one-off subject for that student. Every logged call records the subjects selected at that moment, and the CSV export has a *Subjects selected* column. Admins can change the button list with **Edit subject list** (or set `SUBJECTS="Maths,Science,…"` on the server for the starting list).
- **Thank-you on WhatsApp**: cards marked *Enrolled* or *Call back* get a **💬 Send thank-you on WhatsApp** button. It opens WhatsApp with a message filled in for that parent (`{parent}`, `{student}`, `{subjects}`, `{caller}`), including the referral offer and links, and records who sent it and when (also in the CSV). Admins edit the message with **✏️ Thank-you message**.
- The page refreshes every 20 s. New registrations trigger a sound, a red banner, a browser notification (after tapping **Turn on alerts**) and a count in the tab title.
- Call status and notes are stored in MongoDB (`leads` collection), **not** in the sheet, so editing or re-sorting the sheet never loses the coordinator's work. **⬇ CSV** exports the sheet columns with the call outcomes.
- Each row is identified by its `Timestamp` + phone column (Google Forms add `Timestamp` automatically). Phone numbers are compared by their last 9 digits, so re-formatting a number in the sheet (`0771234567` → `+94 77 123 4567`) does not create a duplicate; any duplicates that already exist are merged on the next sync, keeping all call history, notes and subjects. Override the identifying columns with `SHEET_KEY_COLUMNS`.
- Student name, parent name and phone columns are auto-detected from header names (`Student Name`, `Parent`, `WhatsApp`/`Mobile`/`Phone`/`Contact`). Override with `SHEET_NAME_COLUMN` / `SHEET_PHONE_COLUMN` if needed.

### Connect the sheet (choose one)

**Option A – Service account (recommended, the sheet stays private)**

1. In Google Cloud Console: create a project → enable **Google Sheets API** → create a **Service account** → *Keys* → *Add key* → JSON.
2. Share the Google Sheet with the service account's email (`…@….iam.gserviceaccount.com`) as **Viewer**.
3. In Render → Environment, add:
   - `SHEET_ID` = the long id in the sheet URL (`/spreadsheets/d/<SHEET_ID>/edit`)
   - `GOOGLE_SERVICE_ACCOUNT_JSON` = the whole JSON key file contents
   - optional `SHEET_RANGE` = tab name, e.g. `Form Responses 1` (default: first tab)

**Option B – Published CSV (quickest, but anyone with the link can read it)**

File → Share → **Publish to web** → choose the tab → *Comma-separated values* → Publish.
Set `SHEET_CSV_URL` to that link.

### Access control

Set `COORDINATOR_PIN` to require a PIN on the call desk (it holds parents' phone numbers).
Each device asks for the PIN once.

### All environment variables

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI`, `DB_NAME` | Database (existing) |
| `SHEET_ID` + `GOOGLE_SERVICE_ACCOUNT_JSON` | Private sheet access (option A) |
| `SHEET_CSV_URL` | Published CSV access (option B) |
| `SHEET_RANGE` | Tab name for option A |
| `SHEET_POLL_SECONDS` | Sheet check interval, min 15, default 60 |
| `SHEET_KEY_COLUMNS` | Comma-separated columns that identify a row |
| `SHEET_NAME_COLUMN`, `SHEET_PHONE_COLUMN`, `SHEET_LANGUAGE_COLUMN` | Override detected columns (language = the parent's preferred language for updates; found automatically from a heading containing "language") |
| `COORDINATOR_PIN` | PIN for the call desk |
| `SUBJECTS` | Starting subject buttons, comma-separated (admins can edit them in the page) |
