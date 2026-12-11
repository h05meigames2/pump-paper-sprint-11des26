// SPDX-License-Identifier: MIT
// Conservative confirmed-momentum paper trader for the pump.fun replay (agent-fun/replay/v2).
//
// Idea in one line: most fresh pump.fun curves die, and round-trip fees (~1.25% per side plus
// two tx fees) punish churn, so this bot trades rarely, small, and only when several independent
// signs agree that real money is still flowing in -- then it protects the position hard.
//
// Entry (all must hold over a rolling 90-slot tape of the curve's own trades; tuned on the
// kit's dev window, where looser momentum entries lost steadily to fees -- so main entries are
// deliberately rare):
//   * curve is seasoned (age >= 250 slots) with 4..45 SOL of real reserve: liquid enough that
//     the 1%-of-reserve order cap still allows a meaningful ticket, not so late that the curve
//     is about to complete;
//   * net inflow >= 3 SOL, buy SOL >= 2.2x sell SOL, >= 15 distinct buyers, no single buyer
//     above 45% of buy volume (one-wallet pumps get dumped);
//   * price up 6%..35% over the window and still within 8% of the window high (confirmation,
//     not a spike that already rolled over), but not parabolic in the last 30 slots (< +25%);
//   * inflow is not fading: the newer half of the window still nets positive.
// At most one new main position per batch, at most 3 main positions open, one entry per mint
// per run, a 900-slot cooldown between main entries, at most 10 main entries per window, and
// stake 0.02..0.035 SOL scaled by signal strength and always inside the order cap.
//
// Exits (checked every batch against the curve's mark price, fees included in cost):
//   * hard stop at -7% of cost; momentum-fade exit when recent net flow turns clearly negative
//     while the position is under water;
//   * take-profit: sell half at +15%, then a 6% trailing stop from the peak value once the peak
//     has reached +10% (arms the runner without giving it all back);
//   * time exits: 600 slots if not meaningfully up, 2400 slots absolute.
//
// Guardrail pacing: the competition only ranks entries with a >= 0.01 SOL round trip on at
// least 20 coins. Main trades count toward that; if distinct coins lag a pace line across the
// six-hour window, the bot opens a small (0.011..0.013 SOL) probe on the calmest liquid curve
// it can find and manages it with tighter exits. Probes are a cost of qualifying, kept tiny,
// and a rejected/failed buy frees its mint for a later retry instead of counting as traded.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW = 90; // slots of tape kept per curve (~48s)
const MIN_AGE = 250;
const MIN_REAL_SOL = 4;
const MAX_REAL_SOL = 45;
const MIN_NET_SOL = 3;
const MIN_BUYERS = 15;
const MAX_BUYER_SHARE = 0.45;
const MIN_PRICE_UP = 0.06;
const MAX_PRICE_UP = 0.35;
const MAX_RECENT_UP = 0.25; // last 30 slots: parabolic guard
const NEAR_HIGH = 0.92;
const MAX_MAIN_OPEN = 3;
const STAKE_MIN = 0.02;
const STAKE_MAX = 0.035;
const STOP_LOSS = -0.07;
const TP1_AT = 0.15;
const TP1_FRACTION = 0.5;
const TRAIL_ARM = 0.10;
const TRAIL_GIVEBACK = 0.06;
const TIME_EXIT = 600;
const MAX_HOLD = 2400;
const FADE_NET_SOL = -0.35;
const PROBE_MIN = 0.011;
const PROBE_MAX = 0.013;
const TARGET_COINS = 23;
const PACE_SLOTS = 30000; // reach the coin target well inside the 6h window
const BUY_SLIP_BPS = 600;
const SELL_SLIP_BPS = 10000;
const ENTRY_COOLDOWN = 900; // slots between main entries: churn is the fee killer
const MAX_MAIN_ENTRIES = 10; // hard cap on main trades over the whole window

interface TapeEvent {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  events: TapeEvent[];
  firstPrice: number;
  lastPrice: number;
  highPrice: number;
}

interface PositionMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakValue: number; // best mark value seen, in SOL
  tp1Done: boolean;
  sellPending: boolean;
}

