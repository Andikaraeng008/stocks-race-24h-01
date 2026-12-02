// RIDGELINE: a slow breakout-riding bot for the Stocks Race 24h bounty.
// It trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars.
// Idea, in words: the dev window showed that 1-minute noise is mean-reverting
// and trend signals whipsaw (every house baseline lost money), while the real
// money sat in a few multi-hour trends: a sharp NVDAX pre-market rally and
// slow climbs in TSLAX, QQQX and SPYX. So this bot only buys a genuine
// breakout: the close above its rolling high, then pyramids in four equal
// slices as the move confirms, and rides it out behind a trailing stop.
// No shorts, no leverage, no clock, no randomness: every decision is a pure
// integer function of the closes seen so far, so two runs agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Per-asset tune, from the dev-window walk-forward screen:
// the noisy names (NVDAX, TSLAX) need a long 90-bar high and a wide 1.0%
// trailing stop; the smooth names (QQQX, SPYX) trend gently, so a short
// 30-bar high and a tight 0.4% stop catch their climbs without chopping.
const CFG: Record<string, { lookback: number; trailBps: number }> = {
  NVDAX: { lookback: 90, trailBps: 10 },
  TSLAX: { lookback: 90, trailBps: 10 },
  QQQX: { lookback: 30, trailBps: 4 },
  SPYX: { lookback: 30, trailBps: 4 },
};

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
// Entry needs the close more than 0.1% above the rolling high.
const ENTRY_NUM = 1001n;
const DEN = 1000n;
// Pyramid adds at +0.2%, +0.4%, +0.6% above the first slice's close.
const STEPS = [1002n, 1004n, 1006n];
// Four slices of one eighth of equity each: at most half of equity per name.
const SLICES = 4;
const SLICE_DEN = 8n;
// Never let a fill run away from the last close we were sent.
const MAX_SLIP_BPS = 100;

interface SymState {
  closes: bigint[];
  peak: bigint;
  entry: bigint;
  slices: number;
}

const st: Record<string, SymState> = {};
for (const s of SYMBOLS) st[s] = { closes: [], peak: 0n, entry: 0n, slices: 0 };

function rollingHigh(s: SymState, lookback: number): bigint | null {
  const n = s.closes.length;
  if (n < lookback + 1) return null;
  let hi = 0n;
  for (let i = n - lookback; i < n - 1; i++) {
    const c = s.closes[i]!;
    if (c > hi) hi = c;
  }
  return hi;
}

await runBars({
  onBatch(state: BarsState) {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const sym of SYMBOLS) {
      const cfg = CFG[sym]!;
      const s = st[sym]!;
      const close = state.close(sym);
      if (close === null) continue;
      s.closes.push(close);
      const held = state.positions.get(sym)?.qty ?? 0n;
      const heldValue = state.value(sym, held, close);
      if (held === 0n) {
        // Flat: look for a breakout above the rolling high.
        s.slices = 0;
        const hi = rollingHigh(s, cfg.lookback);
        if (hi !== null && close * DEN > hi * ENTRY_NUM) {
          const notional = state.equity / SLICE_DEN;
          const room = state.weightRoom(sym);
          // Take the full slice when affordable; a slightly smaller slice
          // when cash is nearly all deployed still counts as the trade.
          const spend = notional < room ? (notional < cashLeft ? notional : cashLeft) : (room < cashLeft ? room : cashLeft);
          if (spend >= 1_000_000n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
            cashLeft -= spend;
            s.peak = close;
            s.entry = close;
            s.slices = 1;
          }
        }
      } else {
        // Riding: track the peak, exit on the trailing stop, else pyramid.
        if (close > s.peak) s.peak = close;
        const stopLine = (s.peak * (1000n - BigInt(cfg.trailBps))) / 1000n;
        if (close <= stopLine) {
          orders.push({ side: 'sell', symbol: sym, qty: held, max_slippage_bps: MAX_SLIP_BPS });
          s.slices = 0;
        } else {
          const k = s.slices;
          if (k > 0 && k < SLICES && close * DEN >= s.entry * STEPS[k - 1]! && heldValue < (state.equity * 48n) / 100n) {
            const notional = state.equity / SLICE_DEN;
            const room = state.weightRoom(sym);
            const spend = notional < room ? (notional < cashLeft ? notional : cashLeft) : (room < cashLeft ? room : cashLeft);
            if (spend >= 1_000_000n) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
              cashLeft -= spend;
              s.slices = k + 1;
            }
          }
        }
      }
    }
    return orders;
  },
});
