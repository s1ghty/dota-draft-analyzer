// Minimal self-check for app/scoring.js (SPEC.md §6 step 5): no framework,
// just assert. Run with: node tests/test_scoring.js
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const Scoring = require("../app/scoring.js");

const weights = JSON.parse(fs.readFileSync(path.join(__dirname, "../data/weights.json")));

// --- Fixture: a fake draft where two candidates should swap rank between
// pos 1 and pos 5 against the SAME enemy team, driven purely by role
// relevance + role fit (this is the exact check SPEC.md §6 step 5 asks for).
//
// E1 is a "ganker" (role_relevance favors pos 4/5 threat weighting),
// E2 is a "lane-bully" (role_relevance favors pos 1/2 threat weighting).
// C1 counters E1 and is only viable at pos 1; C2 counters E2 and is only
// viable at pos 5 -- so C1 should win at pos 1, C2 should win at pos 5.
const heroes = {
  E1: { threat_profile: ["ganker"] },
  E2: { threat_profile: ["lane-bully"] },
  C1: { threat_profile: [] },
  C2: { threat_profile: [] },
  T1: { threat_profile: [] },
};

const matchupMatrix = {
  C1: { E1: 0.10 },
  C2: { E2: 0.10 },
};

const synergyMatrix = {}; // no data -> neutral 0.5 for everyone, doesn't bias the comparison

const heroBaseline = { E1: 0.55, E2: 0.55, C1: 0.5, C2: 0.5, T1: 0.5 };

const heroRoleStats = {
  C1: { "1": { winrate: 0.55, pickrate: 0.20 }, "5": { winrate: 0.45, pickrate: 0.02 } },
  C2: { "1": { winrate: 0.45, pickrate: 0.02 }, "5": { winrate: 0.55, pickrate: 0.20 } },
};

const data = { heroes, matchupMatrix, synergyMatrix, heroBaseline, heroRoleStats, weights };

function baseCtx(role) {
  return {
    role,
    yourTeamIds: ["T1"],
    enemyTeamIds: ["E1", "E2"],
    bannedIds: [],
    pickOrderIndexByHero: { E1: 0, E2: 1 },
  };
}

const pos1Ranked = Scoring.rankCandidates(baseCtx("1"), data).candidates;
const pos5Ranked = Scoring.rankCandidates(baseCtx("5"), data).candidates;

const pos1Top = pos1Ranked[0].heroId;
const pos5Top = pos5Ranked[0].heroId;

assert.strictEqual(pos1Top, "C1", `expected C1 to top pos1 ranking, got ${pos1Top}`);
assert.strictEqual(pos5Top, "C2", `expected C2 to top pos5 ranking, got ${pos5Top}`);
assert.notStrictEqual(pos1Top, pos5Top, "pos1 and pos5 recommendations should diverge for the same enemy draft");

// --- §3.4: near-zero pickrate at a role must exclude the hero entirely,
// not just score it low.
const dataWithDeadPick = {
  ...data,
  heroRoleStats: {
    ...heroRoleStats,
    C2: { ...heroRoleStats.C2, "1": { winrate: 0.9, pickrate: 0.0001 } }, // great winrate, never played pos1
  },
};
const pos1WithDeadPick = Scoring.rankCandidates(baseCtx("1"), dataWithDeadPick).candidates;
assert.ok(
  !pos1WithDeadPick.some((r) => r.heroId === "C2"),
  "hero with near-zero pickrate at this role must be filtered out, not just penalized"
);

// --- §4: item tier ordering flips by role, and items are deduped across tags.
const testHeroes = { X: { tags: ["disable-heavy", "magic-burst"] } };
const testItemCounters = {
  "disable-heavy": [
    { item: "Black King Bar", tier: "mid" },
    { item: "Force Staff", tier: "cheap" },
  ],
  "magic-burst": [
    { item: "Black King Bar", tier: "mid" }, // duplicate, should be deduped
    { item: "Aeon Disk", tier: "luxury" },
  ],
};

const pos5Items = Scoring.suggestItems("X", "5", testHeroes, testItemCounters);
assert.deepStrictEqual(
  pos5Items.map((i) => i.item),
  ["Force Staff", "Black King Bar", "Aeon Disk"],
  "pos4/5 should show cheap items first"
);

