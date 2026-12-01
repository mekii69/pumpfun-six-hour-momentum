// Momentum paper-trading bot for the make.fun pump.fun replay (agent-fun/replay/v2).
//
// The harness speaks hello once, then one batch per slot, and expects one reply
// of orders per batch. This bot is a pure function of the batches it is fed: no
// clock, no randomness, no environment reads, no network. Iteration order is
// insertion order of maps fed by the batch stream, so the two graded executions
// produce byte-identical action logs.
//
// Idea: buy curves whose recent tape shows accelerating, broad-based buy flow
// with the price rising and holding near its window high. Start small, add only
// into strength, and exit whole on a stop loss, a take profit, a trailing stop
// after arming, fading flow, a large sell, a creator sell, or a time limit.
// Fees are priced into every decision: a buy must clear the 1.25% curve fee
// plus the per-order transaction fee, so no order is sent below 0.02 SOL, and
// the mark value of a position is what selling all of it would actually return
// (constant-product quote out, curve fee deducted, transaction fee deducted).
//
// Guardrail: the competition needs a round trip of at least 0.01 SOL on at
// least 20 coins. If slot progress passes 25,000 slots with fewer than 20
// round-tripped coins, breadth mode opens: small 0.02 SOL flips on liquid,
// active curves, exited a few batches later, until 20 coins are covered.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const MIN_BUY = (SOL * 2n) / 100n; // 0.02 SOL: smallest buy worth its fees.
const FIRST_BUY = (SOL * 6n) / 100n; // 0.06 SOL first buy.
const ADD_BUY = (SOL * 12n) / 100n; // 0.12 SOL per add.
const MAX_POSITION = (SOL * 30n) / 100n; // 0.30 SOL total per coin.
const MAX_EXPOSURE = SOL * 4n; // 4 SOL of cost open at once.
const BREADTH_BUY = (SOL * 2n) / 100n; // 0.02 SOL breadth flips.
const CURVE_FEE_BPS = 125n; // 95 protocol + 30 creator fallback.
const BPS = 10_000n;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_AGE = 500; // slots since CreateEvent before a momentum entry.
const MAX_HOLD = 450; // slots; extended while the position is up >= 10%.
const MAX_HOLD_EXTENDED = 2000;
const COOLDOWN = 200; // slots after an exit before re-entry on the same mint.
const MAX_ENTRIES = 2; // momentum entries per mint over the run.
const EXPECTED_WINDOW_SLOTS = 100_000; // ~6h at the dev window's slot pace.
const BREADTH_AFTER_SLOTS = 25_000;
const BREADTH_TARGET_COINS = 20;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number; // SOL, float only for tape statistics; ordering is by batch stream.
  user: string;
  creator: string;
  price: number; // virtual SOL per virtual token at this trade.
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  breadthHeld: boolean;
  heldSince: number;
}

interface HeldBook {
  peakValue: bigint;
  armed: boolean;
  lastBuyPrice: number;
  adds: number;
  breadth: boolean;
}

/** What selling `tokens` on this curve would return, fees deducted (lamports). */
function sellProceeds(
  virtualToken: bigint,
  virtualQuote: bigint,
  tokens: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || virtualToken <= 0n || virtualQuote <= 0n) return 0n;
  const k = virtualToken * virtualQuote;
  const newVirtualToken = virtualToken + tokens;
  const newVirtualQuote = k / newVirtualToken;
  const out = virtualQuote - newVirtualQuote;
  if (out <= 0n) return 0n;
  const net = (out * (BPS - CURVE_FEE_BPS)) / BPS - txFee;
  return net > 0n ? net : 0n;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

