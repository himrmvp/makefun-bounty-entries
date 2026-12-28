// Solana 1H paper-trading bot for make.fun bars-replay/v1.
// Strategy: cross-sectional momentum with a trend and volatility filter.
// - Every 12 hourly bars, rank symbols by a blend of 6h, 24h and 72h returns.
// - Only hold symbols whose 12h average close is above their 48h average close
//   (uptrend) and whose recent hourly volatility is not extreme.
// - Hold at most 3 symbols, equal weight, long only, paper money only.
// - A position that falls 8% from its entry close is sold at the next batch
//   (stop-loss), which also helps satisfy the minimum-trades guardrail.
// Deterministic: no randomness, no clock, no network.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const MAX_HOLDINGS = 3;
const MAX_SLIPPAGE_BPS = 10_000;
const STOP_LOSS_BPS = 800n; // 8%

const history = new Map<string, (bigint | null)[]>();
const entryClose = new Map<string, bigint>();
let nextRebalance = 24;
let entering: string[] | null = null;

function closes(symbol: string): bigint[] {
  return (history.get(symbol) ?? []).filter((c): c is bigint => c !== null);
}

function ret(symbol: string, lookback: number): number | null {
  const cs = closes(symbol);
  if (cs.length <= lookback) return null;
  const now = Number(cs[cs.length - 1]);
  const then = Number(cs[cs.length - 1 - lookback]);
  if (then <= 0) return null;
  return now / then - 1;
}

function avg(symbol: string, n: number): number | null {
  const cs = closes(symbol);
  if (cs.length < n) return null;
  let sum = 0;
  for (let i = cs.length - n; i < cs.length; i++) sum += Number(cs[i]);
  return sum / n;
}

function volatility(symbol: string, n: number): number | null {
  const cs = closes(symbol);
  if (cs.length <= n) return null;
  const rets: number[] = [];
  for (let i = cs.length - n; i < cs.length; i++) {
    const prev = Number(cs[i - 1]);
    if (prev > 0) rets.push(Number(cs[i]) / prev - 1);
  }
  if (rets.length === 0) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function score(symbol: string): number | null {
  const r6 = ret(symbol, 6);
  const r24 = ret(symbol, 24);
  const r72 = ret(symbol, 72);
  const fast = avg(symbol, 12);
  const slow = avg(symbol, 48);
  const vol = volatility(symbol, 24);
  if (r6 === null || r24 === null || fast === null || slow === null || vol === null) return null;
  if (fast <= slow) return null; // not in an uptrend
  if (vol > 0.06) return null; // too wild for hourly bars
  const momentum = 0.5 * r6 + 0.35 * r24 + 0.15 * (r72 ?? r24);
  return momentum / (vol + 0.002); // risk-adjusted momentum
}

function slots(state: BarsState): number {
  return Math.min(MAX_HOLDINGS, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
}

function target(state: BarsState): string[] {
  const ranked: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    if (s !== null && s > 0) ranked.push({ symbol, score: s });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked.slice(0, slots(state)).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  // Keep a small cash buffer so fees never block a later rebalance.
  const spendable = (state.cash * 98n) / 100n;
  const even = spendable / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  for (const symbol of coming) {
    const c = state.close(symbol);
    if (c !== null) entryClose.set(symbol, c);
  }
  return coming.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(24, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const list = history.get(symbol) ?? [];
      list.push(state.close(symbol));
      history.set(symbol, list);
    }

    // Stop-loss first: sell anything down 8% from entry.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const entry = entryClose.get(symbol);
      const now = state.close(symbol);
      if (entry !== undefined && now !== null && now * BPS < entry * (BPS - STOP_LOSS_BPS)) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryClose.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;

    const want = target(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => {
        entryClose.delete(symbol);
        return { side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      });
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
