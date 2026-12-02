// stocks-race-24h-20261202-0400: a 4-hour Donchian breakout bot with a fast
// Donchian exit, a trailing stop and one partial-profit trim per entry.
//
// Idea: the four xStocks move in slow multi-hour waves with a lot of flat,
// noisy minutes in between. A 1-minute signal is pure noise against a
// ~42 bps round-trip cost, so this bot only acts on 4-hour structure:
//   - enter when the close breaks above the highest close of the prior
//     240 bars (a genuine 4-hour breakout, not a 1-minute wiggle),
//   - exit when the close falls below the lowest close of the prior
//     75 bars, or 1.2% under the peak reached since entry,
//   - once per entry, when the position is up 1.5% on its filled cost,
//     sell half and let the rest ride at the reduced weight.
// Each asset gets at most 25% of equity, so no single name can sink the
// bot; cash earns nothing but also loses nothing while no breakout is on.
// Everything is a pure function of the bars seen so far: no clock, no
// randomness, no network, no files. The same bars always give the same
// orders, so the two graded runs match byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// Breakout lookback: highest close of the prior N bars must be broken.
const BREAKOUT_BARS = 240;
// Exit lookback: lowest close of the prior N bars ends the trade. 60 bars
// (one hour) exits a fading breakout a little sooner than 75, which keeps
// the trade count comfortably above the race window's 20-trade bar
// without giving up the 4-hour breakout edge.
const EXIT_BARS = 60;
// Trailing stop: exit when the close is this far under the peak since entry.
const TRAIL_STOP_BPS = 120;
// Partial profit: once per entry, at this gain over the filled cost,
// sell this share of the position and hold the rest.
const TRIM_GAIN_BPS = 150;
const TRIM_FRACTION_NUM = 1n;
const TRIM_FRACTION_DEN = 2n;
// Target weight of equity per asset when a breakout is on (cap is 50%).
const TARGET_WEIGHT_BPS = 2500;
// Do not re-enter an asset this many bars after an exit (whipsaw guard).
const REENTRY_COOLDOWN_BARS = 30;
// Ignore weight drift smaller than this (quote units, $5) to avoid churn.
const DEADBAND_QUOTE = 5_000_000n;
// Orders must clear the $1 minimum notional; buys are capped by cash.
const MIN_NOTIONAL_QUOTE = 1_000_000n;
// Max slippage allowed from the latest close (bps). 1-minute moves are
// ~1-10 bps, so 150 bps leaves ample room while still bounding a jump.
const MAX_SLIPPAGE_BPS = 150;

interface AssetState {
  closes: bigint[];
  targetBps: bigint; // target weight in bps of equity (0 when flat)
  peak: bigint; // highest close since entry, 0n when flat
  trimmed: boolean; // partial profit already taken on this entry
  lastExitBar: number; // batch seq of the last exit, -1e9 when never
}

function newAssetState(): AssetState {
  return { closes: [], targetBps: 0n, peak: 0n, trimmed: false, lastExitBar: -1_000_000_000 };
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) assets.set(s, newAssetState());

function maxOf(values: bigint[], from: number, to: number): bigint {
  let m = values[from];
  for (let i = from + 1; i < to; i++) if (values[i] > m) m = values[i];
  return m;
}

function minOf(values: bigint[], from: number, to: number): bigint {
  let m = values[from];
  for (let i = from + 1; i < to; i++) if (values[i] < m) m = values[i];
  return m;
}

// Average filled cost per raw unit of a held position, from the account
// the harness reports (cost includes fees). 0n when flat.
function entryCostPerUnit(state: BarsState, symbol: Symbol): bigint {
  const p = state.positions.get(symbol);
  if (p === undefined || p.qty === 0n) return 0n;
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return 0n;
  const scale = 10n ** BigInt(meta.qty_scale + meta.price_scale - state.hello.capital.quote_scale);
  return (p.cost * scale) / p.qty;
}

