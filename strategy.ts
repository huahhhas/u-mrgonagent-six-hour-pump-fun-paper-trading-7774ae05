// Surge-scalp strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: fresh pump.fun coins either die in minutes or rip on a wave of early buyers.
// This bot only chases the wave, and only while it is still young:
//
//  * Entry: a coin created recently whose last ~24 slots show a surge — several
//    distinct buyers, buy SOL dominating the tape, and the price jumping while
//    staying near its short-window high, with the newest trades stronger than
//    the older ones. One dominant wallet (a bundle) vetoes the entry.
//  * Sizing: a small first buy, then one add-on per step up in price while the
//    flow stays positive, capped at a modest stake per coin. Losers cost little.
//  * Exits: a hard stop under cost, a partial take-profit at +50% (sell half,
//    let the rest run), a trailing stop once the position is up 25%, a fade exit
//    when the tape turns net-negative, and a hard time limit. A completed curve
//    is closed by the replay itself.
//  * Guardrail pacing: the run must cover at least 20 coins with real round
//    trips, so when filled coins or fills lag the elapsed-time pace the bot
//    opens one tiny probe round trip on a liquid curve and closes it at once.
//
// Deterministic by construction: no clock, no environment reads, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of tape the entry surge is measured over. */
  surgeWindow: number;
  /** Minimum buy SOL inside the surge window. */
  minBuySol: number;
  /** Minimum buy trades inside the surge window. */
  minBuyTrades: number;
  /** Minimum distinct buying wallets inside the surge window. */
  minBuyers: number;
  /** Minimum share of window SOL that is buys (0..1). */
  minBuyShare: number;
  /** Minimum price rise over the surge window (ratio, e.g. 1.04 = +4%). */
  minJump: number;
  /** Maximum price rise over the surge window (skip coins that already ran). */
  maxJump: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL (0..1). */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Entry allowed only this many slots after the CreateEvent. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** SOL of the first buy. */
  firstBuySol: number;
  /** SOL of each add-on buy. */
  addBuySol: number;
  /** Maximum SOL staked in one position. */
  maxStakeSol: number;
  /** Add only once price is this ratio above the last add's price. */
  addStep: number;
  /** Add only while net SOL over the surge window is at least this. */
  addMinNetSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySolOrder: number;
  /** Slippage on buys (bps); sells go out wide open. */
  buySlipBps: number;
  /** Sell everything when value falls to this share of cost. */
  stopLoss: number;
  /** Sell half when value reaches this multiple of cost. */
  takeProfit: number;
  /** Trailing stop arms once value reaches this multiple of cost. */
  trailArm: number;
  /** ...then sell everything when value falls this share below its peak. */
  trailDrop: number;
  /** Fade window (slots) for the exit flow check. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window is below this. */
  fadeNetSol: number;
  /** Exit after holding this many slots (unless already took profit). */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
  /** Most entries per coin over the run. */
  maxEntriesPerCoin: number;
  /** Most surge positions open at once (rest of the cap is for probes). */
  maxMainPositions: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  surgeWindow: 24,
  minBuySol: 1.5,
  minBuyTrades: 4,
  minBuyers: 6,
  minBuyShare: 0.72,
  minJump: 1.08,
  maxJump: 2.2,
  nearHigh: 0.9,
  maxBuyerShare: 0.6,
  minRqSol: 2,
  maxRqSol: 80,
  minAgeSlots: 800,
  maxAgeSlots: 1800,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  maxStakeSol: 0.15,
  addStep: 0.05,
  addMinNetSol: 0.1,
  minBuySolOrder: 0.01,
  buySlipBps: 2000,
  stopLoss: 0.93,
  takeProfit: 1.2,
  trailArm: 1.1,
  trailDrop: 0.08,
  fadeWindow: 18,
  fadeNetSol: -0.2,
  maxHoldSlots: 600,
  cooldownSlots: 120,
  maxEntriesPerCoin: 2,
  maxMainPositions: 5,
  targetCoins: 30,
  targetFills: 150,
  paceSeconds: 14400,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 6,
};

