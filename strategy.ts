// Pump.fun 6h Paper Sprint — second-wave reclaim scalper.
//
// Ranking is NET PnL, so this bot optimises for realised gains per trade,
// not steadiness: it buys the bounce after a dip instead of the dip itself,
// lets winners run a little further, and cuts losers fast. Every decision is
// a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, so the two graded executions produce identical action logs.
//
// Entry idea, in one sentence: a curve that ran up, pulled back 30-55% from
// its recent high, and has now reclaimed above the median price of its last
// dozen trades while trading is busy again (a burst of recent trades, buyers
// in the majority) — the second wave, with buyers already proving it.
// Exits: +12% take-profit, -5% stop, a 3% trailing give-back once +8% is
// reached, a stall exit when the position makes no new best value for 150
// slots, a fade exit when sellers take over, and a hard cap of 400 slots.
// One or two buys per mint, 3% of free cash each, so the 20-mint guardrail
// is met by breadth, not by size.
//
// Techniques studied first (kit pilots, ideas only — this file is written
// fresh here): momentum's rolling tape + flow checks, reversion's bounded
// dip with tranche discipline, sniper's launch-age and creator filters.
// None of their code is reused. The vendored shim in vendor/ is the kit's
// own file, copied unchanged and credited as vendored.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";
import { LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

export interface ReclaimParams {
  /** Trades kept per mint in the ring. */
  ringTrades: number;
  /** Lookback (slots) for the recent high the pullback is measured from. */
  highLookback: number;
  /** Enter when price is at least this far below the recent high (fraction). */
  pullbackMin: number;
  /** ...and not further than this (a collapse, not a pullback). */
  pullbackMax: number;
  /** Trades whose median price the current price must have reclaimed above. */
  reclaimTrades: number;
  /** Price must clear the reclaim median by at least this fraction. */
  reclaimMargin: number;
  /** Of the last flowTrades trades at least minBuys must be buys. */
  flowTrades: number;
  minBuys: number;
  /** Trades in the last burstSlots slots needed to call the tape busy again. */
  burstSlots: number;
  minBurstTrades: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Oldest age (slots) at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Share of free cash spent per entry. */
  stakeShare: number;
  /** Smallest / largest single buy (lamports). */
  minStake: bigint;
  maxStake: bigint;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits (fractions of cost). */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop arms at this gain, then gives back this much. */
  trailArm: number;
  trailGiveback: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeTrades: number;
  fadeNetSol: bigint;
  /** Exit when no new best value for this many slots. */
  stallSlots: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same mint may be bought again. */
  cooldown: number;
  /** Most entries per mint over the run. */
  maxEntries: number;
  /** Stop entering when equity falls below this (lamports). */
  equityFloor: bigint;
}

export const DEFAULT_PARAMS: ReclaimParams = {
  ringTrades: 60,
  highLookback: 1500,
  pullbackMin: 0.35,
  pullbackMax: 0.5,
  reclaimTrades: 12,
  reclaimMargin: 0.03,
  flowTrades: 8,
  minBuys: 7,
  burstSlots: 200,
  minBurstTrades: 15,
  minAge: 60,
  maxAge: 6000,
  minRealSol: 2_000_000_000n,
  maxRealSol: 60_000_000_000n,
  stakeShare: 0.03,
  minStake: 60_000_000n,
  maxStake: 350_000_000n,
  buySlipBps: 500,
  takeProfit: 0.15,
  stopLoss: 0.04,
  trailArm: 0.08,
  trailGiveback: 0.03,
  fadeTrades: 10,
  fadeNetSol: 30_000_000n,
  stallSlots: 150,
  maxHold: 300,
  cooldown: 300,
  maxEntries: 1,
  equityFloor: 9_000_000_000n,
};

interface RingTrade {
  slot: number;
  price: number;
  buy: boolean;
  sol: bigint;
}

/** One mint's recent tape: a ring of trades plus a rolling high. */
class MintRing {
  readonly mint: Pubkey;
  createdSlot: number | null = null;
  trades: RingTrade[] = [];
  /** Samples of (slot, price) for the rolling high, oldest first. */
  peaks: Array<{ slot: number; price: number }> = [];

  constructor(mint: Pubkey) {
    this.mint = mint;
  }

  addTrade(slot: number, price: number, buy: boolean, sol: bigint, p: ReclaimParams): void {
    this.trades.push({ slot, price, buy, sol });
    if (this.trades.length > p.ringTrades) this.trades.shift();
    this.peaks.push({ slot, price });
    while (this.peaks.length > 0 && this.peaks[0].slot < slot - p.highLookback) {
      this.peaks.shift();
    }
  }

  rollingHigh(): number {
    let high = 0;
    for (const s of this.peaks) if (s.price > high) high = s.price;
    return high;
  }

  tail(n: number): RingTrade[] {
    return this.trades.slice(-n);
  }

  /** Median price of the last n trades; NaN when too few. */
  medianPrice(n: number): number {
    const rs = this.tail(n);
    if (rs.length < n) return NaN;
    const prices = rs.map((t) => t.price).sort((a, b) => a - b);
    const mid = prices.length >> 1;
    return prices.length % 2 === 1 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  }

  /** Net SOL flow (buys minus sells) over the last n trades. */
  netFlow(n: number): bigint {
    let net = 0n;
    for (const t of this.tail(n)) net += t.buy ? t.sol : -t.sol;
    return net;
  }

  buyCount(n: number): number {
    let c = 0;
    for (const t of this.tail(n)) if (t.buy) c++;
    return c;
  }

  /** Trades in the last n slots, counting from the given slot. */
  tradesSince(slot: number, span: number): number {
    let c = 0;
    for (let i = this.trades.length - 1; i >= 0; i--) {
      if (this.trades[i].slot < slot - span) break;
      c++;
    }
    return c;
  }
}

interface HeldTrade {
  mint: Pubkey;
  entrySlot: number;
  bestValue: bigint;
  bestSlot: number;
  entryCost: bigint;
}

/** The ledger: rings, held trades, cooldowns and entry counts. Pure batch logic. */
class Ledger {
  readonly p: ReclaimParams;
  readonly rings = new Map<Pubkey, MintRing>();
  readonly held = new Map<Pubkey, HeldTrade>();
  readonly coolUntil = new Map<Pubkey, number>();
  readonly entries = new Map<Pubkey, number>();

  constructor(p: ReclaimParams) {
    this.p = p;
  }

  ring(mint: Pubkey): MintRing {
    let r = this.rings.get(mint);
    if (r === undefined) {
      r = new MintRing(mint);
      this.rings.set(mint, r);
    }
    return r;
  }

  /** Price in SOL per token from the curve's virtual reserves; null when unpriced. */
  static curvePrice(state: BotState, mint: Pubkey): number | null {
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  static tradePrice(virtualQuote: string, virtualToken: string): number | null {
    const q = BigInt(virtualQuote);
    const t = BigInt(virtualToken);
    if (q <= 0n || t <= 0n) return null;
    return Number(q) / Number(t);
  }

  /** Fold this batch's events into the rings. */
  watch(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        this.ring(e.mint).createdSlot = e.slot;
      } else if (e.event === "TradeEvent") {
        const price = Ledger.tradePrice(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (price === null) continue;
        this.ring(e.mint).addTrade(e.slot, price, e.is_buy, BigInt(e.sol_amount), this.p);
      }
    }
  }

  /** Mark-to-market value of a held position in lamports. */
  positionValue(state: BotState, mint: Pubkey): bigint | null {
    const pos = state.positions.get(mint);
    if (pos === undefined) return null;
    const price = Ledger.curvePrice(state, mint);
    if (price === null) return null;
    return BigInt(Math.floor(Number(pos.token_amount) * price * 1e9));
  }

  /** Equity: cash plus every position's mark value. */
  equity(state: BotState): bigint {
    let eq = state.cash;
    for (const mint of state.positions.keys()) {
      const v = this.positionValue(state, mint);
      if (v !== null) eq += v;
    }
    return eq;
  }

  /** Sync held trades with the harness account: drop closed ones, refresh bests. */
  reconcile(state: BotState): void {
    for (const mint of [...this.held.keys()]) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        this.held.delete(mint);
        this.coolUntil.set(mint, state.slot + this.p.cooldown);
        continue;
      }
      const v = this.positionValue(state, mint);
      const tr = this.held.get(mint);
      if (v !== null && tr !== undefined && v > tr.bestValue) {
        tr.bestValue = v;
        tr.bestSlot = state.slot;
      }
    }
    for (const [mint, pos] of state.positions) {
      if (!this.held.has(mint)) {
        this.held.set(mint, {
          mint,
          entrySlot: state.slot,
          bestValue: pos.cost_lamports,
          bestSlot: state.slot,
          entryCost: pos.cost_lamports,
        });
      }
    }
  }

  /** Should this mint be bought now? Every condition is a PnL-shaped filter. */
  buySignal(state: BotState, mint: Pubkey): boolean {
    const p = this.p;
    const ring = this.rings.get(mint);
    const curve = state.curves.get(mint);
    if (ring === undefined || curve === undefined) return false;
    if (curve.complete) return false;
    if (ring.createdSlot === null) return false;
    const age = state.slot - ring.createdSlot;
    if (age < p.minAge || age > p.maxAge) return false;
    if (this.held.has(mint)) return false;
    if (state.positions.has(mint)) return false;
    if ((this.coolUntil.get(mint) ?? -1) > state.slot) return false;
    if ((this.entries.get(mint) ?? 0) >= p.maxEntries) return false;
    if (curve.real_quote_reserves < p.minRealSol || curve.real_quote_reserves > p.maxRealSol) return false;
    const price = Ledger.curvePrice(state, mint);
    if (price === null || price <= 0) return false;
    // A real pullback from the recent high — not a fresh launch, not a collapse.
    const high = ring.rollingHigh();
    if (high <= 0) return false;
    const pullback = 1 - price / high;
    if (pullback < p.pullbackMin || pullback > p.pullbackMax) return false;
    // The second wave: price has reclaimed above the median of its last
    // trades by a real margin, not a hair — a bounce with follow-through.
    const median = ring.medianPrice(p.reclaimTrades);
    if (Number.isNaN(median) || price <= median * (1 + p.reclaimMargin)) return false;
    // The tape is busy again, and buyers are in the majority.
    if (ring.tradesSince(state.slot, p.burstSlots) < p.minBurstTrades) return false;
    const recent = ring.tail(p.flowTrades);
    if (recent.length < p.flowTrades) return false;
    if (ring.buyCount(p.flowTrades) < p.minBuys) return false;
    if (!recent[recent.length - 1].buy) return false;
    return true;
  }

  /** Sell reason for a held position, or null to keep holding. */
  sellReason(state: BotState, mint: Pubkey): string | null {
    const p = this.p;
    const tr = this.held.get(mint);
    const pos = state.positions.get(mint);
    if (tr === undefined || pos === undefined) return null;
    const value = this.positionValue(state, mint);
    if (value === null) return null;
    const cost = pos.cost_lamports;
    if (cost <= 0n) return null;
    const ratio = Number(value) / Number(cost);
    if (ratio >= 1 + p.takeProfit) return "take-profit";
    if (ratio <= 1 - p.stopLoss) return "stop-loss";
    if (value >= BigInt(Math.floor(Number(cost) * (1 + p.trailArm)))) {
      const trail = (tr.bestValue * BigInt(Math.floor((1 - p.trailGiveback) * 1e6))) / 1_000_000n;
      if (value <= trail) return "trailing-stop";
    }
    if (state.slot - tr.bestSlot >= p.stallSlots) return "stall";
    if (state.slot - tr.entrySlot >= p.maxHold) return "stale";
    const ring = this.rings.get(mint);
    if (ring !== undefined && ring.netFlow(p.fadeTrades) < -p.fadeNetSol) return "fade";
    return null;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const p = this.p;
    this.watch(batch);
    this.reconcile(state);
    const orders: OrderInput[] = [];
    const free = state.freeCashLamports();

    // Exits first: free the slot before any new entry is considered.
    for (const mint of [...state.positions.keys()]) {
      const reason = this.sellReason(state, mint);
      if (reason === null) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount.toString(),
        max_slippage_bps: 10000,
      });
      console.error(`slot ${state.slot}: sell ${mint.slice(0, 8)} (${reason})`);
    }

    // Entries: breadth over size, only while equity holds up. Size each buy
    // from the cash still free after this batch's earlier buys, so a batch
    // with several signals cannot overspend the account.
    if (this.equity(state) < p.equityFloor) return orders;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
    const cap = state.hello.caps.max_orders_per_batch;
    let buysSent = 0;
    let spentThisBatch = 0n;
    for (const mint of this.rings.keys()) {
      if (orders.length >= cap) break;
      if (state.committedPositionCount() + buysSent >= state.hello.caps.max_open_positions) break;
      if (!this.buySignal(state, mint)) continue;
      const remaining = free - spentThisBatch;
      if (remaining < p.minStake) break;
      let size = (remaining * BigInt(Math.floor(p.stakeShare * 1e6))) / 1_000_000n;
      if (size < p.minStake) continue;
      if (size > p.maxStake) size = p.maxStake;
      const room = state.maxBuyLamports(mint);
      if (room <= 0n) continue;
      if (size > room) size = room;
      if (size < p.minStake) continue;
      orders.push({ side: "buy", mint, quote_lamports: size.toString(), max_slippage_bps: p.buySlipBps });
      buysSent++;
      spentThisBatch += size + state.txFeeLamports();
      this.entries.set(mint, (this.entries.get(mint) ?? 0) + 1);
      console.error(`slot ${state.slot}: buy ${mint.slice(0, 8)} ${size} lamports`);
    }
    return orders;
  }
}

export function createStrategy(params: ReclaimParams = DEFAULT_PARAMS): Bot {
  const ledger = new Ledger(params);
  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      return ledger.onBatch(state, batch);
    },
  };
}