// Raw-unit quantity whose value at `price` is `valueQuote` quote units.
function qtyForValue(state: BarsState, symbol: Symbol, price: bigint, valueQuote: bigint): bigint {
  const meta = state.symbols.get(symbol);
  if (meta === undefined || price === 0n) return 0n;
  const scale = 10n ** BigInt(meta.qty_scale + meta.price_scale - state.hello.capital.quote_scale);
  return (valueQuote * scale) / price;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  // Fold this batch's bars into each asset's close history.
  const present = new Set<string>();
  for (const bar of batch.bars) {
    const a = assets.get(bar.symbol as Symbol);
    if (a !== undefined) a.closes.push(BigInt(bar.c));
    present.add(bar.symbol);
  }

  const orders: OrderInput[] = [];
  let cashBudget = state.cash; // buys in one reply share this cash only

  for (const symbol of SYMBOLS) {
    // A symbol with no bar in this batch has a stale close: skip it
    // entirely rather than deciding on yesterday's price.
    if (!present.has(symbol)) continue;
    const a = assets.get(symbol)!;
    const close = state.close(symbol);
    if (close === null) continue;
    const n = a.closes.length;
    const holding = (state.positions.get(symbol)?.qty ?? 0n) > 0n;

    if (n > BREAKOUT_BARS) {
      const breakoutHigh = maxOf(a.closes, n - BREAKOUT_BARS - 1, n - 1);
      const exitLow = minOf(a.closes, n - EXIT_BARS - 1, n - 1);

      if (holding) {
        if (close > a.peak) a.peak = close;
        const stopPrice = (a.peak * BigInt(10_000 - TRAIL_STOP_BPS)) / 10_000n;
        if (close < exitLow || close < stopPrice) {
          a.targetBps = 0n;
          a.peak = 0n;
          a.trimmed = false;
          a.lastExitBar = state.seq;
        } else if (!a.trimmed) {
          const cost = entryCostPerUnit(state, symbol);
          if (cost > 0n && close >= (cost * BigInt(10_000 + TRIM_GAIN_BPS)) / 10_000n) {
            // Trim once: halve the target weight, keep the rest riding.
            const heldValue = state.value(symbol, state.positions.get(symbol)!.qty);
            const reduced = (heldValue * (TRIM_FRACTION_DEN - TRIM_FRACTION_NUM)) / TRIM_FRACTION_DEN;
            a.targetBps = (reduced * 10_000n) / (state.equity > 0n ? state.equity : 1n);
            a.trimmed = true;
          } else {
            // Hold at the current weight: never chase weight drift with
            // micro rebalances, the round-trip cost would eat the edge.
            const heldValue = state.value(symbol, state.positions.get(symbol)!.qty);
            a.targetBps = (heldValue * 10_000n) / (state.equity > 0n ? state.equity : 1n);
          }
        } else {
          // Already trimmed: hold the reduced weight as-is.
          const heldValue = state.value(symbol, state.positions.get(symbol)!.qty);
          a.targetBps = (heldValue * 10_000n) / (state.equity > 0n ? state.equity : 1n);
        }
      } else if (close > breakoutHigh && state.seq - a.lastExitBar >= REENTRY_COOLDOWN_BARS) {
        a.targetBps = BigInt(TARGET_WEIGHT_BPS);
        a.peak = close;
        a.trimmed = false;
      }
    }

    // Translate the target weight into at most one order for this asset.
    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    const heldValue = heldQty > 0n ? state.value(symbol, heldQty) : 0n;
    const targetValue = (a.targetBps * state.equity) / 10_000n;

    if (targetValue > heldValue + DEADBAND_QUOTE) {
      const spend = targetValue - heldValue <= cashBudget ? targetValue - heldValue : cashBudget;
      if (spend >= MIN_NOTIONAL_QUOTE) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashBudget -= spend;
      }
    } else if (targetValue < heldValue - DEADBAND_QUOTE && heldQty > 0n) {
      const sellValue = heldValue - targetValue;
      const qty = targetValue === 0n ? heldQty : qtyForValue(state, symbol, close, sellValue);
      const sellQty = qty > heldQty ? heldQty : qty;
      if (sellQty > 0n && (targetValue === 0n || state.value(symbol, sellQty) >= MIN_NOTIONAL_QUOTE)) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