const pos1Items = Scoring.suggestItems("X", "1", testHeroes, testItemCounters);
assert.deepStrictEqual(
  pos1Items.map((i) => i.item),
  ["Black King Bar", "Aeon Disk", "Force Staff"],
  "pos1/2/3 should show mid/luxury first, cheap as filler"
);
assert.strictEqual(pos1Items.length, 3, "duplicate item across tags should be deduped, not listed twice");

// --- matchup_matrix.json cells can be a bare shrunk-delta number (old
// pipeline output, still committed) or {delta, games} (new) -- getMatchup
// must read the delta out of either shape, getMatchupGames only knows the
// sample size for the new shape.
const mixedMatrix = { A: { B: 0.12, C: { delta: 0.08, games: 40 } } };
assert.strictEqual(Scoring.getMatchup(mixedMatrix, "A", "B"), 0.12, "getMatchup should read old bare-number shape");
assert.strictEqual(Scoring.getMatchup(mixedMatrix, "A", "C"), 0.08, "getMatchup should read new {delta,games} shape");
assert.strictEqual(Scoring.getMatchupGames(mixedMatrix, "A", "B"), null, "old bare-number shape has no known sample size");
assert.strictEqual(Scoring.getMatchupGames(mixedMatrix, "A", "C"), 40, "getMatchupGames should read games from new shape");

// --- synergy_matrix.json cells: same old-bare-number vs new-{winrate,games}
// split as matchup_matrix.json (getSynergyGames only knows the sample size
// for the new shape -- the pipeline never tracked synergy games at all
// until now, so existing committed data is bare numbers).
const mixedSynergy = { A: { B: 0.55, C: { winrate: 0.6, games: 25 } } };
assert.strictEqual(Scoring.getSynergy(mixedSynergy, "A", "B"), 0.55, "getSynergy should read old bare-number shape");
assert.strictEqual(Scoring.getSynergy(mixedSynergy, "A", "C"), 0.6, "getSynergy should read new {winrate,games} shape");
assert.strictEqual(Scoring.getSynergyGames(mixedSynergy, "A", "B"), null, "old bare-number shape has no known sample size");
assert.strictEqual(Scoring.getSynergyGames(mixedSynergy, "A", "C"), 25, "getSynergyGames should read games from new shape");
assert.strictEqual(Scoring.getSynergy(mixedSynergy, "A", "Z"), 0.5, "no data for a pair -> neutral 0.5 (coinflip), not a crash");

// --- scoreCandidate's full per-component breakdown (feature: click a
// candidate to expand per-enemy counter / per-ally synergy, each with its
// games-played sample size).
const breakdownData = {
  heroes: { X: { tags: [], threat_profile: [] }, E1: {}, T1: {} },
  matchupMatrix: { X: { E1: { delta: 0.1, games: 50 } } },
  synergyMatrix: { X: { T1: { winrate: 0.58, games: 30 } } },
  heroBaseline: { X: 0.5 },
  heroRoleStats: { X: { "1": { winrate: 0.5, pickrate: 0.1 } } },
  weights,
};
const breakdownCtx = {
  role: "1",
  yourTeamIds: ["T1"],
  enemyTeamIds: ["E1"],
  bannedIds: [],
  pickOrderIndexByHero: {},
  maxPickrateAtRole: 0.1,
};
const breakdownResult = Scoring.scoreCandidate("X", breakdownCtx, { E1: 1 }, breakdownData);
assert.deepStrictEqual(
  breakdownResult.counterBreakdown,
  [{ heroId: "E1", delta: 0.1, games: 50, threatWeight: 1 }],
  "counterBreakdown should list every enemy with its real delta and games"
);
assert.deepStrictEqual(
  breakdownResult.synergyBreakdown,
  [{ heroId: "T1", winrate: 0.58, games: 30 }],
  "synergyBreakdown should list every ally with its real winrate and games"
);

