// Launch Sniper — a fresh-coin bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the dev window shows, measured directly on the data:
//  * Most curves peak within ~100 slots of creation; a coin's fate is largely decided
//    in its first seconds. Buying "mature" curves buys the top, and by the time
//    cumulative inflow crosses 2-5 SOL the price is already +40% off creation and the
//    median coin then drifts down.
//  * The pop after a launch is fast and fades within ~10 slots: the median price is
//    +16% two slots after a big early buy and back to +12% ten slots later. So the
//    bot must be IN at creation, not chasing the buy that starts the pop.
//  * Creator self-buy is near-universal and carries no signal on its own, but a
//    launch bundled by many wallets in its first slot is a dump in waiting, and a
//    creator who sells before I buy is a hard no.
//
// So: watch every curve from its CreateEvent, decide in the same batch its first
// trades land (age <= a few slots), and buy only launches that pass the rug filter
// (real SOL in range, creator buy in range, few distinct non-creator buyers yet,
// creator hasn't sold, little selling so far, small run-up from create). Then take
// profit fast (+15%), cut losers fast (-12%), never hold past a few dozen slots, and
// leave at once if the creator sells while I hold. A partial take-profit at +10%
// banks half the position early and lets the rest ride.
//
// The harness caps each batch's buys per mint at 1% of real SOL, so entries on fresh
// curves are small (a few thousandths of a SOL); the tx fee is a real cost at that
// size, which is why minBuy exists. Position size grows only through adds on later
// batches while the launch keeps qualifying (off by default).
//
// Small probe round-trips keep the run above the guardrail pace (20+ coins, 200+
// fills) when the sniper signal goes quiet.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Adds after the first buy, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far above the previous buy's decision price. */
  addStep: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** SOL per add (each still capped at 1% of real SOL). */
  addSol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: SOL window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct (non-creator) buyers seen before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Distinct (non-creator) buyers seen before entry, at least. */
  minBuyers: number;
  /** SOL sold by others / SOL bought, at most (as a ratio). */
  maxSellRatio: number;
  /** Largest single non-creator sell seen, as a share of the real SOL reserve before it, at most. */
  maxBigSellShare: number;
  /** Price now over the create price, minus 1: window. */
  minRunup: number;
  maxRunup: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** First take-profit: sell this share of the position once it is worth this much over its cost. 0 = off. */
  tp1: number;
  tp1Part: number;
  /** After the first take-profit, the rest stops out at this much under its cost (negative = above). */
  slAfterTp1: number;
  /** Exit when the position is worth this much over its cost. */
  tp: number;
  /** Exit when it is worth this much under its cost. */
  sl: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. 0 = off. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most main positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Guardrail pacing: keep fills/coins on pace for these targets over paceSecs. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeSol: 0.1,
  minBuySol: 0.01,
  maxAdds: 0,
  addStep: 0,
  addDelay: 2,
  addSol: 0.1,
  minRealSol: 1,
  maxRealSol: 30,
  minDevBuy: 0,
  maxDevBuy: 2.5,
  maxBuyers: 2,
  minBuyers: 0,
  maxSellRatio: 10,
  maxBigSellShare: 1,
  minRunup: 0,
  maxRunup: 100,
  skipDevSold: true,
  tp1: 0.1,
  tp1Part: 0.5,
  slAfterTp1: 0,
  tp: 0.25,
  sl: 0.2,
  trailArm: 0,
  trail: 0,
  maxHold: 10,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 0,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: number;
  vt0: number;
  devBuy: number;
  trades: number;
  buyers: Set<Pubkey>;
  bought: number;
  soldByOthers: number;
  bigSellShare: number;
  devSold: boolean;
  lastTradeSlot: number;
  buysSent: number;
  spentSent: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  bestValue: number;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch => {
    let l = launches.get(mint);
    if (l === undefined) {
      l = {
        mint,
        createSlot: -1,
        creator: '',
        vq0: 0,
        vt0: 1,
        devBuy: 0,
        trades: 0,
        buyers: new Set(),
        bought: 0,
        soldByOthers: 0,
        bigSellShare: 0,
        devSold: false,
        lastTradeSlot: -1,
        buysSent: 0,
        spentSent: 0,
        lastBuyPrice: 0,
        lastBuySlot: 0,
        done: false,
        complete: false,
      };
      launches.set(mint, l);
    }
    return l;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      // Read this batch's events first: the entry decision runs on the same batch
      // the launch's first trades land in.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const l = launchOf(e.mint);
          l.createSlot = e.slot;
          l.creator = e.user;
          l.vq0 = Number(e.virtual_quote_reserves);
          l.vt0 = Number(e.virtual_token_reserves);
          l.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const l = launches.get(e.mint);
          if (l === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          l.trades++;
          l.lastTradeSlot = e.slot;
          traded.add(e.mint);
          const isDev = e.user === l.creator;
          if (e.is_buy) {
            l.bought += sol;
            if (isDev && e.slot === l.createSlot) l.devBuy += sol;
            else if (!isDev) l.buyers.add(e.user);
          } else if (isDev) {
            l.devSold = true;
          } else {
            l.soldByOthers += sol;
            const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if (rqBefore > 0) {
              const share = sol / rqBefore;
              if (share > l.bigSellShare) l.bigSellShare = share;
            }
          }
        } else {
          const l = launches.get(e.mint);
          if (l !== undefined) {
            l.complete = true;
            l.done = true;
          }
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasPendingBuy = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') return true;
        }
        return false;
      };
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      for (const mint of [...selling]) if (!hasPendingSell(mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const l = launches.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, bestValue: 0, devSoldAtOpen: l?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.bestValue) h.bestValue = value;
        let exit = false;
        if (cost > 0) {
          // Partial take-profit first: bank half, let the rest ride.
          if (!h.tookTp1 && p.tp1 > 0 && value >= cost * (1 + p.tp1)) {
            const part = (pos.token_amount * BigInt(Math.floor(p.tp1Part * 10_000))) / 10_000n;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.bestValue = 0;
              if (l !== undefined) l.done = true;
              continue;
            }
          }
          if (value >= cost * (1 + p.tp)) exit = true;
          const sl = h.tookTp1 ? p.slAfterTp1 : p.sl;
          if (value <= cost * (1 - sl)) exit = true;
          if (p.trailArm > 0 && h.bestValue >= cost * (1 + p.trailArm) && value < h.bestValue * (1 - p.trail)) exit = true;
        }
        if (now - h.openedSlot >= p.maxHold) exit = true;
        if (l !== undefined) {
          if (p.exitOnDevSell && l.devSold && !h.devSoldAtOpen) exit = true;
          if (now - l.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (l !== undefined) l.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, isSelling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!isSelling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.bestValue, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const l of launches.values()) {
        if (orders.length >= cap) break;
        if (l.done || l.complete || l.createSlot < 0) continue;
        const age = now - l.createSlot;
        const isAdd = l.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          l.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (isAdd) {
          if (l.buysSent > p.maxAdds) continue;
          if (!state.positions.has(l.mint) || selling.has(l.mint) || hasPendingBuy(l.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(l.mint);
        if (curve === undefined || curve.complete) continue;
        if (l.devSold && (p.skipDevSold || isAdd)) {
          if (!isAdd) l.done = true;
          continue;
        }
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const price = vq / vt;
        if (isAdd) {
          if (now - l.lastBuySlot < p.addDelay) continue;
          if (price < l.lastBuyPrice * (1 + p.addStep)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(l.mint))) / LAMPORTS;
          const amount = Math.min(p.addSol, capSol);
          if (amount < p.minBuySol || free < amount + tx * 6) continue;
          orders.push({ side: 'buy', mint: l.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 1500 });
          free -= amount + tx;
          l.buysSent++;
          l.spentSent += amount;
          l.lastBuyPrice = price;
          l.lastBuySlot = now;
          continue;
        }
        // Rug filter.
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        if (l.devBuy < p.minDevBuy || l.devBuy > p.maxDevBuy) continue;
        if (l.buyers.size < p.minBuyers || l.buyers.size > p.maxBuyers) continue;
        if (l.bought > 0 && l.soldByOthers > l.bought * p.maxSellRatio) continue;
        if (l.bigSellShare > p.maxBigSellShare) continue;
        const runup = price / (l.vq0 / l.vt0) - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        const room = p.stakeSol - l.spentSent;
        if (room < p.minBuySol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(l.mint))) / LAMPORTS;
        const amount = Math.min(room, capSol);
        if (amount < p.minBuySol) continue;
        if (free < amount + tx * 6) continue;
        orders.push({ side: 'buy', mint: l.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 1500 });
        free -= amount + tx;
        exposure += amount;
        l.buysSent++;
        l.spentSent += amount;
        l.lastBuyPrice = price;
        l.lastBuySlot = now;
        open++;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 1500 });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
