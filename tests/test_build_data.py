# Minimal self-check for pipeline/build_data.py (SPEC.md §6 step 5's spirit,
# applied to the pipeline side). No framework, just assert.
# Run with: python3 tests/test_build_data.py
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "pipeline"))
from build_data import sum_matchup_totals_across_brackets, synergy_excess, synergy_matrices_from_totals, newer_patch, _aggregate_role_stats  # noqa: E402

# --- regression test: numeric, not lexicographic, hero-ID comparison.
# Found live 2026-11: Drow Ranger(6) vs Pudge(14) had ~200k-350k real games
# per bracket but was silently missing from the "all" (bracket-summed)
# matrix, because the old code compared hero-ID dict keys as strings
# ("6" >= "14" is True lexicographically, since "6" > "1" character-wise),
# dropping the pair instead of summing it. Any pair where the lower hero ID
# has fewer digits than the higher one (e.g. 6 vs 14, 9 vs 10) reproduces
# this if the comparison regresses back to a plain string >=/<.
totals = {
    "bracket_a": {
        "6": {"14": {"games": 100, "wins_lo": 60}},
        "14": {"6": {"games": 100, "wins_lo": 40}},
    },
    "bracket_b": {
        "6": {"14": {"games": 50, "wins_lo": 20}},
        "14": {"6": {"games": 50, "wins_lo": 30}},
    },
}
result = sum_matchup_totals_across_brackets(totals)
assert "6" in result and "14" in result["6"], (
    "Drow Ranger(6) vs Pudge(14)-shaped pair missing from the summed result -- "
    "the hero-ID comparison has regressed to lexicographic string ordering "
    "(\"6\" >= \"14\" is True as strings, dropping any pair where the lower "
    "ID has fewer digits than the higher one)"
)
assert result["6"]["14"]["games"] == 150, "games should sum across both brackets (100 + 50)"
assert result["6"]["14"]["wins_lo"] == 80, "wins_lo should sum across both brackets (60 + 20)"

# a pair with both IDs the same digit-length isn't a useful regression test
# on its own (string and numeric order happen to agree there), but confirms
# the function still produces a sane result in that case too.
totals_same_width = {
    "bracket_a": {"10": {"12": {"games": 40, "wins_lo": 25}}, "12": {"10": {"games": 40, "wins_lo": 15}}},
}
result2 = sum_matchup_totals_across_brackets(totals_same_width)
assert result2["10"]["12"] == {"games": 40, "wins_lo": 25}

# every pair should appear exactly once (lower ID as the outer key), not
# duplicated under both orderings.
total_entries = sum(len(row) for row in result.values())
assert total_entries == 1, f"expected exactly 1 summed pair entry, got {total_entries} -- a pair is being double-counted or duplicated under both key orderings"

# --- _patch_week_timestamps: STRATZ's `week` is a Unix-epoch week bucket
# (Thursday 00:00 UTC -> Wednesday), not a Monday week. Found live 2026-11:
# a Monday-aligned pull of patch 7.41f (released Tue 2026-09-15) made its
# first bucket Thu 09-10 -> Wed 09-16, i.e. 5 pre-release days plus the
# release day, and never pulled the newest in-progress bucket.
from build_data import _patch_week_timestamps, STRATZ_WEEK_SECONDS  # noqa: E402
import datetime as dt  # noqa: E402

def utc(y, m, d, h=0):
    return int(dt.datetime(y, m, d, h, tzinfo=dt.timezone.utc).timestamp())

release = utc(2026, 9, 15)          # Tue -- 7.41f's asOfDateTime
now = utc(2026, 11, 8, 12)          # Sun, mid current bucket (Thu 11-05 -> Wed 11-11)
weeks = _patch_week_timestamps({"date": release}, now=now)

