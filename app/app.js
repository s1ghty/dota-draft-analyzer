// UI wiring for the draft analyzer (SPEC.md §5). All the actual math lives
// in scoring.js -- this file just tracks draft state, renders it, and
// re-scores on every change. One deliberate exception to "no network calls
// beyond the one-time load of local data/*.json": the optional personal
// profile feature (see PROFILE_STORAGE_KEY below) makes a live, read-only,
// unauthenticated fetch to OpenDota's public API, but only if you've
// entered your own account id -- nothing happens on load otherwise.

const ICON_BASE = "https://cdn.cloudflare.steamstatic.com";

const DATA_FILES = {
  heroes: "../data/heroes.json",
  items: "../data/items.json",
  matchupMatrix: "../data/matchup_matrix.json",
  synergyMatrix: "../data/synergy_matrix.json",
  heroBaseline: "../data/hero_baseline.json",
  heroRoleStats: "../data/hero_role_stats.json",
  itemCounters: "../data/item_counters.json",
  weights: "../data/weights.json",
  aliases: "../data/aliases.json",
  itemBuilds: "../data/item_builds.json",
  itemUpgrades: "../data/item_upgrades.json",
  heroCounters: "../data/hero_specific_counters.json",
};

// Optional: only exists once the pipeline's been run with DOTA_ACCOUNT_ID
// set (personal hero-affinity feature). Missing/404 is the default state
// for anyone who hasn't configured that -- must not break the app.
const OPTIONAL_DATA_FILES = {
  playerHeroStats: "../data/player_hero_stats.json",
  // written by the pipeline's last step (build_data.py) -- missing/404 just
  // means the pipeline hasn't been re-run since meta.json was added.
  meta: "../data/meta.json",
  // bracket toggle's per-bracket + Pro hero_baseline breakdown -- missing
  // just means "all" is still the only bracket with real data (Scoring.
  // getHeroBaseline falls back to neutral 0.5 for any other bracket then).
  heroBaselineBrackets: "../data/hero_baseline_brackets.json",
};

// The STRATZ matchup matrix is ~5MB combined across all 5 bracket variants
// (~670KB gzipped) -- loading all of it on every page load for a tool
// that's supposed to open instantly isn't worth it when only one bracket is
// ever in use at a time. Instead each bracket is its own file, fetched on
// demand (and cached) the first time that bracket is selected -- each file
// is ~1MB raw / 130-140KB gzipped, vs. 94.9KB gzipped for today's single
// OpenDota matchup_matrix.json (which still loads eagerly, as the fallback
// source for any pair a bracket's STRATZ data is too thin for).
const STRATZ_MATCHUP_BRACKETS = ["all", "herald_guardian", "crusader_archon", "legend_ancient", "divine_immortal"];
// "pro" has no STRATZ matchup-specific source (heroVsHeroMatchup doesn't do
// pro-filtered brackets the way hero_baseline's Pro view does) -- falls
// back to "all", same spirit as roleFit's "pro" fallback in scoring.js.
function stratzMatchupFileKey(bracket) {
  return STRATZ_MATCHUP_BRACKETS.includes(bracket) ? bracket : "all";
}
const stratzMatchupCache = {}; // bracket file key -> parsed matrix (fetched once, reused)
async function ensureStratzMatchupLoaded(bracket) {
  const key = stratzMatchupFileKey(bracket);
  if (!stratzMatchupCache[key]) {
    try {
      const res = await fetch(`../data/matchup_matrix_stratz_${key}.json`);
      stratzMatchupCache[key] = res.ok ? await res.json() : null;
    } catch {
      stratzMatchupCache[key] = null; // offline/missing file -- Scoring.buildEffectiveMatchupMatrix
      // falls back to OpenDota's matrix wholesale when this is null, not a crash.
    }
  }
  data.matchupMatrixStratz = stratzMatchupCache[key];
  // synergy_matrix_stratz_<bracket>.json rides the same bracket keys and
  // load-once-then-cache pattern; null -> scoring.js keeps the OpenDota matrix.
  const skey = "syn:" + key;
  if (!stratzMatchupCache[skey]) {
    try {
      const res = await fetch(`../data/synergy_matrix_stratz_${key}.json`);
      stratzMatchupCache[skey] = res.ok ? await res.json() : null;
    } catch {
      stratzMatchupCache[skey] = null;
    }
  }
  data.synergyMatrixStratz = stratzMatchupCache[skey];
}

// ---- personal profile (live, per-browser override of playerHeroStats) ----
// The pipeline-baked data/player_hero_stats.json (above) only ever reflects
// whichever one account the site owner configured -- this lets any visitor
// enter their own id and see their own affinity bonus, stored only in
// their own browser's localStorage, never sent anywhere but OpenDota's
// public read-only API. Confirmed live (2026-09-17) that OpenDota sends
// Access-Control-Allow-Origin reflecting whatever Origin asks, so this is
// safe to call directly from the browser (no proxy needed).
const PROFILE_STORAGE_KEY = "dota-draft-analyzer:profile";
const PROFILE_CACHE_HOURS = 24; // re-fetch if older than this, otherwise trust the cached copy

function loadStoredProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null; // localStorage unavailable (private browsing, etc.) -- feature just won't persist
  }
}

function saveStoredProfile(accountId, stats) {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify({ accountId, fetchedAt: Date.now(), stats }));
  } catch {
    // ignore -- worst case it just re-fetches next load instead of persisting
  }
}

function clearStoredProfile() {
  try {
    localStorage.removeItem(PROFILE_STORAGE_KEY);
  } catch {
    // nothing to do
  }
}

