// Frost Trend Rider — a cbBTC/USDC trend rider for agent-fun/bars-replay/v1.
//
// What the data says (measured on this kit's 1,440-bar dev window): a
// 1-minute round trip costs about 16 bps at a $160 lot (4 bps fee and
// 2 bps slippage each way, plus pool impact), so tight scalps bleed —
// every short-horizon trigger tested (5-bar dips, thrusts, pullbacks
// with +30/-20 bps exits) nets negative after costs. The one structure
// with positive expectancy is trend-aligned entry with wide exits:
// EMA(8) crossing above EMA(21) while EMA(21) holds above EMA(60),
// then letting the position ride to +170 bps, a -60 bps stop, or a
// 50 bps trailing stop once it is +50 bps in profit.
//
// Design:
//  * Main lots of $160, two per signal, at most five open ($800 max
//    exposure). Entries: the EMA cross above, plus one opening entry
//    on the first tradeable bar if the market opens already trending
//    hard (10-bar return above +45 bps), so a race that jumps at the
//    open is not missed while the EMAs warm up.
//  * Exits per lot against its own fill price: take profit +170 bps,
//    stop loss -60 bps, trailing stop 50 bps under the best close
//    once the lot has been +50 bps up, or 240 bars held.
//  * Activity backstop: the race guardrail needs at least 20 filled
//    trades, so small $110 probe lots (exit +30/-20 bps or 12 bars)
//    top the fill count up whenever it falls behind a 28-fill pace,
//    late in the window, or after 25 bars without a fill. A probe
//    waits for a 3-bar dip of 4 bps unless the shortfall is large:
//    buying strength with a +30 bps target just pays the round-trip
//    cost, while a dip gives the probe a bounce to sell into. Probes
//    are sized so a stop exit is always worth more than the $100
//    minimum sell notional.
//  * Sells are sent before buys and buys are capped at the cash on
//    hand, because a sell's proceeds never fund a buy in the same
//    reply. Rejected orders simply clear their pending mark, so the
//    same decision is retried on the next bar while it still holds.
//
// Fully deterministic: decisions use only the bars and fills the
// harness sent, IEEE-754 float math, no clock, no randomness, no
// environment, no files. Orders decided on one bar fill at the next
// bar's open, as the protocol dictates.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIP_BPS = 100; // slippage cap on every order, past the deciding close
const LOT = 160_000_000n; // one main lot: $160 in micro-USDC
const PROBE_LOT = 110_000_000n; // one activity lot: $110
const LOTS_PER_SIGNAL = 2;
const MAX_MAIN_LOTS = 5;
const MAX_PROBE_LOTS = 3;
const ENTRY_COOLDOWN = 5; // bars between main entry decisions
const PROBE_COOLDOWN = 2; // bars between probe entries
const WARM_BARS = 12; // closes needed before the first decision
const E60_TOL_BPS = 10; // EMA21 may sit this far under EMA60 and still enter
const INIT_R10_BPS = 45; // opening entry needs this 10-bar return
const TP_BPS = 170;
const SL_BPS = 60;
const TRAIL_ARM_BPS = 50; // trailing stop arms once a lot is this far up
const TRAIL_BPS = 50; // ... and exits this far under its best close
const MAX_HOLD = 240;
const PROBE_TP_BPS = 30;
const PROBE_SL_BPS = 20;
const PROBE_MAX_HOLD = 12;
const PACE_TARGET = 28; // fills the backstop paces toward over 240 bars

interface Lot {
  id: string; // client id of the buy that opened the lot
  kind: 'main' | 'probe';
  qty: bigint; // open quantity in the symbol's qty units
  entry: number; // fill price, raw price units
  entryBar: number; // bar index the fill landed on
  peak: number; // best close since entry, raw price units
}

const closes: number[] = []; // every close seen, oldest first
const lots: Lot[] = [];
const pendingBuy = new Map<string, 'main' | 'probe'>(); // buy id -> kind
const pendingSell = new Map<string, string>(); // sell id -> lot id
let barIndex = -1; // index of the latest bar seen
let ema8 = 0;
let ema21 = 0;
let ema60 = 0;
let prevEma8 = 0;
let prevEma21 = 0;
let started = false; // the opening-entry check has run
let fills = 0; // filled orders so far
let lastFillBar = 0;
let lastEntryBar = -1_000_000;
let lastProbeBar = -1_000_000;
let nextId = 1;

function freshId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** Log return over the last k closes, in bps (0 before enough closes). */
function retBps(k: number): number {
  const n = closes.length;
  if (n <= k) return 0;
  return Math.log(closes[n - 1] / closes[n - 1 - k]) * 10_000;
}

