// Pump.fun 6H Paper Sprint (Dec 17) — deterministic paper bot, no real funds.
// Idea: most new curves die quietly; the ones worth a paper ticket show many
// distinct buyers pushing real SOL in early, without one whale doing it all.
// We buy small, cap size by the curve's real reserve, take profit into
// strength, cut losers fast, and rotate so at least 20 coins get a round trip.

import { runBot } from "./vendor/makefun-bot.ts";
import type { OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000n;
const TICKET = 120_000_000n; // 0.12 SOL paper per idea
const MIN_TICKET = 30_000_000n; // well above the 0.01 SOL round-trip floor
const MAX_POSITIONS = 5;

interface Track {
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  firstSlot: number;
  lastSlot: number;
  firstPrice: number;
  peakPrice: number;
  trades: number;
  biggestBuy: bigint;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const traded = new Set<string>();
const cooling = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Learn from every trade in this batch before deciding anything.
    for (const ev of batch.events) {
      if (ev.event !== "TradeEvent") continue;
      const quote = BigInt(ev.quote_amount || ev.sol_amount || "0");
      const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      let t = tracks.get(ev.mint);
      if (!t) {
        t = {
          buyers: new Set(),
          buySol: 0n,
          sellSol: 0n,
          firstSlot: slot,
          lastSlot: slot,
          firstPrice: price,
          peakPrice: price,
          trades: 0,
          biggestBuy: 0n,
        };
        tracks.set(ev.mint, t);
      }
      t.lastSlot = slot;
      t.trades += 1;
      if (price > t.peakPrice) t.peakPrice = price;
      if (ev.is_buy) {
        t.buyers.add(ev.user);
        t.buySol += quote;
        if (quote > t.biggestBuy) t.biggestBuy = quote;
      } else {
        t.sellSol += quote;
      }
    }

    // Exits first: free the slots before looking for new ideas.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, entryPrice: price, peakPrice: price };
        held.set(mint, h);
      }
      if (price > h.peakPrice) h.peakPrice = price;
      const gain = h.entryPrice > 0 ? price / h.entryPrice - 1 : 0;
      const fromPeak = h.peakPrice > 0 ? price / h.peakPrice - 1 : 0;
      const age = slot - h.entrySlot;
      const takeProfit = gain >= 0.28;
      const trailing = gain >= 0.14 && fromPeak <= -0.1;
      const stopLoss = gain <= -0.16;
      const stale = age > 350 && gain < 0.04;
      const ancient = age > 1800;
      if (takeProfit || trailing || stopLoss || stale || ancient) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 3000,
        });
        held.delete(mint);
        cooling.set(mint, slot + 600);
      }
    }

    // Entries: rank fresh curves by breadth of buying, not raw hype.
    const openCount = state.positions.size + state.pending.size;
    let room = MAX_POSITIONS - openCount;
    if (room > 0 && orders.length < 10) {
      const candidates: Array<{ mint: string; score: number; size: bigint }> = [];
      for (const [mint, t] of tracks) {
        if (state.positions.has(mint)) continue;
        if ((cooling.get(mint) ?? 0) > slot) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const age = slot - t.firstSlot;
        if (age < 60 || age > 4500) continue;
        if (slot - t.lastSlot > 60) continue; // momentum must be alive now
        if (t.buyers.size < 40) continue;
        if (t.trades < 70) continue;
        const buy = Number(t.buySol) / Number(LAMPORTS);
        const sell = Number(t.sellSol) / Number(LAMPORTS);
        if (buy < 4) continue;
        if (sell > buy * 0.8) continue; // cumulative selling swamps buying
        const bigShare = t.buySol > 0n ? Number(t.biggestBuy) / Number(t.buySol) : 1;
        if (bigShare > 0.35) continue; // one whale is not breadth
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (t.firstPrice > 0 && price / t.firstPrice > 4) continue; // too late
        if (t.firstPrice > 0 && price / t.firstPrice < 1.25) continue; // no lift yet
        if (t.peakPrice > 0 && price / t.peakPrice < 0.85) continue; // rolling over
        const realReserve = curve.real_quote_reserves;
        let size = (realReserve * 85n) / 10000n; // 0.85% of real reserve, under the 1% cap
        if (size > TICKET) size = TICKET;
        if (size < MIN_TICKET) continue;
        if (size > state.cash / 4n) continue;
        const breadth = Math.min(t.buyers.size, 60);
        const flow = Math.max(-3, Math.min(6, buy - sell));
        const freshness = 1 - age / 3000;
        const score = breadth * 2 + flow * 6 + freshness * 10 - bigShare * 20;
        // Prefer coins we have not round-tripped yet until the 20-coin bar is met.
        const novelty = traded.has(mint) ? 0 : 25;
        candidates.push({ mint, score: score + novelty, size });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (room <= 0 || orders.length >= 12) break;
        orders.push({
          side: "buy",
          mint: c.mint,
          quote_lamports: c.size,
          max_slippage_bps: 2500,
        });
        traded.add(c.mint);
        const curve = state.curves.get(c.mint);
        if (curve) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          held.set(c.mint, { entrySlot: slot, entryPrice: p, peakPrice: p });
        }
        room -= 1;
      }
    }

    // Keep memory bounded on a long replay: forget dead, unheld curves.
    if (tracks.size > 4000) {
      for (const [mint, t] of tracks) {
        if (!state.positions.has(mint) && slot - t.lastSlot > 3000) tracks.delete(mint);
      }
    }
    return orders;
  },
});