// same trim/shape as pipeline/build_data.py's build_player_hero_stats()
function parsePlayerHeroesResponse(rawList) {
  const stats = {};
  for (const h of rawList) {
    if (h.games > 0) stats[String(h.hero_id)] = { games: h.games, win: h.win };
  }
  return stats;
}

async function fetchLivePlayerHeroStats(accountId) {
  const res = await fetch(`https://api.opendota.com/api/players/${accountId}/heroes`);
  if (!res.ok) throw new Error(`OpenDota returned ${res.status}`);
  const rawList = await res.json();
  if (!Array.isArray(rawList)) throw new Error("unexpected response shape (private profile or bad id?)");
  return parsePlayerHeroesResponse(rawList);
}

const BUILD_PHASES = [
  ["start_game_items", "Start"],
  ["early_game_items", "Early"],
  ["mid_game_items", "Mid"],
  ["late_game_items", "Late"],
];

// display-only settings toggle, persisted per-browser -- off by default
// since the Team Composition panel doesn't feed into scoring, it's extra
// screen real estate someone has to opt into.
const SHOW_COMPOSITION_KEY = "dota-draft-analyzer:show-composition";
function loadShowComposition() {
  try {
    return localStorage.getItem(SHOW_COMPOSITION_KEY) === "1";
  } catch {
    return false;
  }
}
function saveShowComposition(val) {
  try {
    localStorage.setItem(SHOW_COMPOSITION_KEY, val ? "1" : "0");
  } catch {
    // ignore -- worst case it just resets to default next load
  }
}

// Bracket toggle -- which rank bracket hero_baseline/role-fit are computed
// against. "all" (default) reproduces the original, bracket-agnostic
// numbers exactly; matchup/synergy are unaffected (no per-bracket data for
// those yet). Persisted per-browser, same pattern as showComposition.
const BRACKETS = [
  ["all", "All"],
  ["herald_guardian", "Herald–Guardian"],
  ["crusader_archon", "Crusader–Archon"],
  ["legend_ancient", "Legend–Ancient"],
  ["divine_immortal", "Divine–Immortal"],
  ["pro", "Pro"],
];
const BRACKET_KEY = "dota-draft-analyzer:bracket";
function loadBracket() {
  try {
    const v = localStorage.getItem(BRACKET_KEY);
    return BRACKETS.some(([key]) => key === v) ? v : "all";
  } catch {
    return "all";
  }
}
function saveBracket(val) {
  try {
    localStorage.setItem(BRACKET_KEY, val);
  } catch {
    // ignore -- worst case it just resets to "all" next load
  }
}

const state = {
  role: "1",
  addMode: "yours",
  yourTeam: [],
  enemyTeam: [],
  banned: [],
  pickOrder: [], // hero ids, in the order they were picked (yours + enemy only)
  myHeroId: null, // which Your Team hero the Suggested Build panel targets; null = most recent pick
  search: "",
  showComposition: loadShowComposition(),
  bracket: loadBracket(),
};

let data = null; // filled in by loadData()

async function loadData() {
  const entries = await Promise.all(
    Object.entries(DATA_FILES).map(async ([key, url]) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`failed to load ${url}: ${res.status}`);
      return [key, await res.json()];
    })
  );
  data = Object.fromEntries(entries);

  const optionalEntries = await Promise.all(
    Object.entries(OPTIONAL_DATA_FILES).map(async ([key, url]) => {
      try {
        const res = await fetch(url);
        return [key, res.ok ? await res.json() : {}];
      } catch {
        return [key, {}];
      }
    })
  );
  Object.assign(data, Object.fromEntries(optionalEntries));

  // personal profile: a per-browser override of playerHeroStats, on top of
  // whichever site-wide default the pipeline baked in above. Keep the
  // baked value around separately so "Forget my ID" has something to
  // revert to instead of falling back to nothing.
  data.bakedPlayerHeroStats = data.playerHeroStats;
  const stored = loadStoredProfile();
  if (stored && stored.accountId) {
    const ageHours = (Date.now() - stored.fetchedAt) / 3600000;
    if (stored.stats && ageHours < PROFILE_CACHE_HOURS) {
      data.playerHeroStats = stored.stats;
    } else {
      try {
        const stats = await fetchLivePlayerHeroStats(stored.accountId);
        data.playerHeroStats = stats;
        saveStoredProfile(stored.accountId, stats);
      } catch {
        // fetch failed on load (network hiccup, OpenDota down, etc.) --
        // fall back to whatever's cached even if stale, or the site
        // default if there's no cache at all. Silent here on purpose:
        // errors are only surfaced interactively, from the profile dialog.
        if (stored.stats) data.playerHeroStats = stored.stats;
      }
    }
  }

  // reverse lookup for item icons: item_counters.json refers to items by
  // display name (curated text, sometimes not a real item at all -- e.g.
  // "Armor items (Vanguard/Solar Crest)") -- match against items.json's
  // localized_name where possible, fall back to a text label otherwise.
  data.itemsByName = {};
  for (const item of Object.values(data.items)) {
    data.itemsByName[item.localized_name] = item;
  }
}

function heroName(id) {
  return data.heroes[id] ? data.heroes[id].localized_name : id;
}

function heroIconUrl(id) {
  // "img" (256x144 bust portrait) reads far better at grid size than
  // "icon" (32x32 minimap icon, blurry once scaled up).
  const img = data.heroes[id] && data.heroes[id].img;
  return img ? ICON_BASE + img : "";
}

function itemIconUrl(itemDisplayName) {
  const item = data.itemsByName[itemDisplayName];
  return item && item.icon ? ICON_BASE + item.icon : null;
}

