// game.js — Box Office Bonanza
// Points-only. No strikes, no losing. Every round plays all 5 slots.

const SLOT_DURATION_MS = 30_000;
const POINTS_PER_SECOND = 4;
const TICK_MS = 100;
// Hints trigger when THIS MUCH TIME HAS ELAPSED. User wants cast at 22s
// remaining (= 8s elapsed), plot at 15s remaining (= 15s elapsed), tagline at
// 10s remaining (= 20s elapsed).
const HINT_ELAPSED = { cast: 8_000, plot: 15_000, tagline: 20_000 };
const MAX_SUGGESTIONS = 10;

// ============ STATE ============
const state = {
  data: null,
  weekend: null,
  slots: [],
  currentSlotIdx: 0,
  score: 0,
  timerStartTs: 0,
  timerHandle: null,
  hintsShown: { cast: false, plot: false, tagline: false },
  suggestionsActive: -1,
  suggestionsList: [],
  phase: 'menu',            // 'menu' | 'playing' | 'results'
  allTitlesIndex: [],
};

// ============ ELEMENT REFS ============
const el = {
  menu: document.getElementById('menu'),
  game: document.getElementById('game'),
  results: document.getElementById('results'),
  playBtn: document.getElementById('play-btn'),
  resultsAgain: document.getElementById('results-again'),
  weekendLabel: document.getElementById('weekend-label'),
  weekendHoliday: document.getElementById('weekend-holiday'),
  score: document.getElementById('score-number'),
  slots: document.getElementById('slots'),
  inputDock: document.getElementById('input-dock'),
  guess: document.getElementById('guess-input'),
  suggestions: document.getElementById('suggestions'),
  hintArea: document.getElementById('hint-area'),
  timerFill: document.getElementById('timer-fill'),
  timerSeconds: document.getElementById('timer-seconds'),
  finalScore: document.getElementById('final-score'),
  resultsSub: document.getElementById('results-sub'),
  recap: document.getElementById('recap'),
  sparkleTemplate: document.getElementById('sparkle-template'),
  dataNote: document.getElementById('data-note'),
};

// ============ UTILITIES ============
function normalize(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(the|a|an)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
  }[c]));
}
function randomChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ============ AUDIO (Web Audio API) ============
let audioCtx = null;
function ensureAudio() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}
function playTone({ freq, dur = 0.2, type = 'sine', gain = 0.2, attack = 0.01, release = 0.1, start = 0, slide }) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const t0 = ctx.currentTime + start;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slide) osc.frequency.linearRampToValueAtTime(slide, t0 + dur);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + attack);
  g.gain.linearRampToValueAtTime(gain, t0 + Math.max(attack, dur - release));
  g.gain.linearRampToValueAtTime(0, t0 + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}
