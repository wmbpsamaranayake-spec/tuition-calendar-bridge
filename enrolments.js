// Enrolment call-desk: pulls registration rows from a Google Sheet,
// stores them as "leads" in MongoDB, and lets the coordinator log calls.
//
// Sheet access (pick one):
//   GOOGLE_SERVICE_ACCOUNT_JSON + SHEET_ID  (private sheet shared with the service account; recommended)
//   SHEET_CSV_URL                           (File > Share > Publish to web > CSV link)
// Optional:
//   SHEET_RANGE          e.g. "Form Responses 1"  (default: first tab)
//   SHEET_KEY_COLUMNS    columns that uniquely identify a row (default: Timestamp + phone column)
//   SHEET_NAME_COLUMN / SHEET_PHONE_COLUMN / SHEET_LANGUAGE_COLUMN   override auto-detected columns
//   SHEET_POLL_SECONDS   default 60
//   COORDINATOR_PIN      if set, the call desk asks for this PIN

const crypto = require('crypto');
const { google } = require('googleapis');

const STATUSES = ['new', 'no_answer', 'call_back', 'enrolled', 'not_interested'];

// Starting subject list for the call desk. Admins can change it from the page
// (stored in the `settings` collection), or set SUBJECTS="Maths,Science,..." on the server.
const DEFAULT_SUBJECTS = (process.env.SUBJECTS ||
  'English Language,Literature,Math,Science,ICT,Commerce')
  .split(',').map(s => s.trim()).filter(Boolean);

// WhatsApp thank-you message for interested parents. Admins edit it on the
// call desk; placeholders: {parent} {student} {subjects} {caller}.
// A line whose placeholder is empty for a student is left out.
const DEFAULT_THANKYOU = `Dear {parent},

Thank you for speaking with us today and for your interest in eMentors classes for {student}! 🙏
📚 Subjects discussed: {subjects}

🎁 *Refer a friend – you both benefit!*
[Write the referral offer here, e.g. "When a friend joins and mentions {student}'s name, you both get 10% off next month's fee."]

🔗 *Useful links*
• Register: [registration link]
• Class timetable: [timetable link]
• Follow us: [Facebook / Instagram link]

Please share this message with friends and family who may be interested. If you have any questions, just reply here – we're happy to help. 😊

Warm regards,
{caller}
eMentors`;

function cleanSubjects(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const v of list) {
    const t = String(v || '').trim().slice(0, 60);
    if (t && !out.some(o => o.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out.slice(0, 60);
}

function sha(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

// Minimal RFC-4180 CSV parser (handles quotes, commas and newlines in fields).
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', i = 0, q = false;
  while (i < text.length) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
    i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function fetchSheetRows() {
  const { SHEET_CSV_URL, SHEET_ID, GOOGLE_SERVICE_ACCOUNT_JSON, SHEET_RANGE } = process.env;
  if (SHEET_ID && GOOGLE_SERVICE_ACCOUNT_JSON) {
    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
    const sheets = google.sheets({ version: 'v4', auth });
    let range = SHEET_RANGE;
    if (!range) {
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties.title' });
      range = meta.data.sheets[0].properties.title;
    }
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range });
    return res.data.values || [];
  }
  if (SHEET_CSV_URL) {
    const res = await fetch(SHEET_CSV_URL, { redirect: 'follow' });
    if (!res.ok) throw new Error('CSV fetch failed: HTTP ' + res.status);
    return parseCsv(await res.text());
  }
  return null; // not configured
}

function findColumn(headers, override, patterns) {
  if (override) {
    const hit = headers.find(h => h.toLowerCase() === override.toLowerCase());
    if (hit) return hit;
  }
  for (const p of patterns) {
    const hit = headers.find(h => p.test(h));
    if (hit) return hit;
  }
  return null;
}

function detectColumns(headers) {
  return {
    name: findColumn(headers, process.env.SHEET_NAME_COLUMN, [
      /student.*name/i, /child.*name/i, /^name$/i, /full\s*name/i, /name/i
    ]),
    parent: findColumn(headers, null, [/parent.*name/i, /guardian.*name/i, /parent/i, /guardian/i]),
    phone: findColumn(headers, process.env.SHEET_PHONE_COLUMN, [
      /whats\s*app/i, /mobile/i, /phone/i, /contact/i, /tel/i
    ]),
    timestamp: findColumn(headers, null, [/^timestamp$/i, /submitted/i, /date/i]),
    // Language the parent wants updates in (e.g. "Preferred language for updates").
    language: findColumn(headers, process.env.SHEET_LANGUAGE_COLUMN, [
      /update.*language|language.*update/i, /preferred.*language/i, /language/i
    ])
  };
}

// Compare phone numbers by their last 9 digits, so re-formatting a number
// (0771234567 / 077 123 4567 / +94 77 123 4567) doesn't create a new student.
function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 9 ? d.slice(-9) : d;
}