// search matches the hero's official name OR any curated alias (English
// nicknames/abbreviations, Russian names/nicknames -- data/aliases.json)
function heroSearchText(id) {
  const aliases = data.aliases[id] || [];
  return [heroName(id), ...aliases].join("   ").toLowerCase();
}

function isUsed(id) {
  return state.yourTeam.includes(id) || state.enemyTeam.includes(id) || state.banned.includes(id);
}

// still-pickable heroes matching the current search term -- used to let
// Enter add the hero directly once a search has narrowed it down to one.
function matchingPickableHeroIds() {
  const term = state.search.trim().toLowerCase();
  if (!term) return [];
  return Object.keys(data.heroes).filter((id) => !isUsed(id) && heroSearchText(id).includes(term));
}

// which list a hero is already in, for a distinct visual per list (§5)
function heroStatus(id) {
  if (state.yourTeam.includes(id)) return "yours";
  if (state.enemyTeam.includes(id)) return "enemy";
  if (state.banned.includes(id)) return "banned";
  return null;
}

// which Your Team hero to show the build for: your explicit pick if it's
// still on the team, otherwise the most recent addition.
function effectiveMyHeroId() {
  if (state.myHeroId && state.yourTeam.includes(state.myHeroId)) return state.myHeroId;
  return state.yourTeam[state.yourTeam.length - 1] || null;
}

function ctxForScoring() {
  const pickOrderIndexByHero = {};
  state.pickOrder.forEach((id, i) => (pickOrderIndexByHero[id] = i));
  return {
    role: state.role,
    yourTeamIds: state.yourTeam,
    enemyTeamIds: state.enemyTeam,
    bannedIds: state.banned,
    pickOrderIndexByHero,
    totalPicks: state.pickOrder.length,
    bracket: state.bracket,
  };
}

// ---- actions ----

const MAX_TEAM_SIZE = 5; // a Dota side has 5 players -- yours/enemy can't exceed that

// Live-draft speed: a modifier held during the click/Enter that adds a hero
// overrides which list it goes to for just that one add, without touching
// the persistent "Add to" mode -- so with mode left on "Your Team" you can
// Shift+click every enemy pick as it happens instead of toggling the mode
// button back and forth between every single pick.
function addModeForEvent(e) {
  if (e.shiftKey) return "enemy";
  if (e.altKey) return "banned";
  return state.addMode;
}

function addHero(id, mode = state.addMode) {
  if (isUsed(id)) return;
  if (mode === "yours") {
    if (state.yourTeam.length >= MAX_TEAM_SIZE) return;
    state.yourTeam.push(id);
  } else if (mode === "enemy") {
    if (state.enemyTeam.length >= MAX_TEAM_SIZE) return;
    state.enemyTeam.push(id);
  } else {
    state.banned.push(id); // no cap -- any number of heroes can be banned/excluded
  }
  if (mode !== "banned") state.pickOrder.push(id);
  renderAll();
}

function removeHero(id, listName) {
  state[listName] = state[listName].filter((h) => h !== id);
  state.pickOrder = state.pickOrder.filter((h) => h !== id);
  if (state.myHeroId === id) state.myHeroId = null;
  renderAll();
}

function selectMyHero(id) {
  state.myHeroId = state.myHeroId === id ? null : id; // click again to go back to "most recent pick"
  renderAll();
}

function resetTeams() {
  state.yourTeam = [];
  state.enemyTeam = [];
  state.banned = [];
  state.pickOrder = [];
  state.myHeroId = null;
  renderAll();
}

// ---- rendering ----

function renderTopBar() {
  document.querySelectorAll(".role-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.role === state.role);
  });
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === state.addMode);
  });
}

function renderGrid() {
  const grid = document.getElementById("hero-grid");
  grid.innerHTML = "";
  const heroIds = Object.keys(data.heroes).sort((a, b) =>
    heroName(a).localeCompare(heroName(b))
  );
  const term = state.search.trim().toLowerCase();

  for (const id of heroIds) {
    const el = document.createElement("div");
    el.className = "hero-icon";
    const status = heroStatus(id);
    if (status) el.classList.add("status-" + status);
    // a picked hero always dims during a search, whether or not it matches --
    // you can't add it again either way, so a search alias match (e.g. Lion's
    // old "Demon Witch" nickname matching a search for "witch") shouldn't
    // make it stand out. Only still-pickable heroes get the matched/dimmed
    // split based on the search term.
    if (term) {
      if (status) {
        el.classList.add("dimmed");
      } else if (heroSearchText(id).includes(term)) {
        el.classList.add("matched");
      } else {
        el.classList.add("dimmed");
      }
    }
    const badge = { yours: "Y", enemy: "E", banned: "B" }[status];
    el.innerHTML = `
      <img src="${heroIconUrl(id)}" alt="${heroName(id)}" />
      ${badge ? `<span class="status-badge">${badge}</span>` : ""}
      <span class="name">${heroName(id)}</span>`;
    el.addEventListener("click", (e) => addHero(id, addModeForEvent(e)));
    grid.appendChild(el);
  }
}

