# Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/dankurniaone/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/dankurniaone/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the make.fun hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). It speaks
`agent-fun/bars-replay/v1` through the vendored `vendor/makefun-bars.ts` shim and
runs with `node main.ts`. No network, no clock, no randomness: the same bars
produce the same orders every run.

## How it trades

The bot has to beat an equal-weight buy-and-hold, so it starts from one. On the
first bar it buys an equal slice of every symbol, exactly the baseline's
footprint, rather than sitting in cash while indicators warm up. The scored
window is 72 hourly bars with no warm-up, and those first hours count.

From bar 12, every 8 bars, it rebalances toward target weights built from a
risk-adjusted momentum score: 6-bar and 12-bar returns blended, divided by
hourly volatility, with an EMA(4) versus EMA(12) trend term. The target is the
equal share plus a small tilt toward the better scores, floored at 5% and
capped at the 25% weight limit. Nothing gets sold outright for ranking last,
and nothing dominates for ranking first.

Total exposure follows the median symbol's 12-bar return. Above +0.5% the book
is fully invested; above zero it holds 85%; above -1% it holds 65%; below that
it drops to 30% and keeps the rest in cash. Using the median means one wild
meme coin cannot flip the switch for the whole book. A wide trailing stop sits
underneath: a position down 7% from its highest close since entry is sold, and
that symbol is capped at the floor weight for the next 12 bars.

Rebalances skip weight changes under 4% of equity, because fees run 10 bps plus
5 bps of modelled slippage per side and small trades do not pay for themselves.
Sells and buys never share a reply, since sell proceeds cannot fund a buy in the
same reply; the buys go out on the next bar.

## Why this shape

The first draft concentrated in a top four and stopped out at -4%. On the dev
window it made 77 trades, paid over 1% of capital in fees, and finished behind
buy-and-hold. In mirrored rally windows it could also miss the move entirely
after stopping out. The core-plus-tilt shape keeps the book close to the
baseline it has to beat, so the margin has to come from exposure timing and a
modest tilt instead of a concentrated bet that can be wrong in size.

## Local replay numbers

These are dev-window numbers only, from the kit's `grade-local` with the process
driver. The final window is collected after the deadline and does not exist
yet, so nothing here predicts it. Capital is 10,000 USDC.

| Bot | Net PnL | Return | Trades | Fees | Max drawdown |
| --- | ---: | ---: | ---: | ---: | ---: |
| This bot | -430.85 USDC | -4.31% | 60 | 57.02 USDC | 5.32% |
| Buy-and-hold baseline | -869.34 USDC | -8.69% | 7 | 19.14 USDC | 10.92% |

The dev window was a broad sell-off, which flatters any bot that holds cash.
As a sanity check against overfitting to that one window, the strategy was also
run through an approximate simulator (next-open fills, 15 bps per side) on
rolling 72-hour slices of the dev data and on price-mirrored copies of those
slices, which turn the sell-off into rallies. Across those 18 windows the
median margin over buy-and-hold was about +17 USDC, the mean about +42, with
11 of 18 windows ahead and the worst about -137. Those are simulator numbers,
not grader numbers, and the mirrored windows are a stress test, not a forecast.

## Files

- `main.ts` — the strategy.
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied unchanged.
- `owner.json` and `.makefun/owner.json` — the payout wallet.
- `LICENSE` — MIT.