// --- §3.5 normalization: components must be on a comparable scale before
// weighting, so a big counter_score edge isn't swamped by a role_fit value
// that natively swings much closer to +-1 than a shrunk matchup delta does.
// This is the exact Sniper-vs-Puck-at-pos-2-vs-Invoker case that surfaced
// the bug: Puck has the much stronger matchup into the same enemy but a
// far weaker role_fit -- after normalization, its counter edge should win.
assert.strictEqual(Scoring.normalizeFromNeutral(0.25, 0), 0.5, "delta 0.25 from neutral 0 should map to 0.5 on the -1..1 scale");
assert.strictEqual(Scoring.normalizeFromNeutral(0.75, 0.5), 0.5, "winrate 0.75 vs neutral 0.5 should map to 0.5 on the -1..1 scale");
assert.strictEqual(Scoring.normalizeFromNeutral(10, 0), 1, "normalization must clamp, not just scale");

const sniperCounterHeavy = Scoring.finalScore(
  { counterScore: 0.035, synergyScore: 0.5, roleFit: 0.1935, heroBaseline: 0.5034, counteredByEnemy: -0.035 },
  weights
);
const puckCounterHeavy = Scoring.finalScore(
  { counterScore: 0.0867, synergyScore: 0.5, roleFit: 0.025, heroBaseline: 0.4614, counteredByEnemy: -0.0867 },
  weights
);
assert.ok(puckCounterHeavy > sniperCounterHeavy, "a much stronger counter into the same enemy should win once role_fit is normalized onto a comparable scale");

// --- playerHeroAffinity: 0 below the floor (a fluke game isn't a "main"),
// linear ramp between floor and cap, capped at 1 -- and 0 with no personal
// data at all, which must be the default (anyone without DOTA_ACCOUNT_ID
// configured has no player_hero_stats.json, so this must never distort
// scoring for them).
const playerHeroStats = { X: { games: 60, win: 30 }, Y: { games: 5, win: 5 } };
assert.strictEqual(Scoring.playerHeroAffinity("X", playerHeroStats, 20, 100), 0.5, "60 games, floor 20, cap 100 -> halfway up the ramp");
assert.strictEqual(Scoring.playerHeroAffinity("Y", playerHeroStats, 20, 100), 0, "5 games is below the floor -- doesn't count as a main yet");
assert.strictEqual(Scoring.playerHeroAffinity("X", playerHeroStats, 20, 40), 1, "at/above the cap should clamp to 1, not overshoot");
assert.strictEqual(Scoring.playerHeroAffinity("Z", playerHeroStats, 20, 100), 0, "a hero with no entry at all (never played) is 0");
assert.strictEqual(Scoring.playerHeroAffinity("X", null, 20, 100), 0, "missing playerHeroStats entirely (the default, unconfigured state) must be 0, not throw");

// --- team composition: display-only (Scoring.teamComposition), does NOT
// feed into scoring -- 7 categories total (disable, initiation, save_heal,
// push_waveclear, magic_damage, physical_damage, pick_off); Push and Wave
// Clear deliberately collapse into one, see scoring.js's
// COMPOSITION_CATEGORIES comment.
const compHeroes = {
  Disabler: { tags: ["disable-heavy"], threat_profile: [] },
  Initiator: { tags: ["lockdown-combo"], threat_profile: [] },
};

const compositionWithDisabler = Scoring.teamComposition(["Disabler"], compHeroes);
assert.strictEqual(
  compositionWithDisabler.find((c) => c.key === "disable").present,
  true,
  "a disable-heavy hero on the team should mark the disable category present"
);
assert.strictEqual(
  compositionWithDisabler.find((c) => c.key === "initiation").present,
  false,
  "no lockdown-combo hero on the team -- initiation should read as absent"
);
assert.strictEqual(Scoring.teamComposition([], compHeroes).every((c) => !c.present), true, "an empty team covers nothing");

// Confirms composition has no scoring effect at all: two candidates
// identical in every dimension except one has a disable tag and the team
// has none -- must tie exactly, not have one outrank the other.
const noCompBiasHeroes = {
  T1: { tags: [], threat_profile: [] },
  HasDisable: { tags: ["disable-heavy"], threat_profile: [] },
  NoDisable: { tags: [], threat_profile: [] },
};
const noCompBiasData = {
  heroes: noCompBiasHeroes,
  matchupMatrix: {},
  synergyMatrix: {},
  heroBaseline: { T1: 0.5, HasDisable: 0.5, NoDisable: 0.5 },
  heroRoleStats: {
    HasDisable: { "1": { winrate: 0.5, pickrate: 0.1 } },
    NoDisable: { "1": { winrate: 0.5, pickrate: 0.1 } },
  },
  weights,
};
const noCompBiasCtx = {
  role: "1",
  yourTeamIds: ["T1"],
  enemyTeamIds: [],
  bannedIds: [],
  pickOrderIndexByHero: {},
};
const noCompBiasRanked = Scoring.rankCandidates(noCompBiasCtx, noCompBiasData).candidates;
const hasDisable = noCompBiasRanked.find((c) => c.heroId === "HasDisable");
const noDisable = noCompBiasRanked.find((c) => c.heroId === "NoDisable");
assert.strictEqual(hasDisable.finalScore, noDisable.finalScore, "composition must have zero effect on scoring -- identical candidates should score identically regardless of tags");

