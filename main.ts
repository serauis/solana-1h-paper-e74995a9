// Solana 1H paper bot: staged entry, then volatility-normalised multi-horizon
// momentum rotation with a breadth-driven gross-exposure dial.
//
// The scored window is only 72 hourly bars with no usable history at the open,
// so the bot cannot wait for a long lookback before it owns anything (that
// would concede a third of the window to buy-and-hold), and it cannot pick
// winners on bar zero either (it has seen one close). It therefore starts
// diversified and lets the window itself reveal the leaders:
//
//   1. First tradable bar: buy an equal probe slice of every symbol (about
//      half invested), keeping dry powder to add to confirmed winners and
//      limiting the cost of discovering the window is falling.
//   2. After half a day, then daily, score each symbol by its 6h / 24h /
//      since-start returns, each divided by its own hourly volatility scaled
//      to that horizon (a z-score, so a quiet asset drifting up can outrank a
//      memecoin that merely thrashed). Only positive scores are held, at most
//      MAX_NAMES of them, weighted by score strength with a mild inverse-
//      volatility tilt and a hard per-name cap below the harness weight cap.
//   3. Gross exposure follows breadth: when most symbols score positive the
//      book is near fully invested; when the median score is negative the
//      dial turns down toward cash, which is how it can beat buy-and-hold in
//      a falling window instead of riding it down. A portfolio drawdown
//      brake cuts the dial further.
//   4. Between rebalances, a name that falls hard over 6h with a deeply
//      negative score is cut to zero immediately rather than held to the
//      next scheduled rebalance.
//   5. Targets are frozen between rebalances and orders only fire when the
//      gap to target is material (hysteresis), so turnover — and the
//      15 bps-a-side fee-plus-slippage toll — stays low. Sells are sent
//      before buys; because sell proceeds cannot fund buys in the same
//      reply, the frozen target simply completes on the next bar.
//
// Everything is a pure function of the bars received: no clock, no random,
// no network, no environment. The same bars always give the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuning constants (chosen round, not fitted to the dev window) ---------
const INITIAL_WEIGHT = 0.07; // per symbol on bar zero: 7 x 7% = 49% invested, a probe
const FIRST_ROTATION = 12; // first rotation once half a day of tape exists ...
const REBALANCE_EVERY = 24; // ... then daily: turnover is taxed 15 bps a side
const MAX_NAMES = 5; // most symbols held after a rotation
const NAME_CAP = 0.245; // per-name target cap, under the 25% harness cap
const HYSTERESIS = 0.05; // ignore target gaps under 5% of equity
const EXIT_GAP = 0.02; // ...but always complete an exit to zero above 2%
const MAX_SLIPPAGE_BPS = 500; // fill certainty over price protection at 1h latency
const STOP_RET_6H = -0.03; // intraday cut: 6h return below this ...
const STOP_SCORE = -0.7; // ... with a score below this
const VOL_FLOOR = 0.003; // hourly volatility floor (0.3%) for z-scores
const SCORE_FLOOR = 0.3; // a name must score above this to be held: confirmed, not noise

// --- per-symbol history ------------------------------------------------------
interface Series {
  closes: number[]; // raw close integers as float64; ratios are what matter
  peak: number; // highest close since the position was (re)opened, for context
}

const series = new Map<string, Series>();
const targets = new Map<string, number>(); // symbol -> target weight of equity
let firstTradableSeq = -1;
let peakEquity = 0; // highest equity seen, in quote units as float64
let started = false;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0 };
    series.set(symbol, s);
  }
  return s;
}

/** Return over the last `hours` bars, or since the first close if shorter. */
function retOver(closes: number[], hours: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(hours, n - 1);
  const then = closes[n - 1 - back]!;
  return then > 0 ? closes[n - 1]! / then - 1 : 0;
}

/** Hourly log-return volatility over up to the last 48 bars, floored. */
function hourlyVol(closes: number[]): number {
  const n = closes.length;
  if (n < 3) return VOL_FLOOR;
  const from = Math.max(1, n - 48);
  let mean = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    mean += Math.log(closes[i]! / closes[i - 1]!);
    count++;
  }
  mean /= count;
  let variance = 0;
  for (let i = from; i < n; i++) {
    const d = Math.log(closes[i]! / closes[i - 1]!) - mean;
    variance += d * d;
  }
  const vol = Math.sqrt(variance / count);
  return vol > VOL_FLOOR ? vol : VOL_FLOOR;
}

/**
 * Multi-horizon momentum z-score: short horizons count most (the window is
 * 72 bars; a 24h-old trend is already a third of the race), and each horizon
 * is scaled by sqrt(time) so the horizons are comparable.
 */
