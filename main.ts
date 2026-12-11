// Pump Sprint bot: risk-managed momentum paper trading on pump.fun bonding curves.
//
// Idea, in one paragraph: most new coins die, but the ones that gather real SOL
// reserve while many distinct buyers keep pushing the price up tend to keep
// going for a while. So this bot only buys coins that already hold a meaningful
// real reserve, are rising over the last few minutes on broad buy pressure
// (not one wallet), and have not gone fully vertical in the last few seconds.
// It builds each position in capped slices, takes profit into strength with a
// trailing stop, cuts losers quickly, and leaves stale coins so the five
// position slots keep rotating. Everything is a pure function of the batches
// received: no clock, no randomness, no network.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Entry filters.
const MIN_REAL_SOL = 8; // real reserve a coin must hold before we touch it
const RELAXED_REAL_SOL = 3; // late-run relaxation so the 20-coin bar is met
const LAST_RESORT_REAL_SOL = 1.6;
const WINDOW_SLOTS = 750; // ~5 minutes of momentum lookback
const SPIKE_SLOTS = 75; // ~30 seconds: refuse to chase a vertical candle
const MIN_MOMENTUM = 0.08; // price must be up at least this over the window
const MAX_MOMENTUM = 2.5; // ...but not already up 250% in five minutes
const MAX_SPIKE = 0.65; // ...and not up 65% in the last ~30 seconds
const MIN_BUY_RATIO = 0.55; // share of recent trades that are buys
const MAX_SELL_VOL_RATIO = 0.7; // recent sell SOL vs buy SOL
const MIN_UNIQUE_BUYERS = 8;
const MAX_BUYER_SHARE = 0.45; // one wallet dominating buys = wash/dev risk
// Position sizing / exits.
const TARGET_SOL = 1.1; // most we build into one coin
const TARGET_RESERVE_SHARE = 0.045; // scaled down for thinner curves
const STOP_LOSS = -0.22;
const TAKE_PROFIT = 0.9;
const TRAIL_ARM = 0.35; // trailing stop arms once up this much
const TRAIL_GAP = 0.18; // sell if price falls this far below the peak
const TIME_STOP_SLOTS = 4500; // ~30 min: leave if it has not worked
const MAX_HOLD_SLOTS = 9000; // ~60 min hard cap
const STALE_SLOTS = 2250; // no trades for ~15 min: free the slot
const COOLDOWN_SLOTS = 3000; // before re-entering a coin we exited
const MAX_ENTRIES_PER_MINT = 2;
const CASH_FLOOR = SOL / 2n;

interface Tick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  ticks: Tick[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  // Open-position bookkeeping (reset when flat).
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  targetLamports: bigint;
  selling: boolean;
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
      entries: 0,
      cooldownUntil: -1,
      entrySlot: -1,
      entryPrice: 0,
      peakPrice: 0,
      targetLamports: 0n,
      selling: false,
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
  spike: number;
  buyRatio: number;
  sellVolRatio: number;
  uniqueBuyers: number;
  topBuyerShare: number;
  trades: number;
}

