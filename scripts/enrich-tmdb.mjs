// enrich-tmdb.mjs
// For every unique mojo film in data/weekends.json, look it up on TMDb
// (search by title + year) and fetch cast, plot, tagline, poster.
// The environment's egress proxy injects the TMDb v4 bearer token into
// api.themoviedb.org requests, so we send a placeholder Authorization
// header and let the proxy overwrite it.

import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const RAW_DIR = path.join(__dirname, 'raw', 'tmdb');
const IN_FILE = path.join(DATA_DIR, 'weekends.json');
const OUT_FILE = path.join(DATA_DIR, 'films-enriched.json');

const BASE = 'https://api.themoviedb.org/3';
const REQ_DELAY_MS = 120;
const TOP_CAST = 5;

async function ensureDir(d) { await mkdir(d, { recursive: true }); }
async function exists(p) { try { await access(p, constants.F_OK); return true; } catch { return false; } }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function tmdb(url, cachePath, { retries = 4 } = {}) {
  if (cachePath && await exists(cachePath)) {
    return JSON.parse(await readFile(cachePath, 'utf8'));
  }
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'Authorization': 'Bearer proxy-injected',
          'Accept': 'application/json',
        },
      });
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after') || 2) * 1000;
        console.warn(`  429, sleeping ${wait}ms`);
        await sleep(wait);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const json = await res.json();
      if (cachePath) await writeFile(cachePath, JSON.stringify(json), 'utf8');
      return json;
    } catch (err) {
      lastErr = err;
      const backoff = 800 * (attempt + 1);
      console.warn(`  retry ${attempt + 1}/${retries} for ${url}: ${err.message}; waiting ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

function normalizeTitle(t) {
  return t
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(the|a|an)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function yearProximity(releaseDate, targetYear) {
  if (!releaseDate) return 99;
  const y = parseInt(releaseDate.slice(0, 4), 10);
  if (!Number.isFinite(y)) return 99;
  return Math.abs(y - targetYear);
}

function pickBestMatch(results, title, targetYear) {
  if (!results || results.length === 0) return null;
  const nTitle = normalizeTitle(title);
  // Score: exact normalized title match + nearness in year + popularity.
  let best = null; let bestScore = -Infinity;
  for (const r of results) {
    const rTitle = r.title || r.original_title || '';
    const nR = normalizeTitle(rTitle);
    const titleMatch = nR === nTitle ? 1000 : (nR.startsWith(nTitle) || nTitle.startsWith(nR) ? 500 : 0);
    const dy = yearProximity(r.release_date, targetYear);
    const yearScore = dy === 0 ? 300 : dy === 1 ? 200 : dy === 2 ? 50 : -dy * 30;
    const pop = Math.min(r.popularity || 0, 500);
    const score = titleMatch + yearScore + pop;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return best;
}

async function searchFilm(title, year) {
  // Try with year, fall back without year.
  const safeTitle = encodeURIComponent(title);
  const cacheKey = `search-${normalizeTitle(title).replace(/\s+/g, '_')}-${year}`;
  const cachePath = path.join(RAW_DIR, `${cacheKey}.json`);
  const url1 = `${BASE}/search/movie?query=${safeTitle}&year=${year}&include_adult=false&language=en-US`;
  let json = await tmdb(url1, cachePath);
  if (!json.results || json.results.length === 0) {
    const url2 = `${BASE}/search/movie?query=${safeTitle}&include_adult=false&language=en-US`;
    const cp2 = path.join(RAW_DIR, `${cacheKey}-any.json`);
    json = await tmdb(url2, cp2);
  }
  return json.results || [];
}

async function fetchDetails(tmdbId) {
  const url = `${BASE}/movie/${tmdbId}?append_to_response=credits&language=en-US`;
  const cache = path.join(RAW_DIR, `movie-${tmdbId}.json`);
  return tmdb(url, cache);
}

async function run() {
  await ensureDir(RAW_DIR);
  if (!await exists(IN_FILE)) {
    throw new Error(`${IN_FILE} not found — run scrape-mojo.mjs first.`);
  }
  const weekends = JSON.parse(await readFile(IN_FILE, 'utf8'));

  // Build unique film index keyed by mojoId. For each film, estimate release year
  // from the earliest weekend it appears in.
  const films = new Map();
  for (const w of weekends) {
    for (const f of w.top5) {
      if (!f.mojoId) continue;
      if (!films.has(f.mojoId)) {
        films.set(f.mojoId, { mojoId: f.mojoId, title: f.title, firstYear: w.year });
      } else {
        const existing = films.get(f.mojoId);
        if (w.year < existing.firstYear) existing.firstYear = w.year;
      }
    }
  }
  console.log(`${films.size} unique films to enrich.`);

  const enriched = {};
  let i = 0;
  let hits = 0, misses = 0;
  for (const [mojoId, film] of films) {
    i++;
    try {
      const results = await searchFilm(film.title, film.firstYear);
      await sleep(REQ_DELAY_MS);
      const match = pickBestMatch(results, film.title, film.firstYear);
      if (!match) {
        enriched[mojoId] = { ...film, tmdbId: null, status: 'no-match' };
        misses++;
        if (i % 50 === 0) console.log(`  [${i}/${films.size}] hits=${hits} misses=${misses}`);
        continue;
      }
      const details = await fetchDetails(match.id);
      await sleep(REQ_DELAY_MS);
      const cast = (details.credits && details.credits.cast)
        ? details.credits.cast.slice(0, TOP_CAST).map(c => c.name).filter(Boolean)
        : [];
      const directors = (details.credits && details.credits.crew)
        ? details.credits.crew.filter(c => c.job === 'Director').map(c => c.name)
        : [];
      enriched[mojoId] = {
        mojoId,
        title: film.title,
        tmdbTitle: details.title,
        firstYear: film.firstYear,
        releaseYear: details.release_date ? parseInt(details.release_date.slice(0, 4), 10) : null,
        tmdbId: details.id,
        starring: cast,
        directors,
        plot: details.overview || '',
        tagline: details.tagline || '',
        posterPath: details.poster_path || null,
        status: 'ok',
      };
      hits++;
    } catch (err) {
      console.warn(`  ${mojoId} "${film.title}" (${film.firstYear}) failed: ${err.message}`);
      enriched[mojoId] = { ...film, tmdbId: null, status: 'error', error: err.message };
      misses++;
    }
    if (i % 50 === 0) console.log(`  [${i}/${films.size}] hits=${hits} misses=${misses}`);
  }

  await writeFile(OUT_FILE, JSON.stringify(enriched, null, 2));
  console.log(`\nWrote ${Object.keys(enriched).length} films to ${OUT_FILE}`);
  console.log(`Hits: ${hits}  Misses: ${misses}`);
}

run().catch(err => { console.error(err); process.exit(1); });