// --- bracket toggle: getHeroBaseline / roleFit. "All" (bracket omitted,
// null, or "all") must read heroBaseline.json's existing bare-number value
// unchanged -- that's what makes "All" reproduce today's numbers exactly.
const bracketHeroBaseline = { X: 0.55 };
const bracketHeroBaselineBrackets = { X: { divine_immortal: { winrate: 0.48, games: 500 } } };
assert.strictEqual(Scoring.getHeroBaseline(bracketHeroBaseline, bracketHeroBaselineBrackets, "X", undefined), 0.55, "bracket omitted -> the plain heroBaseline.json value, unchanged");
assert.strictEqual(Scoring.getHeroBaseline(bracketHeroBaseline, bracketHeroBaselineBrackets, "X", "all"), 0.55, "bracket 'all' -> same plain value");
assert.strictEqual(Scoring.getHeroBaseline(bracketHeroBaseline, bracketHeroBaselineBrackets, "X", "divine_immortal"), 0.48, "a real bracket reads from heroBaselineBrackets instead");
assert.strictEqual(Scoring.getHeroBaseline(bracketHeroBaseline, bracketHeroBaselineBrackets, "X", "herald_guardian"), 0.5, "a bracket with no data for this hero -> neutral 0.5, not a crash");
assert.strictEqual(Scoring.getHeroBaseline(bracketHeroBaseline, bracketHeroBaselineBrackets, "Y", "divine_immortal"), 0.5, "a hero missing from heroBaselineBrackets entirely -> neutral 0.5");

const bracketRoleStats = {
  X: { "1": { winrate: 0.55, pickrate: 0.2, byBracket: { divine_immortal: { winrate: 0.4, pickrate: 0.01 } } } },
};
assert.strictEqual(Scoring.roleFit("X", "1", bracketRoleStats, 0.001, undefined), Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "all"), "bracket omitted and bracket 'all' must agree");
assert.strictEqual(Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "all"), Scoring.roleFit("X", "1", bracketRoleStats, 0.001), "'all' must reproduce the pre-bracket-toggle (no bracket arg) result exactly");
assert.strictEqual(Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "pro"), Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "all"), "'pro' has no role-stats source -- falls back to 'All', per spec (Pro view is hero_baseline-only)");
assert.notStrictEqual(Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "divine_immortal"), Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "all"), "a real bracket with its own data should score differently than All");
assert.strictEqual(Scoring.roleFit("X", "1", bracketRoleStats, 0.001, "herald_guardian"), null, "no byBracket entry for this bracket -- excluded, same treatment as near-zero pickrate (not a silent fallback to All)");

// --- role_fit is win rate ONLY; pick rate is just the exclusion floor.
// Found 2026-11: the old 0.7*winrate + 0.3*(pickrate/max) form made pick rate
// 80.6% of role_fit's variance at pos 2 and 103% of Sniper's +0.187
// contribution (its win rate was slightly negative), so role_fit was mostly a
// popularity ranking that could outvote a confirmed-negative matchup.
const sameWinDiffPick = {
  Common: { "1": { winrate: 0.52, pickrate: 0.20 } },
  Niche: { "1": { winrate: 0.52, pickrate: 0.02 } },
  Rare: { "1": { winrate: 0.60, pickrate: 0.005 } },
};
assert.strictEqual(
  Scoring.roleFit("Common", "1", sameWinDiffPick, 0.01),
  Scoring.roleFit("Niche", "1", sameWinDiffPick, 0.01),
  "two heroes with the same win rate must score identically however often they're picked -- pick rate may not move the score"
);
assert.ok(Math.abs(Scoring.roleFit("Common", "1", sameWinDiffPick, 0.01) - 0.04) < 1e-12, "role_fit = (winrate - 0.5) * 2");
assert.strictEqual(Scoring.roleFit("Rare", "1", sameWinDiffPick, 0.01), null, "below the pick-rate floor -> excluded outright, even with the best win rate");
assert.ok(Math.abs(Scoring.roleFit("Rare", "1", sameWinDiffPick, 0.001) - 0.2) < 1e-12, "lower the floor and the same hero is back in, scored purely on its 60% win rate");