assert all(w % STRATZ_WEEK_SECONDS == 0 for w in weeks), "every timestamp must be a true epoch-week bucket start"
assert all(dt.datetime.fromtimestamp(w, dt.timezone.utc).weekday() == 3 for w in weeks), "epoch-week buckets start on Thursday"
assert min(weeks) >= release, "no bucket may start before the patch release (pre-release games would leak into the window)"
assert utc(2026, 9, 10) not in weeks, "the Thu 09-10 bucket (5 pre-release days + release day) must be dropped"
assert min(weeks) == utc(2026, 9, 17), "first kept bucket is the first Thursday after the release"
assert max(weeks) == utc(2026, 11, 5), "the current in-progress bucket must be included (Monday alignment skipped it)"
assert len(weeks) == 8, f"Sep 17 .. Nov 5 weekly = 8 buckets, got {len(weeks)}"

# a release that lands exactly on a bucket boundary keeps that bucket
thu_release = utc(2026, 9, 17)
assert min(_patch_week_timestamps({"date": thu_release}, now=now)) == thu_release

# a patch newer than the last bucket start: fall back to the current bucket rather than an empty window
fresh = _patch_week_timestamps({"date": utc(2026, 11, 7)}, now=now)
assert fresh == [utc(2026, 11, 5)], "no bucket has started since release -> current bucket only (with a warning)"

# --- STRATZ synergy: additive null model + shrinkage + direction averaging.
# Two strong heroes (55% each) winning exactly the additive expectation (60%)
# together have zero synergy, however many games.
assert abs(synergy_excess(600, 1000, 0.55, 0.55)) < 1e-9, "additive expectation -> 0 excess"
assert abs(synergy_excess(650, 1000, 0.55, 0.55, k=1000) - 0.025) < 1e-12, "excess (0.05) shrinks by n / (n + k) = 0.5"
# numeric ids "6" < "14" (string order would flip them); the two directions are
# the same matches seen from each hero's query, so averaged, not summed.
directed = {"b1": {
    "6": {"14": {"games": 1000, "wins": 520}},
    "14": {"6": {"games": 1000, "wins": 520}},
}}
m = synergy_matrices_from_totals(directed)
assert set(m) == {"b1", "all"}
cell = m["b1"]["6"]["14"]
assert cell == m["b1"]["14"]["6"] and cell["games"] == 1000, "symmetric; games averaged, not doubled"
# each hero's strength comes from its own list (here 0.52), so expected together
# = 0.52 + 0.52 - 0.5 = 0.54; observed 0.52 -> excess -0.02, shrunk by 1000/3000
assert abs(cell["winrate"] - (0.5 - 0.02 * 1000 / 3000)) < 1e-4, cell

# --- patch boundary: STRATZ's version list can lag a whole major patch
assert newer_patch({"name": "7.41f", "date": 100}, {"name": "7.42", "date": 200})["name"] == "7.42"
assert newer_patch({"name": "7.42b", "date": 300}, {"name": "7.42", "date": 200})["name"] == "7.42b"
assert newer_patch(None, {"name": "7.42", "date": 200})["name"] == "7.42"

# --- role stats: weekly buckets split on the release date
W = 604800
release = 100 * W - 3600  # an hour before bucket 100 starts
row = lambda week, m, w: {"week": week * W, "heroId": 1, "matchCount": m, "winCount": w}
hs = {f"POSITION_{i}": [] for i in range(1, 6)}
hs["POSITION_1"] = [row(100, 1000, 600), row(99, 1000, 400), row(80, 5000, 5000)]  # since / broad / too old
cell = _aggregate_role_stats(hs, release)["1"]["1"]
assert cell["games"] == 2000, "bucket older than the lookback is dropped"
assert abs(cell["winrate"] - 0.5) < 1e-9, "since 60% (n=K) and broad 40% blend half and half"

# --- curated item names must match items.json, or pills silently lose icons
import json  # noqa: E402
data_dir = os.path.join(os.path.dirname(__file__), "..", "data")
load = lambda n: json.load(open(os.path.join(data_dir, n)))
item_names = {i["localized_name"] for i in load("items.json").values()}
upgrades = load("item_upgrades.json")
assert set(upgrades) | set(upgrades.values()) <= item_names

print("all build_data tests passed")
