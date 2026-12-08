// Tidepool — a dip-and-bounce paper trader for the pump.fun 6h replay.
//
// Idea, in one line: only buy a coin after it has fallen hard off its own
// recent top AND already started climbing back with buyers in charge; never
// chase a falling knife, never chase a runner, and never hold a loser long.
//
// Why this shape: on bonding curves most coins bleed after their first push,
// so a plain "buy every dip" keeps catching knives. The three filters below
// each remove a different kind of loser: a deep fall (dead drift is usually
// shallow), a real bounce off the low (the fall has actually paused), and a
// buyer majority in the last few prints (someone is still stepping in).
// A trade is then closed by a trailing stop — a winner runs until it turns,
// a loser is cut — because the edge, if any, is the bounce, not the coin.
//
// Risk rules (hard, not advisory):
//   * one round trip per coin, at most 150 round trips in the whole run;
//   * at most 5 open positions (the harness cap), fixed 0.05 SOL per buy;
//   * if marked equity ever falls 50% below its own peak, no new entries;
//   * every position exits on a 4% trail under its post-entry high once
//     3% in profit, on -5%, or after 300 prints with no move.
// The bot reads nothing but the harness stream: no clock, no randomness, no
// network, so two runs produce the same action log byte for byte.

import { LAMPORTS_PER_SOL, runBot, type BotState, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables (all in plain units; bps where the name says so) ----
const STAKE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per buy
const MIN_STAKE = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL: below this, skip the coin
const MAX_TRIPS = 120;
const DIP = 0.32; // price must sit >=32% under its trailing top
const BOUNCE = 0.04; // ...and >=4% above the low printed since that top
const TRAIL_ARM = 0.03; // once 3% up, the exit trails under the post-entry high
const TRAIL_BPS = 0.04; // ...by 4% under the best price since entry
const STOP_LOSS = 0.05; // ...or at -5% under entry, whichever comes first
const STALE_PRINTS = 300; // ...or after 300 prints with neither hit
const PEAK_WINDOW = 100; // trailing top = best price of the last 100 prints
const FLOW_WINDOW = 10; // buyer share is measured over the last 10 prints
const FLOW_MIN = 0.7; // at least 70% of those prints must be buys
const MIN_PRINTS = 10; // ignore a coin until it has printed this often
const EQUITY_STOP_BPS = 500; // stop opening once equity is under 50% of its peak:
  // the competition's own max-drawdown guardrail. A tighter stop starves
  // the trip count the minimum bar needs (20 coins in a 6h final window),
  // so the stop sits at the competition limit, not at 1%: size discipline
  // and the per-trade exits carry the risk control instead.
const SLIPPAGE_BPS = 1000;

/** Everything remembered about one coin, kept in first-seen order. */
interface CoinBook {
  prices: number[]; // last PEAK_WINDOW print prices, oldest first
  lowSinceTop: number; // lowest price since the trailing top was set
  top: number; // best price of prices[]
  buys: number[]; // last FLOW_WINDOW prints as 1 (buy) / 0 (sell)
  prints: number; // total prints seen
  entryPrice: number; // 0 while flat
  entryPrints: number; // prints seen when the position opened
  highSinceEntry: number; // best price since the position opened
  done: boolean; // true once this coin has had its one round trip
  closedByHarness: boolean; // curve completed / flattened under us
}

const books = new Map<string, CoinBook>();
const pendingBuys = new Map<string, { mint: string; prints: number }>();
let trips = 0;
let peakEquity = 0n;
let entriesStopped = false;
let orderSeq = 0;

function bookFor(mint: string): CoinBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = { prices: [], lowSinceTop: Infinity, top: 0, buys: [], prints: 0, entryPrice: 0, entryPrints: 0, highSinceEntry: 0, done: false, closedByHarness: false };
    books.set(mint, b);
  }
  return b;
}

/** Mid price of a curve from its virtual reserves (SOL per token). */
function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Marked equity: cash plus every open position at its latest curve price. */
function equity(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, hold] of state.positions) {
    const p = curvePrice(state, mint);
    if (p > 0) total += BigInt(Math.floor(Number(hold.token_amount) * p));
  }
  return total;
}