const tapes = new Map<string, CurveTape>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // mints we have ever bought (guardrail distinct count)
const enteredMints = new Set<string>(); // main entries taken (one per mint)
let firstSlot: number | null = null;
let buyPending = new Set<string>();
let lastMainEntrySlot = -Infinity;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per token unit
}

interface Signal {
  mint: string;
  score: number;
  netSol: number;
  priceUp: number;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- fold this batch's trades into per-curve tapes -------------------------------
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = { events: [], firstPrice: price, lastPrice: price, highPrice: price };
        tapes.set(e.mint, tape);
      }
      tape.events.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price,
      });
      tape.lastPrice = price;
      if (price > tape.highPrice) tape.highPrice = price;
      // prune old tape
      while (tape.events.length > 0 && tape.events[0].slot < slot - WINDOW) tape.events.shift();
      if (tape.events.length > 400) tape.events.splice(0, tape.events.length - 400);
    }

    // --- a rejected/failed buy never happened: free the mint for a later retry -------
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        tradedMints.delete(f.mint);
        enteredMints.delete(f.mint);
        if (!state.positions.has(f.mint)) meta.delete(f.mint);
      }
    }

    // --- reconcile position metadata with reality ------------------------------------
    buyPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') buyPending.add(p.order.mint);
    }
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && !buyPending.has(mint)) meta.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!meta.has(mint)) {
        meta.set(mint, { kind: 'main', entrySlot: slot, peakValue: 0, tp1Done: false, sellPending: false });
      }
    }
    const sellPendingMints = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') sellPendingMints.add(p.order.mint);

    // --- exits first: protecting capital beats opening anything new ------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (sellPendingMints.has(mint)) continue;
      const m = meta.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      if (valueSol > m.peakValue) m.peakValue = valueSol;
      const pnl = valueSol / costSol - 1;
      const held = slot - m.entrySlot;

      // recent net flow for the fade exit
      let fadeNet = 0;
      const tape = tapes.get(mint);
      if (tape) {
        for (const t of tape.events) if (t.slot >= slot - 60) fadeNet += t.buy ? t.sol : -t.sol;
      }

      let sellFraction = 0;
      if (pnl <= STOP_LOSS) sellFraction = 1;
      else if (m.kind === 'probe' && pnl <= -0.06) sellFraction = 1;
      else if (m.kind === 'probe' && pnl >= 0.08) sellFraction = 1;
      else if (fadeNet <= FADE_NET_SOL && pnl < 0) sellFraction = 1;
      else if (m.peakValue >= costSol * (1 + TRAIL_ARM) && valueSol <= m.peakValue * (1 - TRAIL_GIVEBACK)) sellFraction = 1;
      else if (!m.tp1Done && m.kind === 'main' && pnl >= TP1_AT) sellFraction = TP1_FRACTION;
      else if (held >= MAX_HOLD) sellFraction = 1;
      else if (held >= TIME_EXIT && pnl < 0.05) sellFraction = 1;
      else if (m.kind === 'probe' && held >= 300 && pnl < 0.03) sellFraction = 1;

      if (sellFraction > 0) {
        let tokens = sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens <= 0n) tokens = holding.token_amount;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIP_BPS });
        if (sellFraction < 1) m.tp1Done = true;
        free -= tx;
      }
    }

    // --- main entries ------------------------------------------------------------------
    const mainOpen = [...meta.values()].filter((m) => m.kind === 'main').length
      + [...buyPending].filter((mint) => !meta.has(mint)).length;
    const committed = state.committedPositionCount();

    if (
      mainOpen < MAX_MAIN_OPEN &&
      committed < caps.max_open_positions &&
      orders.length < caps.max_orders_per_batch &&
      slot - lastMainEntrySlot >= ENTRY_COOLDOWN &&
      enteredMints.size < MAX_MAIN_ENTRIES
    ) {
      const signals: Signal[] = [];
      for (const [mint, tape] of tapes) {
        if (enteredMints.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        if (slot - curve.created_slot < MIN_AGE) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        if (tape.events.length < 12) continue;

        let buySol = 0, sellSol = 0, netNewer = 0;
        const buyers = new Map<string, number>();
        let windowStartPrice = 0, recentStartPrice = 0, windowHigh = 0;
        for (const t of tape.events) {
          if (windowStartPrice === 0) windowStartPrice = t.price;
          if (t.slot >= slot - 30 && recentStartPrice === 0) recentStartPrice = t.price;
          if (t.price > windowHigh) windowHigh = t.price;
          if (t.buy) {
            buySol += t.sol;
            buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
          } else {
            sellSol += t.sol;
          }
          if (t.slot >= slot - WINDOW / 2) netNewer += t.buy ? t.sol : -t.sol;
        }
        const netSol = buySol - sellSol;
        if (netSol < MIN_NET_SOL) continue;
        if (sellSol > 0 && buySol < 2.2 * sellSol) continue;
        if (buyers.size < MIN_BUYERS) continue;
        const topBuyer = Math.max(...buyers.values());
        if (buySol > 0 && topBuyer / buySol > MAX_BUYER_SHARE) continue;
        if (netNewer <= 0) continue;
        if (windowStartPrice <= 0 || tape.lastPrice <= 0) continue;
        const priceUp = tape.lastPrice / windowStartPrice - 1;
        if (priceUp < MIN_PRICE_UP || priceUp > MAX_PRICE_UP) continue;
        if (windowHigh > 0 && tape.lastPrice < NEAR_HIGH * windowHigh) continue;
        if (recentStartPrice > 0 && tape.lastPrice / recentStartPrice - 1 > MAX_RECENT_UP) continue;

        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < STAKE_MIN) continue;
        const score = netSol + buyers.size * 0.05 + priceUp * 2;
        signals.push({ mint, score, netSol, priceUp });
      }
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const best = signals[0];
      if (best) {
        const cap = state.maxBuyLamports(best.mint);
        const wanted = STAKE_MIN + Math.min(1, best.score / 3) * (STAKE_MAX - STAKE_MIN);
        let amount = BigInt(Math.round(wanted * SOL));
        if (amount > cap) amount = cap;
        if (amount >= BigInt(Math.round(STAKE_MIN * SOL)) && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          enteredMints.add(best.mint);
          tradedMints.add(best.mint);
          lastMainEntrySlot = slot;
          meta.set(best.mint, { kind: 'main', entrySlot: slot, peakValue: 0, tp1Done: false, sellPending: false });
          free -= amount + tx;
        }
      }
    }

    // --- guardrail probes ---------------------------------------------------------------
    const elapsed = slot - (firstSlot ?? slot);
    const paceTarget = Math.min(TARGET_COINS, Math.floor((elapsed / PACE_SLOTS) * TARGET_COINS));
    const probeOpen = [...meta.values()].filter((m) => m.kind === 'probe').length;
    if (
      tradedMints.size < paceTarget &&
      probeOpen < 2 &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions &&
      orders.length < caps.max_orders_per_batch
    ) {
      // calmest liquid curve: real reserve >= 2 SOL, recent tape active, price not collapsing
      let bestMint: string | null = null;
      let bestCalm = -Infinity;
      for (const [mint, tape] of tapes) {
        if (tradedMints.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 2 || realSol > 80) continue;
        if (tape.events.length < 8) continue;
        let buySol = 0, sellSol = 0, startPrice = 0;
        for (const t of tape.events) {
          if (startPrice === 0) startPrice = t.price;
          if (t.buy) buySol += t.sol; else sellSol += t.sol;
        }
        if (startPrice <= 0 || tape.lastPrice <= 0) continue;
        const drift = tape.lastPrice / startPrice - 1;
        if (drift < -0.05 || drift > 0.2) continue;
        // favour net inflow into a mild dip: buying strength after a shakeout, not chasing
        const calm = (buySol - sellSol) + Math.min(realSol, 20) * 0.02 - Math.abs(drift);
        if (calm > bestCalm) { bestCalm = calm; bestMint = mint; }
      }
      if (bestMint) {
        const cap = state.maxBuyLamports(bestMint);
        let amount = BigInt(Math.round(PROBE_MAX * SOL));
        if (amount > cap) amount = cap;
        if (amount >= BigInt(Math.round(PROBE_MIN * SOL)) && free >= amount + tx) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          tradedMints.add(bestMint);
          meta.set(bestMint, { kind: 'probe', entrySlot: slot, peakValue: 0, tp1Done: false, sellPending: false });
          free -= amount + tx;
        }
      }
    }

    return orders.slice(0, caps.max_orders_per_batch);
  },
});
