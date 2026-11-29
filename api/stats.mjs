// Numbers for the /split-stats page: visits and clicks from the counter database,
// registrations, FTDs and deposits from the registrations sheet (pr_db2), per page version per day.
// GET  /api/stats?key=...                     the running test, plus finished tests ("past").
// POST /api/stats  {"key": "...", "action": "save"}   saves the running test's results into the finished tests.
// Needs STATS_KEY (the stats page password) and SHEET_CSV_URL (CSV export link of pr_db2).
// Optional: TEST_START (YYYY-MM-DD, first day of the test).
import { redis, ukDay, dayKey, startKey, json, TEST, VARIANTS, TEST_INFO, PAST_KEY } from './_lib.mjs';

const FIELDS = ['visit', 'click', 'reg', 'ftd', 'dep'];

function checkKey(key) {
  const expected = process.env.STATS_KEY;
  if (!expected) return json({ error: 'The stats password (STATS_KEY) is not set in Vercel yet.' }, 503);
  if (key !== expected) return json({ error: 'Wrong password.' }, 401);
  return null;
}

export async function GET(request) {
  const denied = checkKey(new URL(request.url).searchParams.get('key') || '');
  if (denied) return denied;
  const { errors, sheetLatest, regs, start, today, days } = await current();

  // Finished tests: visits and clicks were frozen when saved; regs, FTDs and deposits are counted
  // from the sheet again every time, so late deposits still show up.
  let past = [];
  try {
    const [h] = await redis([['HGETALL', PAST_KEY]]);
    for (let i = 0; h && i < h.length; i += 2) {
      try { past.push(JSON.parse(h[i + 1])); } catch { /* skip a broken record */ }
    }
    past = past.map((t) => ({ ...t, ...countRegs(regs, t.start, t.end, t.label) }))
      .sort((x, y) => (y.end || '').localeCompare(x.end || ''));
  } catch (e) {
    errors.past = e.message || String(e);
  }

  return json({ test: TEST, info: TEST_INFO, start, today, generated: new Date().toISOString(), sheetLatest, days, past, errors });
}

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch { /* handled below */ }
  const denied = checkKey(String(body.key || ''));
  if (denied) return denied;
  if (body.action !== 'save') return json({ error: 'Unknown action.' }, 400);

  const { errors, start, today, days } = await current();
  if (errors.counter) return json({ error: `Could not read the visit counts, nothing was saved: ${errors.counter}` }, 503);
  const total = (f, v) => days.reduce((n, d) => n + (d[`${f}_${v}`] || 0), 0);
  const record = {
    id: TEST,
    ...TEST_INFO,
    start,
    end: today,
    savedAt: new Date().toISOString(),
    visit_a: total('visit', 'a'), visit_g: total('visit', 'g'),
    click_a: total('click', 'a'), click_g: total('click', 'g'),
    // Day-by-day visits and clicks, so a part of the test (e.g. only the 80/20 days) can be looked at later.
    days: days.map((d) => ({ day: d.day, visit_a: d.visit_a, visit_g: d.visit_g, click_a: d.click_a, click_g: d.click_g })),
  };
  try {
    await redis([['HSET', PAST_KEY, TEST, JSON.stringify(record)]]);
  } catch (e) {
    return json({ error: `Could not save: ${e.message || e}` }, 503);
  }
  return json({ saved: record.id, end: record.end });
}

// The running test, day by day.
async function current() {
  const today = ukDay();
  const errors = {};
  const byDay = new Map();
  const row = (day) => {
    if (!byDay.has(day)) {
      const r = { day };
      for (const f of FIELDS) for (const v of ['a', 'g']) r[`${f}_${v}`] = 0;
      byDay.set(day, r);
    }
    return byDay.get(day);
  };

  // Registrations and deposits from the sheet.
  let sheetLatest = null;
  let regs = [];
  try {
    ({ regs, sheetLatest } = await readSheet());
    for (const r of regs) {
      const v = VARIANTS[r.term];
      if (!v) continue;
      const d = row(r.day);
      d[`reg_${v}`] += 1;
      if (r.paid) d[`ftd_${v}`] += 1;
      d[`dep_${v}`] += r.amount;
    }
  } catch (e) {
    errors.sheet = e.message || String(e);
  }

  // Work out the day range.
  let start = /^\d{4}-\d{2}-\d{2}$/.test(process.env.TEST_START || '') ? process.env.TEST_START : null;
  if (!start) {
    let counted = null;
    try { [counted] = await redis([['GET', startKey()]]); } catch { /* reported below */ }
    const firstReg = [...byDay.keys()].sort()[0];
    start = [counted, firstReg].filter(Boolean).sort()[0] || today;
  }
  const days = [];
  for (let d = new Date(start + 'T12:00:00Z'); days.length < 400; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    if (day > today) break;
    days.push(day);
  }

  // Visits and clicks from the counter database.
  try {
    const hashes = await redis(days.map((day) => ['HGETALL', dayKey(day)]));
    hashes.forEach((h, i) => {
      if (!h || !h.length) return;
      const d = row(days[i]);
      for (let k = 0; k < h.length; k += 2) if (h[k] in d) d[h[k]] = Number(h[k + 1]) || 0;
    });
  } catch (e) {
    errors.counter = e.message || String(e);
  }

  return { errors, sheetLatest, regs, start, today, days: days.map((day) => row(day)) };
}

// Every registration in the sheet that carries a page label.
async function readSheet() {
  const sheetUrl = process.env.SHEET_CSV_URL;
  if (!sheetUrl) throw new Error('The registrations sheet link (SHEET_CSV_URL) is not set in Vercel yet.');
  try {
    const res = await fetch(sheetUrl, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Sheet returned ${res.status}`);
    const rows = parseCsv(await res.text());
    const head = rows.shift().map((h) => h.trim());
    const col = (name) => head.indexOf(name);
    const iDate = col('d_create_date'), iTerm = col('utm_term'), iPaid = col('i_count_paid'), iAmt = col('n_amount_paid');
    if (iDate < 0 || iTerm < 0 || iPaid < 0) throw new Error('Sheet columns have changed');
    let sheetLatest = null;
    const regs = [];
    for (const r of rows) {
      const date = (r[iDate] || '').trim();
      if (date && (!sheetLatest || date > sheetLatest)) sheetLatest = date;
      const term = (r[iTerm] || '').trim();
      if (!date || !/^lp_[a-z]$/.test(term)) continue;
      const amount = parseFloat(String(r[iAmt] || '').replace(/[^0-9.]/g, ''));
      regs.push({ day: date.slice(0, 10), term, paid: Number(r[iPaid]) > 0, amount: amount > 0 ? amount : 0 });
    }
    return { regs, sheetLatest };
  } catch (e) {
    throw new Error(`Could not read the registrations sheet: ${e.message || e}`);
  }
}

// Regs, FTDs and deposits for a finished test: control is lp_a, the variation is the test's own label.
function countRegs(regs, start, end, label) {
  const out = { reg_a: 0, reg_g: 0, ftd_a: 0, ftd_g: 0, dep_a: 0, dep_g: 0 };
  for (const r of regs) {
    if (r.day < start || r.day > end) continue;
    const v = r.term === 'lp_a' ? 'a' : r.term === label ? 'g' : null;
    if (!v) continue;
    out[`reg_${v}`] += 1;
    if (r.paid) out[`ftd_${v}`] += 1;
    out[`dep_${v}`] += r.amount;
  }
  return out;
}

// Small CSV parser (handles quoted fields, commas and newlines inside quotes).
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0]);
}
