// Pure scoring functions, SPEC.md §3. No DOM, no network, no globals besides
// what's passed in -- these are unit tested directly under Node (tests/) and
// loaded as a plain <script> in the browser (see index.html).

function getMatchup(matchupMatrix, a, b) {
  const row = matchupMatrix[a];
  const cell = row && row[b] !== undefined ? row[b] : 0;
  // matchup_matrix.json entries are either a bare shrunk-delta number (old
  // pipeline output, still committed) or {delta, games} (new -- games kept
  // for judging sample-size confidence, not used in scoring math itself).
  return typeof cell === "object" ? cell.delta : cell;
}

function getMatchupGames(matchupMatrix, a, b) {
  const row = matchupMatrix[a];
  const cell = row && row[b] !== undefined ? row[b] : 0;
  return typeof cell === "object" ? cell.games : null; // null = old-format data, sample size unknown
}

function getSynergy(synergyMatrix, a, b) {
  const row = synergyMatrix[a];
  const cell = row && row[b] !== undefined ? row[b] : 0.5; // neutral: no data = coinflip
  // synergy_matrix.json entries are either a bare shrunk-winrate number (old
  // pipeline output, still committed) or {winrate, games} (new) -- same
  // backward-compat shape as matchup_matrix.json's getMatchup/getMatchupGames.
  return typeof cell === "object" ? cell.winrate : cell;
}

function getSynergyGames(synergyMatrix, a, b) {
  const row = synergyMatrix[a];
  const cell = row && row[b] !== undefined ? row[b] : 0;
  return typeof cell === "object" ? cell.games : null; // null = old-format data, sample size unknown
}

// Matchup source: STRATZ (primary, as of 2026-11 -- evaluated against real
// match outcomes before switching, see git log) with OpenDota as a per-pair
// fallback, not a full replacement -- a pair STRATZ hasn't got enough games
// for (matchup_stratz_games_floor, weights.json) falls back to OpenDota's
// row for *that pair only*, not the whole matrix. stratzMatrix is whichever
// bracket's matrix app.js currently has loaded (it owns the bracket->file
// mapping and lazy-loading; this function just merges two already-resolved
// matrices). source !== "stratz", or no stratzMatrix loaded yet, -> returns
// openDotaMatrix unchanged (also the config switch to flip back entirely).
function buildEffectiveMatchupMatrix(openDotaMatrix, stratzMatrix, gamesFloor, source) {
  if (source !== "stratz" || !stratzMatrix) return openDotaMatrix;
  const merged = {};
  const allHeroIds = new Set([...Object.keys(openDotaMatrix), ...Object.keys(stratzMatrix)]);
  for (const a of allHeroIds) {
    merged[a] = {};
    const opponents = new Set([
      ...Object.keys(openDotaMatrix[a] || {}),
      ...Object.keys(stratzMatrix[a] || {}),
    ]);
    for (const b of opponents) {
      const stratzGames = getMatchupGames(stratzMatrix, a, b);
      if (stratzGames !== null && stratzGames >= gamesFloor) {
        merged[a][b] = { delta: getMatchup(stratzMatrix, a, b), games: stratzGames };
      } else if (openDotaMatrix[a] && openDotaMatrix[a][b] !== undefined) {
        merged[a][b] = openDotaMatrix[a][b];
      }
    }
  }
  return merged;
}

// Interaction-only counter (weights.json: counter_interaction_only, default
// off). A raw matchup delta d(A,B) mixes "A is strong against everyone" with
// "A is specifically good against B": measured on the STRATZ all-bracket
// matrix, 42% of delta variance is that hero-wide shared part, and by the
// ranking's own numbers corr(counter_score, hero_baseline) climbs to 0.95-0.98
// at 5 enemies -- late in a draft counter_score is mostly a second copy of
// baseline. Subtracting each hero's average edge across all its opponents
// from its whole row leaves only the pair-specific part. Row mean is the
// plain average over every opponent in the row (not game-weighted). The
// result is no longer antisymmetric (d'(A,B) != -d'(B,A)), which is fine
// because counter_score reads the candidate's row and the penalty reads the
// enemy's row.
function centerMatchupRows(matrix) {
  const out = {};
  for (const a of Object.keys(matrix)) {
    const opponents = Object.keys(matrix[a]);
    if (opponents.length === 0) { out[a] = {}; continue; }
    let sum = 0;
    for (const b of opponents) sum += getMatchup(matrix, a, b);
    const mean = sum / opponents.length;
    out[a] = {};
    for (const b of opponents) {
      out[a][b] = { delta: getMatchup(matrix, a, b) - mean, games: getMatchupGames(matrix, a, b) };
    }
  }
  return out;
}

