// Shared helpers for the split-test functions. Files starting with "_" are not deployed as endpoints.

// Preview deployments count into their own bucket so test visits never mix with live numbers.
export const TEST = (process.env.TEST_NAME || 'bmw1') + (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production' ? '-preview' : '');
export const VARIANTS = { lp_a: 'a', lp_g: 'g' };

// What the running test is. Saved with its results when the test ends; update it when a new test starts.
export const TEST_INFO = {
  title: 'Current page vs BMW page',
  control: 'Current page',
  variation: 'BMW page (B1)',
  label: 'lp_g',
  page: '/index-bmw.html?lp=g',
  split: '50/50 from 21 Nov 2026, 80/20 (current page / BMW page) from 24 Nov, 60/40 from 2 Dec 2026',
};

// Finished tests, one hash field per test. Kept in the database, not in the code, because the repo is public.
export const PAST_KEY = 'ab:past' + (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production' ? '-preview' : '');

// Upstash Redis over its REST API, so no packages are needed.
// Vercel's Upstash integration sets KV_REST_API_*; a direct Upstash connection sets UPSTASH_REDIS_REST_*.
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export async function redis(commands) {
  if (!REDIS_URL || !REDIS_TOKEN) throw new Error('The counter database is not connected yet (Upstash).');
  const res = await fetch(REDIS_URL.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Counter database error ${res.status}`);
  const out = await res.json();
  return out.map((r) => {
    if (r.error) throw new Error(r.error);
    return r.result;
  });
}

// Calendar day in UK time, as YYYY-MM-DD.
export function ukDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function dayKey(day) {
  return `ab:${TEST}:${day}`;
}

// First day anything was counted; the stats start from here unless TEST_START is set.
export function startKey() {
  return `ab:${TEST}:start`;
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}