// --- buildEffectiveMatchupMatrix: STRATZ primary, OpenDota per-pair fallback.
const odMatrix = {
  A: { B: { delta: 0.10, games: 50 }, C: { delta: 0.05, games: 40 } },
  B: { A: { delta: -0.10, games: 50 } },
  C: { A: { delta: -0.05, games: 40 } },
};
const stratzMatrixFixture = {
  A: { B: { delta: 0.30, games: 500 } }, // plenty of games -- should win over OpenDota
  B: { A: { delta: -0.30, games: 500 } },
  // no C entry at all -- OpenDota's C row must survive untouched
};
const effAllSource = Scoring.buildEffectiveMatchupMatrix(odMatrix, stratzMatrixFixture, 20, "stratz");
assert.strictEqual(Scoring.getMatchup(effAllSource, "A", "B"), 0.30, "STRATZ has enough games for A-B -- its delta should win over OpenDota's");
assert.strictEqual(Scoring.getMatchup(effAllSource, "A", "C"), 0.05, "STRATZ has no A-C row at all -- OpenDota's should survive untouched");

const stratzThinFixture = { A: { B: { delta: 0.30, games: 5 } }, B: { A: { delta: -0.30, games: 5 } } };
const effThin = Scoring.buildEffectiveMatchupMatrix(odMatrix, stratzThinFixture, 20, "stratz");
assert.strictEqual(Scoring.getMatchup(effThin, "A", "B"), 0.10, "STRATZ games (5) below the floor (20) -- falls back to OpenDota for this pair");

const effOpenDotaSource = Scoring.buildEffectiveMatchupMatrix(odMatrix, stratzMatrixFixture, 20, "opendota");
assert.strictEqual(Scoring.getMatchup(effOpenDotaSource, "A", "B"), 0.10, "matchup_source='opendota' -- STRATZ ignored entirely, config switch works");

const effNoStratzLoaded = Scoring.buildEffectiveMatchupMatrix(odMatrix, null, 20, "stratz");
assert.strictEqual(Scoring.getMatchup(effNoStratzLoaded, "A", "B"), 0.10, "no STRATZ matrix loaded yet (e.g. still fetching) -- falls back to OpenDota wholesale, not a crash");

// --- computeMatchupDeltaScale: distribution-aware normalization, not a
// fixed constant -- found 2026-11 that the old fixed *2 scale badly
// under-powered counter_score (even OpenDota's own p95 |delta| only mapped
// to ~0.18 on the -1..1 scale), and that under-powering got worse once
// STRATZ's much tighter delta distribution became the primary source.
assert.strictEqual(Scoring.computeMatchupDeltaScale(null), 2.0, "no matrix at all (e.g. a test fixture) -- falls back to the original fixed scale, not a crash");
assert.strictEqual(Scoring.computeMatchupDeltaScale({}), 2.0, "empty matrix -- same safe fallback");
// synthetic matrix with a known, exact std: deltas of -0.1, -0.1, 0.1, 0.1
// (mean 0, population std = 0.1) across 2 pairs -- scale should be 1/(2*0.1) = 5
const knownStdMatrix = {
  A: { B: { delta: 0.1, games: 100 }, C: { delta: -0.1, games: 100 } },
  B: { A: { delta: -0.1, games: 100 } },
  C: { A: { delta: 0.1, games: 100 } },
};
assert.ok(Math.abs(Scoring.computeMatchupDeltaScale(knownStdMatrix) - 5.0) < 1e-6, "scale should be 1/(2*std) for a matrix with a known, hand-computed std");