// Bracket toggle (hero_baseline + role stats only -- matchup/synergy don't
// have per-bracket data yet). bracket "all"/falsy -> heroBaseline.json's
// existing bare-number value, unchanged (this is what makes "All" reproduce
// today's numbers exactly). Any other bracket key reads hero_baseline_
// brackets.json instead; missing data there (e.g. a bracket the pipeline
// hasn't refreshed yet) falls back to neutral 0.5, same as "no data at all"
// everywhere else in this file.
function getHeroBaseline(heroBaseline, heroBaselineBrackets, heroId, bracket) {
  if (!bracket || bracket === "all") {
    return heroBaseline[heroId] !== undefined ? heroBaseline[heroId] : 0.5;
  }
  const entry = heroBaselineBrackets && heroBaselineBrackets[heroId] && heroBaselineBrackets[heroId][bracket];
  return entry ? entry.winrate : 0.5;
}

// Does a curated, wiki-sourced counters_enemy relationship exist for
// candidate vs enemy, in either direction it could be filed under
// (hero_specific_counters.json's third data layer)? Mirrors app.js's
// findCounterNote() but as a boolean, since counterScore() only needs to
// know whether to apply the bonus, not the note text.
function hasKitCounter(heroCounters, candidateId, enemyId) {
  if (!heroCounters) return false;
  const ownEntry = (heroCounters[candidateId] || []).some(
    (e) => e.vs === enemyId && e.direction === "counters_enemy"
  );
  if (ownEntry) return true;
  return (heroCounters[enemyId] || []).some(
    (e) => e.vs === candidateId && e.direction === "countered_by"
  );
}

// §3.1. heroCounters/kitCounterBonus are optional: when given, a known kit
// counter the raw matchup stats haven't caught up to yet (thin/noisy
// sample) gets a modest per-enemy nudge on top of the real delta -- not an
// override, since it's added before the threat-weighting and the final
// -1..1 normalization, so it can't swing further than a single strong real
// matchup would. See weights.json's kit_counter_bonus for the magnitude,
// and CLAUDE.md/this session's Anti-Mage vs Morphling case for why this
// exists: a real, curated counter interaction the stats currently disagree
// with (added 2026-08-26).
function counterScore(candidateId, enemyIds, matchupMatrix, threatWeights, heroCounters, kitCounterBonus) {
  let score = 0;
  for (const e of enemyIds) {
    let delta = getMatchup(matchupMatrix, candidateId, e);
    if (kitCounterBonus && hasKitCounter(heroCounters, candidateId, e)) {
      delta += kitCounterBonus;
    }
    score += delta * (threatWeights[e] || 0);
  }
  return score;
}

// §3.2
function synergyScore(candidateId, teamIds, synergyMatrix) {
  if (teamIds.length === 0) return 0.5;
  const sum = teamIds.reduce((acc, t) => acc + getSynergy(synergyMatrix, candidateId, t), 0);
  return sum / teamIds.length;
}

// average matchup of `heroIds` against `against` -- positive = heroIds favored
function avgMatchupAgainst(matchupMatrix, heroIds, against) {
  if (heroIds.length === 0) return 0;
  const sum = heroIds.reduce((acc, h) => acc + getMatchup(matchupMatrix, h, against), 0);
  return sum / heroIds.length;
}

function avgSynergyWithRest(synergyMatrix, enemyId, restOfEnemyTeam) {
  if (restOfEnemyTeam.length === 0) return 0.5;
  const sum = restOfEnemyTeam.reduce((acc, o) => acc + getSynergy(synergyMatrix, enemyId, o), 0);
  return sum / restOfEnemyTeam.length;
}

