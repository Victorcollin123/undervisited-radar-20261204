// Undervisited Radar — round-3 full rewrite.
//
// Offline Node 22 ranking program. It reads one snapshot of Roblox game
// records and writes a ranked shortlist of at most ten game ids: the games
// under 25,000 total visits most likely to pass 100,000 visits within the
// 30 days after the snapshot, likeliest first.
//
// How it works, in brief:
//   * The kind of week is read off the platform, not the calendar: the
//     median, over established games, of (second-week daily visits /
//     first-week daily visits). Viral weeks drift up hard, normal weeks sit
//     near flat, quiet weeks drift down, and dead weeks drift down further.
//     A dead week returns an empty list — any pick there scores zero.
//   * Older games (8+ days) are scored as sustained growers. A spike and
//     its fading tail are cut out of the daily series first, then the
//     growth rate is the Theil-Sen slope of log daily visits (robust to the
//     noise the simulation adds), and the 30-day projection is geometric
//     from the median of the last three clean days. A game only makes the
//     list if its projection clears 100k by a wide margin and its quality
//     (favourites share + session length) is not poor — low-quality
//     growers with steep-looking curves almost never sustain.
//   * New launches (7 days or younger) are scored completely differently:
//     on the MEAN daily level over the actual days since release, inside a
//     300–1,500/day band, ranked by quality × sqrt(mean / 700). A launch
//     that averages 1,600+/day never broke out in the public data, and a
//     one-day flash at 2,500+/day is noise, not a breakout. Launches with
//     4+ days of history must also pass trend gates (second half at least
//     as strong as the first, last day within 10% of the mean).
//   * Fresh launches get a small reserved slice of the list. The slice is
//     capped, in non-viral weeks, by how many growers already cleared the
//     bar — a week with no credible growers does not get padded with
//     launches. In viral weeks only, up to two flat games may fill
//     otherwise-empty slots at the end, when their flat rate × 30 covers
//     20–30% of the remaining distance to 100k.
//   * Everything is deterministic: no randomness, no clock, no network.
//     Ties are broken by game id so two runs write identical bytes.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Game = {
  id: string;
  name: string;
  creator?: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

type Features = {
  id: string;
  visits: number;
  age: number;
  live: number[];
  clean: number[];
  mean: number;
  last: number;
  last3: number;
  quality: number;
  growth: number;
  projection: number;
};

type WeekKind = "dead" | "quiet" | "normal" | "viral" | "small";

// ---------------------------------------------------------------------------
// Tuned constants (fitted on the twelve public practice snapshots)
// ---------------------------------------------------------------------------

const ELIGIBLE_MAX_VISITS = 25000;
const BREAKOUT_TARGET = 100000;
const MAX_PICKS = 10;

// Launch rules.
const LAUNCH_MAX_AGE = 7;
const LAUNCH_BAND_LOW = 300;
const LAUNCH_BAND_HIGH = 1500;
const LAUNCH_LEVEL_REF = 700;
const LAUNCH_SCORE_MIN = 1.0;
const LAUNCH_LAST_DAY_FRACTION = 0.9;

// Grower rules.
const GROWER_QUALITY_MIN = 0.7;
const GROWER_PROJECTION_MIN = 150000;
const GROWTH_CAP = 0.2;
const GROWTH_FLOOR = -0.02;
const GROWTH_FLAT_BELOW = 0.005;
const PROJECTION_DAYS = 30;

// Week-kind thresholds on the platform drift median.
const DRIFT_DEAD_BELOW = 0.905;
const DRIFT_VIRAL_AT = 1.15;
const DRIFT_NORMAL_AT = 1.0;
const DRIFT_MIN_GAMES = 20;

// Reserved fresh-launch slots by week kind.
const FRESH_SLOTS: Record<Exclude<WeekKind, "dead">, number> = {
  viral: 2,
  normal: 2,
  quiet: 1,
  small: 2,
};

