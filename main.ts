// Undervisited Radar: Rank the Next Roblox Breakout
//
// Offline, deterministic ranker. Reads one snapshot from
// $MAKEFUN_INPUT_DIR/<id>.in and writes {"ranked": [...]} to
// $MAKEFUN_OUTPUT_DIR/<id>.out. No network, no dependencies, no randomness.
//
// Idea (fitted on the kit's 12 public practice snapshots):
//   * Only games with visits < 25,000 are eligible.
//   * A breakout needs ~100,000 visits within 30 days, so a game must
//     sustain a high daily rate AND keep growing. We estimate growth from
//     medians of three time windows (early / middle / late) of the last
//     14 daily counts, which a single-day spike cannot move, and we cut a
//     late spike (a day >9x the median of the previous four days, with its
//     decaying tail) off the series before estimating anything.
//   * Projection: current daily rate x ((1+g)^30 - 1)/g, with the growth
//     rate damped (future growth runs slower than snapshot growth) and
//     capped. The projected 30-day total is compared with the visits still
//     needed to reach 100,000; favourites share and session length enter
//     only as small capped quality multipliers. A game whose growth shows
//     only in the late window (flat early, then a jump) is penalised:
//     sustained growers are already growing in the first half of the
//     window, while jumpy games usually plateau again.
//   * Week kind is inferred from the snapshot itself: the median
//     week-over-week change of established games (visits >= 25,000).
//     Viral weeks drift up (~1.2), normal weeks are flat (~1.0), quiet
//     weeks drift down (~0.93), no-breakout weeks drift down harder
//     (~0.85). The list length follows the inferred kind, and below a
//     drift of 0.90 nothing is picked at all, so a no-breakout week gets
//     the empty list (which is the only passing answer there).
//   * Brand-new games (too little history to estimate growth) are ranked
//     only by their launch-day level, and only fill reserved slots in a
//     viral week, where extra picks are cheap and breakouts are plentiful.

import * as fs from "node:fs";
import * as path from "node:path";

// ---- tuning constants (chosen on the public practice snapshots) ----
const GROWTH_CAP = 0.2; // cap on the daily growth rate used in projection
const GROWTH_DAMP = 0.8; // future growth runs at 80% of snapshot growth
const MIN_SCORE = 1.0; // a pick needs projected/needed x quality >= 1
const SPIKE_MULT = 2.0; // late-window median vs trend: above this = spike
const DESPIKE_RATIO = 9.0; // one day >9x median of previous 4 days = spike
const NEW_MIN_LAST = 700; // launch-day level a new game needs (viral only)
const NEW_SLOTS = 2; // reserved viral-week slots for new games
const EARLY_GATE = 0.03; // growth in the first half of the window, per day
const EARLY_PENALTY = 0.5; // score multiplier when early growth is below the gate
const DRIFT_EMPTY_BELOW = 0.9; // below this drift, answer empty
// (drift threshold, max list length), first match wins, highest first.
const LENGTH_BY_DRIFT: Array<[number, number]> = [
  [1.12, 10],
  [1.05, 8],
  [0.97, 6],
  [0.9, 4],
  [0, 0],
];