// §3.3a. pickOrderIndex: 0-based position this hero was picked in the draft
// (0 = first pick). totalPicks: how many heroes have been picked so far.
// Earlier pick -> higher priority. No picks yet -> neutral 0.5.
function pickOrderPriority(pickOrderIndex, totalPicks) {
  if (totalPicks <= 1) return 0.5;
  return (totalPicks - 1 - pickOrderIndex) / (totalPicks - 1);
}

// §3.3a broken into named components so the UI can say *why* a hero is the
// biggest threat (baseline strength / enabled by synergy / uncountered).
function baseThreatBreakdown(enemyId, ctx, weights) {
  const { enemyTeamIds, yourTeamIds, heroBaseline, heroBaselineBrackets, bracket, synergyMatrix, matchupMatrix, pickOrderIndex, totalPicks } = ctx;
  const restOfTheirTeam = enemyTeamIds.filter((h) => h !== enemyId);

  const w = weights.base_threat;
  const baseline = w.hero_baseline * getHeroBaseline(heroBaseline, heroBaselineBrackets, enemyId, bracket);
  const enabledBySynergy = w.synergy_with_their_team * avgSynergyWithRest(synergyMatrix, enemyId, restOfTheirTeam);
  // negative when your picks already favor you against this enemy (spec §3.3a)
  const alreadyCountered = w.countered_by_your_team * -avgMatchupAgainst(matchupMatrix, yourTeamIds, enemyId);
  const pickOrder = w.pick_order_priority * pickOrderPriority(pickOrderIndex, totalPicks);

  return {
    baseline,
    enabledBySynergy,
    alreadyCountered,
    pickOrder,
    total: baseline + enabledBySynergy + alreadyCountered + pickOrder,
  };
}

function baseThreat(enemyId, ctx, weights) {
  return baseThreatBreakdown(enemyId, ctx, weights).total;
}