// finalScore must actually use the passed-in matchupScale, not silently
// fall back to the old fixed 2.0, when one is provided.
const baseParts = { counterScore: 0.03, synergyScore: 0.5, roleFit: 0, heroBaseline: 0.5, counteredByEnemy: 0, playerAffinity: 0 };
const scoreAtOldScale = Scoring.finalScore(baseParts, weights); // no 3rd arg -> old fixed 2.0
const scoreAtNewScale = Scoring.finalScore(baseParts, weights, { matchup: 14.56 }); // STRATZ-scale ballpark
assert.ok(scoreAtNewScale > scoreAtOldScale, "the same 0.03 counter_score edge must score higher under a bigger (distribution-fit) scale -- confirms matchupScale actually changes the outcome, not just accepted and ignored");

// Puck-vs-Sniper regression, re-run under the NEW distribution-aware scale
// specifically (not just the old fallback 2.0 the original 2026-08-26 test
// used) -- same shape as that original case: a much stronger counter edge
// into the same enemy should still win once normalized, at ANY reasonable
// scale, not just the one it happened to be tuned against.
const sniperCounterHeavyNewScale = Scoring.finalScore(
  { counterScore: 0.01, synergyScore: 0.5, roleFit: 0.1935, heroBaseline: 0.5034, counteredByEnemy: -0.01 },
  weights,
  { matchup: 14.56 }
);
const puckCounterHeavyNewScale = Scoring.finalScore(
  { counterScore: 0.04, synergyScore: 0.5, roleFit: 0.025, heroBaseline: 0.4614, counteredByEnemy: -0.04 },
  weights,
  { matchup: 14.56 }
);
assert.ok(puckCounterHeavyNewScale > sniperCounterHeavyNewScale, "a much stronger counter into the same enemy should still win under the new distribution-aware scale, same spirit as the original 2026-08-26 regression");

// --- computeSpreadScale / finalScore scales: role_fit and hero_baseline get the
// same "2 std reaches 1.0" fit as the matchup deltas, so weights.json's
// weights mean what they say (measured 2026-11: with only counter_score fit
// to its distribution it carried ~74% of ranking variance vs a nominal 35%,
// role_fit ~4% vs 20%, baseline ~2.5% vs 10%).
const spread = Scoring.computeSpreadScale([0.1, 0.3, 0.5, 0.7, 0.9], 99); // mean 0.5, population std sqrt(0.08)
assert.ok(Math.abs(spread.center - 0.5) < 1e-9, "center is the mean of the values");
assert.ok(Math.abs(spread.scale - 1 / (2 * Math.sqrt(0.08))) < 1e-9, "scale is 1/(2*std)");
assert.strictEqual(Scoring.computeSpreadScale([0.4], 7).scale, 7, "fewer than 2 values -> the fallback scale, not NaN");
assert.strictEqual(Scoring.computeSpreadScale([0.4, 0.4, 0.4], 7).scale, 7, "zero spread -> the fallback scale, not Infinity");

const quietParts = { counterScore: 0, synergyScore: 0.5, roleFit: 0.2, heroBaseline: 0.53, counteredByEnemy: 0, playerAffinity: 0 };
const oldBehavior = Scoring.finalScore(quietParts, weights); // no scales -> original fixed behavior
const fitted = Scoring.finalScore(quietParts, weights, { matchup: 14, baseline: 22, roleFit: { center: 0.1, scale: 5 } });
// old: role_fit 0.20*0.2 + baseline 0.10*clamp(0.03*2) = 0.04 + 0.006
assert.ok(Math.abs(oldBehavior - (0.2 * 0.2 + 0.1 * 0.06)) < 1e-9, "no scales passed -> exactly the original fixed-scale result");
// fitted: role_fit 0.20*clamp((0.2-0.1)*5)=0.10 + baseline 0.10*clamp(0.03*22)=0.066
assert.ok(Math.abs(fitted - (0.2 * 0.5 + 0.1 * 0.66)) < 1e-9, "role_fit/baseline scales are applied (center subtracted, then scaled)");
// baseline is clamped like every other component
assert.strictEqual(
  Scoring.finalScore({ ...quietParts, roleFit: 0, heroBaseline: 0.9 }, weights, { baseline: 22 }),
  0.1 * 1 + 0.2 * 0,
  "an extreme baseline saturates at +-1 instead of running away"
);

