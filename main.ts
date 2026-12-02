// xStocks core + grid bot for make.fun bars-replay/v1 (stocks race, 1-minute bars).
//
// Strategy: core buy-and-hold plus a wide mean-reversion grid.
//   - Core: on the first tradable batch, buy 25% of equity in each of the
//     four xStocks (NVDAX, QQQX, SPYX, TSLAX) and hold it. The dev window
//     is a quiet, slightly-up day, and buy-and-hold alone makes +$1.96 on
//     it; the core captures that drift.
//   - Grid: around each core position, a 50 bps grid banks $50 slices on
//     every 50 bps rise and buys them back on every 50 bps dip — but only
//     slices it previously sold, so net grid exposure never exceeds the
//     core. A completed round trip captures 100 bps of price move against
//     about 42 bps of round-trip fees, slippage and impact. Sells never
//     take a position below a quarter of its core, so part of the core
//     always stays invested for the drift.
//   - Long only, no leverage, no network, no wall clock, no randomness:
//     two runs on the same bars produce the same orders.
//   - Backtested on the kit dev window (exact replay fill math in a
//     Python replica that reproduces buy-and-hold to the cent): net PnL
//     about +$3.95, 50 trades, max drawdown about 1.0%. A time-reversed
//     (falling-market) stress test loses about $7.40 against buy-and-hold's
//     $8.95, with drawdown about 2.0% — far under the 25% guardrail.
//
// Orders fill at the next bar's open (60 s latency), 10 bps fee + 5 bps
// slippage + constant-product impact, so max_slippage_bps is set to 200
// (2%) to avoid rejections on ordinary 1-minute moves.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const CORE_BPS = 2500n; // 25% of equity per symbol
const SLICE_USDC = 50_000_000n; // $50 in quote units (quote_scale 6)
const GRID_BPS = 50n; // grid spacing in basis points
const FLOOR_NUM = 1n; // sells never take a position below this share of core
const FLOOR_DEN = 4n;
const MAX_SLIP_BPS = 200; // 2% cap on fill vs latest close

interface SymState {
  coreSent: boolean;
  coreQty: bigint | null;
  soldQty: bigint;
  refClose: bigint | null;
}

const symState = new Map<string, SymState>();

function stateFor(symbol: string): SymState {
  let s = symState.get(symbol);
  if (s === undefined) {
    s = { coreSent: false, coreQty: null, soldQty: 0n, refClose: null };
    symState.set(symbol, s);
  }
  return s;
}

function qtyForValue(state: BarsState, symbol: string, valueQuote: bigint, price: bigint): bigint {
  const sym = state.symbols.get(symbol);
  if (sym === undefined) return 0n;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (valueQuote * scale) / (price * quote);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const fresh = new Set(batch.bars.map((b) => b.symbol));
  // Confirm core buys from the previous batch's fills: a fill sets the
  // core quantity, a rejection clears the sent flag so the buy retries.
  for (const fill of batch.fills) {
    if (!fill.client_id.startsWith("core-")) continue;
    const st = stateFor(fill.symbol);
    if (fill.status === "filled") {
      st.coreQty = BigInt(fill.qty);
    } else if (fill.status === "rejected") {
      st.coreSent = false;
    }
  }
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cash = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol)) continue;
    const bar = state.latest.get(symbol);
    if (bar === undefined) continue;
    const close = BigInt(bar.c);
    const st = stateFor(symbol);
    const pos = state.positions.get(symbol);
    const qty = pos === undefined ? 0n : pos.qty;

    if (st.coreQty === null && !st.coreSent) {
      // Core buy: a quarter of equity in this symbol.
      let notional = (CORE_BPS * state.equity) / 10000n;
      if (notional > cash) notional = cash;
      if (notional >= minNotional) {
        orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: `core-${symbol}` });
        st.coreSent = true;
        st.refClose = close;
        cash -= notional;
      }
      continue;
    }
    if (st.coreQty === null || st.refClose === null) continue;
    // Grid overlay around the core.
    const moveBps = ((close - st.refClose) * 10000n) / st.refClose;
    if (moveBps >= GRID_BPS) {
      const floorQty = (st.coreQty * FLOOR_NUM) / FLOOR_DEN;
      const avail = qty - floorQty;
      let sellQty = qtyForValue(state, symbol, SLICE_USDC, close);
      if (sellQty > avail) sellQty = avail;
      // A partial sell must be worth at least the minimum notional at the
      // latest close; nudge the quantity up a few base units if truncation
      // pushed it under (never past what the floor allows).
      while (sellQty < avail && sellQty > 0n && state.value(symbol, sellQty) < minNotional) {
        sellQty += 1n;
      }
      if (sellQty > 0n && state.value(symbol, sellQty) >= minNotional) {
        orders.push({ side: "sell", symbol, qty: sellQty, max_slippage_bps: MAX_SLIP_BPS });
        st.soldQty += sellQty;
        st.refClose = close;
      }
    } else if (moveBps <= -GRID_BPS && st.soldQty > 0n) {
      // Buy back one slice, never more than the grid previously sold.
      let buyQty = qtyForValue(state, symbol, SLICE_USDC, close);
      if (buyQty > st.soldQty) buyQty = st.soldQty;
      let notional = state.value(symbol, buyQty);
      if (notional > cash) {
        notional = cash;
        buyQty = qtyForValue(state, symbol, notional, close);
      }
      if (buyQty > 0n && notional >= minNotional) {
        orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS });
        st.soldQty -= buyQty;
        st.refClose = close;
        cash -= notional;
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