// §3.3b. A hero can carry multiple threat_profile tags; average their
// relevance for this role. No tags -> neutral 1.0 (spec doesn't define this
// case; untagged heroes shouldn't be silently zeroed out of threat scoring).
function roleRelevance(threatProfileTags, role, roleRelevanceTable) {
  if (!threatProfileTags || threatProfileTags.length === 0) return 1.0;
  const values = threatProfileTags
    .map((tag) => roleRelevanceTable[tag] && roleRelevanceTable[tag][role])
    .filter((v) => v !== undefined);
  if (values.length === 0) return 1.0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// §3.3 end-to-end: base_threat * role_relevance for every enemy, then
// normalized so weights sum to 1 across the enemy team. Returns
// { [enemyId]: normalizedWeight }, plus the raw threat components are
// available via computeThreatBreakdown for the UI's "why" callout.
function computeThreatWeights(ctx, heroThreatProfiles, weights) {
  const raw = {};
  const breakdowns = {};
  for (let i = 0; i < ctx.enemyTeamIds.length; i++) {
    const enemyId = ctx.enemyTeamIds[i];
    const enemyCtx = { ...ctx, pickOrderIndex: ctx.pickOrderIndexByHero[enemyId] };
    const breakdown = baseThreatBreakdown(enemyId, enemyCtx, weights);
    const rel = roleRelevance(heroThreatProfiles[enemyId], ctx.role, weights.role_relevance_table);
    raw[enemyId] = breakdown.total * rel;
    breakdowns[enemyId] = breakdown;
  }
  const total = Object.values(raw).reduce((a, b) => a + b, 0);
  const normalized = {};
  for (const enemyId of ctx.enemyTeamIds) {
    normalized[enemyId] = total > 0 ? raw[enemyId] / total : 1 / ctx.enemyTeamIds.length;
  }
  return { raw, normalized, breakdowns };
}

// §3.4. Returns null when the hero is filtered out for near-zero pickrate at
// this role -- caller must exclude these from the candidate list entirely.
// Pick rate is ONLY that exclusion filter, never part of the score: it used to
// be 0.3 * (pickrate / max pickrate at the role), and measured 2026-11 at
// pos 2 that term was 80.6% of role_fit's variance (win rate 19.4%, the two
// uncorrelated) and 103% of Sniper's +0.187 role_fit contribution -- role_fit
// was mostly a popularity ranking, not a "how well does this hero do here"
// signal, and it outvoted a confirmed-negative matchup. What's left is the
// hero's win rate at the role, mapped to -1..1 as (wr - 0.5) * 2.
// bracket "all"/falsy/"pro" -> the base (unfiltered) winrate/pickrate,
// unchanged -- "pro" has no per-position role-stats source (Pro is
// hero_baseline-only, see getHeroBaseline), so it falls back to "All" here
// rather than silently reading nothing. Any bracket group reads
// base.byBracket[bracket]; missing data there (not enough recent games at
// that hero+position+bracket to have a row at all) is treated the same as
// the near-zero-pickrate exclusion -- not enough signal to trust a role-fit
// claim, not "fall back and pretend we know."
function roleFit(candidateId, role, roleStatsMap, pickrateFloor, bracket) {
  const base = roleStatsMap[candidateId] && roleStatsMap[candidateId][role];
  if (!base) return null;
  const stats = (bracket && bracket !== "all" && bracket !== "pro")
    ? (base.byBracket && base.byBracket[bracket]) || null
    : base;
  if (!stats || stats.pickrate < pickrateFloor) return null;
  return Math.max(-1, Math.min(1, (stats.winrate - 0.5) * 2));
}

// Personal hero-affinity bonus (optional, single-user feature -- see
// data/player_hero_stats.json, built by pipeline/build_player_hero_stats()).
// 0 when you've never played the hero or playerHeroStats is missing/empty
// (the default state for anyone who hasn't configured DOTA_ACCOUNT_ID),
// ramping linearly from gamesFloor (a single fluke game doesn't count as a
// main) to gamesCap (full strength) -- deliberately games-based, not
// win-rate-based: the point is "you have reps on this hero," not "you got
// lucky on a small personal sample."
function playerHeroAffinity(candidateId, playerHeroStats, gamesFloor, gamesCap) {
  const games = (playerHeroStats && playerHeroStats[candidateId] && playerHeroStats[candidateId].games) || 0;
  if (games <= gamesFloor) return 0;
  if (games >= gamesCap) return 1;
  return (games - gamesFloor) / (gamesCap - gamesFloor);
}

// Team composition: each category maps to the closest existing hand-curated
// §2 tag or §3.3b threat_profile value -- the tag vocabulary itself is fixed
// (hand-curated, reviewed per-hero), so this reuses it rather than adding a
// new tagging pass. Push and Wave Clear collapse into one category: nothing
// in the current vocabulary distinguishes "clears a wave fast" from
// "pushes/split-pushes lanes" as a separate signal, so listing them
// separately would just repeat the same heroes under two labels.
const COMPOSITION_CATEGORIES = [
  { key: "disable", label: "Disable", source: "tags", values: ["disable-heavy"] },
  { key: "initiation", label: "Initiation", source: "tags", values: ["lockdown-combo"] },
  { key: "save_heal", label: "Save / Heal", source: "tags", values: ["healing-heavy"] },
  { key: "push_waveclear", label: "Push / Wave Clear", source: "threat_profile", values: ["pusher", "split-pusher"] },
  { key: "magic_damage", label: "Magic Damage", source: "tags", values: ["magic-burst"] },
  { key: "physical_damage", label: "Physical Damage", source: "tags", values: ["physical-burst"] },
  { key: "pick_off", label: "Pick-off", source: "threat_profile", values: ["pick-off"] },
];

function heroHasCategory(hero, category) {
  const list = (hero && (category.source === "tags" ? hero.tags : hero.threat_profile)) || [];
  return category.values.some((v) => list.includes(v));
}

// For each category: whether any hero on teamIds already covers it.
function teamComposition(teamIds, heroes) {
  return COMPOSITION_CATEGORIES.map((cat) => ({
    key: cat.key,
    label: cat.label,
    present: teamIds.some((id) => heroHasCategory(heroes[id], cat)),
  }));
}

// Every §3.5 component is centered at a neutral value and expressed as "how
// far from neutral" before it reaches here: counter_score/counteredByEnemy
// are already win-rate deltas (neutral 0), synergy_score/hero_baseline are
// raw win rates (neutral 0.5). Map all of them onto the same -1..1 scale
// with the same *2-from-neutral transform roleFit already uses for its own
// winrate term, so a 0.35 weight and a 0.20 weight are comparing like
// quantities instead of a fractional win-rate delta against a term that
// natively swings close to +-1 -- role_fit was swamping the matchup signal
// before this normalization (found 2026-08-26: Sniper's much higher
// unnormalized role_fit outranked Puck despite a much weaker counter into
// the same enemy).
function normalizeFromNeutral(value, neutral) {
  return Math.max(-1, Math.min(1, (value - neutral) * 2));
}

// counter_score/counteredByEnemy both live in the same domain as raw
// matchup_matrix deltas, so they get normalized by a scale fit to THAT
// matrix's own spread, not the fixed *2 borrowed from roleFit's winrate
// term above (which was never actually calibrated to how wide real
// matchup deltas run -- found 2026-11: even OpenDota's own p95 |delta|
// only mapped to ~0.18 on the -1..1 scale under the old fixed *2, meaning
// counter_score could barely ever approach its configured weight). Scale
// so 2 standard deviations of |delta| across the active matrix reaches
// 1.0 -- a conventional "this covers most of the real spread" band,
// recomputed from whichever matrix (bracket + source) is actually in use
// so it can't go stale the way a baked-in constant would across a data
// swap or a bracket switch. Falls back to the original 2.0 for a
// degenerate/empty matrix (e.g. in tests) rather than dividing by zero.
function computeMatchupDeltaScale(matrix) {
  if (!matrix) return 2.0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  // every directed entry, not one orientation per pair: identical for the
  // antisymmetric raw matrix (each pair contributes +d and -d), and the only
  // correct reading for a row-centered matrix, which isn't antisymmetric.
  for (const a of Object.keys(matrix)) {
    for (const b of Object.keys(matrix[a])) {
      const d = getMatchup(matrix, a, b);
      sum += d;
      sumSq += d * d;
      n++;
    }
  }
  if (n === 0) return 2.0;
  const mean = sum / n;
  const variance = sumSq / n - mean * mean;
  const std = Math.sqrt(Math.max(0, variance));
  return std > 0 ? 1 / (2 * std) : 2.0;
}

// Mean + 1/(2*std) scale of an arbitrary list of component values -- the
// same "2 standard deviations reaches 1.0" rule computeMatchupDeltaScale
// applies to matchup deltas, for the components that aren't deltas. Without
// it the weights in weights.json don't mean what they say: measured
// 2026-11 across 4 real drafts, once counter_score was fit to its own
// distribution it carried ~74% of ranking variance against a nominal 35%
// weight (counter + penalty ~94% against 45%), while role_fit (normalized
// std ~0.06-0.09) and hero_baseline (~0.04-0.06) -- both left on borrowed
// fixed scales -- carried 3-5% and ~2.5% against nominal 20% / 10%.
function computeSpreadScale(values, fallbackScale) {
  const n = values.length;
  if (n < 2) return { center: 0, scale: fallbackScale };
  const center = values.reduce((s, x) => s + x, 0) / n;
  const variance = values.reduce((s, x) => s + (x - center) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  return { center, scale: std > 1e-9 ? 1 / (2 * std) : fallbackScale };
}

// scales = { matchup, baseline, roleFit: {center, scale} }, all computed once
// per rankCandidates() pass from the distributions actually in play.
// Anything missing falls back to the original fixed behavior, so direct
// callers (tests, one-off scripts) that don't pass scales keep old results.
// scales.synergy is only set for the STRATZ synergy source -- see
// rankCandidates(); otherwise synergy stays on the original fixed *2.
function finalScore(parts, weights, scales) {
  const w = weights.final_score;
  const s = scales || {};
  const matchupScale = s.matchup || 2.0;
  const baselineScale = s.baseline || 2.0;
  const rf = s.roleFit || { center: 0, scale: 1 };
  const clamp = (x) => Math.max(-1, Math.min(1, x));
  // counter/penalty may carry their own per-draft scale (interaction-only
  // mode, see rankCandidates); otherwise they share the matrix-wide one.
  const counterNorm = clamp(parts.counterScore * (s.counter || matchupScale));
  // s.synergy = per-draft scale (STRATZ synergy source); absent -> original fixed *2
  const synergyNorm = s.synergy ? clamp((parts.synergyScore - 0.5) * s.synergy) : normalizeFromNeutral(parts.synergyScore, 0.5);
  const roleFitNorm = clamp((parts.roleFit - rf.center) * rf.scale);
  const baselineNorm = clamp((parts.heroBaseline - 0.5) * baselineScale);
  const counteredByNorm = clamp(parts.counteredByEnemy * (s.penalty || matchupScale));
  const playerAffinityVal = parts.playerAffinity || 0; // already 0..1-shaped
  return (
    w.counter_score * counterNorm +
    w.synergy_score * synergyNorm +
    w.role_fit * roleFitNorm +
    w.hero_baseline * baselineNorm +
    -w.countered_by_enemy_penalty * counteredByNorm +
    (w.player_affinity || 0) * playerAffinityVal
  );
}

// Ties everything together for one candidate hero. ctx carries the draft
// state (see computeThreatWeights); heroes/data are the loaded JSON files.
function scoreCandidate(candidateId, ctx, threatWeights, data) {
  const roleFitVal = roleFit(
    candidateId,
    ctx.role,
    data.heroRoleStats,
    data.weights.role_fit_pickrate_floor,
    ctx.bracket
  );
  if (roleFitVal === null) return null; // excluded, not just penalized (§3.4)

  const counterScoreVal = counterScore(
    candidateId,
    ctx.enemyTeamIds,
    data.matchupMatrix,
    threatWeights,
    data.heroCounters,
    data.weights.kit_counter_bonus
  );
  const synergyScoreVal = synergyScore(candidateId, ctx.yourTeamIds, data.synergyMatrix);
  const heroBaselineVal = getHeroBaseline(data.heroBaseline, data.heroBaselineBrackets, candidateId, ctx.bracket);
  const counteredByEnemyVal = avgMatchupAgainst(data.matchupMatrix, ctx.enemyTeamIds, candidateId);
  const playerAffinityVal = playerHeroAffinity(
    candidateId,
    data.playerHeroStats,
    data.weights.player_affinity_games_floor,
    data.weights.player_affinity_games_cap
  );

  const final = finalScore(
    {
      counterScore: counterScoreVal,
      synergyScore: synergyScoreVal,
      roleFit: roleFitVal,
      heroBaseline: heroBaselineVal,
      counteredByEnemy: counteredByEnemyVal,
      playerAffinity: playerAffinityVal,
    },
    data.weights,
    ctx.scales
  );

  // for the UI's one-line reason ("+14% vs their Storm Spirit, strong synergy
  // with your Ogre Magi", spec §5) -- the single best contributor of each kind.
  const bestCounter = ctx.enemyTeamIds.reduce((best, e) => {
    const v = getMatchup(data.matchupMatrix, candidateId, e);
    if (!best || v > best.value) {
      return { heroId: e, value: v, games: getMatchupGames(data.matchupMatrix, candidateId, e) };
    }
    return best;
  }, null);
  const bestSynergy = ctx.yourTeamIds.reduce((best, t) => {
    const v = getSynergy(data.synergyMatrix, candidateId, t);
    if (!best || v > best.value) {
      return { heroId: t, value: v, games: getSynergyGames(data.synergyMatrix, candidateId, t) };
    }
    return best;
  }, null);

  // full per-enemy/per-ally breakdown (not just the "best" one above) for
  // the UI's expandable score-breakdown view, each with its real sample
  // size where known -- a thin matchup/synergy sample should read
  // differently from a well-supported one, not just as a bare number.
  const counterBreakdown = ctx.enemyTeamIds.map((e) => ({
    heroId: e,
    delta: getMatchup(data.matchupMatrix, candidateId, e),
    games: getMatchupGames(data.matchupMatrix, candidateId, e),
    threatWeight: threatWeights[e] || 0,
  }));
  const synergyBreakdown = ctx.yourTeamIds.map((t) => ({
    heroId: t,
    winrate: getSynergy(data.synergyMatrix, candidateId, t),
    games: getSynergyGames(data.synergyMatrix, candidateId, t),
  }));

  return {
    heroId: candidateId,
    finalScore: final,
    counterScore: counterScoreVal,
    synergyScore: synergyScoreVal,
    roleFit: roleFitVal,
    heroBaseline: heroBaselineVal,
    counteredByEnemy: counteredByEnemyVal,
    playerAffinity: playerAffinityVal,
    playerHeroStat: (data.playerHeroStats && data.playerHeroStats[candidateId]) || null,
    bestCounter,
    bestSynergy,
    counterBreakdown,
    synergyBreakdown,
  };
}

// Full ranked candidate list for the UI (§3.5, §5). Excludes picked/banned
// heroes and anyone filtered out by role_fit. `data` = the loaded JSON files
// (heroes, matchupMatrix, synergyMatrix, heroBaseline, heroRoleStats,
// weights) plus itemCounters for suggestions elsewhere.
function rankCandidates(ctx, data) {
  const excluded = new Set([...ctx.yourTeamIds, ...ctx.enemyTeamIds, ...(ctx.bannedIds || [])]);
  const allHeroIds = Object.keys(data.heroes);

  const heroThreatProfiles = {};
  for (const hid of allHeroIds) heroThreatProfiles[hid] = data.heroes[hid].threat_profile;

  // merged once per call (not per-candidate) -- data.matchupMatrixStratz is
  // whichever bracket's STRATZ matrix app.js currently has loaded for
  // ctx.bracket; see buildEffectiveMatchupMatrix's comment for the fallback
  // rule. Everything downstream (threat scoring, counter scoring, the UI's
  // per-enemy breakdown) reads this instead of data.matchupMatrix directly,
  // so it's consistent across the whole scoring pass.
  const effectiveMatchup = buildEffectiveMatchupMatrix(
    data.matchupMatrix,
    data.matchupMatrixStratz,
    data.weights.matchup_stratz_games_floor,
    data.weights.matchup_source
  );
  // counter_score / the penalty / the UI's per-enemy breakdown read the
  // interaction-only version when the switch is on; threat ranking below keeps
  // the raw edges (it asks "who is strong", which is exactly the shared part).
  const counterMatrix = data.weights.counter_interaction_only ? centerMatchupRows(effectiveMatchup) : effectiveMatchup;
  // computed once from the matrix actually used for counter scoring, not a
  // fixed constant -- see computeMatchupDeltaScale's comment. Threaded
  // through ctx so every candidate's finalScore() call in this pass uses the
  // same scale.
  const matchupScale = computeMatchupDeltaScale(counterMatrix);

  // synergy_source "stratz" (+ its bracket file loaded) -> STRATZ with-teammate
  // excess win rates (0.5 = neutral, same shape as the OpenDota matrix); any
  // other value, or a missing file, keeps the old OpenDota matrix.
  const useStratzSynergy = data.weights.synergy_source === "stratz" && !!data.synergyMatrixStratz;
  const synergyMatrix = useStratzSynergy ? data.synergyMatrixStratz : data.synergyMatrix;
  const effectiveData = { ...data, matchupMatrix: counterMatrix, synergyMatrix };

  const threatCtx = {
    ...ctx,
    heroBaseline: data.heroBaseline,
    heroBaselineBrackets: data.heroBaselineBrackets,
    synergyMatrix,
    matchupMatrix: effectiveMatchup,
  };
  const threat = computeThreatWeights(threatCtx, heroThreatProfiles, data.weights);

  // Same distribution-fit idea for the other two components that have a real,
  // trustworthy distribution (see computeSpreadScale). baseline: spread of
  // the active bracket's per-hero win rates. roleFit: spread across every
  // hero that clears the pickrate floor at this role (draft-independent, so
  // picking/banning someone doesn't shift everyone else's scale).
  // Synergy is only rescaled for the STRATZ source (see scales.synergy below):
  // the old OpenDota matrix is ~3 games/pair shrunk toward 0.5, so its spread
  // is mostly noise and fitting 1/(2*std) to it would amplify that noise up
  // to the full 0.25 weight -- it stays on the fixed *2.
  const baselineScale = computeSpreadScale(
    allHeroIds.map((hid) => getHeroBaseline(data.heroBaseline, data.heroBaselineBrackets, hid, ctx.bracket)),
    2.0
  ).scale;
  const roleFitValues = [];
  for (const hid of allHeroIds) {
    const v = roleFit(hid, ctx.role, data.heroRoleStats, data.weights.role_fit_pickrate_floor, ctx.bracket);
    if (v !== null) roleFitValues.push(v);
  }
  const roleFitSpread = computeSpreadScale(roleFitValues, 1.0);
  const scales = { matchup: matchupScale, baseline: baselineScale, roleFit: roleFitSpread };

  // Interaction-only counter needs a per-draft scale. Its spread shrinks as
  // enemies are added (pair-specific parts are independent across enemies and
  // average out): with one matrix-wide scale, counter's share of the ranking
  // fell 25% -> 13% -> 10% going from 1 to 3 to 5 enemies at pos 1 (and
  // 26% -> 12% -> 7% at pos 4) against ~46% / ~40% with raw deltas, so the
  // 0.35 weight stopped meaning anything late in a draft. Fit counter and
  // penalty to their own std across the current candidate pool instead, so
  // the weight holds at any draft size. (Raw-delta mode didn't need this: it
  // stays at ~40-48% from 1 to 5 enemies.)
  if (data.weights.counter_interaction_only) {
    const kit = data.weights.kit_counter_bonus;
    const pool = allHeroIds.filter(
      (hid) => !excluded.has(hid) && roleFit(hid, ctx.role, data.heroRoleStats, data.weights.role_fit_pickrate_floor, ctx.bracket) !== null
    );
    scales.counter = computeSpreadScale(
      pool.map((hid) => counterScore(hid, ctx.enemyTeamIds, counterMatrix, threat.normalized, data.heroCounters, kit)),
      matchupScale
    ).scale;
    scales.penalty = computeSpreadScale(
      pool.map((hid) => avgMatchupAgainst(counterMatrix, ctx.enemyTeamIds, hid)),
      matchupScale
    ).scale;
  }

  // STRATZ synergy: a candidate's synergy is the mean over current allies, so
  // its spread shrinks as the team fills (same effect as interaction-only
  // counter above) -- fit to the current pool's own std per draft.
  if (useStratzSynergy && ctx.yourTeamIds.length > 0) {
    const pool = allHeroIds.filter(
      (hid) => !excluded.has(hid) && roleFit(hid, ctx.role, data.heroRoleStats, data.weights.role_fit_pickrate_floor, ctx.bracket) !== null
    );
    scales.synergy = computeSpreadScale(pool.map((hid) => synergyScore(hid, ctx.yourTeamIds, synergyMatrix)), 2.0).scale;
  }

  const scored = [];
  for (const hid of allHeroIds) {
    if (excluded.has(hid)) continue;
    const result = scoreCandidate(hid, { ...ctx, scales }, threat.normalized, effectiveData);
    if (result) scored.push(result);
  }

  scored.sort((a, b) => b.finalScore - a.finalScore);
  return { candidates: scored, threat, scales };
}

// §4: hero tags -> item rules, deduped, ordered by budget tier for the role
// (pos 4/5: cheap first; pos 1/2/3: mid/luxury first, cheap as filler).
function suggestItems(heroId, role, heroes, itemCounters) {
  const tags = (heroes[heroId] && heroes[heroId].tags) || [];
  const seen = new Set();
  const items = [];
  for (const tag of tags) {
    for (const entry of itemCounters[tag] || []) {
      if (seen.has(entry.item)) continue;
      seen.add(entry.item);
      items.push(entry);
    }
  }
  const tierOrder = ["4", "5"].includes(role)
    ? { cheap: 0, mid: 1, luxury: 2 }
    : { mid: 0, luxury: 1, cheap: 2 };
  items.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier]);
  return items;
}

const api = {
  getMatchup,
  getMatchupGames,
  getSynergy,
  getSynergyGames,
  getHeroBaseline,
  buildEffectiveMatchupMatrix,
  centerMatchupRows,
  hasKitCounter,
  counterScore,
  synergyScore,
  avgMatchupAgainst,
  avgSynergyWithRest,
  pickOrderPriority,
  baseThreat,
  roleRelevance,
  computeThreatWeights,
  roleFit,
  playerHeroAffinity,
  COMPOSITION_CATEGORIES,
  heroHasCategory,
  teamComposition,
  normalizeFromNeutral,
  computeMatchupDeltaScale,
  computeSpreadScale,
  finalScore,
  scoreCandidate,
  rankCandidates,
  suggestItems,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = api;
} else {
  window.Scoring = api;
}