function rowKey(obj, headers, cols) {
  const keyCols = process.env.SHEET_KEY_COLUMNS
    ? process.env.SHEET_KEY_COLUMNS.split(',').map(s => s.trim()).filter(Boolean)
    : [cols.timestamp, cols.phone].filter(Boolean);
  const val = c => (c === cols.phone ? normPhone(obj[c]) : String(obj[c] || '').trim().toLowerCase());
  const vals = keyCols.length ? keyCols.map(val) : headers.map(val);
  return 'v2:' + sha(vals.join('|'));
}

// How much coordinator work a lead holds — the busiest copy survives a merge.
const activity = l =>
  (l.callLog || []).length * 10 + (l.status && l.status !== 'new' ? 5 : 0) + (l.subjects || []).length;

// Re-key stored leads with the current rule and merge any that now collide
// (e.g. the same registration saved twice before and after fixing a phone number).
async function mergeDuplicates(leads, headers, cols) {
  const all = await leads.find({}).toArray();
  const groups = new Map();
  for (const l of all) {
    const k = rowKey(l.data || {}, headers, cols);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  let merged = 0;
  for (const [k, group] of groups) {
    if (group.length === 1 && group[0].key === k) continue;
    // Busiest copy wins; on a tie the oldest one (so no "new registration" alert fires).
    group.sort((a, b) => activity(b) - activity(a) || new Date(a.firstSeenAt) - new Date(b.firstSeenAt));
    const keep = group[0];
    const others = group.slice(1);
    // Sheet details come from the copy that matches the sheet as it is now.
    const fresh = group.find(l => l.key === k) || keep;
    const callLog = group.flatMap(l => l.callLog || []).sort((a, b) => new Date(a.at) - new Date(b.at));
    const subjects = [...new Set(group.flatMap(l => l.subjects || []))];
    const notes = [...new Set(group.map(l => l.notes).filter(Boolean))].join(' | ');
    const firstSeenAt = group.map(l => l.firstSeenAt).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0];
    if (others.length) await leads.deleteMany({ id: { $in: others.map(l => l.id) } });
    await leads.updateOne({ id: keep.id }, { $set: {
      key: k, data: fresh.data, sheetRow: fresh.sheetRow, name: fresh.name, parent: fresh.parent,
      phone: fresh.phone, submittedAt: fresh.submittedAt, language: fresh.language,
      callLog, subjects, notes, firstSeenAt: firstSeenAt || keep.firstSeenAt
    } });
    merged += others.length;
  }
  if (merged) console.log(`[enrolments] merged ${merged} duplicate registration(s)`);
  return merged;
}