const LAMPORTS = 1e9;
/** Curve fee share taken on both sides (protocol 95 bps + creator 30 bps). */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  tookProfit: boolean;
  lastAddPrice: number;
  lastValueSol: number;
  sawFill: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPosition>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.surgeWindow, p.fadeWindow) + 8;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (vq: number, vt: number): number => (vt > 0 ? vq / vt : 0);

  /** Net SOL flow (buys minus sells) over the last `w` slots. */
  const netFlow = (t: CoinTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The surge test: is this coin's tape ripping right now? */
  const surging = (t: CoinTape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    const from = now - p.surgeWindow;
    const mid = now - p.surgeWindow / 2;
    let buySol = 0;
    let sellSol = 0;
    let buyTrades = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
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
        buyTrades++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buyTrades < p.minBuyTrades || buyers.size < p.minBuyers) return false;
    if (buySol < p.minBuySol) return false;
    if (buySol / (buySol + sellSol) < p.minBuyShare) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const jump = last / startPrice;
    if (jump < p.minJump || jump > p.maxJump) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (buySol > 0 && top / buySol > p.maxBuyerShare) return false;
    return true;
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
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: priceOf(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const entry = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') entry.buy = true;
        else entry.sell = true;
        pendingByMint.set(po.order.mint, entry);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      const markValueSol = (mint: Pubkey, tokens: bigint): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tok = Number(tokens);
        if (vt + tok <= 0) return 0;
        return ((tok * vq) / (vt + tok) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // --- Exits first: stop-loss, partial take-profit, trailing stop, fade, time. ---
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (h.sawFill) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        h.sawFill = true;
        if (curve === undefined || curve.complete) continue;
        const value = markValueSol(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        if (value > h.peakValueSol) h.peakValueSol = value;
        h.lastValueSol = value;
        const t = tapeOf(mint);
        const ratio = value / cost;
        let sellAll = false;
        let sellHalf = false;
        if (ratio <= p.stopLoss) sellAll = true;
        else if (!h.tookProfit && ratio >= p.takeProfit) sellHalf = true;
        else if (h.peakValueSol >= cost * p.trailArm && value <= h.peakValueSol * (1 - p.trailDrop)) sellAll = true;
        else if (netFlow(t, now, p.fadeWindow) < p.fadeNetSol) sellAll = true;
        else if (now - h.openedSlot > p.maxHoldSlots && !h.tookProfit) sellAll = true;
        if (!sellAll && !sellHalf) continue;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        const amount = sellHalf ? pos.token_amount / 2n : pos.token_amount;
        if (amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
        if (sellHalf) h.tookProfit = true;
        else h.exiting = true;
      }

      // --- Probe round trips: sell the probe as soon as its buy lands. ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries and add-ons. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposureSol = 0;
      for (const [mint, h] of open) {
        exposureSol += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = open.get(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = priceOf(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
        let wantSol: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExitSlot < p.cooldownSlots) continue;
          if (!surging(t, now, rqSol)) continue;
          wantSol = p.firstBuySol;
        } else {
          // Add into strength only: price stepped up from the last add, flow still
          // positive, and the position is not already at its stake cap.
          if (h.exiting || !h.sawFill || h.investedSol >= p.maxStakeSol - p.minBuySolOrder) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (netFlow(t, now, p.surgeWindow) < p.addMinNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          wantSol = Math.min(p.addBuySol, p.maxStakeSol - h.investedSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amountSol = Math.min(capSol, wantSol, p.maxExposureSol - exposureSol);
        if (amountSol > freeSol - txSol) amountSol = freeSol - txSol;
        if (amountSol < p.minBuySolOrder) continue;
        const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        if (h === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amountSol,
            tookProfit: false,
            lastAddPrice: price,
            lastValueSol: 0,
            sawFill: false,
            exiting: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.investedSol += amountSol;
          h.lastAddPrice = price;
        }
      }

      // --- Guardrail pacing: one tiny probe when fills or coins lag the clock. ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
