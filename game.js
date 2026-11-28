// game.js — Box Office Bonanza
// Vanilla JS state machine. Loads films.json, runs a round of 5 slots.

const SLOT_DURATION_MS = 30_000;
const POINTS_PER_SECOND = 4;
const TICK_MS = 100;
const HINT_ELAPSED = { cast: 10_000, plot: 20_000, tagline: 25_000 };
const MAX_SUGGESTIONS = 10;

// ============ STATE ============
const state = {
  data: null,               // { weekends, films, autocomplete }
  weekend: null,            // the chosen weekend
  slots: [],                // [{correctId, title, result: 'pending'|'solved'|'missed', points, pickedTitle?}]
  currentSlotIdx: 0,
  strikes: 0,
  score: 0,
  timerStartTs: 0,
  timerElapsedBeforePause: 0,
  timerHandle: null,
  hintsShown: { cast: false, plot: false, tagline: false },
  suggestionsActive: -1,
  suggestionsList: [],
  phase: 'menu',            // 'menu'|'playing'|'won'|'lost'
  allTitlesIndex: [],       // pre-built autocomplete index
};

// ============ ELEMENT REFS ============
const el = {
  menu: document.getElementById('menu'),
  game: document.getElementById('game'),
  win: document.getElementById('win'),
  lose: document.getElementById('lose'),
  playBtn: document.getElementById('play-btn'),
  winAgain: document.getElementById('win-again'),
  loseAgain: document.getElementById('lose-again'),
  weekendLabel: document.getElementById('weekend-label'),
  weekendHoliday: document.getElementById('weekend-holiday'),
  score: document.getElementById('score-number'),
  strikes: document.getElementById('strikes'),
  slots: document.getElementById('slots'),
  inputDock: document.getElementById('input-dock'),
  guess: document.getElementById('guess-input'),
  suggestions: document.getElementById('suggestions'),
  hintArea: document.getElementById('hint-area'),
  timerFill: document.getElementById('timer-fill'),
  timerSeconds: document.getElementById('timer-seconds'),
  finalScore: document.getElementById('final-score'),
  finalScoreLose: document.getElementById('final-score-lose'),
  winRecap: document.getElementById('win-recap'),
  loseRecap: document.getElementById('lose-recap'),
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
  // Ascending major triad: C5, E5, G5
  playTone({ freq: 523.25, dur: 0.14, type: 'sine', gain: 0.18, start: 0 });
  playTone({ freq: 659.25, dur: 0.14, type: 'sine', gain: 0.18, start: 0.1 });
  playTone({ freq: 783.99, dur: 0.25, type: 'triangle', gain: 0.2, start: 0.22 });
  // Sparkle shimmer
  playTone({ freq: 1568, dur: 0.12, type: 'sine', gain: 0.08, start: 0.4 });
  playTone({ freq: 2093, dur: 0.14, type: 'sine', gain: 0.07, start: 0.5 });
}

