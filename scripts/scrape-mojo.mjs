// scrape-mojo.mjs
// One-time scrape of Box Office Mojo weekend charts.
// Strategy:
//   1. Fetch /weekend/by-year/<year>/ for every year 1980..CURRENT_YEAR.
//   2. From each, extract every base weekend URL + its date range.
//   3. Randomly sample N_PER_YEAR weekends per year (seeded).
//   4. Fetch each sampled weekend and parse the top-5.
// Outputs: data/weekends.json (parsed), raw/*.html (cache).

import * as cheerio from 'cheerio';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RAW_DIR = path.join(__dirname, 'raw');
const WEEKEND_DIR = path.join(RAW_DIR, 'weekends');
const BYYEAR_DIR = path.join(RAW_DIR, 'byyear');
const DATA_DIR = path.join(__dirname, 'data');
const OUT_FILE = path.join(DATA_DIR, 'weekends.json');

const BASE = 'https://www.boxofficemojo.com';
const FIRST_YEAR = 1980;
const LAST_YEAR = new Date().getUTCFullYear();
const N_PER_YEAR = 15;
const SEED = 20261128;
const REQ_DELAY_MS = 700;

// ---------- utilities ----------

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function ensureDir(d) { await mkdir(d, { recursive: true }); }

async function exists(p) {
  try { await access(p, constants.F_OK); return true; } catch { return false; }
}