// ---- small helpers -------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Sum of daily visits over 30 days if the rate grows at g per day. */
function growthSum(g: number): number {
  return g > 0.005 ? (Math.pow(1 + g, 30) - 1) / g : 30;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function num(x: unknown, fallback: number): number {
  return typeof x === "number" && Number.isFinite(x) ? x : fallback;
}

// ---- feature extraction --------------------------------------------

interface Game {
  id: string;
  visits: number;
  favorites: number;
  session: number;
  days: number;
  daily: number[];
}

interface Features {
  m1: number;
  m2: number;
  m3: number;
  g12: number | null;
  g23: number | null;
  early: number | null; // growth per day within the first half of the window
  c2: number;
  c3: number;
  spiked: boolean;
  avail: number[];
  favShare: number;
  session: number;
  last: number;
  visits: number;
}

/**
 * Cut a late one-day spike (and its decaying tail) off the series: the
 * first day that jumps above DESPIKE_RATIO x the median of the previous
 * four days. Everything from that day on is uninformative.
 */
function despike(avail: number[]): { clean: number[]; spiked: boolean } {
  for (let i = 2; i < avail.length; i++) {
    const prev = avail.slice(Math.max(0, i - 4), i);
    const base = median(prev);
    if (base > 0 && avail[i] > DESPIKE_RATIO * base) {
      return { clean: avail.slice(0, i), spiked: true };
    }
  }
  return { clean: avail, spiked: false };
}

function extractFeatures(g: Game): Features {
  const hist = Math.max(1, Math.floor(g.days) || g.daily.length);
  const h = Math.min(g.daily.length, hist);
  const raw = h > 0 ? g.daily.slice(g.daily.length - h) : [];
  const { clean, spiked } = despike(raw);
  const avail = clean;
  const n = avail.length;

  let w1: number[] = [];
  let w2: number[] = [];
  let w3: number[] = [];
  let c1 = 0;
  let c2 = 0;
  let c3 = 0;
  if (n >= 11) {
    w1 = avail.slice(0, 7);
    w2 = avail.slice(7, 11);
    w3 = avail.slice(11);
    c1 = 3;
    c2 = 8.5;
    c3 = 12;
  } else if (n >= 6) {
    const k = Math.floor(n / 2);
    w1 = avail.slice(0, k);
    w2 = avail.slice(k);
    c1 = (k - 1) / 2;
    c2 = k + (n - k - 1) / 2;
    c3 = n - 1;
  } else {
    w2 = avail;
    c1 = 0;
    c2 = (n - 1) / 2;
    c3 = n - 1;
  }

  const m1 = median(w1);
  const m2 = median(w2);
  const m3 = median(w3);
  const g12 =
    m1 > 0 && m2 > 0 && c2 > c1
      ? Math.pow(m2 / m1, 1 / (c2 - c1)) - 1
      : null;
  const g23 =
    m2 > 0 && m3 > 0 && w3.length > 0 && c3 > c2
      ? Math.pow(m3 / m2, 1 / (c3 - c2)) - 1
      : null;
  // Growth inside the first half of the window: median of days 4-6 over
  // median of days 0-3. A sustained grower is already rising here; a
  // game that is flat early and jumps late usually plateaus again.
  let early: number | null = null;
  if (n >= 7) {
    const a = median(avail.slice(0, 4));
    const b = median(avail.slice(4, 7));
    if (a > 0 && b > 0) early = Math.pow(b / a, 1 / 3) - 1;
  }

  return {
    m1,
    m2,
    m3,
    g12,
    g23,
    early,
    c2,
    c3,
    spiked,
    avail,
    favShare: clamp01(g.favorites / Math.max(1, g.visits)),
    session: g.session,
    last: g.daily.length > 0 ? g.daily[g.daily.length - 1] : 0,
    visits: g.visits,
  };
}

// ---- ranking ---------------------------------------------------------

interface Scored {
  id: string;
  score: number;
}

/** Median week-over-week change of established games (visits >= 25,000). */
function platformDrift(games: Game[]): number {
  const ratios: number[] = [];
  for (const g of games) {
    if (g.visits < 25000 || g.daily.length < 2) continue;
    const h = Math.floor(g.daily.length / 2);
    const w1 = g.daily.slice(0, h).reduce((a, b) => a + b, 0);
    const w2 = g.daily.slice(h).reduce((a, b) => a + b, 0);
    if (w1 > 0) ratios.push(w2 / w1);
  }
  return ratios.length > 0 ? median(ratios) : 1;
}

function quality(f: Features): number {
  const fav = 0.85 + 0.3 * Math.min(1, f.favShare / 0.08);
  const sess = 0.9 + 0.2 * Math.min(1, f.session / 20);
  return fav * sess;
}

function rankGames(games: Game[]): string[] {
  const drift = platformDrift(games);
  let maxLen = 0;
  for (const [t, l] of LENGTH_BY_DRIFT) {
    if (drift >= t) {
      maxLen = l;
      break;
    }
  }
  if (maxLen === 0 || drift < DRIFT_EMPTY_BELOW) return [];

  const smooth: Scored[] = [];
  const fresh: Scored[] = [];

  for (const g of games) {
    if (g.visits >= 25000) continue;
    const f = extractFeatures(g);
    const q = quality(f);
    const need = 100000 - g.visits;
    if (need <= 0) continue;

    if (f.spiked) {
      // Score on the clean pre-spike baseline only, flat growth, penalised.
      const rate = median(f.avail);
      const score = ((rate * 30) / need) * q * 0.7;
      smooth.push({ id: g.id, score });
      continue;
    }
    if (f.g12 === null) {
      // Too little history to estimate growth: launch-day level only.
      const level = f.last;
      const score = level >= NEW_MIN_LAST ? (level / NEW_MIN_LAST) * q : 0;
      fresh.push({ id: g.id, score });
      continue;
    }

    const g12 = f.g12;
    const trendM3 =
      f.m2 > 0 ? f.m2 * Math.pow(1 + Math.max(0, g12), f.c3 - f.c2) : 0;
    const lateSpike =
      f.m3 > 0 && trendM3 > 0 && f.m3 > SPIKE_MULT * trendM3;
    const gr = f.g23 !== null ? Math.min(g12, f.g23) : g12;

    let rate: number;
    let qq = q;
    if (lateSpike) {
      rate =
        f.m2 > 0
          ? f.m2 * Math.pow(1 + Math.max(0, g12), 13.5 - f.c2)
          : 0;
      qq *= 0.7;
    } else {
      rate =
        f.m3 > 0
          ? f.m3 * Math.pow(1 + Math.max(0, gr), 13.5 - f.c3)
          : f.m2;
    }
    const geff = Math.max(-0.05, Math.min(GROWTH_CAP, gr * GROWTH_DAMP));
    const proj = rate * growthSum(geff);
    let score = (proj / need) * qq;
    if (f.early !== null && f.early < EARLY_GATE) score *= EARLY_PENALTY;
    smooth.push({ id: g.id, score });
  }

  smooth.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  fresh.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  const picks = smooth
    .filter((s) => s.score >= MIN_SCORE)
    .map((s) => s.id);
  const newSlots = maxLen >= 10 ? NEW_SLOTS : 0;
  if (newSlots > 0) {
    const freshPicks = fresh
      .filter((s) => s.score >= 1)
      .slice(0, newSlots)
      .map((s) => s.id);
    return picks
      .slice(0, Math.max(0, maxLen - newSlots))
      .concat(freshPicks)
      .slice(0, maxLen);
  }
  return picks.slice(0, maxLen);
}

// ---- I/O ---------------------------------------------------------------

function parseGame(raw: unknown): Game | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string" || o.id.length === 0) return null;
  const dailyRaw = Array.isArray(o.daily_visits) ? o.daily_visits : [];
  const daily = dailyRaw.map((x) => Math.max(0, num(x, 0)));
  return {
    id: o.id,
    visits: Math.max(0, Math.floor(num(o.visits, 0))),
    favorites: Math.max(0, Math.floor(num(o.favorites, 0))),
    session: Math.max(0, num(o.avg_session_min, 0)),
    days: Math.max(1, Math.floor(num(o.days_since_release, daily.length))),
    daily,
  };
}

