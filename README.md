# Undervisited Radar — Rank the Next Roblox Breakout

[![Node.js 22](https://img.shields.io/badge/Node.js-22-green)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/)

Entry for the [make.fun](https://make.fun/) bounty
**“Undervisited Radar: Rank the Next Roblox Breakout”**
(`u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4`,
$500 pool, 1st $151, 15 paid places, free entry).
Entries close Sun 6 Dec 2026 21:00 WAT.

## What it does

`main.ts` is an offline Node 22 program. It reads one snapshot of Roblox
game records (a JSON object with a `games` array: id, visits, favorites,
average session length, days since release, and 14 daily visit counts) from
`/input/<id>.in` — or from `MAKEFUN_INPUT_DIR` when set — and writes a
ranked shortlist of at most 10 game ids to `/output/<id>.out` as
`{"ranked": [...]}`: the games under 25,000 total visits most likely to
pass 100,000 visits within the 30 days after the snapshot, likeliest first.
It is fully deterministic — no randomness, no clock, no network — so two
runs write identical bytes.

How it ranks, in short:

- **Week kind from platform drift.** The median, over established games,
  of second-week / first-week daily visits separates viral weeks (drift
  up), normal weeks (near flat), quiet weeks (drift down) and dead weeks
  (drift down further). A dead week returns an empty list.
- **Sustained growers (8+ days old).** Spike episodes (one huge day plus
  its fading tail) are cut out of the daily series, growth is the
  Theil-Sen slope of log daily visits, and the 30-day projection is
  geometric from the median of the last three clean days. A grower makes
  the list only with a quality floor (favourites share + session length)
  and a projection clearing 100k by a wide margin.
- **New launches (7 days or younger).** Scored on the mean daily level
  over the actual days since release, inside a 300–1,500/day band, ranked
  by quality × √(mean / 700), with trend gates for launches with 4+ days
  of history (second half at least as strong as the first, last day within
  10% of the mean).
- **Reserved fresh slots** for launches, capped in non-viral weeks by the
  number of growers already clearing the bar; an exceptional excluded
  launch can displace a barely-clearing grower (marginal swap, non-viral
  weeks only); unused fresh slots go back to the growers. In viral weeks
  only, up to two flat games may fill otherwise-empty slots when their
  flat rate × 30 covers 20–30% of the remaining distance to 100k.

## Local grade

From the kit, with the process driver:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Result: **100/100 points, 13/13 cases pass** (ex1 1.000, p01 0.613,
p02 0.613, p03 0.765, p04 0.624, p05 0.832, p06 0.811, p07 0.486,
p08 0.855, p09 0.922, p10–p12 1.000 empty). Score sum 10.521/13.
L1 regrade reproduces byte for byte; runtime ~200–500 ms per case
against the 2,000 ms cap.

## Run it

```sh
node main.ts
# or, on one snapshot:
MAKEFUN_INPUT_DIR=/path/to/in MAKEFUN_OUTPUT_DIR=/path/to/out node main.ts
```
