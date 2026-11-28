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

// Common words that aren't worth protecting as "title words" — stopwords
// plus generic nouns/verbs that appear in everything.
const PLOT_STOP = new Set([
  'the','a','an','of','to','and','in','on','for','with','is','are','was','were',
  'at','as','by','or','be','his','her','its','their','this','that','from','into',
  'but','not','who','what','when','where','why','how','part','story','film','movie',
]);

function titleWordsFor(title) {
  return title
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(w => w && w.length > 3 && !PLOT_STOP.has(w));
}

function containsAnyTitleWord(sentence, titleWords) {
  const lower = sentence.toLowerCase();
  return titleWords.some(w => new RegExp(`\\b${w}\\b`).test(lower));
}

function splitSentences(text) {
  if (!text) return [];
  // Keep abbreviations (e.g., "Dr.", "Mr.") from splitting us.
  // Very light-touch: split on `. ` / `! ` / `? ` followed by a capital.
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'])/)
    .map(s => s.trim())
    .filter(Boolean);
}

// Return a short plot hint that does not contain any title words.
// Strategy (in order):
//   1. First title-word-free sentence under 160 chars.
//   2. Shortest title-word-free sentence.
//   3. Shortest sentence with title words stripped, if the result is coherent
//      (doesn't start lowercase, doesn't start with a dangling connector,
//      is at least 25 chars). Otherwise '', which lets the game fall back.
function craftPlotHint(plot, title) {
  const titleWords = titleWordsFor(title);
  const sentences = splitSentences(plot);
  if (sentences.length === 0) return '';
  const clean = sentences.filter(s => !containsAnyTitleWord(s, titleWords));
  const withinLen = s => s.length <= 160;
  for (const s of clean) if (withinLen(s)) return s;
  if (clean.length) return clean.slice().sort((a, b) => a.length - b.length)[0];
  // No clean sentence — try stripping on the shortest, but reject the result
  // if it's incoherent.
  const shortest = sentences.slice().sort((a, b) => a.length - b.length)[0];
  let stripped = shortest;
  for (const w of titleWords) {
    // Also strip when the title word is glued to punctuation like "-Man" or ":Man"
    stripped = stripped.replace(new RegExp(`\\b${w}\\b[-:]?`, 'gi'), '');
    stripped = stripped.replace(new RegExp(`[-:]${w}\\b`, 'gi'), '');
  }
  const DANGLE = '(?:a|an|the|at|in|on|of|for|with|to|from|by|about|into|onto|upon|and|or|his|her|its|their|this|that|these|those)';
  // Iterate cleanup a few times so e.g. "The ," → "" cascades.
  for (let i = 0; i < 3; i++) {
    stripped = stripped
      // Orphan article/preposition immediately before punctuation: "The ," → ","
      .replace(new RegExp(`\\b${DANGLE}\\s*([,.;:!?—])`, 'gi'), '$1')
      // Orphan article/preposition at end: "ends with of"
      .replace(new RegExp(`\\s+${DANGLE}\\s*$`, 'gi'), '')
      // Orphan article/preposition at start: "The, a story..." → "a story..."
      .replace(new RegExp(`^${DANGLE}[,;:]\\s*`, 'gi'), '')
      // Article-before-preposition: "a at", "the on", etc.
      .replace(new RegExp(`\\b(a|an|the)\\s+${DANGLE}\\b`, 'gi'), '$2')
      // Collapse double spaces, space-before-punct, leading punct
      .replace(/\s+([,;:.!?])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[,;:.!?\s—\-]+/, '')
      .trim();
  }
  if (stripped.length < 25) return '';
  if (/^[a-z]/.test(stripped)) return '';  // starts mid-sentence
  return stripped;
}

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
      plot: craftPlotHint(f.plot || '', f.title || ''),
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