function renderChips(listName, containerId, countId) {
  const container = document.getElementById(containerId);
  container.innerHTML = "";
  if (countId) {
    const full = state[listName].length >= MAX_TEAM_SIZE;
    document.getElementById(countId).textContent = `(${state[listName].length}/${MAX_TEAM_SIZE})`;
    document.getElementById(countId).classList.toggle("count-full", full);
  }
  const effectiveMyHero = listName === "yourTeam" ? effectiveMyHeroId() : null;
  for (const id of state[listName]) {
    const chip = document.createElement("div");
    chip.className = "chip";
    if (listName === "yourTeam") {
      chip.classList.add("chip-selectable");
      if (id === effectiveMyHero) chip.classList.add("chip-selected");
      chip.title = "Click to show this hero's build in Suggested Build";
      chip.addEventListener("click", () => selectMyHero(id));
    }
    chip.innerHTML = `<img src="${heroIconUrl(id)}" alt="" /><span>${heroName(id)}</span>`;
    const removeBtn = document.createElement("button");
    removeBtn.textContent = "×";
    removeBtn.setAttribute("aria-label", `Remove ${heroName(id)}`);
    removeBtn.addEventListener("click", (e) => {
      e.stopPropagation(); // don't also trigger the chip's own select-click
      removeHero(id, listName);
    });
    chip.appendChild(removeBtn);
    container.appendChild(chip);
  }
}

// Team composition table: what each side has/lacks across the categories
// Scoring.COMPOSITION_CATEGORIES tracks (disable, initiation, save/heal,
// push/wave clear, magic/physical damage, pick-off). Display-only -- it
// does not feed into scoring (removed 2026-11, see CLAUDE.md/commit log).
function renderComposition() {
  const el = document.getElementById("comp-table");
  if (!state.showComposition) return;
  if (state.yourTeam.length === 0 && state.enemyTeam.length === 0) {
    el.className = "empty";
    el.textContent = "Add heroes to either team to see composition.";
    return;
  }
  el.className = "";
  const yours = Scoring.teamComposition(state.yourTeam, data.heroes);
  const enemy = Scoring.teamComposition(state.enemyTeam, data.heroes);
  const rows = yours.map((cat, i) => {
    const enemyPresent = enemy[i].present;
    return `
      <div class="comp-row">
        <span class="comp-label">${cat.label}</span>
        <span class="comp-dot ${cat.present ? "present" : "missing"}" title="${cat.present ? "Covered" : "Missing"} on Your Team"></span>
        <span class="comp-dot ${enemyPresent ? "present enemy" : "missing"}" title="${enemyPresent ? "Covered" : "Missing"} on Enemy Team"></span>
      </div>`;
  }).join("");
  el.innerHTML = `
    <div class="comp-row comp-header">
      <span class="comp-label"></span>
      <span class="comp-col-label">Yours</span>
      <span class="comp-col-label">Enemy</span>
    </div>
    ${rows}`;
}

const THREAT_REASONS = [
  ["baseline", "high current win rate"],
  ["enabledBySynergy", "enabled by their team's synergy"],
  ["alreadyCountered", "not well covered by your picks yet"],
  ["pickOrder", "picked early -- likely their game plan's anchor"],
];

function whyText(breakdown) {
  let best = THREAT_REASONS[0];
  for (const entry of THREAT_REASONS) {
    if (Math.abs(breakdown[entry[0]]) > Math.abs(breakdown[best[0]])) best = entry;
  }
  return best[1];
}

function itemsForThreat(heroId, role) {
  return Scoring.suggestItems(heroId, role, data.heroes, data.itemCounters).slice(0, 5);
}

// Curated, paraphrased hero-vs-hero wiki notes (data/hero_specific_counters.json)
// -- supplementary context only, never fed into scoring.js's math. A matchup
// may be filed under either hero's own list (whichever wiki page covered it),
// so check both before giving up. Every entry has a "direction" relative to
// whichever hero_id it's filed under ("countered_by" = vs counters hero_id,
// "counters_enemy" = hero_id counters vs) -- see pipeline/tag_hero_counters.py.

// Any note about the (a, b) matchup, either direction -- fine for general
// context (e.g. "here's what the wiki says about this pairing"), but NEVER
// use this for candidate suggestions: it doesn't tell you which way the
// advantage runs, and showing a "countered_by" note next to a pick makes it
// read as false support for that pick (this was a real bug, fixed
// 2026-08-26). Use findCounterNote() for that instead.
function findMatchupNote(a, b) {
  const fromA = (data.heroCounters[a] || []).find((e) => e.vs === b);
  if (fromA) return fromA;
  const fromB = (data.heroCounters[b] || []).find((e) => e.vs === a);
  if (fromB) return fromB;
  return null;
}

// A note that specifically supports "candidate counters enemy" -- either
// filed under candidate's own list as counters_enemy vs enemy, or filed
// under enemy's own list as countered_by vs candidate (enemy's page saying
// "candidate counters me" is the same claim from the other side). A
// countered_by note under candidate's own list (enemy counters candidate)
// is deliberately never returned here, even though findMatchupNote() would
// happily surface it -- that's the whole point of this function existing.
// Same underlying relationship as scoring.js's hasKitCounter() (which also
// nudges counter_score for exactly this pair, see weights.json's
// kit_counter_bonus) -- kept as two functions since this one needs the note
// object for display and that one only needs a boolean, but if the
// direction logic ever changes, update both.
function findCounterNote(candidateId, enemyId) {
  const ownEntry = (data.heroCounters[candidateId] || []).find(
    (e) => e.vs === enemyId && e.direction === "counters_enemy"
  );
  if (ownEntry) return ownEntry;
  const enemyEntry = (data.heroCounters[enemyId] || []).find(
    (e) => e.vs === candidateId && e.direction === "countered_by"
  );
  if (enemyEntry) return enemyEntry;
  return null;
}

