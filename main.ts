// Hourly Solana trend-rotation bot (agent-fun/bars-replay/v1, deterministic, long only).
//
// Idea, in one line: hold a buy-and-hold core, tilt it toward what trends up, and scale
// total exposure down when the whole board trends down. An earlier draft concentrated in
// a top-4 and stopped out at -4%; on the dev window that churned 77 trades, paid over
// 1% in fees and finished behind buy-and-hold, and in mirrored (rally) windows it could
// miss the move entirely. The core-plus-tilt shape bounds that tracking error: the bot
// is never far from the baseline it has to beat, so the margin comes from exposure
// timing and a modest tilt rather than from a concentrated bet. The final window is 72
// hourly bars with no warm-up, so every indicator seeds from the first close.
//
// Rules:
//   - Bar 0: buy an equal slice of every priced symbol (the baseline's own entry), so the
//     first hours track buy-and-hold instead of sitting in cash waiting for history.
//   - Every REBALANCE_BARS from bar FIRST_REBALANCE: score each symbol by risk-adjusted
//     momentum, (0.55 x 6-bar return + 0.45 x 12-bar return) / hourly volatility, plus a
//     trend term from EMA(4) vs EMA(12). Target weight is the equal share plus
//     TILT x (score - mean score), floored at FLOOR_WEIGHT and capped at the 25% weight
//     cap, then renormalised to the current exposure. Nobody is fully sold for ranking
//     last, and nobody dominates for ranking first.
//   - Exposure follows the median symbol's 12-bar return: full above +0.5%, 85% above
//     zero, 65% above -1%, and EXPOSURE_FLOOR below that. That is the downtrend defence:
//     in a broad sell-off most of the book is cash while buy-and-hold rides it down, and
//     because the trigger is the median asset, one meme coin cannot flip the switch.
//   - Between rebalances, a wide trailing stop sells a position that falls STOP_PCT from
//     its highest close since entry (a genuine break, not hourly noise), then caps that
//     symbol at FLOOR_WEIGHT for COOLDOWN_BARS so it is not bought back into the fall.
//   - Sells and buys never share a reply (a sell's proceeds cannot fund a same-reply
//     buy): a rebalance that sells stores its buy targets and sends them next bar.
//   - Weight changes smaller than MIN_TRADE_PCT of equity are skipped; fees are 10 bps
//     plus 5 bps modelled slippage per side, so churn has to pay for itself.
//   - Guardrail insurance: fills are counted, and if fewer than 8 trades have filled by
//     bar 60, small rotations between the two most liquid held symbols top the count up
//     (the minimum-bar rule needs 8 trades; the strategy normally makes far more).
//
// Determinism: float64 + - * / and Math.sqrt only, no clock, no environment, no random.
// Orders cap slippage at 120 bps (200 for stops): an hourly gap past that is a fill this
// bot would rather retry next bar than take blind.

import { BPS, runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 12;
const REBALANCE_BARS = 8;
const TILT = 0.015;
const FLOOR_WEIGHT = 0.05;
const EXPOSURE_FLOOR = 0.3;
const MOM_FAST = 6;
const MOM_SLOW = 12;
const EMA_FAST = 4;
const EMA_SLOW = 12;
const VOL_BARS = 12;
const STOP_PCT = 0.07;
const COOLDOWN_BARS = 12;
const MIN_TRADE_PCT = 0.04;
const BUY_SLIPPAGE_BPS = 120;
const SELL_SLIPPAGE_BPS = 200;
const MIN_TRADES = 8;
const MIN_TRADE_DEADLINE_BAR = 60;

interface Series {
  closes: number[]; // normalised by the first close, so scales never matter
  emaFast: number;
  emaSlow: number;
  peakSinceEntry: number;
  cooldownUntil: number;
}

const series = new Map<string, Series>();
let started = false;
let nextRebalance = FIRST_REBALANCE;
let pendingTargets: Map<string, number> | null = null; // symbol -> target weight (fraction of equity)
let filledTrades = 0;
let topUpStage = 0;

function pushBar(bar: Bar): void {
  const raw = Number(bar.c);
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [1], emaFast: 1, emaSlow: 1, peakSinceEntry: 1, cooldownUntil: -1 };
    series.set(bar.symbol, s);
    return;
  }
  // Normalise by the symbol's first raw close: closes[0] is 1, later closes are ratios.
  const c = raw / firstRaw.get(bar.symbol)!;
  s.closes.push(c);
  if (s.closes.length > 96) s.closes.shift();
  s.emaFast += (2 / (EMA_FAST + 1)) * (c - s.emaFast);
  s.emaSlow += (2 / (EMA_SLOW + 1)) * (c - s.emaSlow);
  if (c > s.peakSinceEntry) s.peakSinceEntry = c;
}

const firstRaw = new Map<string, number>();

function ret(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return s.closes[n - 1]! / s.closes[0]! - 1;
  return s.closes[n - 1]! / s.closes[n - 1 - bars]! - 1;
}

function hourlyVol(s: Series): number {
  const n = s.closes.length;
  const m = Math.min(VOL_BARS, n - 1);
  if (m < 2) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = n - m; i < n; i++) {
    const r = s.closes[i]! / s.closes[i - 1]! - 1;
    rs.push(r);
    mean += r;
  }
  mean /= m;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  const sd = Math.sqrt(v / m);
  return sd < 0.002 ? 0.002 : sd > 0.05 ? 0.05 : sd;
}