function playApplause() {
  // Shaped noise burst that fakes applause.
  const ctx = ensureAudio();
  if (!ctx) return;
  const dur = 1.4;
  const bufSize = Math.floor(ctx.sampleRate * dur);
  const buf = ctx.createBuffer(1, bufSize, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < bufSize; i++) {
    // White noise with a "crackle" (sparse spikes) overlay to suggest claps.
    const t = i / ctx.sampleRate;
    const envelope = Math.min(1, t * 6) * Math.exp(-t * 2.8);
    const noise = (Math.random() * 2 - 1) * envelope;
    const crackle = Math.random() < 0.012 ? (Math.random() * 2 - 1) * 0.9 * envelope : 0;
    data[i] = noise * 0.4 + crackle;
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 1800;
  bp.Q.value = 0.6;
  const g = ctx.createGain();
  g.gain.value = 0.35;
  src.connect(bp).connect(g).connect(ctx.destination);
  src.start();
  src.stop(ctx.currentTime + dur + 0.1);
}

function playWomp() {
  // "Wah waaah" — two descending tones with saw timbre.
  playTone({ freq: 392, dur: 0.22, type: 'sawtooth', gain: 0.18, slide: 330, start: 0 });
  playTone({ freq: 294, dur: 0.6, type: 'sawtooth', gain: 0.18, slide: 196, start: 0.2 });
}

function playGameOver() {
  // Sad trombone cascade.
  playTone({ freq: 440, dur: 0.3, type: 'sawtooth', gain: 0.22, slide: 370, start: 0 });
  playTone({ freq: 370, dur: 0.3, type: 'sawtooth', gain: 0.22, slide: 311, start: 0.3 });
  playTone({ freq: 311, dur: 0.3, type: 'sawtooth', gain: 0.22, slide: 261, start: 0.6 });
  playTone({ freq: 261, dur: 1.2, type: 'sawtooth', gain: 0.22, slide: 196, start: 0.9 });
}

// ============ DATA LOADING ============
async function loadData() {
  const res = await fetch('films.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`films.json: HTTP ${res.status}`);
  const data = await res.json();
  state.data = data;
  // Build autocomplete index: array of {id, title, year, norm}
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
    el.dataNote.textContent = `${data.weekends.length} weekends • ${idx.length} films`;
  }
}

// ============ SCREEN ROUTING ============
function show(screen) {
  for (const s of [el.menu, el.game, el.win, el.lose]) s.classList.remove('active');
  screen.classList.add('active');
  state.phase = screen === el.menu ? 'menu'
              : screen === el.game ? 'playing'
              : screen === el.win ? 'won' : 'lost';
}

// ============ GAME SETUP ============
function pickWeekend() {
  // Prefer weekends where all 5 slots have TMDb-enriched films (for hints).
  const good = state.data.weekends.filter(w =>
    w.top5.length === 5 && w.top5.every(s => state.data.films[s.mojoId] && state.data.films[s.mojoId].tmdbId));
  const pool = good.length > 20 ? good : state.data.weekends.filter(w => w.top5.length === 5);
  return randomChoice(pool);
}

function startGame() {
  ensureAudio(); // user gesture — unlock audio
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
  state.strikes = 0;
  state.score = 0;
  renderHeader();
  renderSlots();
  renderStrikes();
  show(el.game);
  el.guess.value = '';
  clearSuggestions();
  hideHint();
  // Stagger slide-in then kick off the timer.
  requestAnimationFrame(() => {
    const slotEls = el.slots.querySelectorAll('.slot');
    slotEls.forEach((s, i) => {
      setTimeout(() => s.classList.add('slid-in'), 120 + i * 180);
    });
    setTimeout(() => startSlot(), 120 + slotEls.length * 180 + 250);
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
      <div class="slot-rank">#${slot.rank}</div>
      <div class="slot-title unknown" data-role="title">???&nbsp;&nbsp;???&nbsp;&nbsp;???</div>
      <div class="slot-points zero" data-role="points">—</div>
    `;
    el.slots.appendChild(li);
  });
}

function renderStrikes() {
  const slotsEl = el.strikes.querySelectorAll('.strike-slot');
  slotsEl.forEach((s, i) => s.classList.toggle('filled', i < state.strikes));
}

// ============ SLOT LIFECYCLE ============
function startSlot() {
  if (state.currentSlotIdx >= 5) { winGame(); return; }
  const slot = state.slots[state.currentSlotIdx];
  // Activate slot visually
  el.slots.querySelectorAll('.slot').forEach((li, i) => {
    li.classList.toggle('active', i === state.currentSlotIdx);
  });
  // Reset hints
  state.hintsShown = { cast: false, plot: false, tagline: false };
  hideHint();
  // Enable input
  el.guess.disabled = false;
  el.guess.value = '';
  el.guess.focus();
  clearSuggestions();
  // Start timer
  state.timerStartTs = performance.now();
  state.timerElapsedBeforePause = 0;
  updateTimer(); // immediate render
  if (state.timerHandle) clearInterval(state.timerHandle);
  state.timerHandle = setInterval(onTick, TICK_MS);
}

function getTimeRemainingMs() {
  const elapsed = (performance.now() - state.timerStartTs) + state.timerElapsedBeforePause;
  return Math.max(0, SLOT_DURATION_MS - elapsed);
}

function onTick() {
  const remaining = getTimeRemainingMs();
  const elapsed = SLOT_DURATION_MS - remaining;
  updateTimer();
  // Hint triggers
  if (!state.hintsShown.cast && elapsed >= HINT_ELAPSED.cast) {
    showHint('cast');
    state.hintsShown.cast = true;
  }
  if (!state.hintsShown.plot && elapsed >= HINT_ELAPSED.plot) {
    showHint('plot');
    state.hintsShown.plot = true;
  }
  if (!state.hintsShown.tagline && elapsed >= HINT_ELAPSED.tagline) {
    showHint('tagline');
    state.hintsShown.tagline = true;
  }
  if (remaining <= 0) {
    onTimeout();
  }
}

function updateTimer() {
  const remaining = getTimeRemainingMs();
  const pct = (remaining / SLOT_DURATION_MS) * 100;
  el.timerFill.style.width = `${pct}%`;
  const secs = Math.ceil(remaining / 1000);
  el.timerSeconds.textContent = String(secs);
  el.timerSeconds.classList.toggle('urgent', secs <= 10);
}

function showHint(kind) {
  const slot = state.slots[state.currentSlotIdx];
  const film = state.data.films[slot.correctId];
  if (!film) return;
  let text = '';
  const slotTitleNorm = normalize(slot.title);
  if (kind === 'cast') {
    const stars = (film.starring || []).slice(0, 2).filter(Boolean);
    if (stars.length) text = `Stars ${stars.join(' and ')}`;
    else if (film.directors && film.directors.length) text = `Directed by ${film.directors[0]}`;
    else text = 'Hint unavailable — no cast data for this film.';
  } else if (kind === 'plot') {
    let plot = film.plot || '';
    plot = scrubTitle(plot, slot.title);
    if (!plot) {
      // Fall back to year + director if the plot couldn't be cleaned.
      const yr = film.releaseYear ? `A ${film.releaseYear} release` : 'A film';
      const dir = film.directors && film.directors[0];
      plot = dir ? `${yr} directed by ${dir}.` : `${yr}.`;
    }
    text = plot;
  } else if (kind === 'tagline') {
    let tagline = film.tagline || '';
    tagline = scrubTitle(tagline, slot.title);
    if (!tagline) {
      const stars = (film.starring || []).slice(0, 4).filter(Boolean);
      if (stars.length) tagline = `Starring ${stars.join(', ')}` + (film.directors && film.directors.length ? `, directed by ${film.directors[0]}` : '');
      else tagline = 'Hint unavailable.';
    }
    text = tagline;
  }
  // Append to hint area (don't clobber earlier hints so the player sees the ladder).
  const line = document.createElement('div');
  line.className = 'hint';
  line.innerHTML = `<span class="hint-label">${kind.toUpperCase()}</span>${escapeHtml(text)}`;
  el.hintArea.appendChild(line);
}

function hideHint() {
  el.hintArea.innerHTML = '';
}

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
  // Resolve id from raw text if needed. No match = don't penalize; nudge the
  // player to use the dropdown.
  if (!id) {
    const typed = normalize(el.guess.value);
    if (!typed) return;
    const match = state.allTitlesIndex.find(f => f.norm === typed);
    if (match) { id = match.id; titleShown = match.title; }
  }
  if (!id) {
    // Unknown title — shake the input, do not strike.
    el.guess.classList.remove('shake'); void el.guess.offsetWidth; el.guess.classList.add('shake');
    flashHint('Not a movie I know — pick one from the dropdown.');
    return;
  }
  if (id === slot.correctId) {
    onCorrect(titleShown || state.data.films[id]?.title || slot.title);
  } else {
    onWrong(titleShown || el.guess.value);
  }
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
  // Visual: fill slot, sparkle, score bump
  const slotEl = el.slots.querySelector(`.slot[data-idx="${state.currentSlotIdx}"]`);
  slotEl.classList.remove('active');
  slotEl.classList.add('solved');
  slotEl.querySelector('[data-role="title"]').classList.remove('unknown');
  slotEl.querySelector('[data-role="title"]').textContent = titleShown || slot.title;
  const ptsEl = slotEl.querySelector('[data-role="points"]');
  ptsEl.classList.remove('zero');
  ptsEl.textContent = `+${points}`;
  // Sparkle
  burstSparkles(slotEl);
  // Score pulse
  el.score.textContent = String(state.score);
  el.score.classList.remove('pulse'); void el.score.offsetWidth; el.score.classList.add('pulse');
  // Sounds
  playChime();
  setTimeout(() => playApplause(), 200);
  // Stop timer, advance after a short beat
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  el.guess.disabled = true;
  clearSuggestions();
  setTimeout(() => {
    state.currentSlotIdx++;
    if (state.currentSlotIdx >= 5) winGame();
    else startSlot();
  }, 900);
}

function onWrong(/* typed */) {
  state.strikes++;
  renderStrikes();
  playWomp();
  el.guess.classList.remove('shake'); void el.guess.offsetWidth; el.guess.classList.add('shake');
  if (state.strikes >= 3) {
    loseGame();
    return;
  }
  // Player stays on same slot; clear input to try again.
  el.guess.value = '';
  clearSuggestions();
  el.guess.focus();
}

function onTimeout() {
  const slot = state.slots[state.currentSlotIdx];
  slot.result = 'missed';
  slot.points = 0;
  state.strikes++;
  renderStrikes();
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  // Mark the slot as missed and reveal the title (so the player learns).
  const slotEl = el.slots.querySelector(`.slot[data-idx="${state.currentSlotIdx}"]`);
  slotEl.classList.remove('active');
  slotEl.classList.add('missed');
  const titleEl = slotEl.querySelector('[data-role="title"]');
  titleEl.classList.remove('unknown');
  titleEl.textContent = slot.title;
  slotEl.querySelector('[data-role="points"]').textContent = 'missed';
  playWomp();
  el.guess.disabled = true;
  clearSuggestions();
  setTimeout(() => {
    if (state.strikes >= 3) loseGame();
    else {
      state.currentSlotIdx++;
      if (state.currentSlotIdx >= 5) winGame();
      else startSlot();
    }
  }, 1500);
}

// ============ WIN / LOSE ============
function winGame() {
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  show(el.win);
  renderRecap(el.winRecap);
  animateScore(el.finalScore, 0, state.score, 1800);
  playApplause();
  setTimeout(playApplause, 700);
}

function loseGame() {
  clearInterval(state.timerHandle);
  state.timerHandle = null;
  playGameOver();
  show(el.lose);
  renderRecap(el.loseRecap, true);
  el.finalScoreLose.textContent = String(state.score);
}

function renderRecap(ul, missedOnly = false) {
  ul.innerHTML = '';
  for (const slot of state.slots) {
    if (missedOnly && slot.result !== 'missed' && slot.result !== 'pending') continue;
    const li = document.createElement('li');
    const pts = slot.result === 'solved'
      ? `+${slot.points}`
      : slot.result === 'pending' ? '—' : '0';
    li.innerHTML = `
      <span class="r-rank">#${slot.rank}</span>
      <span class="r-title">${escapeHtml(slot.title)}</span>
      <span class="r-points ${slot.result === 'solved' ? '' : 'zero'}">${pts}</span>
    `;
    ul.appendChild(li);
  }
}

function animateScore(node, from, to, ms) {
  const start = performance.now();
  function step(now) {
    const t = Math.min(1, (now - start) / ms);
    // Ease out cubic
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
  setTimeout(() => burst.remove(), 1000);
}

// ============ AUTOCOMPLETE ============
function scoreCandidate(norm, query) {
  if (norm === query) return 1000;
  if (norm.startsWith(query)) return 500 - (norm.length - query.length);
  const idx = norm.indexOf(query);
  if (idx >= 0) return 200 - idx - (norm.length - query.length) * 0.1;
  // Token-boundary match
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
      const i = Number(li.dataset.idx);
      pickSuggestion(i);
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
el.guess.addEventListener('blur', () => {
  setTimeout(clearSuggestions, 120);
});

el.playBtn.addEventListener('click', startGame);
el.winAgain.addEventListener('click', startGame);
el.loseAgain.addEventListener('click', startGame);

// Enter on menu / win / lose = start game
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Enter') return;
  if (state.phase === 'menu' && !el.playBtn.disabled) { ev.preventDefault(); startGame(); }
  else if (state.phase === 'won') { ev.preventDefault(); startGame(); }
  else if (state.phase === 'lost') { ev.preventDefault(); startGame(); }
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