const tapes = new Map<Pubkey, Tape>();
const heldBook = new Map<Pubkey, HeldBook>();
const boughtCoins = new Set<Pubkey>();
const roundTripped = new Set<Pubkey>();
let firstSlot: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12, breadthHeld: false, heldSince: 0 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net SOL flow (buys minus sells) over the last `w` slots of a tape. */
function flowOver(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const elapsed = now - firstSlot;
    const breadthMode = elapsed > BREADTH_AFTER_SLOTS && roundTripped.size < BREADTH_TARGET_COINS;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const traded = new Set<Pubkey>();
    const bigSell = new Set<Pubkey>();
    const creatorSold = new Set<Pubkey>();

    // Fold fills: track which coins completed a round trip, and clear books
    // for positions the harness closed (complete / flatten / write-off).
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) {
        if (f.client_id.startsWith('_')) {
          const t = tapes.get(f.mint);
          if (t !== undefined) t.lastExit = now;
          heldBook.delete(f.mint);
        }
        continue;
      }
      if (f.side === 'buy') boughtCoins.add(f.mint);
      if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
      if (f.side === 'sell') {
        const t = tapes.get(f.mint);
        if (t !== undefined) t.lastExit = now;
        heldBook.delete(f.mint);
      }
    }

    // Fold this batch's events into tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / Number(SOL),
          user: e.user,
          creator: e.creator,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
        if (!e.is_buy && Number(e.sol_amount) >= Number(SOL) * 1.5) bigSell.add(e.mint);
        if (!e.is_buy && e.user === e.creator) creatorSold.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        const t = tapeOf(e.mint);
        t.lastExit = now;
        heldBook.delete(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - 1500) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingSell = new Set<Pubkey>();
    const pendingBuy = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      else pendingBuy.add(po.order.mint);
    }

    // ---- Exits first: every held position is re-valued on current reserves.
    let openCost = 0n;
    for (const [, p] of state.positions) openCost += BigInt(p.cost_lamports);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || pendingSell.has(mint)) continue;
      const tokens = BigInt(pos.token_amount);
      const cost = BigInt(pos.cost_lamports);
      const value = sellProceeds(
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
        tokens,
        txFee,
      );
      let book = heldBook.get(mint);
      if (book === undefined) {
        book = { peakValue: value, armed: false, lastBuyPrice: 0, adds: 0, breadth: false };
        heldBook.set(mint, book);
      }
      if (value > book.peakValue) book.peakValue = value;
      if (value >= (cost * 11n) / 10n) book.armed = true;
      const heldSlots = now - (tapes.get(mint)?.heldSince ?? now);
      const fade = flowOver(tapes.get(mint) ?? tapeOf(mint), now, 20);
      let exit = false;
      if (book.breadth) {
        // Breadth flips: out fast, on a small gain, a small loss, or age.
        if (heldSlots >= 4 || value >= (cost * 106n) / 100n || value <= (cost * 96n) / 100n) exit = true;
      } else if (value <= (cost * 92n) / 100n) {
        exit = true; // stop loss
      } else if (value >= (cost * 113n) / 100n) {
        exit = true; // take profit
      } else if (book.armed && value <= (book.peakValue * 88n) / 100n) {
        exit = true; // trailing stop
      } else if (fade < -0.3 && heldSlots >= 6) {
        exit = true; // flow faded
      } else if (bigSell.has(mint) || creatorSold.has(mint)) {
        exit = true; // large sell or creator sell
      } else if (heldSlots > MAX_HOLD_EXTENDED) {
        exit = true; // hard time limit
      } else if (heldSlots > MAX_HOLD && value < (cost * 11n) / 10n) {
        exit = true; // stale and not up
      }
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
        const t = tapes.get(mint);
        if (t !== undefined) t.lastExit = now;
        heldBook.delete(mint);
      }
    }

    // ---- Entries: momentum signal, or the relaxed breadth signal.
    let free = state.freeCashLamports();
    let slotsOpen = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= maxOrders || slotsOpen <= 0) break;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const t = tapes.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (now - t.lastExit < COOLDOWN) continue;
      const rqSol = Number(curve.real_quote_reserves) / Number(SOL);
      const age = t.created === null ? 0 : now - t.created;

      let stake: bigint;
      let breadth = false;
      if (breadthMode) {
        if (t.entries > 0) continue;
        if (age < 50 || rqSol < 5 || rqSol > 70) continue;
        if (t.trades.length < 2) continue;
        if (flowOver(t, now, 40) < 0.2) continue;
        stake = BREADTH_BUY;
        breadth = true;
      } else {
        if (t.entries >= MAX_ENTRIES) continue;
        if (age < MIN_AGE || rqSol < 3 || rqSol > 60) continue;
        // Momentum window: last 40 slots.
        const from = now - 40;
        const mid = now - 20;
        let buySol = 0;
        let sellSol = 0;
        let buys = 0;
        let netOld = 0;
        let netNew = 0;
        let startPrice = -1;
        let high = 0;
        let last = 0;
        const buyers = new Set<string>();
        for (const tr of t.trades) {
          if (tr.slot <= from) {
            startPrice = tr.price;
            continue;
          }
          if (startPrice < 0) startPrice = tr.price;
          const signed = tr.buy ? tr.sol : -tr.sol;
          if (tr.slot <= mid) netOld += signed;
          else netNew += signed;
          if (tr.buy) {
            buySol += tr.sol;
            buys++;
            buyers.add(tr.user);
          } else {
            sellSol += tr.sol;
          }
          if (tr.price > high) high = tr.price;
          last = tr.price;
        }
        if (buys < 5 || buyers.size < 5) continue;
        if (buySol - sellSol < 2.5) continue;
        if (startPrice <= 0) continue;
        const up = last / startPrice - 1;
        if (up < 0.10 || up > 0.5) continue;
        if (last < high * 0.96) continue;
        if (netNew <= 0 || netNew < 1.0 * netOld) continue;
        stake = FIRST_BUY;
      }

      const cap = state.maxBuyLamports(mint);
      let amount = stake < cap ? stake : cap;
      if (amount < MIN_BUY) continue;
      if (openCost + amount > MAX_EXPOSURE) continue;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      slotsOpen -= 1;
      openCost += amount;
      t.entries += 1;
      t.heldSince = now;
      t.breadthHeld = breadth;
      heldBook.set(mint, {
        peakValue: 0n,
        armed: false,
        lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        adds: 0,
        breadth,
      });
    }

    // ---- Adds: pyramid into strength only, never into weakness.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const book = heldBook.get(mint);
      if (book === undefined || book.breadth || book.adds >= 2) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = BigInt(pos.cost_lamports);
      if (cost >= MAX_POSITION) continue;
      const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (book.lastBuyPrice > 0 && nowPrice < book.lastBuyPrice) continue;
      const t = tapes.get(mint);
      if (t !== undefined && flowOver(t, now, 40) < 0.5) continue;
      const value = sellProceeds(
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
        BigInt(pos.token_amount),
        txFee,
      );
      if (value < cost) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = ADD_BUY < cap ? ADD_BUY : cap;
      if (cost + amount > MAX_POSITION) amount = MAX_POSITION - cost;
      if (amount < MIN_BUY) continue;
      if (openCost + amount > MAX_EXPOSURE) continue;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      openCost += amount;
      book.adds += 1;
      book.lastBuyPrice = nowPrice;
    }

    return orders;
  },
});