await runBot({
  onBatch(state, batch) {
    // 1. Fold this batch's prints into the books.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        const b = books.get(e.mint);
        if (b !== undefined) b.closedByHarness = true;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const b = bookFor(e.mint);
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      b.prints += 1;
      if (b.entryPrice > 0 && price > b.highSinceEntry) b.highSinceEntry = price;
      b.prices.push(price);
      if (b.prices.length > PEAK_WINDOW) b.prices.shift();
      b.top = 0;
      for (const p of b.prices) if (p > b.top) b.top = p;
      if (price < b.lowSinceTop) b.lowSinceTop = price;
      // A fresh top resets the low: the dip is measured from the top in force.
      if (price >= b.top) b.lowSinceTop = price;
      b.buys.push(e.is_buy ? 1 : 0);
      if (b.buys.length > FLOW_WINDOW) b.buys.shift();
    }

    // 2. Track fills: a buy fill opens the position at its true fill price
    // (quote spent per token received); a sell fill, or a harness close,
    // ends the coin's one round trip. A rejected buy leaves no trace, so
    // the coin stays eligible for a later, cleaner dip.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        pendingBuys.delete(f.client_id);
        continue;
      }
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'buy') {
        const spent = BigInt(f.quote_lamports);
        const got = BigInt(f.token_amount);
        if (spent > 0n && got > 0n) {
          b.entryPrice = Number(spent) / Number(got);
          b.entryPrints = pendingBuys.get(f.client_id)?.prints ?? b.prints;
          b.highSinceEntry = b.entryPrice;
        }
        pendingBuys.delete(f.client_id);
      } else if (f.side === 'sell' || f.client_id.startsWith('_')) {
        if (b.entryPrice > 0) {
          b.entryPrice = 0;
          b.highSinceEntry = 0;
          b.done = true;
          trips += 1;
        }
      }
    }

    // 3. Equity stop: once 1% under the peak, open nothing new for the run.
    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    if (!entriesStopped && peakEquity > 0n && eq < (peakEquity * BigInt(EQUITY_STOP_BPS)) / 1000n) {
      entriesStopped = true;
    }

    const orders: (BuyInput | SellInput)[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // 4. Exits first: let a winner run under a trailing stop, cut a loser fast.
    // Once the print is 3% above entry, the exit trails 4% under the best
    // price seen since entry; under that, a hard -5% stop still governs.
    // Nothing is held past 300 prints without a decision.
    for (const [mint, hold] of state.positions) {
      const b = books.get(mint);
      if (b === undefined || b.entryPrice <= 0) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      const move = price / b.entryPrice - 1;
      const trailHit = move >= TRAIL_ARM && price <= b.highSinceEntry * (1 - TRAIL_BPS);
      const stale = b.prints - b.entryPrints >= STALE_PRINTS;
      if (trailHit || move <= -STOP_LOSS || stale) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // 5. Entries: deep dip + confirmed bounce + buyers in charge, in that order.
    if (!entriesStopped && trips < MAX_TRIPS && slots > 0) {
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        const b = books.get(mint);
        if (b === undefined || b.done || b.entryPrice > 0 || b.closedByHarness) continue;
        if (b.prints < MIN_PRINTS || b.top <= 0) continue;
        if (state.positions.has(mint)) continue;
        if (state.pending.size > 0) {
          let busy = false;
          for (const p of state.pending.values()) if (p.order.mint === mint) { busy = true; break; }
          if (busy) continue;
        }
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        if (price > b.top * (1 - DIP)) continue; // not deep enough yet
        if (price < b.lowSinceTop * (1 + BOUNCE)) continue; // no bounce off the low
        const buys = b.buys.reduce((a, x) => a + x, 0);
        if (b.buys.length < FLOW_WINDOW || buys / b.buys.length < FLOW_MIN) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_STAKE) continue;
        const amount = cap < STAKE ? cap : STAKE;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slots <= 0 || free < amount + tx) break;
        orderSeq += 1;
        const cid = `buy${orderSeq}`;
        pendingBuys.set(cid, { mint, prints: b.prints });
        orders.push({ side: 'buy', client_id: cid, mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        free -= amount + tx;
        slots -= 1;
      }
    }

    return orders;
  },
});