function playChime() {
  playTone({ freq: 523.25, dur: 0.14, type: 'sine', gain: 0.18, start: 0 });
  playTone({ freq: 659.25, dur: 0.14, type: 'sine', gain: 0.18, start: 0.1 });
  playTone({ freq: 783.99, dur: 0.25, type: 'triangle', gain: 0.2, start: 0.22 });
  playTone({ freq: 1568, dur: 0.12, type: 'sine', gain: 0.08, start: 0.4 });
}
function playApplause() {
  const ctx = ensureAudio();
  if (!ctx) return;
  const dur = 1.4;
  const bufSize = Math.floor(ctx.sampleRate * dur);
  const buf = ctx.createBuffer(1, bufSize, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < bufSize; i++) {
    const t = i / ctx.sampleRate;
    const envelope = Math.min(1, t * 6) * Math.exp(-t * 2.8);
    const noise = (Math.random() * 2 - 1) * envelope;
    const crackle = Math.random() < 0.012 ? (Math.random() * 2 - 1) * 0.9 * envelope : 0;
    data[i] = noise * 0.4 + crackle;
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass'; bp.frequency.value = 1800; bp.Q.value = 0.6;
  const g = ctx.createGain(); g.gain.value = 0.3;
  src.connect(bp).connect(g).connect(ctx.destination);
  src.start();
  src.stop(ctx.currentTime + dur + 0.1);
}
function playWomp() {
  playTone({ freq: 392, dur: 0.18, type: 'sawtooth', gain: 0.12, slide: 294, start: 0 });
}
function playTimeout() {
  // Short descending "no points" sting (less harsh than game over since no loss)
  playTone({ freq: 392, dur: 0.25, type: 'sine', gain: 0.15, slide: 311, start: 0 });
  playTone({ freq: 294, dur: 0.4, type: 'sine', gain: 0.15, slide: 220, start: 0.2 });
}

// ============ DATA LOADING ============
async function loadData() {
  const res = await fetch('films.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`films.json: HTTP ${res.status}`);
  const data = await res.json();
  state.data = data;
  const seen = new Set();
  const idx = [];
  for (const id of Object.keys(data.films)) {
    const f = data.films[id];
    if (!f.title) continue;
    const norm = normalize(f.title);
    if (seen.has(id)) continue;
    seen.add(id);
    idx.push({ id, title: f.title, year: f.releaseYear || f.firstYear, norm });
  }
  idx.sort((a, b) => a.title.localeCompare(b.title));
  state.allTitlesIndex = idx;
  if (el.dataNote) {
    el.dataNote.textContent = `${data.weekends.length} weekends · ${idx.length} films · 1980–${new Date().getUTCFullYear()}`;
  }
}

// ============ SCREEN ROUTING ============
function show(screen) {
  for (const s of [el.menu, el.game, el.results]) s.classList.remove('active');
  screen.classList.add('active');
  state.phase = screen === el.menu ? 'menu'
              : screen === el.game ? 'playing' : 'results';
}

// ============ GAME SETUP ============
function pickWeekend() {
  const good = state.data.weekends.filter(w =>
    w.top5.length === 5 && w.top5.every(s => state.data.films[s.mojoId] && state.data.films[s.mojoId].tmdbId));
  const pool = good.length > 20 ? good : state.data.weekends.filter(w => w.top5.length === 5);
  return randomChoice(pool);
}

function startGame() {
  ensureAudio();
  state.weekend = pickWeekend();
  state.slots = state.weekend.top5.map(s => ({
    correctId: s.mojoId,
    title: s.title,
    rank: s.rank,
    result: 'pending',
    points: 0,
    pickedTitle: null,
  }));
  state.currentSlotIdx = 0;
  state.score = 0;
  renderHeader();
  renderSlots();
  show(el.game);
  el.guess.value = '';
  clearSuggestions();
  hideHint();
  requestAnimationFrame(() => {
    const slotEls = el.slots.querySelectorAll('.slot');
    slotEls.forEach((s, i) => setTimeout(() => s.classList.add('slid-in'), 80 + i * 110));
    setTimeout(() => startSlot(), 80 + slotEls.length * 110 + 200);
  });
}

function renderHeader() {
  el.weekendLabel.textContent = state.weekend.dateLabel;
  if (state.weekend.holiday) {
    el.weekendHoliday.hidden = false;
    el.weekendHoliday.textContent = `includes ${state.weekend.holiday}`;
  } else {
    el.weekendHoliday.hidden = true;
    el.weekendHoliday.textContent = '';
  }
  el.score.textContent = '0';
}

function renderSlots() {
  el.slots.innerHTML = '';
  state.slots.forEach((slot, i) => {
    const li = document.createElement('li');
    li.className = 'slot';
    li.dataset.idx = String(i);
    li.innerHTML = `
      <div class="slot-rank">${slot.rank}</div>
      <div class="slot-title unknown" data-role="title">— — —</div>
      <div class="slot-points zero" data-role="points">—</div>
    `;
    el.slots.appendChild(li);
  });
}

// ============ SLOT LIFECYCLE ============
function startSlot() {
  if (state.currentSlotIdx >= 5) { showResults(); return; }
  const slot = state.slots[state.currentSlotIdx];
  el.slots.querySelectorAll('.slot').forEach((li, i) => {
    li.classList.toggle('active', i === state.currentSlotIdx);
  });
  state.hintsShown = { cast: false, plot: false, tagline: false };
  hideHint();
  el.guess.disabled = false;
  el.guess.value = '';
  el.guess.focus();
  clearSuggestions();
  state.timerStartTs = performance.now();
  updateTimer();
  if (state.timerHandle) clearInterval(state.timerHandle);
  state.timerHandle = setInterval(onTick, TICK_MS);
}

function getTimeRemainingMs() {
  const elapsed = performance.now() - state.timerStartTs;
  return Math.max(0, SLOT_DURATION_MS - elapsed);
}

function onTick() {
  const remaining = getTimeRemainingMs();
  const elapsed = SLOT_DURATION_MS - remaining;
  updateTimer();
  if (!state.hintsShown.cast && elapsed >= HINT_ELAPSED.cast) {
    showHint('cast'); state.hintsShown.cast = true;
  }
  if (!state.hintsShown.plot && elapsed >= HINT_ELAPSED.plot) {
    showHint('plot'); state.hintsShown.plot = true;
  }
  if (!state.hintsShown.tagline && elapsed >= HINT_ELAPSED.tagline) {
    showHint('tagline'); state.hintsShown.tagline = true;
  }
  if (remaining <= 0) onTimeout();
}

function updateTimer() {
  const remaining = getTimeRemainingMs();
  const pct = (remaining / SLOT_DURATION_MS) * 100;
  el.timerFill.style.width = `${pct}%`;
  const secs = Math.ceil(remaining / 1000);
  el.timerSeconds.textContent = String(secs);
  el.timerSeconds.classList.toggle('urgent', secs <= 5);
}

function showHint(kind) {
  const slot = state.slots[state.currentSlotIdx];
  const film = state.data.films[slot.correctId];
  if (!film) return;
  let text = '';
  if (kind === 'cast') {
    const stars = (film.starring || []).slice(0, 2).filter(Boolean);
    if (stars.length) text = `Stars ${stars.join(' and ')}`;
    else if (film.directors && film.directors.length) text = `Directed by ${film.directors[0]}`;
    else text = 'No cast info available.';
  } else if (kind === 'plot') {
    let plot = scrubTitle(film.plot || '', slot.title);
    if (!plot) {
      const yr = film.releaseYear ? `A ${film.releaseYear} release` : 'A film';
      const dir = film.directors && film.directors[0];
      plot = dir ? `${yr} directed by ${dir}.` : `${yr}.`;
    }
    text = plot;
  } else if (kind === 'tagline') {
    let tagline = scrubTitle(film.tagline || '', slot.title);
    if (!tagline) {
      const stars = (film.starring || []).slice(0, 4).filter(Boolean);
      if (stars.length) tagline = `Starring ${stars.join(', ')}` + (film.directors && film.directors.length ? `, directed by ${film.directors[0]}` : '');
      else tagline = 'No tagline available.';
    }
    text = tagline;
  }
  const line = document.createElement('div');
  line.className = 'hint';
  line.innerHTML = `<span class="hint-label">${kind}</span>${escapeHtml(text)}`;
  el.hintArea.appendChild(line);
}

function hideHint() { el.hintArea.innerHTML = ''; }

function scrubTitle(text, title) {
  if (!text) return '';
  const words = title.split(/\s+/).filter(w => w.length > 3);
  let out = text;
  for (const w of words) {
    const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
    out = out.replace(re, '______');
  }
  return out;
}

// ============ SUBMISSION ============
function submitGuess(id, titleShown) {
  const slot = state.slots[state.currentSlotIdx];
  if (!slot || slot.result !== 'pending') return;
  if (!id) {
    const typed = normalize(el.guess.value);
    if (!typed) return;
    const match = state.allTitlesIndex.find(f => f.norm === typed);
    if (match) { id = match.id; titleShown = match.title; }
  }
  if (!id) {
    el.guess.classList.remove('shake'); void el.guess.offsetWidth; el.guess.classList.add('shake');
    flashHint('Not a movie I know — pick one from the dropdown.');
    return;
  }
  if (id === slot.correctId) onCorrect(titleShown || state.data.films[id]?.title || slot.title);
  else onWrong();
}

function flashHint(msg) {
  const line = document.createElement('div');
  line.className = 'hint hint-flash';
  line.textContent = msg;
  el.hintArea.appendChild(line);
  setTimeout(() => line.remove(), 2200);
}

function onCorrect(titleShown) {
  const remaining = getTimeRemainingMs();
  const secs = Math.ceil(remaining / 1000);
  const points = secs * POINTS_PER_SECOND;
  const slot = state.slots[state.currentSlotIdx];
  slot.result = 'solved';
  slot.points = points;
  slot.pickedTitle = titleShown;
  state.score += points;

  const slotEl = el.slots.querySelector(`.slot[data-idx="${state.currentSlotIdx}"]`);
  slotEl.classList.remove('active');
  slotEl.classList.add('solved');
  slotEl.querySelector('[data-role="title"]').classList.remove('unknown');
  slotEl.querySelector('[data-role="title"]').textContent = titleShown || slot.title;
  const ptsEl = slotEl.querySelector('[data-role="points"]');
  ptsEl.classList.remove('zero');
  ptsEl.textContent = `+${points}`;

  burstSparkles(slotEl);
  el.score.textContent = String(state.score);
  el.score.classList.remove('pulse'); void el.score.offsetWidth; el.score.classList.add('pulse');

  playChime();
  setTimeout(() => playApplause(), 180);

  clearInterval(state.timerHandle);
  state.timerHandle = null;
  el.guess.disabled = true;
  clearSuggestions();
  setTimeout(() => {
    state.currentSlotIdx++;
    if (state.currentSlotIdx >= 5) showResults();
    else startSlot();
  }, 800);
}

function onWrong() {
  // No strike. Just a soft nudge; keep playing the same slot.
  playWomp();
  el.guess.classList.remove('shake'); void el.guess.offsetWidth; el.guess.classList.add('shake');
  el.guess.value = '';
  clearSuggestions();
  el.guess.focus();
}

function onTimeout() {
  const slot = state.slots[state.currentSlotIdx];
  slot.result = 'missed';
  slot.points = 0;
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  const slotEl = el.slots.querySelector(`.slot[data-idx="${state.currentSlotIdx}"]`);
  slotEl.classList.remove('active');
  slotEl.classList.add('missed');
  const titleEl = slotEl.querySelector('[data-role="title"]');
  titleEl.classList.remove('unknown');
  titleEl.textContent = slot.title;
  slotEl.querySelector('[data-role="points"]').textContent = '0';
  playTimeout();
  el.guess.disabled = true;
  clearSuggestions();
  setTimeout(() => {
    state.currentSlotIdx++;
    if (state.currentSlotIdx >= 5) showResults();
    else startSlot();
  }, 1400);
}

// ============ RESULTS ============
function showResults() {
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  show(el.results);
  const solved = state.slots.filter(s => s.result === 'solved').length;
  el.resultsSub.textContent = `${solved} of 5 correct · max possible 600`;
  animateScore(el.finalScore, 0, state.score, 1600);
  renderRecap();
  if (solved === 5) { playApplause(); setTimeout(playApplause, 600); }
}

function renderRecap() {
  el.recap.innerHTML = '';
  for (const slot of state.slots) {
    const li = document.createElement('li');
    li.className = slot.result === 'solved' ? 'solved' : 'missed';
    const pts = slot.result === 'solved' ? `+${slot.points}` : '0';
    li.innerHTML = `
      <span class="r-rank">${slot.rank}</span>
      <span class="r-title">${escapeHtml(slot.title)}</span>
      <span class="r-points ${slot.result === 'solved' ? '' : 'zero'}">${pts}</span>
    `;
    el.recap.appendChild(li);
  }
}

function animateScore(node, from, to, ms) {
  const start = performance.now();
  function step(now) {
    const t = Math.min(1, (now - start) / ms);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = Math.round(from + (to - from) * eased);
    node.textContent = String(val);
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// ============ SPARKLE ============
function burstSparkles(anchor) {
  const burst = el.sparkleTemplate.content.firstElementChild.cloneNode(true);
  anchor.appendChild(burst);
  setTimeout(() => burst.remove(), 900);
}

// ============ AUTOCOMPLETE ============
function scoreCandidate(norm, query) {
  if (norm === query) return 1000;
  if (norm.startsWith(query)) return 500 - (norm.length - query.length);
  const idx = norm.indexOf(query);
  if (idx >= 0) return 200 - idx - (norm.length - query.length) * 0.1;
  const tokens = norm.split(' ');
  if (tokens.some(t => t.startsWith(query))) return 150;
  return -1;
}

function updateSuggestions() {
  const q = normalize(el.guess.value);
  if (!q || q.length < 1) { clearSuggestions(); return; }
  const scored = [];
  for (const f of state.allTitlesIndex) {
    const s = scoreCandidate(f.norm, q);
    if (s > 0) scored.push({ ...f, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, MAX_SUGGESTIONS);
  state.suggestionsList = top;
  if (top.length === 0) { clearSuggestions(); return; }
  state.suggestionsActive = 0;
  renderSuggestions();
}

function renderSuggestions() {
  if (state.suggestionsList.length === 0) {
    el.suggestions.hidden = true;
    el.suggestions.innerHTML = '';
    return;
  }
  el.suggestions.hidden = false;
  el.suggestions.innerHTML = state.suggestionsList.map((f, i) => `
    <li data-idx="${i}" class="${i === state.suggestionsActive ? 'active' : ''}">
      ${escapeHtml(f.title)}
    </li>
  `).join('');
  el.suggestions.querySelectorAll('li').forEach(li => {
    li.addEventListener('mousedown', ev => {
      ev.preventDefault();
      pickSuggestion(Number(li.dataset.idx));
    });
  });
}

function clearSuggestions() {
  state.suggestionsList = [];
  state.suggestionsActive = -1;
  el.suggestions.hidden = true;
  el.suggestions.innerHTML = '';
}

function pickSuggestion(i) {
  const s = state.suggestionsList[i];
  if (!s) return;
  submitGuess(s.id, s.title);
}

// ============ INPUT HANDLERS ============
el.guess.addEventListener('input', updateSuggestions);
el.guess.addEventListener('keydown', ev => {
  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    if (state.suggestionsList.length === 0) return;
    state.suggestionsActive = Math.min(state.suggestionsList.length - 1, state.suggestionsActive + 1);
    renderSuggestions();
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    if (state.suggestionsList.length === 0) return;
    state.suggestionsActive = Math.max(0, state.suggestionsActive - 1);
    renderSuggestions();
  } else if (ev.key === 'Enter') {
    ev.preventDefault();
    if (state.suggestionsList.length > 0 && state.suggestionsActive >= 0) {
      pickSuggestion(state.suggestionsActive);
    } else {
      submitGuess(null, el.guess.value);
    }
  } else if (ev.key === 'Escape') {
    clearSuggestions();
  }
});
el.guess.addEventListener('blur', () => setTimeout(clearSuggestions, 120));

el.playBtn.addEventListener('click', startGame);
el.resultsAgain.addEventListener('click', startGame);

document.addEventListener('keydown', ev => {
  if (ev.key !== 'Enter') return;
  if (state.phase === 'menu' && !el.playBtn.disabled) { ev.preventDefault(); startGame(); }
  else if (state.phase === 'results') { ev.preventDefault(); startGame(); }
});

// ============ BOOT ============
(async function boot() {
  try {
    await loadData();
  } catch (err) {
    el.dataNote.textContent = `Failed to load films.json: ${err.message}`;
    el.playBtn.disabled = true;
  }
})();