function scoreOf(closes: number[]): number {
  const vol = hourlyVol(closes);
  const horizons: Array<[number, number]> = [
    [6, 0.35],
    [24, 0.45],
    [72, 0.2],
  ];
  let score = 0;
  for (const [hours, weight] of horizons) {
    const back = Math.min(hours, closes.length - 1);
    if (back < 1) continue;
    score += weight * (retOver(closes, hours) / (vol * Math.sqrt(back)));
  }
  return score;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Gross exposure dial from breadth (median score) and the drawdown brake.
 * Near 1 when the tape is broadly rising, stepping down toward cash as the
 * median name turns negative; a deep portfolio drawdown overrides breadth.
 */
function grossDial(medianScore: number, drawdown: number): number {
  let gross: number;
  if (medianScore > 0.35) gross = 0.97;
  else if (medianScore > 0.1) gross = 0.85;
  else if (medianScore > -0.1) gross = 0.55;
  else if (medianScore > -0.35) gross = 0.35;
  else if (medianScore > -0.7) gross = 0.2;
  else gross = 0.1;
  if (drawdown > 0.1) gross = Math.min(gross, 0.25);
  else if (drawdown > 0.06) gross = Math.min(gross, 0.45);
  return gross;
}

/** Recompute frozen target weights from current scores. */
function rotate(state: BarsState): void {
  const scored: Array<{ symbol: string; score: number; vol: number; ret6: number; ret24: number }> = [];
  for (const { symbol } of state.hello.symbols) {
    const s = series.get(symbol);
    if (s === undefined || s.closes.length < 2 || state.close(symbol) === null) continue;
    scored.push({
      symbol,
      score: scoreOf(s.closes),
      vol: hourlyVol(s.closes),
      ret6: retOver(s.closes, 6),
      ret24: retOver(s.closes, 24),
    });
  }
  if (scored.length === 0) return;

  const equity = Number(state.equity);
  const drawdown = peakEquity > 0 ? Math.max(0, 1 - equity / peakEquity) : 0;
  const gross = grossDial(median(scored.map((x) => x.score)), drawdown);

  // Confirmed uptrend only: a positive score built on a still-falling 24h
  // tape is a bounce, not a trend, unless the last 6h rebound is decisive.
  const held = scored
    .filter((x) => x.score > SCORE_FLOOR && (x.ret24 > -0.005 || x.ret6 > 0.02))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_NAMES);

  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
  if (held.length === 0) return; // nothing trending up: sit in cash

  // Weight by score strength, damped by volatility; then cap-and-redistribute
  // so no name passes NAME_CAP and the total still reaches the gross dial
  // whenever the cap allows it.
  const raw = held.map((x) => Math.exp(0.55 * Math.min(x.score, 3)) / Math.sqrt(x.vol / VOL_FLOOR));
  const rawSum = raw.reduce((a, x) => a + x, 0);
  const weights = raw.map((x) => (gross * x) / rawSum);
  for (let pass = 0; pass < held.length; pass++) {
    let excess = 0;
    let room = 0;
    for (let i = 0; i < weights.length; i++) {
      if (weights[i]! > NAME_CAP) {
        excess += weights[i]! - NAME_CAP;
        weights[i] = NAME_CAP;
      } else {
        room += NAME_CAP - weights[i]!;
      }
    }
    if (excess <= 0 || room <= 0) break;
    for (let i = 0; i < weights.length; i++) {
      if (weights[i]! < NAME_CAP) weights[i]! += (excess * (NAME_CAP - weights[i]!)) / room;
    }
  }
  held.forEach((x, i) => targets.set(x.symbol, weights[i]!));
}

/** Cut any held name that is falling hard right now, between rebalances. */
function applyStops(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    if (!state.positions.has(symbol)) continue;
    const s = series.get(symbol);
    if (s === undefined || s.closes.length < 7) continue;
    if (retOver(s.closes, 6) < STOP_RET_6H && scoreOf(s.closes) < STOP_SCORE) {
      targets.set(symbol, 0);
    }
  }
}

/**
 * Orders that move current weights toward the frozen targets. Sells first
 * (their proceeds fund buys from the next bar, when this runs again against
 * the same targets), buys limited to cash actually on hand.
 */
function ordersTowardTargets(state: BarsState): Array<SellInput | BuyInput> {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const sells: SellInput[] = [];
  const buys: Array<{ symbol: string; gap: number }> = [];

  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const currentValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const currentWeight = currentValue / equity;
    const targetWeight = targets.get(symbol) ?? 0;
    const gap = targetWeight - currentWeight;
    if (gap < 0 && held !== undefined && held.qty > 0n) {
      if (-gap < HYSTERESIS && !(targetWeight === 0 && -gap >= EXIT_GAP)) continue;
      // Sell the excess fraction of the position; a zero target sells all.
      const fraction = targetWeight === 0 ? 1 : Math.min(1, -gap / currentWeight);
      let qty = BigInt(Math.floor(Number(held.qty) * fraction));
      if (qty > held.qty) qty = held.qty;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (gap > HYSTERESIS) {
      buys.push({ symbol, gap });
    }
  }

  const orders: Array<SellInput | BuyInput> = sells.slice(0, caps.max_orders_per_bar);
  // Largest gaps first, so a cash-short reply still funds the biggest adds.
  buys.sort((a, b) => b.gap - a.gap);
  let cash = state.cash;
  for (const buy of buys) {
    if (orders.length >= caps.max_orders_per_bar) break;
    let notional = BigInt(Math.floor(buy.gap * equity));
    const room = state.weightRoom(buy.symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= notional;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const s = seriesFor(bar.symbol);
      const close = Number(bar.c);
      s.closes.push(close);
      if (close > s.peak) s.peak = close;
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    if (!started) {
      // First tradable bar: diversified staged entry, equal slices.
      const priced = state.hello.symbols.filter(({ symbol }) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      firstTradableSeq = state.seq;
      for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
      for (const { symbol } of priced) targets.set(symbol, INITIAL_WEIGHT);
    } else if (
      state.seq - firstTradableSeq >= FIRST_ROTATION &&
      (state.seq - firstTradableSeq - FIRST_ROTATION) % REBALANCE_EVERY === 0
    ) {
      rotate(state);
    }
    applyStops(state);
    return ordersTowardTargets(state);
  },
});