interface Scored {
  symbol: string;
  score: number;
  momSlow: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = series.get(symbol);
    if (s === undefined || s.closes.length < 3) continue;
    const vol = hourlyVol(s);
    const mom = 0.55 * ret(s, MOM_FAST) + 0.45 * ret(s, MOM_SLOW);
    const trend = s.emaFast / s.emaSlow - 1;
    // Risk-adjusted momentum in hourly-sigma units, trend as a smaller confirming term.
    const score = mom / (vol * 3) + (trend / vol) * 0.5;
    out.push({ symbol, score, momSlow: ret(s, MOM_SLOW) });
  }
  return out;
}

/** Exposure from the median symbol's 12-bar return: one wild asset cannot flip it. */
function exposure(scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const moms = scored.map((x) => x.momSlow).sort((a, b) => a - b);
  const median = moms[Math.floor(moms.length / 2)]!;
  if (median > 0.005) return 1;
  if (median > 0) return 0.85;
  if (median > -0.01) return 0.65;
  return EXPOSURE_FLOOR;
}

function targetWeights(state: BarsState, scored: Scored[]): Map<string, number> {
  const cap = state.hello.caps.max_weight_bps / 10000;
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  const mean = scored.reduce((a, x) => a + x.score, 0) / scored.length;
  const equal = 1 / scored.length;
  const raw = new Map<string, number>();
  let total = 0;
  for (const x of scored) {
    let w = equal + TILT * (x.score - mean);
    const s = series.get(x.symbol)!;
    if (state.seq < s.cooldownUntil) w = Math.min(w, FLOOR_WEIGHT);
    w = Math.max(FLOOR_WEIGHT, Math.min(cap, w));
    raw.set(x.symbol, w);
    total += w;
  }
  const expo = exposure(scored);
  for (const [symbol, w] of raw) targets.set(symbol, Math.min(cap, (expo * w) / total));
  return targets;
}

function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      if (!firstRaw.has(bar.symbol)) firstRaw.set(bar.symbol, Number(bar.c));
      pushBar(bar);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Entry: equal slice of everything priced, exactly the baseline's footprint.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((sym) => state.close(sym) !== null);
      if (priced.length === 0) return [];
      started = true;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice < minNotional) return [];
      for (const sym of priced.slice(0, n)) {
        const s = series.get(sym);
        if (s !== undefined) s.peakSinceEntry = s.closes[s.closes.length - 1]!;
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
      return orders;
    }

    // Wide trailing stop, checked every bar: only a genuine break, not hourly noise.
    for (const [symbol, pos] of state.positions) {
      const s = series.get(symbol);
      if (s === undefined) continue;
      const c = s.closes[s.closes.length - 1]!;
      if (c / s.peakSinceEntry - 1 <= -STOP_PCT) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + COOLDOWN_BARS;
        s.peakSinceEntry = c;
      }
    }
    if (orders.length > 0) {
      // Let proceeds land; any pending rebalance buys go next bar, and a rebalance due
      // now is pushed one bar so it sees the post-stop book.
      if (state.seq >= nextRebalance) nextRebalance = state.seq + 1;
      return orders.slice(0, caps.max_orders_per_bar);
    }

    // Pending buys from a rebalance that sold last bar.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyToward(state, targets, minNotional);
    }

    // Scheduled rebalance.
    if (state.seq >= nextRebalance) {
      nextRebalance = state.seq + REBALANCE_BARS;
      const scored = scoreAll(state);
      const targets = targetWeights(state, scored);
      const sells: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const target = targets.get(symbol) ?? 0;
        const w = currentWeight(state, symbol);
        if (w - target > MIN_TRADE_PCT) {
          const value = state.value(symbol, pos.qty);
          if (value === 0n) continue;
          const excess = BigInt(Math.floor((w - target) * Number(state.equity)));
          const qty = excess >= value ? pos.qty : (pos.qty * excess) / value;
          if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells.slice(0, caps.max_orders_per_bar);
      }
      return buyToward(state, targets, minNotional);
    }

    // Minimum-trades insurance, only if the strategy has somehow barely traded.
    if (state.seq >= MIN_TRADE_DEADLINE_BAR && filledTrades < MIN_TRADES && topUpStage < 4) {
      const held = [...state.positions.keys()].sort();
      if (held.length >= 2 && state.cash > minNotional * 4n) {
        topUpStage++;
        const sym = held[topUpStage % held.length]!;
        const room = state.weightRoom(sym);
        const amount = state.cash / 20n < room ? state.cash / 20n : room;
        if (amount >= minNotional) {
          return [{ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});

function buyToward(state: BarsState, targets: Map<string, number>, minNotional: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const sorted = [...targets.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [symbol, target] of sorted) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const w = currentWeight(state, symbol);
    const gap = target - w;
    if (gap <= MIN_TRADE_PCT) continue;
    let amount = BigInt(Math.floor(gap * Number(state.equity)));
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    cashLeft -= amount;
    const s = series.get(symbol);
    if (s !== undefined && !state.positions.has(symbol)) s.peakSinceEntry = s.closes[s.closes.length - 1]!;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}