function matchupNoteHtml(note, opponentId) {
  if (!note) return "";
  const itemsSuffix = note.items && note.items.length ? ` (${note.items.join(", ")})` : "";
  return `<div class="matchup-note"><span class="matchup-note-label">vs ${heroName(opponentId)}:</span> ${note.note}${itemsSuffix}</div>`;
}

// how many real recorded games back a matchup number (data/matchup_matrix.json's
// games_played) -- spelled out instead of a bare "(n=X)" since that reads as
// unexplained jargon to anyone who hasn't seen this app before (see Help panel
// for the fuller explanation). Missing for matchups not yet refreshed with the
// newer pipeline, so no games count isn't a bug, just older data.
function sampleSizeHtml(games) {
  if (games === null || games === undefined) return "";
  return ` <span class="sample-size" title="This matchup number is backed by ${games} real recorded games in the data -- more games means more confidence in it.">(${games} games on record)</span>`;
}

// shared by sampleSizeHtml's callers and the candidate breakdown below --
// "?" instead of a count when the underlying data is the old bare-number
// shape (no games tracked at all).
function gamesLabel(games) {
  return games === null || games === undefined ? "? games" : `${games} game${games === 1 ? "" : "s"}`;
}

// Per-component score breakdown shown when a candidate row is expanded
// (click to toggle). Every enemy's counter delta and every ally's synergy
// winrate, each with its real sample size -- not just the single "best"
// one the one-line reason above already shows.
function candidateBreakdownHtml(c) {
  const w = data.weights.final_score;
  // Pro's sample size is tiny compared to pub brackets (often single/double
  // digit games) -- show it right next to the number whenever the Pro view
  // is what produced it, so a 60% win rate off 10 games doesn't read with
  // the same confidence as one off 50,000.
  const baselineLabel = state.bracket === "pro"
    ? `Baseline win rate (Pro, ${gamesLabel(data.heroBaselineBrackets[c.heroId]?.pro?.games)})`
    : "Baseline win rate";
  const componentRows = [
    ["Counter", `${c.counterScore >= 0 ? "+" : ""}${Math.round(c.counterScore * 100)}%`, w.counter_score],
    ["Synergy", `${Math.round(c.synergyScore * 100)}%`, w.synergy_score],
    ["Win rate at this role", `${((c.roleFit / 2 + 0.5) * 100).toFixed(1)}%`, w.role_fit],
    [baselineLabel, `${Math.round(c.heroBaseline * 100)}%`, w.hero_baseline],
    ["Countered by enemy", `${c.counteredByEnemy >= 0 ? "+" : ""}${Math.round(c.counteredByEnemy * 100)}%`, -w.countered_by_enemy_penalty],
    ["You play this hero", `${Math.round(c.playerAffinity * 100)}%`, w.player_affinity || 0],
  ];
  const componentHtml = componentRows
    .map(([label, val, weight]) => `
      <div class="detail-row">
        <span>${label}</span>
        <span>${val} <span class="detail-weight">(weight ${Math.round(weight * 100)}%)</span></span>
      </div>`)
    .join("");

  const counterHtml = c.counterBreakdown.length
    ? c.counterBreakdown
        .map((e) => `
          <div class="detail-row">
            <span>vs ${heroName(e.heroId)}</span>
            <span>${e.delta >= 0 ? "+" : ""}${Math.round(e.delta * 100)}% <span class="detail-weight">(${gamesLabel(e.games)})</span></span>
          </div>`)
        .join("")
    : `<div class="detail-row detail-empty">No enemies drafted yet.</div>`;

  const synergyHtml = c.synergyBreakdown.length
    ? c.synergyBreakdown
        .map((a) => `
          <div class="detail-row">
            <span>with ${heroName(a.heroId)}</span>
            <span>${Math.round(a.winrate * 100)}% <span class="detail-weight">(${gamesLabel(a.games)})</span></span>
          </div>`)
        .join("")
    : `<div class="detail-row detail-empty">No teammates drafted yet.</div>`;

  return `
    <div class="candidate-detail">
      <div class="detail-section">
        <div class="detail-title">Score components</div>
        ${componentHtml}
      </div>
      <div class="detail-section">
        <div class="detail-title">Counter, vs each enemy</div>
        ${counterHtml}
      </div>
      <div class="detail-section">
        <div class="detail-title">Synergy, with each ally</div>
        ${synergyHtml}
      </div>
    </div>`;
}

// shared item-pill renderer: icon when items.json has a matching entry,
// text-only pill otherwise (item_counters.json sometimes names a category
// like "Armor items (Vanguard/Solar Crest)" rather than a real item).
function itemPillHtml(displayName, titleSuffix) {
  const icon = itemIconUrl(displayName);
  const title = titleSuffix ? `${displayName} (${titleSuffix})` : displayName;
  return icon
    ? `<span class="item-pill" title="${title}"><img src="${icon}" alt="${displayName}" />${displayName}</span>`
    : `<span class="item-pill item-pill-text" title="${title}">${displayName}</span>`;
}

