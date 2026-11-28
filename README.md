# Box Office Bonanza

A static browser game. You're shown a random American box office weekend, and you have 60 seconds per slot to name the top 5 grossing films, in order. Hints drop at 15s, 30s, 50s. Three strikes and the reel burns out.

## Play

Deployed at: _(add Vercel URL here)_.

Local:

```bash
python3 -m http.server 8080
```

Then open <http://127.0.0.1:8080/>.

## Rules

- Guess movies in order, #1 → #5.
- 30 seconds per slot. Points = seconds remaining × 4 (max 120 per slot, 600 total).
- Wrong guesses cost nothing — keep guessing as many times as you want.
- Run the timer out and that slot's worth zero; the next slot starts anyway.
- Hints drop at 22s remaining (cast), 15s (plot), 10s (tagline).

## Files

```
index.html         # single-page shell
styles.css         # all styling (movie-house motif)
game.js            # game logic (vanilla JS, no deps)
films.json         # generated dataset — weekends + film metadata
vercel.json        # cache headers
scripts/           # one-shot build pipeline (not deployed)
  scrape-mojo.mjs    # scrapes Box Office Mojo weekend charts
  enrich-tmdb.mjs    # enriches with cast / plot / tagline from TMDb
  build-dataset.mjs  # merges into /films.json
  package.json
```

## Rebuilding the dataset

```bash
cd scripts
npm install
NODE_USE_ENV_PROXY=1 npm run all
```

`npm run all` runs scrape → enrich → build. Each step caches raw responses under `scripts/raw/` so re-running is cheap.

TMDb enrichment requires a v4 read access token. In Claude's cloud environments this is injected by the proxy; outside of it, set `Authorization: Bearer <TOKEN>` on requests to `api.themoviedb.org` and remove the `proxy-injected` placeholder from `enrich-tmdb.mjs`.

## Deployment

Static site. On Vercel, point a new project at this repo — no build step needed. The `.vercelignore` excludes the scrape pipeline.

## Data source

Weekly box office rankings scraped once from <https://www.boxofficemojo.com>. Film metadata (cast, plot, tagline) from <https://www.themoviedb.org>. All served offline from `films.json`.
