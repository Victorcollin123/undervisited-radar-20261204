# Undervisited Radar: Rank the Next Roblox Breakout

An offline, deterministic ranker that reads one snapshot of Roblox game records and writes a ranked shortlist (at most 10) of the under-25,000-visit games most likely to pass 100,000 visits within the following 30 days. It estimates each game's growth from medians of three time windows of its last 14 daily visit counts, so a single-day spike cannot carry a game; it cuts late spikes off the series entirely, projects the current daily rate forward at a damped growth rate, and compares the projected 30-day total with the visits still needed to reach 100,000. Favourites share and session length enter only as small capped quality multipliers. The week kind (viral, normal, quiet, no-breakout) is inferred from the snapshot itself via the median week-over-week change of established games, which sets the list length — and in a no-breakout week the program answers with an empty list.

New launches are scored on the mean daily level over their actual days since release, inside a band (about 300–1,500 visits/day — in the practice snapshots no launch above ~1,500/day ever broke out), with a rising-trend requirement once they have 4+ days of history; the level enters only as a square root, so quality does most of the ranking. Games released 7 days ago or less are scored as launches even when they show apparent growth, because that growth is launch ramp, not sustained growth. Fresh launches fill reserved slots in viral and normal weeks, capped in non-viral weeks at the number of growers already clearing the bar. Flat games get one narrow route in: in a viral week only, a flat game whose daily rate × 30 covers 20–30% of the distance still to 100,000 may fill an otherwise-empty slot at the end of the list.

## Local grade (v2)

`grade-local` on the kit's 13 public examples: **100/100 points, 13/13 cases pass** (v1: 92/100, 12/13 — the normal week p06 failed at 0.271; v2 scores 0.598 there with 4 of its 7 breakouts picked). Per-case scores: ex1 1.000, p01 0.613, p02 0.613, p03 0.765, p04 0.553, p05 0.550, p06 0.598, p07 0.555, p08 0.791, p09 0.845, p10–p12 1.000 (empty lists). Deterministic (grade-local's regrade reproduces byte for byte); one case runs in ~0.2 s, well under the 2 s cap.

V2 fix (5 Dec ~22:20 WAT, two improvement edits to main.ts, re-graded 100/100, 13/13, zero regressions): (1) a marginal swap in non-viral weeks — a reserved fresh slot no longer displaces a sustained grower that scores above the weakest fresh pick in the list (p05 0.433 → 0.550: g53640 and g89107 swap in for g50598 and g86127); viral weeks are exempt, since their 10-rank cap makes the reservation free — the unrestricted swap regressed p09 0.845 → 0.779 and was narrowed. (2) A spiked game is now scored on the median of its last three clean days rather than the whole clean series, so the rate reflects where the game was heading when the spike hit; no public case changes.

## Run

```sh
MAKEFUN_INPUT_DIR=<dir-with-<id>.in> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>.in` (default `/input`) and writes `{"ranked": [...]}` to `$MAKEFUN_OUTPUT_DIR/<id>.out` (default `/output`). Node 22, TypeScript run as-is, no dependencies, no network, deterministic. One case runs in well under a second.

## Bounty

Built for make.fun's ["Undervisited Radar: Rank the Next Roblox Breakout"](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4) bounty ($500 pool, 15 paid places, free entry).

![Bounty](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4.svg)
![Rank](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/Victorcollin123/undervisited-radar-20261204/rank.svg)
![Reward](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/Victorcollin123/undervisited-radar-20261204/reward.svg)

[make.fun](https://make.fun/r/qp17c3xn)