function renderThreats(threat) {
  const el = document.getElementById("threat-content");
  if (state.enemyTeam.length === 0) {
    el.className = "empty";
    el.textContent = "Add enemy heroes to see threats.";
    return;
  }
  el.className = "";
  el.innerHTML = "";

  // show every drafted enemy, ranked -- capping this to just the top 2 used
  // to hide whichever hero you actually wanted item suggestions for whenever
  // it scored #3 or lower, with no way to see it short of removing other
  // enemies to force it up the ranking.
  const ranked = [...state.enemyTeam].sort(
    (a, b) => threat.normalized[b] - threat.normalized[a]
  );
  ranked.forEach((id, rank) => {
    const items = itemsForThreat(id, state.role);
    const itemsHtml = items.length
      ? items.map((i) => itemPillHtml(i.item, i.tier)).join("")
      : `<span class="empty">no item rules for this hero's tags</span>`;

    // curated note: how this threat matches up against a hero already on
    // Your Team, if any such wiki-sourced pair exists (first match wins).
    let noteHtml = "";
    for (const allyId of state.yourTeam) {
      const note = findMatchupNote(id, allyId);
      if (note) {
        noteHtml = matchupNoteHtml(note, allyId);
        break;
      }
    }

    const div = document.createElement("div");
    div.className = rank === 0 ? "threat-hero threat-hero-top" : "threat-hero";
    div.innerHTML = `
      <span class="threat-rank">#${rank + 1}</span>
      <img src="${heroIconUrl(id)}" alt="" />
      <div class="threat-hero-info">
        <div class="name">${heroName(id)} <span class="threat-pct">(${Math.round(threat.normalized[id] * 100)}% of enemy threat)</span></div>
        <div class="why">${whyText(threat.breakdowns[id])}</div>
        <div class="threat-items-label">Items to buy against this threat:</div>
        <div class="threat-items">${itemsHtml}</div>
        ${noteHtml}
      </div>`;
    el.appendChild(div);
  });
}

// build order for whichever Your Team hero is selected -- click a chip in
// Your Team to pick it explicitly, otherwise defaults to the most recent
// pick (effectiveMyHeroId). Real per-phase item pick rates from OpenDota,
// not curated/AI-generated.
function renderBuild() {
  const el = document.getElementById("build-content");
  const heroId = effectiveMyHeroId();
  if (!heroId) {
    el.className = "empty";
    el.textContent = "Add your own hero to Your Team to see its build.";
    return;
  }
  const build = data.itemBuilds[heroId];
  if (!build) {
    el.className = "empty";
    el.textContent = `No build data for ${heroName(heroId)}.`;
    return;
  }

  el.className = "";
  const hint = state.yourTeam.length > 1
    ? `<span class="build-hint">click a hero in Your Team to switch</span>`
    : "";
  el.innerHTML = `<div class="build-hero-name">${heroName(heroId)} ${hint}</div>`;
  // OpenDota's itemPopularity buckets are independent samples per time
  // window: at any given moment some players in the sample are still
  // mid-assembly on a recipe item, so its raw cheap-tier components (Ogre
  // Axe, Mithril Hammer, Staff of Wizardry, ...) show up as "popular" in the
  // same mid/late bucket as the finished item itself (Black King Bar,
  // Scythe of Vyse). Those components are a real purchase in Start/Early
  // (that's genuinely what you buy first) but just build-step noise once
  // we're looking at Mid/Late -- drop cheap-tier items from those two
  // phases, keeping only the real mid/luxury purchases.
  const filteredPhases = BUILD_PHASES.map(([key, label]) => {
    let items = build[key] || [];
    if (key === "mid_game_items" || key === "late_game_items") {
      items = items.filter((name) => {
        const item = data.itemsByName[name];
        return !item || item.tier !== "cheap";
      });
    }
    return [key, label, items];
  });
  // the same finished item (e.g. Blink Dagger, Aghanim's Scepter) also
  // routinely repeats verbatim across adjacent buckets -- show it once, in
  // the latest tier it appears in.
  const seenLater = new Set();
  const dedupedPhases = [...filteredPhases].reverse().map(([key, label, items]) => {
    const kept = items.filter((name) => !seenLater.has(name));
    kept.forEach((name) => seenLater.add(name));
    return [key, label, kept];
  }).reverse();
  for (const [key, label, items] of dedupedPhases) {
    const row = document.createElement("div");
    row.className = "build-row";
    row.innerHTML = `
      <span class="build-phase-label">${label}</span>
      <span class="build-items">${
        items.length ? items.map((name) => itemPillHtml(name)).join("") : `<span class="empty">no data</span>`
      }</span>`;
    el.appendChild(row);
  }
  // new-patch upgrades of anything this hero already builds. Curated
  // (data/item_upgrades.json): itemPopularity barely has them yet.
  const built = new Set(BUILD_PHASES.flatMap(([key]) => build[key] || []));
  const upgrades = Object.entries(data.itemUpgrades).filter(([base]) => built.has(base));
  if (upgrades.length) {
    const row = document.createElement("div");
    row.className = "build-row";
    row.innerHTML = `
      <span class="build-phase-label">Upgrades</span>
      <span class="build-items">${upgrades.map(([base, up]) => itemPillHtml(up, `upgrade of ${base}`)).join("")}</span>`;
    el.appendChild(row);
  }
}

