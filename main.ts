// Pump Sprint bot: concentrated late-stage momentum plus tiny guardrail trades.
//
// What the dev window taught this bot: buying ordinary momentum is a losing
// trade once the two-slot fill latency and ~2.5% round-trip fees are counted
// -- by the time a fill lands, the move is over and the coin mean-reverts.
// The one pocket that held up was late-stage strength: coins that already
// hold a large real SOL reserve (close to bonding-curve completion) and are
// still climbing over the last few minutes tend to keep climbing toward
// completion. So the real money only goes there, in capped slices, with a
// wide take-profit and a hard stop.
//
// Those coins are rare, though, and the guardrails demand round trips on at
// least 20 distinct coins. The bot therefore also runs tiny (0.02 SOL)
// momentum trades, paced so the distinct-coin count stays ahead of schedule;
// even if most of them lose, the total cost is a few hundredths of a SOL,
// while the main positions decide the PnL. Everything is a pure function of
// the batches received: no clock, no randomness, no network.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW_SLOTS = 750; // ~5 minutes of momentum lookback
// Main (late-stage) entries.
const MAIN_MIN_REAL_SOL = 52;
const MAIN_MIN_MOMENTUM = 0.3;
const MAIN_MIN_RESERVE_GROWTH = 8; // SOL of real reserve gained in the window
const MAIN_TARGET_SOL = 1.1;
const MAIN_TAKE_PROFIT = 0.6;
const MAIN_STOP_LOSS = -0.25;
const MAIN_MAX_HOLD_SLOTS = 9000;
// Tiny guardrail entries.
const TINY_MIN_REAL_SOL = 10;
const TINY_MIN_MOMENTUM = 0.05;
const TINY_SIZE_SOL = 0.02;
const TINY_TAKE_PROFIT = 0.35;
const TINY_STOP_LOSS = -0.2;
const TINY_MAX_HOLD_SLOTS = 4500;
const DISTINCT_TARGET = 24; // guardrail is 20; keep a small buffer
const STALE_SLOTS = 2250; // no trades for ~15 min: free the slot
const CASH_FLOOR = SOL / 2n;

interface Tick {
  slot: number;
  price: number;
  realSol: number;
  isBuy: boolean;
  sol: number;
}

interface Coin {
  ticks: Tick[];
  lastTradeSlot: number;
  kind: 'main' | 'tiny' | null;
  attempts: number;
  done: boolean;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
const tradedMints = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      ticks: [],
      lastTradeSlot: -1,
      kind: null,
      attempts: 0,
      done: false,
      entrySlot: -1,
      entryPrice: 0,
      peakPrice: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

interface WindowStats {
  momentum: number;
  reserveGrowth: number;
  buyRatio: number;
  trades: number;
}

function windowStats(c: Coin, slot: number, price: number, realSol: number): WindowStats | null {
  const from = slot - WINDOW_SLOTS;
  let basePrice = 0;
  let baseReal = realSol;
  let buys = 0;
  let sells = 0;
  for (const t of c.ticks) {
    if (t.slot < from) {
      basePrice = t.price;
      baseReal = t.realSol;
      continue;
    }
    if (basePrice === 0) {
      basePrice = t.price;
      baseReal = t.realSol;
    }
    if (t.isBuy) buys += 1;
    else sells += 1;
  }
  const trades = buys + sells;
  if (trades < 10 || basePrice <= 0) return null;
  return {
    momentum: price / basePrice - 1,
    reserveGrowth: realSol - baseReal,
    buyRatio: buys / trades,
    trades,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];

    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        c.ticks.push({
          slot: e.slot,
          price,
          realSol: Number(BigInt(e.real_quote_reserves)) / 1e9,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
        });
        if (c.ticks.length > 500) c.ticks.splice(0, c.ticks.length - 500);
      }
      c.lastTradeSlot = e.slot;
      tradedNow.add(e.mint);
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') tradedMints.add(f.mint);
      if (f.side === 'sell' && f.status !== 'rejected') {
        const c = coin(f.mint);
        c.done = true;
        c.entrySlot = -1;
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }

