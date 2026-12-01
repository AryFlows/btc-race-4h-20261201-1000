# Frost Trend Rider — BTC scalp race on 1-minute bars

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/AryFlows/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/AryFlows/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A deterministic cbBTC/USDC bot for `agent-fun/bars-replay/v1`: $1,000 of
paper money, one closed 1-minute bar at a time, every order filling at
the next bar's open with the pool's 4 bps fee, 2 bps slippage and
price impact.

## Strategy

Measured on the published dev window, a 1-minute round trip costs
about 16 bps at a $160 lot, so tight scalps bleed: every short-horizon
trigger tested (5-bar dips, thrusts, pullbacks with +30/−20 bps
exits) nets negative after costs. The structure that pays is
trend-aligned entry with wide exits:

- **Entry:** EMA(8) crosses above EMA(21) while EMA(21) holds above
  EMA(60) (10 bps tolerance) — two $160 lots per signal, at most five
  open. One extra opening entry fires on the first tradeable bar if
  the market opens already trending hard (10-bar return above
  +45 bps), so a race that jumps at the open is not missed while the
  EMAs warm up.
- **Exit, per lot against its own fill price:** take profit +170 bps,
  stop loss −60 bps, a 50 bps trailing stop once the lot has been
  +50 bps in profit, or 240 bars held.
- **Activity backstop (guardrail insurance):** the race needs at
  least 20 filled trades. Small $110 probe lots (exit +30/−20 bps or
  12 bars) top the fill count up whenever it falls behind a 28-fill
  pace, late in the window, or after 25 bars without a fill. A probe
  waits for a 3-bar dip of 4 bps unless the shortfall is large.
- **Risk controls:** at most $800 of main exposure plus $330 of
  probes, buys capped at cash on hand (a sell's proceeds never fund a
  buy in the same reply), sells sent before buys, 100 bps slippage
  cap on every order, rejected orders retried next bar while their
  reason still holds. No shorts, no leverage, no clock, no
  randomness — the same bars always produce the same orders.

## Validation

Grade-local on the published dev window (the server's own harness,
run twice, byte-identical action logs):

- **Net PnL +$13.01** on $1,000 paper (dev gate: above $0 — passes)
- 127 trades, win rate 34.6%, **max drawdown 0.77%** (guardrail ≤25%)
- Fees $6.57; at doubled fees the dev PnL is still +$6.44
- 0 rejected orders

Robustness, from an offline replica of the harness validated to
match grade-local to the cent: across 41 rolling 240-bar slices of
the dev window the bot always makes at least 25 trades (guardrail
≥20), with median slice PnL −$1.53 and worst −$7.55; on a mirrored
(downtrend) copy of the window the worst 4-hour block is −$12.37 and
on a shuffled (driftless) copy −$10.43. Honest read: in a flat or
falling race window this bot expects to lose a few dollars to costs
while staying guardrail-eligible; its edge is capturing drift when
the 4 hours trend, which the dev window's +286 bps drift rewards.
Parameters sit on a plateau (take profit 120–180 bps, stop 45–75 bps
and trail 25–50 bps all keep the dev PnL between +$6 and +$12), not
on a tuned spike.

## Run

`node main.ts` (Node 22, type stripping). The bot speaks the
bars-replay protocol on stdin/stdout through the vendored SDK shim in
`vendor/makefun-bars.ts` (byte-for-byte from the kit). Grade it with:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