function windowStats(c: Coin, slot: number, price: number): WindowStats | null {
  const from = slot - WINDOW_SLOTS;
  let basePrice = 0;
  let spikeBase = 0;
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyerVol = new Map<string, number>();
  for (const t of c.ticks) {
    if (t.slot < from) {
      basePrice = t.price;
      continue;
    }
    if (basePrice === 0) basePrice = t.price;
    if (t.slot <= slot - SPIKE_SLOTS) spikeBase = t.price;
    if (t.isBuy) {
      buys += 1;
      buySol += t.sol;
      buyerVol.set(t.user, (buyerVol.get(t.user) ?? 0) + t.sol);
    } else {
      sells += 1;
      sellSol += t.sol;
    }
  }
  const trades = buys + sells;
  if (trades < 12 || basePrice <= 0 || buySol <= 0) return null;
  let top = 0;
  for (const v of buyerVol.values()) if (v > top) top = v;
  return {
    momentum: price / basePrice - 1,
    spike: spikeBase > 0 ? price / spikeBase - 1 : 0,
    buyRatio: buys / trades,
    sellVolRatio: sellSol / buySol,
    uniqueBuyers: buyerVol.size,
    topBuyerShare: top / buySol,
    trades,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];

    // Fold this batch's trades into per-coin history.
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        c.ticks.push({
          slot: e.slot,
          price,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
        });
        if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
      }
      c.lastTradeSlot = e.slot;
      tradedNow.add(e.mint);
    }
    // Fills: remember exits so cooldowns and re-entry caps apply.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') tradedMints.add(f.mint);
      if (f.side === 'sell' && f.status !== 'rejected') {
        const c = coin(f.mint);
        c.selling = false;
        c.entrySlot = -1;
        c.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }

    // ---- Exits first: they free slots and cash for new entries. ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (c.entrySlot < 0) {
        // Position appeared (first fill): anchor entry stats to cost basis.
        c.entrySlot = slot;
        const tokens = Number(holding.token_amount);
        c.entryPrice = tokens > 0 ? Number(holding.cost_lamports) / tokens : price;
        c.peakPrice = price;
      }
      if (price > c.peakPrice) c.peakPrice = price;
      const pnl = c.entryPrice > 0 ? price / c.entryPrice - 1 : 0;
      const held = slot - c.entrySlot;
      const stale = c.lastTradeSlot > 0 && slot - c.lastTradeSlot > STALE_SLOTS;
      const trailing =
        c.peakPrice > c.entryPrice * (1 + TRAIL_ARM) &&
        price < c.peakPrice * (1 - TRAIL_GAP);
      const stats = windowStats(c, slot, price);
      const momentumDead =
        held > WINDOW_SLOTS && pnl < 0 && stats !== null && stats.sellVolRatio > 1;
      if (
        pnl <= STOP_LOSS ||
        pnl >= TAKE_PROFIT ||
        trailing ||
        stale ||
        momentumDead ||
        held > MAX_HOLD_SLOTS ||
        (held > TIME_STOP_SLOTS && pnl < 0.1)
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 3000,
        });
        c.selling = true;
      }
    }

    // ---- Entries / scale-ins. ----
    // Relax the reserve bar late in the run if the distinct-coin count is
    // short of the guardrail; the final window length is not announced.
    let minReal = MIN_REAL_SOL;
    if (elapsed > 40000 && tradedMints.size < 20) minReal = LAST_RESORT_REAL_SOL;
    else if (elapsed > 20000 && tradedMints.size < 15) minReal = RELAXED_REAL_SOL;

    interface Candidate {
      mint: string;
      score: number;
      realSol: number;
      price: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedNow) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (!curve || curve.complete || pendingSell.has(mint) || c.selling) continue;
      if (slot < c.cooldownUntil || c.entries >= MAX_ENTRIES_PER_MINT) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const held = state.positions.has(mint);
      if (realSol < (held ? minReal / 2 : minReal)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const s = windowStats(c, slot, price);
      if (!s) continue;
      if (s.momentum < MIN_MOMENTUM || s.momentum > MAX_MOMENTUM) continue;
      if (s.spike > MAX_SPIKE) continue;
      if (s.buyRatio < MIN_BUY_RATIO || s.sellVolRatio > MAX_SELL_VOL_RATIO) continue;
      if (s.uniqueBuyers < MIN_UNIQUE_BUYERS || s.topBuyerShare > MAX_BUYER_SHARE) continue;
      // Score: momentum tempered by breadth and reserve depth, so a broad,
      // well-funded climb beats a thin vertical one.
      const score =
        Math.min(s.momentum, 1) * Math.min(s.uniqueBuyers, 30) * Math.log10(realSol + 1);
      candidates.push({ mint, score, realSol, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    for (const cand of candidates) {
      if (orders.length >= 12) break;
      const c = coin(cand.mint);
      const held = state.positions.get(cand.mint);
      const isNew = !held && !pendingBuy.has(cand.mint);
      if (isNew && committed >= state.hello.caps.max_open_positions) continue;
      // Scale-ins only while the position is not already underwater.
      if (held && c.entryPrice > 0 && cand.price < c.entryPrice * 0.97) continue;
      if (c.targetLamports === 0n || isNew) {
        const targetSol = Math.min(TARGET_SOL, Math.max(0.3, cand.realSol * TARGET_RESERVE_SHARE));
        c.targetLamports = BigInt(Math.round(targetSol * 1e9));
      }
      const spent = held ? held.cost_lamports : 0n;
      let pendingSpent = 0n;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === cand.mint) {
          pendingSpent += BigInt(p.order.quote_lamports);
        }
      }
      const remaining = c.targetLamports - spent - pendingSpent;
      if (remaining < SOL / 100n) continue; // below the 0.01 SOL round-trip bar
      const cap = (state.maxBuyLamports(cand.mint) * 95n) / 100n;
      let amount = remaining < cap ? remaining : cap;
      const affordable = freeCash - CASH_FLOOR;
      if (amount > affordable) amount = affordable;
      if (amount < SOL / 100n) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: 800,
      });
      freeCash -= amount + state.txFeeLamports();
      if (isNew) {
        committed += 1;
        c.entries += 1;
        c.entrySlot = slot;
        c.entryPrice = cand.price;
        c.peakPrice = cand.price;
      }
    }
    return orders;
  },
});
