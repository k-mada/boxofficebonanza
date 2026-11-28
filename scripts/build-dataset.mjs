// build-dataset.mjs
// Merge scripts/data/weekends.json + scripts/data/films-enriched.json
// into ../films.json (the file the game loads at runtime).

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEEKENDS_IN = path.join(__dirname, 'data', 'weekends.json');
const FILMS_IN = path.join(__dirname, 'data', 'films-enriched.json');
const OUT = path.resolve(__dirname, '..', 'films.json');

// A weekend must have 5 top films AND every one enriched with TMDb data,
// so every slot has real cast/plot/tagline hints.
const MIN_ENRICHED_FRACTION = 1.0;

async function run() {
  const weekends = JSON.parse(await readFile(WEEKENDS_IN, 'utf8'));
  const films = JSON.parse(await readFile(FILMS_IN, 'utf8'));

  const kept = [];
  const dropped = [];
  for (const w of weekends) {
    if (!w.top5 || w.top5.length !== 5) { dropped.push({ id: w.id, reason: 'top5 incomplete' }); continue; }
    const enrichedCount = w.top5.filter(s => {
      const f = films[s.mojoId];
      return f && f.tmdbId;
    }).length;
    if (enrichedCount / 5 < MIN_ENRICHED_FRACTION) {
      dropped.push({ id: w.id, reason: `only ${enrichedCount}/5 enriched` });
      continue;
    }
    kept.push({
      id: w.id,
      year: w.year,
      dateLabel: w.dateLabel,
      holiday: w.holiday,
      extended: w.extended,
      top5: w.top5.map(s => ({ rank: s.rank, title: s.title, mojoId: s.mojoId })),
    });
  }

  // Shrink the film index to only the ones actually referenced by kept weekends
  // plus a modest number of other popular distractors from the full dataset.
  const usedIds = new Set();
  for (const w of kept) for (const s of w.top5) usedIds.add(s.mojoId);

  const outFilms = {};
  for (const id of usedIds) {
    const f = films[id];
    if (!f) continue;
    outFilms[id] = {
      title: f.title,
      releaseYear: f.releaseYear || f.firstYear || null,
      starring: f.starring || [],
      directors: f.directors || [],
      plot: f.plot || '',
      tagline: f.tagline || '',
      tmdbId: f.tmdbId || null,
    };
  }

  // Include distractors so the autocomplete search pool stays wide: the next
  // most-appearing enriched films that weren't already included.
  const appearanceCounts = new Map();
  for (const w of weekends) for (const s of w.top5) {
    if (!s.mojoId) continue;
    appearanceCounts.set(s.mojoId, (appearanceCounts.get(s.mojoId) || 0) + 1);
  }
  const distractors = [...appearanceCounts.entries()]
    .filter(([id]) => !usedIds.has(id) && films[id] && films[id].tmdbId)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 400)
    .map(([id]) => id);
  for (const id of distractors) {
    const f = films[id];
    outFilms[id] = {
      title: f.title,
      releaseYear: f.releaseYear || f.firstYear || null,
      starring: f.starring || [],
      directors: f.directors || [],
      plot: '',       // distractors don't need hint data
      tagline: '',
      tmdbId: f.tmdbId || null,
    };
  }

  const out = {
    version: 1,
    generatedAt: new Date().toISOString(),
    weekendCount: kept.length,
    filmCount: Object.keys(outFilms).length,
    weekends: kept,
    films: outFilms,
  };

  await writeFile(OUT, JSON.stringify(out));
  const sizeKb = Buffer.byteLength(JSON.stringify(out)) / 1024;
  console.log(`Wrote ${OUT}`);
  console.log(`  weekends kept: ${kept.length} / ${weekends.length}`);
  console.log(`  films: ${Object.keys(outFilms).length} (${usedIds.size} used + ${distractors.length} distractors)`);
  console.log(`  size: ${sizeKb.toFixed(1)} KB`);
  if (dropped.length) {
    const summary = {};
    for (const d of dropped) summary[d.reason] = (summary[d.reason] || 0) + 1;
    console.log(`  dropped: ${JSON.stringify(summary)}`);
  }
}

run().catch(err => { console.error(err); process.exit(1); });