// Marginal swap: in non-viral weeks, an exceptional fresh launch that the
// fresh cap excluded displaces a barely-clearing grower. A grower counts
// as barely clearing when its projection is under 1.3x the bar; a launch
// counts as exceptional at a launch score of 2.0 or more. The swap only
// ever trades the weakest included grower for the best excluded launch,
// and only once, so a list of strong growers is never disturbed.
const SWAP_FRESH_MIN = 2.0;
const SWAP_GROWER_MAX_FACTOR = 1.3;

// Flat-game filler (viral weeks only).
const FLAT_FILLER_MAX = 2;
const FLAT_COVER_LOW = 0.2;
const FLAT_COVER_HIGH = 0.3;

// Spike detection.
const SPIKE_VS_BASE = 5;
const SPIKE_NEIGHBOUR_FRACTION = 0.95;
const SPIKE_TAIL_VS_PRE = 2;

// Quality normalisation: a favourites share of 6% and a 12-minute session
// each count as one unit of quality; the two are averaged.
const FAVOURITE_REF = 0.06;
const SESSION_REF_MIN = 12;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function sum(values: number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

function byScoreThenId(a: { score: number; id: string }, b: { score: number; id: string }): number {
  if (b.score !== a.score) return b.score - a.score;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Spike cleaning
// ---------------------------------------------------------------------------
//
// The simulation has a spike archetype: one huge day, then a tail that
// fades over the next few days back towards the old level. Both the peak
// and the tail must go, or the tail alone still looks like a high level
// with strong growth. A day counts as a spike peak when it is more than
// five times the series median while its neighbours stay below 95% of it
// (a genuine climb keeps its neighbours close, and a genuine high level
// lifts the median so the 5x test fails). From a peak, the tail is cut
// while days stay above twice the pre-spike level and keep falling.

function cleanSeries(live: number[]): number[] {
  if (live.length < 3) return [...live];
  const positives = live.filter((v) => v > 0);
  const base = positives.length > 0 ? median(positives) : 0;
  if (base <= 0) return [...live];

  const bad = new Set<number>();
  for (let i = 0; i < live.length; i++) {
    const value = live[i];
    if (value <= SPIKE_VS_BASE * base) continue;
    const neighbours: number[] = [];
    if (i - 1 >= 0) neighbours.push(live[i - 1]);
    if (i + 1 < live.length) neighbours.push(live[i + 1]);
    if (neighbours.length === 0) continue;
    if (Math.max(...neighbours) >= SPIKE_NEIGHBOUR_FRACTION * value) continue;

    bad.add(i);
    const preSpike = i > 0 ? median(live.slice(0, i)) : base;
    const tailThreshold = SPIKE_TAIL_VS_PRE * preSpike;

    let j = i + 1;
    while (j < live.length && live[j] > tailThreshold && live[j] <= live[j - 1]) {
      bad.add(j);
      j++;
    }
    j = i - 1;
    while (j >= 0 && live[j] > tailThreshold && live[j] <= live[j + 1]) {
      bad.add(j);
      j--;
    }
  }
  const clean = live.filter((_, index) => !bad.has(index));
  return clean.length > 0 ? clean : [...live];
}

// ---------------------------------------------------------------------------
// Growth, quality, projection
// ---------------------------------------------------------------------------
//
// Theil-Sen slope of log(daily + 1): the median over all pairs of days of
// the per-day log change. A single noisy day can move an endpoint-based
// ratio a lot; the median pair slope barely notices it. With at most 14
// days there are at most 91 pairs, so this is cheap.

function theilSenGrowth(clean: number[]): number {
  const n = clean.length;
  if (n < 2) return 0;
  const logged = clean.map((v) => Math.log(v + 1));
  const slopes: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      slopes.push((logged[j] - logged[i]) / (j - i));
    }
  }
  return median(slopes);
}

function qualityOf(game: Game): number {
  const favouriteShare = game.favorites / Math.max(1, game.visits);
  return (favouriteShare / FAVOURITE_REF + game.avg_session_min / SESSION_REF_MIN) / 2;
}