// end to end: rankCandidates reports the scales it used, and every one is finite and positive
const scalesFixtureData = {
  heroes: { T1: { tags: [], threat_profile: [] }, C1: { tags: [], threat_profile: [] }, C2: { tags: [], threat_profile: [] }, C3: { tags: [], threat_profile: [] }, E1: { tags: [], threat_profile: [] } },
  matchupMatrix: { C1: { E1: 0.02 }, C2: { E1: -0.02 }, C3: { E1: 0.0 } },
  synergyMatrix: {},
  heroBaseline: { T1: 0.5, C1: 0.52, C2: 0.48, C3: 0.5, E1: 0.5 },
  heroRoleStats: {
    C1: { "1": { winrate: 0.52, pickrate: 0.2 } }, C2: { "1": { winrate: 0.48, pickrate: 0.1 } }, C3: { "1": { winrate: 0.5, pickrate: 0.05 } },
  },
  weights,
};
const scaled = Scoring.rankCandidates({ role: "1", yourTeamIds: [], enemyTeamIds: ["E1"], bannedIds: [], pickOrderIndexByHero: {} }, scalesFixtureData);
assert.ok(scaled.scales.matchup > 0 && Number.isFinite(scaled.scales.matchup), "matchup scale is finite and positive");
assert.ok(scaled.scales.baseline > 0 && Number.isFinite(scaled.scales.baseline), "baseline scale is finite and positive");
assert.ok(scaled.scales.roleFit.scale > 0 && Number.isFinite(scaled.scales.roleFit.scale), "role_fit scale is finite and positive");

// --- interaction-only counter (weights.json: counter_interaction_only).
// centerMatchupRows subtracts each hero's average edge across its opponents
// from its whole row, leaving only the pair-specific part.
const centerFixture = {
  A: { B: { delta: 0.06, games: 500 }, C: { delta: 0.02, games: 400 } },   // A is strong overall (mean 0.04)
  B: { A: { delta: -0.06, games: 500 }, C: { delta: -0.04, games: 300 } }, // mean -0.05
  C: { A: { delta: -0.02, games: 400 }, B: { delta: 0.04, games: 300 } },  // mean 0.01
};
const centered = Scoring.centerMatchupRows(centerFixture);
assert.ok(Math.abs(Scoring.getMatchup(centered, "A", "B") - 0.02) < 1e-12, "A vs B: 0.06 - A's row mean 0.04");
assert.ok(Math.abs(Scoring.getMatchup(centered, "A", "C") + 0.02) < 1e-12, "A vs C: 0.02 - 0.04");
for (const hero of ["A", "B", "C"]) {
  const row = Object.keys(centered[hero]);
  const rowMean = row.reduce((sum, o) => sum + Scoring.getMatchup(centered, hero, o), 0) / row.length;
  assert.ok(Math.abs(rowMean) < 1e-12, `every centered row averages exactly 0 (${hero})`);
}
assert.strictEqual(Scoring.getMatchupGames(centered, "A", "B"), 500, "sample sizes carry through untouched");
assert.strictEqual(centerFixture.A.B.delta, 0.06, "the input matrix is not mutated");
// a hero that is simply strong against everyone has no pair-specific edge left
const flat = Scoring.centerMatchupRows({ S: { X: { delta: 0.05, games: 9 }, Y: { delta: 0.05, games: 9 } } });
assert.strictEqual(Scoring.getMatchup(flat, "S", "X"), 0, "uniformly strong hero -> zero interaction edge against anyone");