function renderCandidates(candidates, threat) {
  const list = document.getElementById("candidates-list");
  if (state.yourTeam.length === 0 && state.enemyTeam.length === 0) {
    list.className = "empty";
    list.textContent = "Pick your role and add heroes to see suggestions.";
    return;
  }
  if (Object.keys(data.heroRoleStats).length === 0) {
    list.className = "empty";
    list.textContent = "hero_role_stats.json is empty (needs a STRATZ API key in the pipeline) -- role fit can't be computed, so no candidates pass the filter yet.";
    return;
  }
  list.className = "";
  list.innerHTML = "";

  const shown = candidates.slice(0, 8);
  // the raw finalScore is an unbounded weighted sum (SPEC.md §3.5) -- not a
  // percentage or a 0-1 scale, only meaningful *relative to the rest of this
  // list*. So show rank + a relative bar instead of the bare number; the
  // number itself is still available on hover for anyone who wants it.
  const maxScore = shown.length ? shown[0].finalScore : 0;
  const minScore = shown.length ? shown[shown.length - 1].finalScore : 0;
  const range = maxScore - minScore;

  // enemy heroes ordered biggest-threat-first, so the note shown next to a
  // candidate (if any exist) is against the enemy that matters most.
  const enemiesByThreat = [...state.enemyTeam].sort(
    (a, b) => (threat.normalized[b] || 0) - (threat.normalized[a] || 0)
  );

  shown.forEach((c, i) => {
    const parts = [];
    if (c.bestCounter && c.bestCounter.value > 0) {
      const sampleSuffix = sampleSizeHtml(c.bestCounter.games);
      parts.push(`${c.bestCounter.value >= 0 ? "+" : ""}${Math.round(c.bestCounter.value * 100)}% vs their ${heroName(c.bestCounter.heroId)}${sampleSuffix}`);
    }
    if (c.bestSynergy && c.bestSynergy.value > 0.5) {
      parts.push(`strong synergy with your ${heroName(c.bestSynergy.heroId)}`);
    }
    if (c.playerAffinity > 0 && c.playerHeroStat) {
      const wr = Math.round((c.playerHeroStat.win / c.playerHeroStat.games) * 100);
      parts.push(`you play this hero (${c.playerHeroStat.games} games, ${wr}% WR)`);
    }
    const reason = parts.join(", ") || "solid all-round pick for this role";

    // curated note: how this candidate counters the biggest matching enemy
    // threat, if any such wiki-sourced pair exists. Direction-aware -- only
    // ever shows a note that supports picking this candidate, never one
    // that says the enemy counters them (see findCounterNote()).
    let noteHtml = "";
    for (const enemyId of enemiesByThreat) {
      const note = findCounterNote(c.heroId, enemyId);
      if (note) {
        noteHtml = matchupNoteHtml(note, enemyId);
        break;
      }
    }

    // min bar width 12% so even the last-place shown candidate reads as a bar, not a sliver
    const barPct = range > 0 ? 12 + ((c.finalScore - minScore) / range) * 88 : 100;
    const scoreTitle =
      `Overall pick score: ${c.finalScore.toFixed(3)} (raw, not a percentage -- ` +
      `only meaningful relative to others in this list). Combines counter (35%), ` +
      `synergy (25%), role fit (20%), baseline strength (10%), minus how hard ` +
      `the enemy counters this pick (10%), plus a small bonus if it's a hero ` +
      `you personally play a lot (5%, only if configured).`;

    const li = document.createElement("li");
    li.className = "candidate";
    li.title = scoreTitle;
    li.innerHTML = `
      <span class="rank">#${i + 1}</span>
      <img src="${heroIconUrl(c.heroId)}" alt="" />
      <div class="info">
        <div class="name">${heroName(c.heroId)}</div>
        <div class="reason">${reason}</div>
        <div class="score-bar"><div class="score-bar-fill" style="width:${barPct}%"></div></div>
        ${noteHtml}
        ${candidateBreakdownHtml(c)}
      </div>`;
    li.addEventListener("click", () => li.classList.toggle("expanded"));
    list.appendChild(li);
  });
}

function renderAll() {
  renderTopBar();
  renderGrid();
  renderChips("yourTeam", "yours-chips", "yours-count");
  renderChips("enemyTeam", "enemy-chips", "enemy-count");
  renderChips("banned", "banned-chips");
  renderComposition();

  renderBuild();

  const { candidates, threat } = Scoring.rankCandidates(ctxForScoring(), data);
  renderThreats(threat);
  renderCandidates(candidates, threat);
}

function isHelpOpen() {
  return !document.getElementById("help-overlay").classList.contains("hidden");
}
function openHelp() {
  document.getElementById("help-overlay").classList.remove("hidden");
}
function closeHelp() {
  document.getElementById("help-overlay").classList.add("hidden");
}

function isProfileOpen() {
  return !document.getElementById("profile-overlay").classList.contains("hidden");
}
function setProfileStatus(text, kind) {
  const status = document.getElementById("profile-status");
  status.textContent = text;
  status.className = kind ? `help-note ${kind}` : "help-note";
}
function openProfile() {
  document.getElementById("profile-overlay").classList.remove("hidden");
  const stored = loadStoredProfile();
  const input = document.getElementById("profile-input");
  if (stored && stored.accountId) {
    input.value = stored.accountId;
    const count = stored.stats ? Object.keys(stored.stats).length : 0;
    setProfileStatus(`Currently using account ${stored.accountId} (${count} hero${count === 1 ? "" : "es"} loaded).`);
  } else {
    input.value = "";
    setProfileStatus("No personal account set -- using the site default.");
  }
}
function closeProfile() {
  document.getElementById("profile-overlay").classList.add("hidden");
}
async function saveProfile() {
  const id = document.getElementById("profile-input").value.trim();
  if (!id || !/^\d+$/.test(id)) {
    setProfileStatus("Enter a valid numeric account id.", "error");
    return;
  }
  setProfileStatus("Loading...");
  try {
    const stats = await fetchLivePlayerHeroStats(id);
    data.playerHeroStats = stats;
    saveStoredProfile(id, stats);
    const count = Object.keys(stats).length;
    setProfileStatus(`Saved -- ${count} hero${count === 1 ? "" : "es"} loaded.`, "ok");
    renderAll();
  } catch {
    setProfileStatus("Couldn't load stats for that id -- check it's correct and your profile isn't set to private.", "error");
  }
}
function clearProfile() {
  clearStoredProfile();
  data.playerHeroStats = data.bakedPlayerHeroStats || {};
  document.getElementById("profile-input").value = "";
  setProfileStatus("Cleared -- back to the site default.");
  renderAll();
}

