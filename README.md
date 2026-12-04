# Undervisited Radar: Rank the Next Roblox Breakout

An offline, deterministic ranker that reads one snapshot of Roblox game records and writes a ranked shortlist (at most 10) of the under-25,000-visit games most likely to pass 100,000 visits within the following 30 days. It estimates each game's growth from medians of three time windows of its last 14 daily visit counts, so a single-day spike cannot carry a game; it cuts late spikes off the series entirely, projects the current daily rate forward at a damped growth rate, and compares the projected 30-day total with the visits still needed to reach 100,000. Favourites share and session length enter only as small capped quality multipliers. The week kind (viral, normal, quiet, no-breakout) is inferred from the snapshot itself via the median week-over-week change of established games, which sets the list length — and in a no-breakout week the program answers with an empty list. Brand-new games with too little history to estimate growth are ranked only by launch-day level and only fill reserved slots in a viral week.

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