// switch off (default) must not change anything; on must change which hero a
// matchup favors when one candidate is just strong against everyone.
const interactionData = {
  heroes: { T: {}, E: {}, Strong: {}, Specific: {}, Filler: {} },
  matchupMatrix: {
    Strong:   { E: { delta: 0.04, games: 9000 }, Filler: { delta: 0.04, games: 9000 }, Specific: { delta: 0.04, games: 9000 } },
    Specific: { E: { delta: 0.03, games: 9000 }, Filler: { delta: -0.03, games: 9000 }, Strong: { delta: -0.04, games: 9000 } },
    Filler:   { E: { delta: -0.07, games: 9000 }, Strong: { delta: -0.04, games: 9000 }, Specific: { delta: 0.03, games: 9000 } },
  },
  synergyMatrix: {},
  heroBaseline: { T: 0.5, E: 0.5, Strong: 0.5, Specific: 0.5, Filler: 0.5 },
  heroRoleStats: { Strong: { "1": { winrate: 0.5, pickrate: 0.1 } }, Specific: { "1": { winrate: 0.5, pickrate: 0.1 } }, Filler: { "1": { winrate: 0.5, pickrate: 0.1 } } },
  weights,
};
const interactionCtx = { role: "1", yourTeamIds: [], enemyTeamIds: ["E"], bannedIds: [], pickOrderIndexByHero: {} };
const offRank = Scoring.rankCandidates(interactionCtx, { ...interactionData, weights: { ...weights, counter_interaction_only: false } });
const onRank = Scoring.rankCandidates(interactionCtx, { ...interactionData, weights: { ...weights, counter_interaction_only: true } });
assert.strictEqual(offRank.candidates[0].heroId, "Strong", "raw deltas: the hero that beats everyone ranks first against E");
assert.strictEqual(onRank.candidates[0].heroId, "Specific", "interaction-only: Specific beats E by 0.0433 more than it beats its average opponent (row mean -0.0133), Strong by 0 more (it is just +0.04 against everyone), so Specific outranks it");
assert.ok(onRank.scales.counter > 0 && Number.isFinite(onRank.scales.counter), "per-draft counter scale is finite and positive");
assert.strictEqual(offRank.scales.counter, undefined, "switch off -> no per-draft counter scale, the matrix-wide one is used as before");

// --- synergy_source: "stratz" uses data.synergyMatrixStratz (and fits a per-draft
// scale); anything else, or a missing file, keeps the OpenDota matrix on fixed *2.
const synData = {
  heroes: { A: { tags: [] }, B: { tags: [] }, C: { tags: [] }, T: { tags: [] } },
  matchupMatrix: {}, heroBaseline: { A: 0.5, B: 0.5, C: 0.5, T: 0.5 },
  heroRoleStats: { A: { "1": { winrate: 0.5, pickrate: 0.1 } }, B: { "1": { winrate: 0.5, pickrate: 0.1 } }, C: { "1": { winrate: 0.5, pickrate: 0.1 } } },
  synergyMatrix: { A: { T: 0.5 }, B: { T: 0.5 }, C: { T: 0.5 } },
  // lookups are candidate -> teammate, so the matrix is symmetric like the real files
  synergyMatrixStratz: { A: { T: { winrate: 0.505, games: 9000 } }, B: { T: { winrate: 0.495, games: 9000 } }, C: { T: { winrate: 0.5, games: 9000 } } },
};
const synCtx = { role: "1", yourTeamIds: ["T"], enemyTeamIds: [], bannedIds: [], pickOrderIndexByHero: {} };
const synOn = Scoring.rankCandidates(synCtx, { ...synData, weights: { ...weights, synergy_source: "stratz" } });
const synOff = Scoring.rankCandidates(synCtx, { ...synData, weights: { ...weights, synergy_source: "opendota" } });
assert.strictEqual(synOn.candidates[0].heroId, "A", "stratz synergy: A (+0.5pt with T) ranks first");
assert.ok(synOn.scales.synergy > 2, "per-draft synergy scale amplifies a tiny real spread beyond the fixed *2");
assert.strictEqual(synOff.scales.synergy, undefined, "other sources keep the fixed *2");
const synMissing = Scoring.rankCandidates(synCtx, { ...synData, synergyMatrixStratz: null, weights: { ...weights, synergy_source: "stratz" } });
assert.strictEqual(synMissing.scales.synergy, undefined, "missing stratz file falls back to the OpenDota matrix");

// --- kit_counter_bonus must still only nudge, not override, a confidently
// negative real signal -- re-verified against the full curated
// hero_specific_counters.json set under the new STRATZ-calibrated scale
// (found 2026-11: the old bonus of 0.05 had become ~1.46 standard
// deviations of the new, tighter STRATZ distribution, and was flipping 82
// of 1187 curated counters_enemy pairs' sign outright, including the exact
// Puck-vs-Sniper case -- a real negative matchup getting erased, not nudged).
assert.ok(weights.kit_counter_bonus < 0.03, "kit_counter_bonus must stay well under the ~0.034 std-dev threshold where it starts overriding real confidently-negative matchups (see git log for the full 1187-pair check)");

console.log("all scoring tests passed");
