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
//     by their launch level: the MEAN daily rate over their actual days
//     since release, not a single last-day value (a one-day flash says
//     little), inside a band — in the 12 practice weeks no new game
//     launching above ~1,500/day ever broke out, while launches at
//     600-1,600/day with a rising trend broke out 17-22% of the time.
//     With 4+ days of history a launch must also still be rising
//     (second-half median >= first-half median, last day >= 90% of the
//     mean); shorter histories are too noisy for a trend read. The level
//     enters only as sqrt(mean/700), so within the band quality
//     (favourites share, session length) does most of the ranking. Fresh
//     picks fill reserved slots in viral and normal weeks, but in a
//     non-viral week never more than the number of sustained growers
//     already clearing the bar: a thin grower list means a thin breakout
//     week, where extra picks would only inflate the score's denominator
//     (one fresh pick beside a single grower is still free — the list
//     stays no longer than the number of breakouts). Viral weeks are
//     exempt: with 11-18 breakouts the denominator is already capped at
//     10 ranks, so the reserved slots cost nothing there. A reserved slot
//     still must not displace a clearly stronger sustained grower: after
//     the fresh picks are placed, any smooth pick left out that scores
//     above the weakest fresh pick in the list swaps in for it.
//   * Games released 7 days ago or less are scored as new launches even
//     when they show 6-7 days of apparent growth: that growth is launch
//     ramp, not sustained growth — in the 12 practice weeks none of the
//     50 such games with enough history to estimate growth broke out,
//     while the first genuine young grower appears at 8 days.
//   * Flat games get one narrow route in: in a viral week, where the
//     denominator is already capped at 10 ranks, a flat game whose rate
//     x 30 covers 20-30% of the distance still to 100,000 may fill an
//     otherwise-empty slot at the end of the list. It never displaces a
//     grower or a new launch, and flat games outside that coverage band
//     (about 1% break out) are never picked: the simulation's flat
//     late-risers are mostly invisible in the snapshot, so they are a
//     lottery ticket, not a pick.

import * as fs from "node:fs";
import * as path from "node:path";

// ---- tuning constants (chosen on the public practice snapshots) ----
const GROWTH_CAP = 0.2; // cap on the daily growth rate used in projection
const GROWTH_DAMP = 0.8; // future growth runs at 80% of snapshot growth
const MIN_SCORE = 1.0; // a pick needs projected/needed x quality >= 1
const SPIKE_MULT = 2.0; // late-window median vs trend: above this = spike
const DESPIKE_RATIO = 9.0; // one day >9x median of previous 4 days = spike
const EARLY_GATE = 0.03; // growth in the first half of the window, per day
const EARLY_PENALTY = 0.5; // score multiplier when early growth is below the gate
const DRIFT_EMPTY_BELOW = 0.9; // below this drift, answer empty
// New launches: mean daily level over actual days since release must lie
// in this band (no practice-week breakout launched above ~1,500/day;
// below ~300/day the breakout rate is ~2%). The level enters the score
// only as sqrt(mean/700), so quality does most of the ranking.
const FRESH_MEAN_LO = 300;
const FRESH_MEAN_HI = 1500;
const FRESH_GATE_HIST = 4; // trend gates need at least this many days
const FRESH_MIN_SCORE = 1.0; // a fresh pick needs quality x sqrt(mean/700) >= 1
// A game this young is scored as a new launch even with 6-7 days of
// apparent growth: that growth is launch ramp (0/50 such practice games
// broke out; the first genuine young grower appears at 8 days).
const YOUNG_DAYS = 7;
// Reserved fresh slots by list length (0 in quiet weeks: a thin grower
// list means a thin breakout week, and extra picks only inflate the
// denominator there). In a non-viral week the slots are also capped at
// the number of sustained growers already clearing the bar (see below);
// viral weeks are exempt because their denominator is capped at 10 ranks.
const FRESH_SLOTS: Record<number, number> = { 10: 2, 8: 2, 6: 3, 4: 0 };
// Flat-game filler (viral weeks only, into otherwise-empty slots at the
// end of the list): rate x 30 covering this share of the distance still
// to 100,000. About 10% of such flat games broke out in practice, vs
// ~1% for flat games outside the band.
const FLAT_COV_LO = 0.2;
const FLAT_COV_HI = 0.3;
const FLAT_SLOTS = 2;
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

/**
 * Score a new launch on the mean daily level over its actual days since
 * release (f.avail holds exactly those days). Returns 0 when the launch
 * is outside the band, or — with 4+ days of history — no longer rising:
 * a launch that is already fading at the snapshot does not come back.
 * With fewer days the trend read is noise, so no trend gate applies.
 * The level enters only as sqrt(mean/700): within the band the breakout
 * rate is roughly flat in level, so quality does the ranking.
 */