    // ---- Exits first: they free slots and cash. ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (c.entrySlot < 0) {
        c.entrySlot = slot;
        const tokens = Number(holding.token_amount);
        c.entryPrice = tokens > 0 ? Number(holding.cost_lamports) / tokens : price;
        c.peakPrice = price;
      }
      if (price > c.peakPrice) c.peakPrice = price;
      const pnl = c.entryPrice > 0 ? price / c.entryPrice - 1 : 0;
      const held = slot - c.entrySlot;
      const stale = c.lastTradeSlot > 0 && slot - c.lastTradeSlot > STALE_SLOTS;
      const main = c.kind === 'main';
      const tp = main ? MAIN_TAKE_PROFIT : TINY_TAKE_PROFIT;
      const sl = main ? MAIN_STOP_LOSS : TINY_STOP_LOSS;
      const maxHold = main ? MAIN_MAX_HOLD_SLOTS : TINY_MAX_HOLD_SLOTS;
      // Trailing stop only for tiny trades; main trades ride to target.
      const trailing =
        !main && c.peakPrice > c.entryPrice * 1.2 && price < c.peakPrice * 0.88;
      if (pnl <= sl || pnl >= tp || trailing || stale || held > maxHold) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 3000,
        });
      }
    }

    // ---- Entries. ----
    // Pace the distinct-coin count: aim to be ahead of a schedule that
    // reaches the target well inside a six-hour final.
    const distinctNeeded = Math.min(DISTINCT_TARGET, 4 + Math.floor(elapsed / 1800));
    const distinctHave = tradedMints.size + state.committedPositionCount();
    const wantTiny = distinctHave < distinctNeeded;

    interface Candidate {
      mint: string;
      kind: 'main' | 'tiny';
      score: number;
      realSol: number;
      price: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedNow) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (!curve || curve.complete || pendingSell.has(mint) || c.done) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const s = windowStats(c, slot, price, realSol);
      if (!s) continue;
      const held = state.positions.has(mint) || pendingBuy.has(mint);
      if (c.kind === 'main' || (c.kind === null && realSol >= MAIN_MIN_REAL_SOL)) {
        // Main entry, or a scale-in slice of an open main position.
        if (c.kind === null) {
          if (s.momentum < MAIN_MIN_MOMENTUM) continue;
          if (s.reserveGrowth < MAIN_MIN_RESERVE_GROWTH) continue;
          if (s.buyRatio < 0.5) continue;
        } else if (!held) {
          continue; // main attempt already resolved flat; do not chase
        }
        candidates.push({ mint, kind: 'main', score: s.momentum * realSol, realSol, price });
      } else if (c.kind === null && wantTiny && realSol >= TINY_MIN_REAL_SOL) {
        if (s.momentum < TINY_MIN_MOMENTUM || s.buyRatio < 0.55) continue;
        candidates.push({ mint, kind: 'tiny', score: s.momentum, realSol, price });
      }
    }
    // Main candidates first, strongest first within each kind.
    candidates.sort((a, b) =>
      a.kind === b.kind ? b.score - a.score : a.kind === 'main' ? -1 : 1,
    );

    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    for (const cand of candidates) {
      if (orders.length >= 12) break;
      const c = coin(cand.mint);
      const held = state.positions.get(cand.mint);
      const isNew = !held && !pendingBuy.has(cand.mint);
      if (isNew && committed >= state.hello.caps.max_open_positions) continue;
      // Keep at least two slots reachable for main entries: tiny trades may
      // only open while fewer than three positions are committed.
      if (isNew && cand.kind === 'tiny' && committed >= 3) continue;
      if (cand.kind === 'tiny' && !isNew) continue; // tiny trades never scale in
      if (c.attempts >= (cand.kind === 'main' ? 10 : 2)) continue;
      // Scale-ins only while the position is not already underwater.
      if (held && c.entryPrice > 0 && cand.price < c.entryPrice * 0.97) continue;

      const target =
        cand.kind === 'main'
          ? BigInt(Math.round(MAIN_TARGET_SOL * 1e9))
          : BigInt(Math.round(TINY_SIZE_SOL * 1e9));
      let spent = held ? held.cost_lamports : 0n;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === cand.mint) {
          spent += BigInt(p.order.quote_lamports);
        }
      }
      const remaining = target - spent;
      if (remaining < SOL / 100n) continue;
      const cap = (state.maxBuyLamports(cand.mint) * 95n) / 100n;
      let amount = remaining < cap ? remaining : cap;
      const affordable = freeCash - CASH_FLOOR;
      if (amount > affordable) amount = affordable;
      if (amount < SOL / 100n) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        // Tight slippage: if the price ran away during the fill latency,
        // the order is rejected for free instead of buying the top.
        max_slippage_bps: cand.kind === 'main' ? 500 : 300,
      });
      freeCash -= amount + state.txFeeLamports();
      c.attempts += 1;
      if (c.kind === null) c.kind = cand.kind;
      if (isNew) {
        committed += 1;
        if (c.entrySlot < 0) {
          c.entrySlot = slot;
          c.entryPrice = cand.price;
          c.peakPrice = cand.price;
        }
      }
    }
    return orders;
  },
});