function projectionOf(visits: number, level: number, growth: number): number {
  const g = clamp(growth, GROWTH_FLOOR, GROWTH_CAP);
  if (g > GROWTH_FLAT_BELOW) {
    return visits + (level * (Math.pow(1 + g, PROJECTION_DAYS) - 1)) / g;
  }
  return visits + level * PROJECTION_DAYS;
}

function analyseGame(game: Game): Features {
  const daily = game.daily_visits;
  const age = game.days_since_release;
  let live: number[];
  if (age >= daily.length) {
    live = [...daily];
  } else if (age <= 0) {
    live = [...daily];
  } else {
    live = daily.slice(daily.length - age);
  }
  if (live.length === 0) live = [...daily];

  const clean = cleanSeries(live);
  const mean = live.length > 0 ? sum(live) / live.length : 0;
  const last3 = median(clean.slice(-3));
  const quality = qualityOf(game);
  const growth = theilSenGrowth(clean);
  return {
    id: game.id,
    visits: game.visits,
    age,
    live,
    clean,
    mean,
    last: daily.length > 0 ? daily[daily.length - 1] : 0,
    last3,
    quality,
    growth,
    projection: projectionOf(game.visits, last3, growth),
  };
}

// ---------------------------------------------------------------------------
// Launch rules
// ---------------------------------------------------------------------------

function launchScoreOf(features: Features): number {
  return features.quality * Math.sqrt(features.mean / LAUNCH_LEVEL_REF);
}

