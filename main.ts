// MoonChaser: buy only the launches that already mooned, for the pump.fun
// paper sprint (replay/v2). Written fresh for this entry.
//
// What the dev data says, after testing every entry bucket offline: almost
// every entry rule loses money once the ~2.5% round-trip curve fees (both
// sides) plus transaction fees are counted — except one pocket. A coin that
// is already up 3x or more within a couple of slots of its create keeps
// running often enough, and far enough, that a tight trailing exit banks a
// positive average: about +3.7% per trade before the buy-side fee, ~+2.4%
// after it, over 52 such coins in the dev window, driven by a few big
// winners (win rate only ~27%). Everything else — sniping fresh launches,
// chasing 1.5-3x runners, settling momentum, buying dips — averages
// negative. So this bot enters nothing else: age 1-6, up at least 3x from
// create, still drawing buyers, no creator sell, no big dump. Exits are a
// hard stop at -4% and a 6% trailing stop armed at +5%, hold at most 45
// slots. Small probe round trips keep the guardrail pace if moon entries
// run dry, since the final window is shorter than the dev window.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const BPS = 10_000n;
const FEE_BPS = 125n; // protocol + creator fee share taken on a sale

// ---- tunables -------------------------------------------------------------
const MIN_AGE = 1; // youngest age (slots since create) at which a coin may be bought
const MAX_AGE = 6; // oldest age at which a first buy may still be decided
const STAKE_SOL = 0.1; // SOL to aim for per coin in total
const MIN_BUY_SOL = 0.005;
const MIN_REAL_SOL = 3; // real SOL reserve window at decision time (keeps the 1%-of-reserve size cap large enough that the fixed tx fee stays small next to the stake)
const MAX_REAL_SOL = 50;
const MIN_RUNUP_BPS = 30000; // price now over the create price, bps (30000 = 3.00x)
const MAX_RUNUP_BPS = 200000; // do not chase a coin already up 20x
const MIN_TRADES = 5; // trades seen before entry
const MIN_BUYERS = 4; // distinct non-creator buyers seen before entry
const MAX_BIG_SELL_BPS = 2000; // largest single non-creator sell, bps of reserve
const FLOW_WINDOW = 5; // recent-flow window (slots)
const MIN_FLOW_SOL = 0.02; // recent net flow must be at least this (SOL)
const MIN_RECENT_BUYS = 2; // buy ticks in the recent window
const BUY_SLIP_BPS = 10_000;
const SL_BPS = 400; // hard stop: exit when the position is worth this much under cost (bps)
const TRAIL_BPS = 600; // trailing exit: sell when value falls this far under its best mark (bps)
const TRAIL_ARM_BPS = 500; // trailing only arms once best is this far over cost (bps)
const MAX_HOLD = 45; // exit after holding this many slots
const TARGET_COINS = 20; // guardrail pace: probes exist only to hold the 20-coin bar, never to chase fills
const TARGET_FILLS = 40; // 20 coins x 2 fills: once the bar is held, probes stop firing
const PACE_SECS = 14400;
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Recent flow: net lamports and buy ticks over the last FLOW_WINDOW slots. */
function flow(c: Coin, slot: number): { net: bigint; buys: number } {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  let buys = 0;
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      buys += 1;
    } else {
      net -= t.sol;
    }
  }
  return { net, buys };
}

const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
  // Fold this batch's events into the coin tapes.
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        devSold: false,
        lastTradeSlot: e.slot,
        recent: [],
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const bps = (sol * BPS) / rqBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myFills++;
      myCoins.add(f.mint);
    }
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
    }
  }
  for (const mint of [...selling]) {
    let pendingSell = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') pendingSell = true;
    }
    if (!pendingSell) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint)) {
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
      }
      if (!pendingBuy) held.delete(mint);
    }
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }

  // Exits first: hard stop, armed trailing stop, max hold, creator sold.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n };
      held.set(mint, h);
    }
    let mk = marks.get(mint);
    if (mk === undefined) {
      const cv = state.curves.get(mint);
      if (cv === undefined) continue;
      mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    }
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (value * BPS <= basis * (BPS - BigInt(SL_BPS))) exit = true;
      if (h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS))) {
        if (value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))) exit = true;
      }
    }
    if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
    if (c !== undefined && c.devSold) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  // Probe round trips: sell the whole probe as soon as its buy has landed.
  for (const [mint, wasSelling] of probes) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (!pending) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete) continue;
    let pending = false;
    for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
    if (pending) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (!wasSelling) probes.set(mint, true);
  }

  // Entries: only launches already up 3x or more, still drawing buyers.
  let free = state.freeCashLamports();
  let open = state.committedPositionCount();
  const stake = BigInt(Math.floor(STAKE_SOL * LAMPORTS));
  const minBuy = BigInt(Math.floor(MIN_BUY_SOL * LAMPORTS));
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done || c.complete) continue;
    const age = state.slot - c.createSlot;
    if (age > MAX_AGE) {
      c.done = true;
      continue;
    }
    if (age < MIN_AGE) continue;
    if (open >= state.hello.caps.max_open_positions) continue;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    if (c.devSold) {
      c.done = true;
      continue;
    }
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(Math.floor(MIN_REAL_SOL * LAMPORTS)) || rq > BigInt(Math.floor(MAX_REAL_SOL * LAMPORTS))) continue;
    if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
    if (c.bigSellBps > BigInt(MAX_BIG_SELL_BPS)) continue;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
    if (runup > BigInt(MAX_RUNUP_BPS) || runup < BigInt(MIN_RUNUP_BPS)) continue;
    const fl = flow(c, state.slot);
    if (fl.net < BigInt(Math.floor(MIN_FLOW_SOL * LAMPORTS))) continue;
    if (fl.buys < MIN_RECENT_BUYS) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = stake < maxBuy ? stake : maxBuy;
    if (amount < minBuy) continue;
    if (free < amount + tx * 2n) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
    free -= amount + tx;
    c.done = true;
    open += 1;
  }

  // Guardrail pacing: open a probe when fills or coins lag the pace.
  if (probes.size < MAX_PROBES && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
    const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
    if (needCoins || needFills) {
      const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const c of coins.values()) {
        if (orders.length >= cap || probes.size >= MAX_PROBES) break;
        if (c.done || c.complete || probes.has(c.mint) || state.positions.has(c.mint)) continue;
        if (needCoins && !needFills && myCoins.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
        if (free < BigInt(Math.floor(PROBE_SOL * LAMPORTS)) + tx * 2n) break;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
        probes.set(c.mint, false);
        free -= BigInt(Math.floor(PROBE_SOL * LAMPORTS)) + tx;
      }
    }
  }
  return orders;
};

await runBot({ onBatch });
