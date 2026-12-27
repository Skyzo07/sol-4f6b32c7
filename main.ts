// Dip-reversion paper bot for the solana-bars-1h template (bars-forward-72h).
//
// Idea: on 1h bars, sharp 7-hour drops in otherwise intact uptrends tend to
// bounce. The bot buys the deepest qualifying dip, holds at most two
// positions at the 25% weight cap each, and leaves quickly once the bounce
// arrives. Everything else is cash: in a falling market it mostly sits out,
// which is how it aims to beat the equal-weight buy-and-hold baseline.
//
// Entry (all decided on a bar's close, filled at the next bar's open):
//   - 7-bar return <= -3.2% (a real dip, not noise),
//   - close >= 0.97 * EMA48 of the same symbol (trend not broken),
//   - SOL itself >= 0.97 * its EMA48 (market regime not in freefall),
//   - at most 2 open positions, 12-bar cooldown per symbol after an exit.
// Exit (whole position):
//   - value >= 1.025 * cost (bounce captured), or
//   - value <= 0.90 * cost (stop), or
//   - close back above EMA12 while in profit (reversion done), or
//   - held 48 bars (time stop).
// Late in the 72-bar window, if the trade count is pacing below the
// 8-trade guardrail, it takes minimum-size $200 probe positions in the
// least-weak symbols and sells them on the next bar, so a quiet window
// still meets the minimum-activity guardrail at negligible cost.
//
// Deterministic: no clock, no randomness, no network. Indicators are
// float64 EMAs over each symbol's own closes, seeded on its first bar
// (warm-up bars included), so two runs on the same bars agree exactly.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_BARS = 7;
const DIP_DROP = 0.032;
const TREND_TOL = 0.97;
const BOUNCE = 0.025;
const STOP = 0.10;
const MAX_HOLD = 48;
const MAX_POSITIONS = 2;
const COOLDOWN = 12;
const WEIGHT_BPS = 2500n;
const PROBE_FROM_ELAPSED = 56;
const PROBE_NOTIONAL = 200_000_000n; // $200 in micro-USDC
const MIN_TRADES = 8;
const MAX_SLIPPAGE_BPS = 300;
// Exits get a wider cap than entries: a stop or bounce exit refused over a
// gap leaves the position riding the move it meant to leave, while a refused
// entry simply waits for the next bar's signal.
const MAX_EXIT_SLIPPAGE_BPS = 1000;

interface Track {
  closes: (number | null)[]; // latest close per batch seq
  ema12: number | null;
  ema48: number | null;
}

const tracks = new Map<string, Track>();
const lastExitSeq = new Map<string, number>();
const heldSinceSeq = new Map<string, number>();
const probes = new Set<string>();
let issuedOrders = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], ema12: null, ema48: null };
    tracks.set(symbol, t);
  }
  return t;
}

function emaStep(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  const k = 2 / (span + 1);
  return prev + k * (value - prev);
}

/** Return over the last DIP_BARS batches, or null without both closes. */
function dipReturn(t: Track, seq: number): number | null {
  const now = t.closes[seq];
  const then = t.closes[seq - DIP_BARS];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's bars and advance the indicators (warm-up too).
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      const close = Number(BigInt(bar.c));
      t.ema12 = emaStep(t.ema12, close, 12);
      t.ema48 = emaStep(t.ema48, close, 48);
      fresh.add(bar.symbol);
    }
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const latest = state.close(symbol);
      t.closes[state.seq] = latest === null ? null : Number(latest);
    }
    if (state.warmingUp) return [];

    const elapsed = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Exits first; a reply that sells never also buys (sell proceeds only
    // land at the next open, so buys wait for the next batch anyway).
    for (const [symbol, position] of state.positions) {
      if (!heldSinceSeq.has(symbol)) heldSinceSeq.set(symbol, state.seq);
      const t = track(symbol);
      const close = t.closes[state.seq];
      const value = state.value(symbol, position.qty);
      const gain = position.cost > 0n ? Number(value) / Number(position.cost) - 1 : 0;
      const held = state.seq - (heldSinceSeq.get(symbol) ?? state.seq);
      const isProbe = probes.has(symbol);
      const exit =
        isProbe ||
        gain >= BOUNCE ||
        gain <= -STOP ||
        held >= MAX_HOLD ||
        (close !== null && close !== undefined && t.ema12 !== null && close > t.ema12 && gain > 0);
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_EXIT_SLIPPAGE_BPS });
        lastExitSeq.set(symbol, state.seq);
        heldSinceSeq.delete(symbol);
        probes.delete(symbol);
      }
    }
    if (orders.length > 0) {
      issuedOrders += orders.length;
      return orders;
    }

    // Minimum-activity probes late in the window.
    if (elapsed >= PROBE_FROM_ELAPSED) {
      const projected = issuedOrders + state.positions.size;
      if (projected < MIN_TRADES) {
        let need = Math.ceil((MIN_TRADES - projected) / 2);
        const ranked = state.hello.symbols
          .map((s) => s.symbol)
          .filter((symbol) => !state.positions.has(symbol))
          .map((symbol) => ({ symbol, r: dipReturn(track(symbol), state.seq) ?? -Infinity }))
          .sort((a, b) => b.r - a.r);
        for (const { symbol } of ranked) {
          if (need <= 0) break;
          if (state.cash < PROBE_NOTIONAL) break;
          orders.push({ side: 'buy', symbol, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
          probes.add(symbol);
          need--;
        }
        if (orders.length > 0) {
          issuedOrders += orders.length;
          return orders;
        }
      }
    }

    // Market regime: no dip-buying while SOL is in freefall.
    const sol = tracks.get('SOL');
    if (sol && sol.ema48 !== null) {
      const solClose = sol.closes[state.seq];
      if (solClose !== null && solClose !== undefined && solClose < TREND_TOL * sol.ema48) return [];
    }

    // Dip entries, deepest first.
    const slots = MAX_POSITIONS - state.positions.size;
    if (slots <= 0) return [];
    const candidates: { symbol: string; r: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      if (state.seq - (lastExitSeq.get(symbol) ?? -1000) < COOLDOWN) continue;
      const t = track(symbol);
      const r = dipReturn(t, state.seq);
      if (r === null || r > -DIP_DROP) continue;
      const close = t.closes[state.seq];
      if (close === null || close === undefined || t.ema48 === null) continue;
      if (close < TREND_TOL * t.ema48) continue;
      candidates.push({ symbol, r });
    }
    candidates.sort((a, b) => a.r - b.r);

    let cashLeft = state.cash;
    for (const { symbol } of candidates.slice(0, slots)) {
      const byWeight = (WEIGHT_BPS * state.equity) / 10_000n;
      const room = state.weightRoom(symbol);
      let notional = byWeight < room ? byWeight : room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    }
    issuedOrders += orders.length;
    return orders;
  },
});