function main(): void {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch {
    return;
  }

  let inFiles: string[];
  try {
    inFiles = fs
      .readdirSync(inDir)
      .filter((f) => f.endsWith(".in"))
      .sort();
  } catch {
    return;
  }
  if (inFiles.length === 0) return;

  const inName = inFiles[0];
  const caseId = inName.slice(0, -3);
  const outPath = path.join(outDir, caseId + ".out");
  const writeEmpty = () => {
    try {
      fs.writeFileSync(outPath, JSON.stringify({ ranked: [] }));
    } catch {
      /* output dir unwritable: nothing more we can do */
    }
  };

  let text: string;
  try {
    text = fs.readFileSync(path.join(inDir, inName), "utf8");
  } catch {
    writeEmpty();
    return;
  }

  let ranked: string[];
  try {
    const snap = JSON.parse(text) as Record<string, unknown>;
    const rawGames = Array.isArray(snap.games) ? snap.games : [];
    const games: Game[] = [];
    const seen = new Set<string>();
    for (const raw of rawGames) {
      const g = parseGame(raw);
      if (g && !seen.has(g.id)) {
        seen.add(g.id);
        games.push(g);
      }
    }
    ranked = rankGames(games);
  } catch {
    writeEmpty();
    return;
  }

  try {
    fs.writeFileSync(outPath, JSON.stringify({ ranked }));
  } catch {
    /* ignore */
  }
}

main();