function applyCompositionVisibility() {
  document.getElementById("comp-box").classList.toggle("hidden", !state.showComposition);
  document.getElementById("comp-toggle-btn").setAttribute("aria-pressed", String(state.showComposition));
}

function wireControls() {
  document.getElementById("comp-toggle-btn").addEventListener("click", () => {
    state.showComposition = !state.showComposition;
    saveShowComposition(state.showComposition);
    applyCompositionVisibility();
    renderComposition();
  });

  const bracketSelect = document.getElementById("bracket-select");
  bracketSelect.value = state.bracket;
  bracketSelect.addEventListener("change", async () => {
    state.bracket = bracketSelect.value;
    saveBracket(state.bracket);
    bracketSelect.disabled = true; // the matchup file for a not-yet-seen bracket is a real fetch
    await ensureStratzMatchupLoaded(state.bracket);
    bracketSelect.disabled = false;
    renderAll();
  });

  document.getElementById("help-btn").addEventListener("click", openHelp);
  document.getElementById("help-close").addEventListener("click", closeHelp);
  document.getElementById("help-overlay").addEventListener("click", (e) => {
    if (e.target.id === "help-overlay") closeHelp(); // click on the backdrop, not the panel itself
  });

  document.getElementById("profile-btn").addEventListener("click", openProfile);
  document.getElementById("profile-close").addEventListener("click", closeProfile);
  document.getElementById("profile-overlay").addEventListener("click", (e) => {
    if (e.target.id === "profile-overlay") closeProfile();
  });
  document.getElementById("profile-save-btn").addEventListener("click", saveProfile);
  document.getElementById("profile-clear-btn").addEventListener("click", clearProfile);
  document.getElementById("profile-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveProfile();
    }
  });

  document.querySelectorAll(".role-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.role = btn.dataset.role;
      renderAll();
    });
  });
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.addMode = btn.dataset.mode;
      renderTopBar();
    });
  });
  document.getElementById("reset-btn").addEventListener("click", resetTeams);
  const searchBox = document.getElementById("search");

  // Dota client hero-picker behavior: keystrokes within SEARCH_IDLE_MS of
  // each other accumulate into one search term; once you go quiet for that
  // long, the term is dropped, so the next keystroke starts a fresh search
  // instead of resuming the stale one.
  const SEARCH_IDLE_MS = 1500;
  let idleTimer = null;
  function touchSearch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => setSearch(""), SEARCH_IDLE_MS);
  }
  function setSearch(value) {
    state.search = value;
    searchBox.value = value;
    renderGrid();
  }

  // Enter adds the hero directly once the search has narrowed to exactly
  // one still-pickable match -- lets a fast draft run as type-name/Enter,
  // type-name/Enter with no clicking at all. Shift/Alt still override which
  // list it goes to, same as a click (see addModeForEvent).
  function tryAddSoleMatch(e) {
    const matches = matchingPickableHeroIds();
    if (matches.length !== 1) return false;
    addHero(matches[0], addModeForEvent(e));
    clearTimeout(idleTimer);
    setSearch("");
    return true;
  }

  searchBox.addEventListener("input", (e) => {
    setSearch(e.target.value);
    if (e.target.value) touchSearch();
    else clearTimeout(idleTimer);
  });
  searchBox.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      clearTimeout(idleTimer);
      setSearch("");
      searchBox.blur();
    } else if (e.key === "Enter") {
      e.preventDefault();
      tryAddSoleMatch(e);
    }
  });

  // type-to-filter without clicking the search box first (like the Dota
  // client's hero picker) -- only when focus isn't already in a text field,
  // so it doesn't fight with normal typing there.
  document.addEventListener("keydown", (e) => {
    if (isHelpOpen()) {
      if (e.key === "Escape") closeHelp();
      return; // don't let type-to-search steal keystrokes while Help is open
    }
    if (isProfileOpen()) {
      if (e.key === "Escape") closeProfile();
      return; // don't let type-to-search steal keystrokes while the profile dialog is open
    }
    const active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) return;

    if (e.key === "Enter") {
      e.preventDefault();
      tryAddSoleMatch(e);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === "Escape") {
      clearTimeout(idleTimer);
      setSearch("");
      return;
    } else if (e.key === "Backspace") {
      setSearch(state.search.slice(0, -1));
    } else if (e.key.length === 1) {
      setSearch(state.search + e.key);
    } else {
      return;
    }
    e.preventDefault();
    touchSearch();
  });
}

// static for the whole session (meta.json is written once per pipeline run,
// not per draft-state change) -- rendered once here rather than from
// renderAll(). Missing/empty meta.json (pipeline hasn't been re-run since
// this was added) just leaves the footer blank, not broken.
function renderMeta() {
  const el = document.getElementById("data-footer");
  const meta = data.meta;
  if (!meta || !meta.last_refreshed) {
    el.textContent = "";
    return;
  }
  const patchPart = meta.patch_name ? ` &middot; patch ${meta.patch_name}` : "";
  el.innerHTML = `Data last refreshed ${meta.last_refreshed}${patchPart}`;
}

async function main() {
  wireControls();
  applyCompositionVisibility();
  try {
    await loadData();
    await ensureStratzMatchupLoaded(state.bracket);
  } catch (err) {
    document.getElementById("hero-grid").textContent =
      "Failed to load data/*.json -- serve this folder over http (see README/CLAUDE.md), don't open index.html directly. " + err.message;
    return;
  }
  renderAll();
  renderMeta();
}

main();