function freshScore(g: Game, f: Features): number {
  const avail = f.avail;
  if (avail.length === 0) return 0;
  const mean = avail.reduce((a, b) => a + b, 0) / avail.length;
  if (mean < FRESH_MEAN_LO || mean > FRESH_MEAN_HI) return 0;
  if (g.days >= FRESH_GATE_HIST) {
    let trend: number;
    if (avail.length >= 4) {
      const k = Math.floor(avail.length / 2);
      const a = median(avail.slice(0, k));
      const b = median(avail.slice(k));
      trend = a > 0 ? b / a : b > 0 ? 2 : 1;
    } else if (avail.length >= 2) {
      trend = avail[0] > 0 ? avail[avail.length - 1] / avail[0] : 1;
    } else {
      trend = 1;
    }
    const last = avail[avail.length - 1];
    if (trend < 1 || last < 0.9 * mean) return 0;
  }
  const score = quality(f) * Math.sqrt(mean / 700);
  return score >= FRESH_MIN_SCORE ? score : 0;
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
  const flat: Scored[] = [];

  for (const g of games) {
    if (g.visits >= 25000) continue;
    const f = extractFeatures(g);
    const q = quality(f);
    const need = 100000 - g.visits;
    if (need <= 0) continue;

    if (f.spiked) {
      // Score on the clean pre-spike baseline only, flat growth, penalised.
      // The rate is the median of the last three clean days, not the
      // whole clean series: a growing game's whole-series median sits
      // well below where it was heading when the spike hit, and a fading
      // game's sits above it — the last three days are the current rate.
      const rate = median(f.avail.slice(-3));
      const score = ((rate * 30) / need) * q * 0.7;
      smooth.push({ id: g.id, score });
      continue;
    }
    if (f.g12 === null || g.days <= YOUNG_DAYS) {
      // Too little history to estimate growth, or so young that any
      // apparent growth is launch ramp: launch level only.
      const score = freshScore(g, f);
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

    // Flat-game filler candidate: no growth, but a high absolute rate
    // covering a good share of the distance still to 100,000. Only a
    // candidate here — it may only fill an empty slot at the end.
    if (!lateSpike && f.g23 !== null && Math.abs(gr) < 0.05) {
      const end =
        f.avail.length >= 3 ? median(f.avail.slice(-3)) : 0;
      const cov = (end * 30) / need;
      if (end > 100 && cov >= FLAT_COV_LO && cov < FLAT_COV_HI) {
        flat.push({ id: g.id, score: cov });
      }
    }
  }

  smooth.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  fresh.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  flat.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  const smoothPicks = smooth
    .filter((s) => s.score >= MIN_SCORE)
    .map((s) => s.id);
  let picks = smoothPicks.slice(0, maxLen);
  // Fresh slots, capped in non-viral weeks at the number of growers
  // already clearing the bar (a thin grower list means a thin breakout
  // week). Viral weeks are exempt: the denominator is capped at 10
  // ranks there, so the reserved slots cost nothing.
  const newSlots =
    maxLen >= 10
      ? FRESH_SLOTS[maxLen] ?? 0
      : Math.min(FRESH_SLOTS[maxLen] ?? 0, smoothPicks.length);
  if (newSlots > 0) {
    const freshPicks = fresh
      .filter((s) => s.score >= FRESH_MIN_SCORE)
      .slice(0, newSlots)
      .map((s) => s.id);
    picks = picks
      .slice(0, Math.max(0, maxLen - newSlots))
      .concat(freshPicks)
      .slice(0, maxLen);
  }
  // Marginal swap (non-viral weeks only — in a viral week the list is
  // already capped at 10 ranks, so a reserved slot costs nothing and
  // the swap only churns picks): a reserved fresh slot must not
  // displace a clearly stronger sustained grower. While a smooth pick
  // left out of the list scores above the weakest fresh pick in it,
  // swap the two (both scores are on the same ">= 1 means pick-worthy"
  // scale). Fresh picks keep their slots whenever they are the stronger
  // candidates.
  if (maxLen < 10) {
    const freshById = new Map(fresh.map((s) => [s.id, s.score]));
    let swapped = true;
    while (swapped) {
      swapped = false;
      const freshIn = picks.filter((id) => freshById.has(id));
      if (freshIn.length === 0) break;
      let weakest = freshIn[0];
      for (const id of freshIn) {
        if ((freshById.get(id) ?? 0) < (freshById.get(weakest) ?? 0)) weakest = id;
      }
      const weakScore = freshById.get(weakest) ?? 0;
      let bestOut: string | null = null;
      let bestOutScore = weakScore;
      for (const s of smooth) {
        if (s.score < MIN_SCORE || picks.includes(s.id)) continue;
        if (s.score > bestOutScore) {
          bestOut = s.id;
          bestOutScore = s.score;
        }
      }
      if (bestOut !== null) {
        picks[picks.indexOf(weakest)] = bestOut;
        swapped = true;
      }
    }
  }
  // Flat filler: viral weeks only, where the denominator is already
  // capped at 10 ranks, into slots that would otherwise stay empty.
  if (maxLen >= 10 && picks.length < maxLen) {
    let added = 0;
    for (const cand of flat) {
      if (picks.length >= maxLen || added >= FLAT_SLOTS) break;
      if (picks.includes(cand.id)) continue;
      picks.push(cand.id);
      added++;
    }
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