function launchPasses(features: Features): boolean {
  if (features.mean < LAUNCH_BAND_LOW || features.mean > LAUNCH_BAND_HIGH) return false;
  if (launchScoreOf(features) < LAUNCH_SCORE_MIN) return false;
  const live = features.live;
  if (live.length >= 4) {
    const half = Math.floor(live.length / 2);
    const firstHalf = median(live.slice(0, half));
    const secondHalf = median(live.slice(half));
    if (secondHalf < firstHalf) return false;
    if (features.last < LAUNCH_LAST_DAY_FRACTION * features.mean) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Week kind from platform drift
// ---------------------------------------------------------------------------

function weekKind(games: Game[]): WeekKind {
  const ratios: number[] = [];
  for (const game of games) {
    if (game.days_since_release < 14) continue;
    const daily = game.daily_visits;
    const firstWeek = sum(daily.slice(0, 7));
    if (firstWeek <= 0) continue;
    ratios.push(sum(daily.slice(7)) / firstWeek);
  }
  if (ratios.length < DRIFT_MIN_GAMES) return "small";
  const drift = median(ratios);
  if (drift < DRIFT_DEAD_BELOW) return "dead";
  if (drift >= DRIFT_VIRAL_AT) return "viral";
  if (drift >= DRIFT_NORMAL_AT) return "normal";
  return "quiet";
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function rankGames(games: Game[]): string[] {
  const kind = weekKind(games);
  if (kind === "dead") return [];

  const analysed = new Map<string, Features>();
  const featuresOf = (game: Game): Features => {
    let features = analysed.get(game.id);
    if (!features) {
      features = analyseGame(game);
      analysed.set(game.id, features);
    }
    return features;
  };

  const growers: { id: string; score: number }[] = [];
  const fresh: { id: string; score: number }[] = [];
  for (const game of games) {
    if (game.visits >= ELIGIBLE_MAX_VISITS) continue;
    const features = featuresOf(game);
    if (features.age <= LAUNCH_MAX_AGE) {
      if (launchPasses(features)) {
        fresh.push({ id: game.id, score: launchScoreOf(features) });
      }
    } else {
      if (features.quality < GROWER_QUALITY_MIN) continue;
      if (features.projection < GROWER_PROJECTION_MIN) continue;
      growers.push({ id: game.id, score: features.projection });
    }
  }
  growers.sort(byScoreThenId);
  fresh.sort(byScoreThenId);

  let freshCap = FRESH_SLOTS[kind];
  if (kind !== "viral") freshCap = Math.min(freshCap, growers.length);

  // Slots the fresh slice does not use go back to the growers: a week
  // with only one passing launch should not leave a slot empty while a
  // bar-clearing grower waits.
  const freshTaken = Math.min(freshCap, fresh.length);
  const growerSlots = Math.max(0, MAX_PICKS - freshTaken);

  const picks: string[] = [];
  for (const grower of growers.slice(0, growerSlots)) picks.push(grower.id);
  for (const launch of fresh.slice(0, freshTaken)) {
    if (picks.length >= MAX_PICKS) break;
    picks.push(launch.id);
  }

  // Marginal swap (non-viral weeks only). See SWAP_* above.
  if (kind !== "viral" && fresh.length > freshTaken) {
    const bestExcluded = fresh[freshTaken];
    const includedGrowers = growers.slice(0, growerSlots);
    const weakest = includedGrowers[includedGrowers.length - 1];
    if (
      bestExcluded &&
      weakest &&
      bestExcluded.score >= SWAP_FRESH_MIN &&
      weakest.score < SWAP_GROWER_MAX_FACTOR * GROWER_PROJECTION_MIN
    ) {
      const slot = picks.indexOf(weakest.id);
      if (slot >= 0) picks[slot] = bestExcluded.id;
    }
  }

  // Flat-game filler, viral weeks only, into otherwise-empty slots at the
  // end. A flat game whose steady rate covers 20–30% of the remaining
  // distance to 100k in 30 days is the best of a bad lot when a viral
  // week has fewer growers than slots; it never displaces a grower.
  if (kind === "viral" && picks.length < MAX_PICKS) {
    const used = new Set(picks);
    const flat: { id: string; score: number }[] = [];
    for (const game of games) {
      if (game.visits >= ELIGIBLE_MAX_VISITS) continue;
      if (used.has(game.id)) continue;
      const features = featuresOf(game);
      if (features.age <= LAUNCH_MAX_AGE) continue;
      const need = BREAKOUT_TARGET - game.visits;
      if (need <= 0) continue;
      const cover = (features.last3 * PROJECTION_DAYS) / need;
      if (cover >= FLAT_COVER_LOW && cover <= FLAT_COVER_HIGH) {
        flat.push({ id: game.id, score: features.last3 });
      }
    }
    flat.sort(byScoreThenId);
    for (const candidate of flat.slice(0, Math.min(FLAT_FILLER_MAX, MAX_PICKS - picks.length))) {
      picks.push(candidate.id);
    }
  }

  return picks.slice(0, MAX_PICKS);
}

// ---------------------------------------------------------------------------
// Entry point: file in, file out (never stdin/stdout)
// ---------------------------------------------------------------------------

function resolvePaths(): { inputFile: string; outputFile: string } {
  const argv = process.argv.slice(2);
  if (argv.length >= 2) {
    return { inputFile: argv[0], outputFile: argv[1] };
  }
  const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const names = readdirSync(inputDir)
    .filter((name) => name.endsWith(".in"))
    .sort();
  if (names.length === 0) throw new Error(`no .in file found in ${inputDir}`);
  const id = basename(names[0], ".in");
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
  return { inputFile: join(inputDir, names[0]), outputFile: join(outputDir, `${id}.out`) };
}

function main(): void {
  const { inputFile, outputFile } = resolvePaths();
  const raw = readFileSync(inputFile, "utf8");
  const snapshot = JSON.parse(raw) as { snapshot_date?: string; games: Game[] };
  const games = Array.isArray(snapshot.games) ? snapshot.games : [];
  const ranked = rankGames(games);
  const parent = outputFile.split("/").slice(0, -1).join("/");
  if (parent && !existsSync(parent)) mkdirSync(parent, { recursive: true });
  writeFileSync(outputFile, `${JSON.stringify({ ranked })}\n`, "utf8");
}

main();