module.exports = function mountEnrolments(app, getDb, opts = {}) {
  const auth = opts.auth || ((req, res, next) => next());
  const adminAuth = opts.adminAuth || auth;
  const state = { lastSyncAt: null, lastError: null, configured: false, columns: null, headers: [] };
  let syncing = null;

  async function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      const db = getDb();
      if (!db) return;
      try {
        const rows = await fetchSheetRows();
        if (!rows) { state.configured = false; return; }
        state.configured = true;
        if (!rows.length) { state.lastSyncAt = new Date(); state.lastError = null; return; }
        const headers = rows[0].map((h, i) => (h || '').trim() || `Column ${i + 1}`);
        const cols = detectColumns(headers);
        state.columns = cols; state.headers = headers;
        const leads = db.collection('leads');
        const now = new Date();
        let added = 0;
        for (let r = 1; r < rows.length; r++) {
          const raw = rows[r];
          if (!raw || raw.every(v => !String(v || '').trim())) continue;
          const data = {};
          headers.forEach((h, i) => { data[h] = (raw[i] || '').toString().trim(); });
          const key = rowKey(data, headers, cols);
          const res = await leads.updateOne(
            { key },
            {
              $set: {
                data,
                sheetRow: r + 1,
                name: (cols.name && data[cols.name]) || '',
                parent: (cols.parent && data[cols.parent]) || '',
                phone: (cols.phone && data[cols.phone]) || '',
                submittedAt: (cols.timestamp && data[cols.timestamp]) || '',
                language: (cols.language && data[cols.language]) || ''
              },
              $setOnInsert: {
                id: key, key, status: 'new', notes: '', callLog: [],
                firstSeenAt: now, updatedAt: now
              }
            },
            { upsert: true }
          );
          if (res.upsertedCount) added++;
        }
        const merged = await mergeDuplicates(leads, headers, cols);
        added = Math.max(0, added - merged);
        state.lastSyncAt = new Date();
        state.lastError = null;
        if (added) console.log(`[enrolments] ${added} new registration(s) from sheet`);
      } catch (e) {
        state.lastError = e.message;
        console.error('[enrolments] sync failed:', e.message);
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }

  // Login (when the app has one) plus an optional PIN gate for everything below.
  function checkPin(req, res, next) {
    const pin = process.env.COORDINATOR_PIN;
    if (!pin || req.get('x-coordinator-pin') === pin) return next();
    res.status(401).json({ error: 'pin_required' });
  }
  const requirePin = [auth, checkPin];

  const strip = ({ _id, key, ...rest }) => rest;

  // Name of the logged-in staff member (from the app's login session).
  // Falls back to the name typed on the page only when the app has no login.
  const whoIs = (req, typed) =>
    (req.session && (req.session.name || req.session.username)) || String(typed || '').slice(0, 60);

  app.get('/api/leads/status', requirePin, (req, res) => {
    res.json({ ...state, statuses: STATUSES, pinRequired: !!process.env.COORDINATOR_PIN });
  });

  app.get('/api/leads', requirePin, async (req, res) => {
    try {
      const items = await getDb().collection('leads').find({}).sort({ firstSeenAt: -1, sheetRow: -1 }).toArray();
      res.json({ items: items.map(strip), lastSyncAt: state.lastSyncAt, lastError: state.lastError, configured: state.configured });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'load_failed' });
    }
  });

  app.post('/api/leads/sync', requirePin, async (req, res) => {
    await sync();
    res.json({ ok: !state.lastError, lastSyncAt: state.lastSyncAt, lastError: state.lastError, configured: state.configured });
  });

  // Subject list shown as buttons on every lead.
  app.get('/api/lead-subjects', requirePin, async (req, res) => {
    try {
      const doc = await getDb().collection('settings').findOne({ _id: 'leadSubjects' });
      res.json({ subjects: (doc && doc.subjects) || DEFAULT_SUBJECTS });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'load_failed' });
    }
  });

  app.put('/api/lead-subjects', adminAuth, checkPin, async (req, res) => {
    try {
      const subjects = cleanSubjects(req.body && req.body.subjects);
      if (!subjects || !subjects.length) return res.status(400).json({ error: 'bad_subjects' });
      await getDb().collection('settings').updateOne({ _id: 'leadSubjects' }, { $set: { subjects } }, { upsert: true });
      res.json({ subjects });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'save_failed' });
    }
  });

  // Thank-you message template.
  app.get('/api/lead-message', requirePin, async (req, res) => {
    try {
      const doc = await getDb().collection('settings').findOne({ _id: 'thankYouMessage' });
      res.json({ text: (doc && doc.text) || DEFAULT_THANKYOU, isDefault: !doc });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'load_failed' });
    }
  });

  app.put('/api/lead-message', adminAuth, checkPin, async (req, res) => {
    try {
      const text = String((req.body && req.body.text) || '').slice(0, 4000);
      if (!text.trim()) return res.status(400).json({ error: 'empty_message' });
      await getDb().collection('settings').updateOne({ _id: 'thankYouMessage' }, { $set: { text } }, { upsert: true });
      res.json({ text, isDefault: false });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'save_failed' });
    }
  });

  // Record that the thank-you WhatsApp was opened for this parent.
  app.post('/api/leads/:id/thanked', requirePin, async (req, res) => {
    try {
      const now = new Date();
      const who = whoIs(req, req.body && req.body.by);
      const leads = getDb().collection('leads');
      const r = await leads.updateOne({ id: req.params.id }, {
        $set: { thankYouSentAt: now, thankYouSentBy: who, updatedAt: now },
        $push: { callLog: { at: now, status: null, note: 'Thank-you message sent on WhatsApp', by: who, kind: 'thankyou' } }
      });
      if (!r.matchedCount) return res.status(404).json({ error: 'not_found' });
      res.json(strip(await leads.findOne({ id: req.params.id })));
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'save_failed' });
    }
  });

  // Save the subjects a student needs (replaces the lead's selection).
  app.post('/api/leads/:id/subjects', requirePin, async (req, res) => {
    try {
      const subjects = cleanSubjects(req.body && req.body.subjects);
      if (!subjects) return res.status(400).json({ error: 'bad_subjects' });
      const leads = getDb().collection('leads');
      const r = await leads.updateOne({ id: req.params.id }, {
        $set: { subjects, updatedAt: new Date(), subjectsBy: whoIs(req, req.body.by) }
      });
      if (!r.matchedCount) return res.status(404).json({ error: 'not_found' });
      res.json(strip(await leads.findOne({ id: req.params.id })));
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'save_failed' });
    }
  });

  // Log a call / change status / edit notes.
  app.post('/api/leads/:id/call', requirePin, async (req, res) => {
    try {
      const { status, note, by } = req.body || {};
      if (status && !STATUSES.includes(status)) return res.status(400).json({ error: 'bad_status' });
      const now = new Date();
      const update = { $set: { updatedAt: now } };
      if (status) update.$set.status = status;
      if (status === 'enrolled') update.$set.enrolledAt = now;
      if (typeof req.body.notes === 'string') update.$set.notes = req.body.notes;
      const leads = getDb().collection('leads');
      if (status || note) {
        const current = await leads.findOne({ id: req.params.id });
        const subjects = (current && current.subjects) || [];
        const who = whoIs(req, by);
        update.$push = { callLog: { at: now, status: status || null, note: note || '', by: who, subjects } };
        update.$set.lastCalledAt = now;
        update.$set.lastCalledBy = who;
      }
      const r = await leads.updateOne({ id: req.params.id }, update);
      if (!r.matchedCount) return res.status(404).json({ error: 'not_found' });
      res.json(strip(await leads.findOne({ id: req.params.id })));
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'save_failed' });
    }
  });

  // CSV export of every lead with its call outcome.
  app.get('/api/leads/export.csv', auth, async (req, res) => {
    const pin = process.env.COORDINATOR_PIN;
    if (pin && req.query.pin !== pin) return res.status(401).send('PIN required');
    const items = await getDb().collection('leads').find({}).sort({ sheetRow: 1 }).toArray();
    const headers = state.headers.length ? state.headers : [...new Set(items.flatMap(i => Object.keys(i.data || {})))];
    const cols = [...headers, 'Call status', 'Subjects selected', 'Call notes', 'Last called', 'Last called by', 'Thank-you sent', 'Calls made'];
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [cols.map(esc).join(',')].concat(items.map(i => [
      ...headers.map(h => (i.data || {})[h]),
      i.status, (i.subjects || []).join(', '),
      [i.notes, ...(i.callLog || []).map(c => c.note)].filter(Boolean).join(' | '),
      i.lastCalledAt ? new Date(i.lastCalledAt).toISOString() : '', i.lastCalledBy || '', i.thankYouSentAt ? new Date(i.thankYouSentAt).toISOString() : '', (i.callLog || []).length
    ].map(esc).join(',')));
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="enrolment-calls.csv"');
    res.send(lines.join('\n'));
  });

  return {
    start() {
      const secs = Math.max(15, parseInt(process.env.SHEET_POLL_SECONDS || '60', 10));
      getDb().collection('leads').createIndex({ key: 1 }, { unique: true }).catch(() => {});
      sync();
      setInterval(sync, secs * 1000);
      console.log(`[enrolments] polling sheet every ${secs}s`);
    }
  };
};

module.exports.parseCsv = parseCsv;
module.exports.detectColumns = detectColumns;