// Seeded PRNG (mulberry32) so re-runs pick the same weekends.
function mulberry32(a) {
  return function() {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function sampleN(arr, n, rng) {
  if (arr.length <= n) return [...arr];
  const idx = arr.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, n).sort((a, b) => a - b).map(i => arr[i]);
}

async function fetchWithCache(url, cachePath, { retries = 3 } = {}) {
  if (await exists(cachePath)) {
    return await readFile(cachePath, 'utf8');
  }
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; BoxOfficeBonanzaBuild/1.0)',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const text = await res.text();
      await writeFile(cachePath, text, 'utf8');
      return text;
    } catch (err) {
      lastErr = err;
      const backoff = 1000 * (attempt + 1);
      console.warn(`  retry ${attempt + 1}/${retries} for ${url}: ${err.message}; waiting ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

// ---------- parsing ----------

function parseByYear(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('table.a-bordered tbody tr').each((_, tr) => {
    const $tr = $(tr);
    const tds = $tr.find('td');
    if (tds.length < 2) return;
    const dateCell = $(tds[0]);
    const a = dateCell.find('a[href^="/weekend/"]').first();
    const href = a.attr('href');
    const dateText = a.text().trim();
    if (!href || !dateText) return;
    // Skip "occasion/" variants on the by-year page — they're duplicates of the base week.
    if (href.includes('/occasion/')) return;
    const m = href.match(/\/weekend\/(\d{4})W(\d{2,3})\/?/);
    if (!m) return;
    rows.push({
      year: parseInt(m[1], 10),
      weekNum: parseInt(m[2], 10),
      id: `${m[1]}W${m[2]}`,
      href: `/weekend/${m[1]}W${m[2]}/`,
      dateRaw: dateText,
    });
  });
  return rows;
}

// Expand the date column from the by-year page (e.g. "Dec 17-19") into a labeled form.
// The by-year page compresses dates across a single year; the first row of the year shows
// the full "Dec 31-Jan 2, 1983" form. We'll re-fetch the weekend page for the full label.
// But for a quick label fallback, synthesize from year.
function friendlyDate(dateRaw, year) {
  // If already has a year, keep it.
  if (/\d{4}/.test(dateRaw)) return dateRaw;
  return `${dateRaw}, ${year}`;
}

function parseMoney(s) {
  if (!s) return null;
  const n = s.replace(/[^0-9]/g, '');
  return n ? parseInt(n, 10) : null;
}

function extractMojoId(href) {
  const m = href && href.match(/\/release\/(rl\d+)\//);
  return m ? m[1] : null;
}

function parseWeekend(html) {
  const $ = cheerio.load(html);
  const h1 = $('h1.mojo-gutter').first().text().trim();
  const h4 = $('h4.mojo-gutter').first().text().trim();
  // h4 looks like "November 20-22, 2026" or "November 27-29, 2026 - Thanksgiving 4-day weekend (US)"
  let dateLabel = h4;
  let holiday = null;
  let extended = false;
  const dashIdx = h4.indexOf(' - ');
  if (dashIdx !== -1) {
    dateLabel = h4.slice(0, dashIdx).trim();
    holiday = h4.slice(dashIdx + 3).trim();
    extended = /\d-day/.test(holiday);
  }
  // Pull top-5 from the main table.
  const top = [];
  $('table.a-bordered tbody tr').each((_, tr) => {
    if (top.length >= 5) return;
    const tds = $(tr).find('td');
    if (tds.length < 4) return;
    const rankText = $(tds[0]).text().trim();
    const rank = parseInt(rankText, 10);
    if (!Number.isFinite(rank)) return;
    // Title lives in the "Release" column. Find the first anchor to /release/.
    let titleA;
    $(tr).find('a').each((_, a) => {
      const href = $(a).attr('href') || '';
      if (href.startsWith('/release/') && !titleA) titleA = $(a);
    });
    if (!titleA) return;
    const title = titleA.text().trim();
    const mojoId = extractMojoId(titleA.attr('href'));
    // Gross is the next sibling cell after LW; from inspection: tds[3] is Gross.
    // But row shape varies, so hunt for the first $-prefixed cell.
    let gross = null;
    tds.each((_, td) => {
      const txt = $(td).text().trim();
      if (gross == null && txt.startsWith('$')) {
        gross = parseMoney(txt);
      }
    });
    top.push({ rank, title, mojoId, gross });
  });
  return { h1, dateLabel, holiday, extended, top5: top.slice(0, 5) };
}

// ---------- main ----------

async function run() {
  await ensureDir(RAW_DIR);
  await ensureDir(WEEKEND_DIR);
  await ensureDir(BYYEAR_DIR);
  await ensureDir(DATA_DIR);

  const rng = mulberry32(SEED);
  const allWeekends = [];

  console.log(`Scraping years ${FIRST_YEAR}..${LAST_YEAR}, sampling ${N_PER_YEAR}/year.`);

  for (let year = FIRST_YEAR; year <= LAST_YEAR; year++) {
    const url = `${BASE}/weekend/by-year/${year}/`;
    const cache = path.join(BYYEAR_DIR, `${year}.html`);
    const wasCached = await exists(cache);
    const html = await fetchWithCache(url, cache);
    if (!wasCached) await sleep(REQ_DELAY_MS);
    const rows = parseByYear(html);
    if (rows.length === 0) {
      console.warn(`  ${year}: no weekends found`);
      continue;
    }
    const sampled = sampleN(rows, N_PER_YEAR, rng);
    console.log(`  ${year}: ${rows.length} weekends -> sampled ${sampled.length}`);
    for (const row of sampled) {
      allWeekends.push({ ...row, dateRaw: friendlyDate(row.dateRaw, year) });
    }
  }

  console.log(`\nFetching ${allWeekends.length} weekend pages.`);
  const parsed = [];
  let i = 0;
  for (const w of allWeekends) {
    i++;
    const cache = path.join(WEEKEND_DIR, `${w.id}.html`);
    const wasCached = await exists(cache);
    try {
      const html = await fetchWithCache(`${BASE}${w.href}`, cache);
      if (!wasCached) await sleep(REQ_DELAY_MS);
      const p = parseWeekend(html);
      if (p.top5.length === 0) {
        console.warn(`  [${i}/${allWeekends.length}] ${w.id}: no rows parsed (skipped)`);
        continue;
      }
      parsed.push({
        id: w.id,
        year: w.year,
        weekNum: w.weekNum,
        url: `${BASE}${w.href}`,
        dateLabel: p.dateLabel || w.dateRaw,
        holiday: p.holiday,
        extended: p.extended,
        top5: p.top5,
      });
      if (i % 25 === 0) console.log(`  [${i}/${allWeekends.length}] parsed ${parsed.length}`);
    } catch (err) {
      console.warn(`  [${i}/${allWeekends.length}] ${w.id} failed: ${err.message}`);
    }
  }

  await writeFile(OUT_FILE, JSON.stringify(parsed, null, 2));
  console.log(`\nWrote ${parsed.length} weekends to ${OUT_FILE}`);

  // Quick stats
  const films = new Map();
  for (const w of parsed) for (const f of w.top5) {
    if (!f.mojoId) continue;
    if (!films.has(f.mojoId)) films.set(f.mojoId, { title: f.title, appearances: 0 });
    films.get(f.mojoId).appearances++;
  }
  console.log(`Unique top-5 films (with mojoId): ${films.size}`);
  const missingId = parsed.flatMap(w => w.top5.filter(f => !f.mojoId));
  if (missingId.length) console.warn(`${missingId.length} top-5 rows had no mojoId.`);
}

run().catch(err => { console.error(err); process.exit(1); });