/** Fold this batch's fills into the lots; rejections just clear pending marks. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status !== 'filled') {
      pendingBuy.delete(fill.client_id);
      pendingSell.delete(fill.client_id);
      continue;
    }
    fills += 1;
    lastFillBar = barIndex;
    if (fill.side === 'buy') {
      const kind = pendingBuy.get(fill.client_id) ?? 'main';
      pendingBuy.delete(fill.client_id);
      const price = Number(fill.price);
      lots.push({
        id: fill.client_id,
        kind,
        qty: BigInt(fill.qty),
        entry: price,
        entryBar: barIndex,
        peak: price,
      });
    } else {
      const lotId = pendingSell.get(fill.client_id);
      pendingSell.delete(fill.client_id);
      const lot = lots.find((l) => l.id === lotId);
      if (lot !== undefined) {
        lot.qty -= BigInt(fill.qty);
        if (lot.qty <= 0n) lots.splice(lots.indexOf(lot), 1);
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) barIndex += 1;
  applyFills(batch);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  closes.push(close);
  prevEma8 = ema8;
  prevEma21 = ema21;
  if (closes.length === 1) {
    ema8 = ema21 = ema60 = prevEma8 = prevEma21 = close;
  } else {
    ema8 = close * (2 / 9) + ema8 * (1 - 2 / 9);
    ema21 = close * (2 / 22) + ema21 * (1 - 2 / 22);
    ema60 = close * (2 / 61) + ema60 * (1 - 2 / 61);
  }
  if (closes.length < WARM_BARS || state.warmingUp) return [];
  const t = barIndex;
  const orders: OrderInput[] = [];

  // Exits first: each lot leaves on its own rule against its fill price.
  for (const lot of lots) {
    if ([...pendingSell.values()].includes(lot.id)) continue;
    if (close > lot.peak) lot.peak = close;
    const ret = (close / lot.entry - 1) * 10_000;
    const peakRet = (lot.peak / lot.entry - 1) * 10_000;
    const held = t - lot.entryBar;
    let exit = false;
    if (lot.kind === 'probe') {
      exit = ret >= PROBE_TP_BPS || ret <= -PROBE_SL_BPS || held >= PROBE_MAX_HOLD;
    } else {
      exit =
        ret >= TP_BPS ||
        ret <= -SL_BPS ||
        held >= MAX_HOLD ||
        (peakRet >= TRAIL_ARM_BPS && ret <= peakRet - TRAIL_BPS);
    }
    if (exit) {
      const id = freshId('s');
      pendingSell.set(id, lot.id);
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: lot.qty,
        max_slippage_bps: SLIP_BPS,
        client_id: id,
      });
    }
  }

  // Entries. Buys are capped at the cash on hand: sells in this reply
  // land at the same open and never fund them.
  const entriesOpen = !(t >= 236 && t < 240);
  let openMain =
    lots.filter((l) => l.kind === 'main').length +
    [...pendingBuy.values()].filter((k) => k === 'main').length;
  let committed = 0n;
  const buy = (kind: 'main' | 'probe', count: number, usd: bigint): boolean => {
    let made = false;
    for (let i = 0; i < count; i++) {
      if (state.cash - committed < usd) break;
      if (kind === 'main' && openMain >= MAX_MAIN_LOTS) break;
      const id = freshId('b');
      pendingBuy.set(id, kind);
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: usd,
        max_slippage_bps: SLIP_BPS,
        client_id: id,
      });
      committed += usd;
      if (kind === 'main') openMain += 1;
      made = true;
    }
    return made;
  };

  const crossUp = prevEma8 <= prevEma21 && ema8 > ema21;
  const trendOk = ema21 > ema60 * (1 - E60_TOL_BPS / 10_000);
  if (entriesOpen && t - lastEntryBar >= ENTRY_COOLDOWN) {
    if (!started) {
      started = true;
      if (ema8 > ema21 && trendOk && retBps(10) > INIT_R10_BPS) {
        if (buy('main', 2, LOT)) lastEntryBar = t;
      }
    } else if (crossUp && trendOk && openMain < MAX_MAIN_LOTS) {
      if (buy('main', LOTS_PER_SIGNAL, LOT)) lastEntryBar = t;
    }
  }

  // Activity backstop: keep the fill count on pace for the guardrail.
  if (entriesOpen) {
    const probeOpen =
      lots.filter((l) => l.kind === 'probe').length +
      [...pendingBuy.values()].filter((k) => k === 'probe').length;
    const pace = t < 240 ? Math.ceil((PACE_TARGET * (t + 1)) / 240) : PACE_TARGET + Math.ceil((t - 239) / 25);
    const deficit = pace - fills;
    const lateForce = t >= 170 && t < 236 && fills < 25;
    const stale = t >= 100 && t - lastFillBar >= 25;
    const dipOk = ema8 > ema21 ? retBps(3) < -6 : retBps(3) < -10;
    const probeDip = retBps(3) < -4 || deficit >= 6;
    const due = (deficit >= 3 && probeDip && (ema8 > ema21 || dipOk)) || lateForce || stale;
    if (probeOpen < MAX_PROBE_LOTS && t - lastProbeBar >= PROBE_COOLDOWN && due) {
      if (buy('probe', 1, PROBE_LOT)) lastProbeBar = t;
    }
  }
  return orders;
}

await runBars({ onBatch });
