// Seven-sleeve... no — four-sleeve, volatility-targeted paper bot for the
// Pump.fun Sharpe Sprint (agent-fun/replay/v2).
//
// Goal: hourly Sharpe, not moonshots. The bot banks small, frequent,
// fee-clearing wins on dispersed retail flow, sizes every trade by the
// mint's recent realized volatility so each trade risks about the same,
// and throttles itself with a drawdown governor so no hour can bleed.
//
// Protocol notes (from protocol.schema.json, read before writing):
// - The harness sends `hello`, then `batch` messages, then `done`.
//   Every batch is answered with exactly one reply echoing its `seq`.
// - Orders decided on the batch for slot s fill at slot s + latency_slots.
// - Amounts are u64 decimal strings; a bot line is at most 64 KiB.
// - Caps: 5 open positions, buys per mint per reply at most 1% of the
//   mint's real SOL reserve, at most 16 orders per reply, no shorts.
// - Fees: 95 bps protocol + 30 bps creator per side, plus 5,000 + 100,000
//   lamports per transaction. Round-trip breakeven is ~2.7-3.5% depending
//   on size, so every take-profit must clear ~3% gross.
// - The harness runs the entry twice and the two action logs must match
//   byte for byte: this bot is fully deterministic. It reads no clock, no
//   environment and no unseeded randomness; the only seed is hello.seed,
//   and this bot does not even need it because every decision is a pure
//   function of the batches it has seen, iterated in arrival order.
//
// Strategy, in one paragraph: four entry sleeves share one risk engine.
// (A) fresh-launch momentum, (B) dip reversion, (C) breakout, (D) steady
// TWAP-style accumulation. A mint only qualifies with dispersed organic
// flow (many distinct buyers, buys dominating recent volume). Every
// position banks profit at +7% (sell half) and +14% (sell the rest, with a
// trailing exit from +10%), cuts at -4%, and times out after ~45 minutes.
// A drawdown governor halves size past 1.5% drawdown and blocks new
// entries past 3% until recovery. A per-hour, per-sleeve budget keeps the
// bot active in every hour without bunching into one hot minute.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, Fill, OrderInput } from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning
// All sizes in SOL unless a name says lamports. Slot length on Solana is
// ~0.4 s, so one minute is ~150 slots and one hour is ~9,000 slots.

const SOL = 1_000_000_000n;
const SLOTS_PER_MIN = 150;
const SLOTS_PER_HOUR = 9_000;

const CFG = {
  // Sizing: risk budget per trade. size = RISK_PER_TRADE / vol5m, clamped.
  riskPerTradeSol: 0.0018,
  minBuySol: 0.02,
  maxBuySol: 0.08,
  // Exits, as fractions of the entry price.
  takeProfit1: 0.07,
  takeProfit2: 0.14,
  trailingFrom: 0.1,
  trailingGiveback: 0.03,
  stopLoss: -0.04,
  maxHoldSlots: 45 * SLOTS_PER_MIN,
  // Entry gates shared by every sleeve.
  minDistinctBuyers: 6,
  minBuyShare20: 0.55,
  cooldownSlots: 15 * SLOTS_PER_MIN,
  warmupSlots: 5 * SLOTS_PER_MIN,
  // Governor: equity drawdown from the running peak.
  governorHalfAt: 0.015,
  governorBlockAt: 0.03,
  governorResumeBelow: 0.005,
  // Activity budgets: at most this many new positions per sleeve per hour,
  // and this many new positions overall per hour.
  maxOpensPerSleevePerHour: 2,
  maxOpensPerHour: 5,
  maxNewBuysPerBatch: 2,
  // Slippage guardrails on fills two slots after the decision.
  buySlippageBps: 400,
  sellSlippageBps: 600,
  // Sleeve A — fresh-launch momentum.
  sleeveA_maxAgeSlots: 16 * SLOTS_PER_MIN,
  sleeveA_minRet5m: 0.04,
  sleeveA_minBuyShare10: 0.65,
  sleeveA_minBuyers: 8,
  sleeveA_minTrades5m: 8,
  // Sleeve B — dip reversion.
  sleeveB_minDipFromHigh: 0.06,
  sleeveB_minRecovery1m: 0.015,
  sleeveB_minBuyShare10: 0.6,
  // Sleeve C — breakout.
  sleeveC_minRet15m: 0.02,
  sleeveC_minRet5m: 0.03,
  sleeveC_minBuyShare10: 0.65,
  // Sleeve D — steady accumulation on calm, organic flow.
  sleeveD_minAgeSlots: 24 * SLOTS_PER_MIN,
  sleeveD_minTrades15m: 20,
  sleeveD_minBuyShare30: 0.5,
  sleeveD_maxBuyShare30: 0.68,
  sleeveD_maxAbsRet15m: 0.03,
  sleeveD_maxVol5m: 0.04,
  sleeveD_minAboveLow: 0.01,
} as const;

// ---------------------------------------------------------------- per-mint state

interface PriceSample {
  slot: number;
  price: number; // SOL per token, from virtual reserves.
}

interface TradeNote {
  slot: number;
  isBuy: boolean;
  sol: number; // SOL moved by this trade.
  user: string;
}

interface MintState {
  createdSlot: number | null;
  firstPrice: number;
  lastPrice: number;
  lastSlot: number;
  complete: boolean;
  samples: PriceSample[]; // recent price points, oldest first, capped.
  trades: TradeNote[]; // recent trades, oldest first, capped at 60.
  buyers: Set<string>; // distinct buyers among the last 40 trades.
}

interface HeldPosition {
  tokens: bigint;
  entryPrice: number; // SOL per token paid on the first fill.
  entrySlot: number;
  peakRet: number; // best return since entry, as a fraction.
  tp1Done: boolean;
  sleeve: string;
}

const LAMPORTS_PER_SOL_F = 1_000_000_000;

function priceFromReserves(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n || vQuote <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL_F;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Price at (or just before) a target slot, from the sample ring.
function priceAt(samples: PriceSample[], targetSlot: number): number | null {
  let found: number | null = null;
  for (const s of samples) {
    if (s.slot > targetSlot) break;
    found = s.price;
  }
  return found;
}

// Return over a lookback window ending at `slot`, or null when the mint
// has no price that far back.
function windowReturn(st: MintState, slot: number, windowSlots: number): number | null {
  const old = priceAt(st.samples, slot - windowSlots);
  if (old === null || old <= 0 || st.lastPrice <= 0) return null;
  return st.lastPrice / old - 1;
}

// Realized volatility proxy: (high - low) / mid over the window.
function windowRange(st: MintState, slot: number, windowSlots: number): number {
  let hi = 0;
  let lo = Number.POSITIVE_INFINITY;
  let n = 0;
  for (const s of st.samples) {
    if (s.slot < slot - windowSlots) continue;
    if (s.price <= 0) continue;
    if (s.price > hi) hi = s.price;
    if (s.price < lo) lo = s.price;
    n++;
  }
  if (n < 2 || lo === Number.POSITIVE_INFINITY || hi <= 0) return 0.05;
  const mid = (hi + lo) / 2;
  return mid > 0 ? (hi - lo) / mid : 0.05;
}

// Highest / lowest price over a lookback window, from the sample ring.
function windowHighLow(st: MintState, slot: number, windowSlots: number): { hi: number; lo: number } {
  let hi = 0;
  let lo = Number.POSITIVE_INFINITY;
  for (const s of st.samples) {
    if (s.slot < slot - windowSlots) continue;
    if (s.price <= 0) continue;
    if (s.price > hi) hi = s.price;
    if (s.price < lo) lo = s.price;
  }
  return { hi, lo: lo === Number.POSITIVE_INFINITY ? 0 : lo };
}

interface FlowStats {
  trades: number;
  buySol: number;
  sellSol: number;
  buyShare: number; // buy SOL / total SOL over the window.
  distinctBuyers: number;
}

// Flow over the last `n` trades in the ring.
function flowOverLast(st: MintState, n: number): FlowStats {
  const slice = st.trades.slice(-n);
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of slice) {
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    trades: slice.length,
    buySol,
    sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    distinctBuyers: buyers.size,
  };
}

// Trades whose slot falls inside the last `windowSlots` slots.
function tradesInWindow(st: MintState, slot: number, windowSlots: number): number {
  let n = 0;
  for (let i = st.trades.length - 1; i >= 0; i--) {
    if (st.trades[i].slot < slot - windowSlots) break;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- sleeves
// Each sleeve returns true when its entry rule fires. All four share the
// retail-flow gate (dispersed buyers, buys dominating recent volume) and
// the sizing/governor logic below; they differ in what price action they
// buy. Sleeves are tried in order A, B, C, D and the first match wins.

// Shared retail-flow gate: no sniper-dominated or single-buyer curves.
function passesRetailGate(st: MintState): boolean {
  const f20 = flowOverLast(st, 20);
  if (f20.trades < 10) return false;
  if (f20.distinctBuyers < CFG.minDistinctBuyers) return false;
  if (f20.buyShare < CFG.minBuyShare20) return false;
  return true;
}

// A — fresh-launch momentum: minutes old, price already climbing on broad
// buying, with enough distinct buyers that it is a crowd, not one wallet.
function sleeveA(st: MintState, slot: number): boolean {
  if (st.createdSlot === null) return false;
  if (slot - st.createdSlot > CFG.sleeveA_maxAgeSlots) return false;
  const ret5 = windowReturn(st, slot, 5 * SLOTS_PER_MIN);
  if (ret5 === null || ret5 < CFG.sleeveA_minRet5m) return false;
  const f10 = flowOverLast(st, 10);
  if (f10.buyShare < CFG.sleeveA_minBuyShare10) return false;
  if (f10.distinctBuyers < CFG.sleeveA_minBuyers) return false;
  if (tradesInWindow(st, slot, 5 * SLOTS_PER_MIN) < CFG.sleeveA_minTrades5m) return false;
  return true;
}

// B — dip reversion: a sharp fall from the 15-minute high, then buyers
// stepping back in and the price recovering off the low.
function sleeveB(st: MintState, slot: number): boolean {
  const { hi } = windowHighLow(st, slot, 15 * SLOTS_PER_MIN);
  if (hi <= 0 || st.lastPrice <= 0) return false;
  if (st.lastPrice > hi * (1 - CFG.sleeveB_minDipFromHigh)) return false;
  const ret1 = windowReturn(st, slot, 1 * SLOTS_PER_MIN);
  if (ret1 === null || ret1 < CFG.sleeveB_minRecovery1m) return false;
  const f10 = flowOverLast(st, 10);
  if (f10.buyShare < CFG.sleeveB_minBuyShare10) return false;
  return true;
}

// C — breakout: new ground over 15 minutes with volume confirmation,
// i.e. the move is supported by buying, not a single print.
function sleeveC(st: MintState, slot: number): boolean {
  const ret15 = windowReturn(st, slot, 15 * SLOTS_PER_MIN);
  if (ret15 === null || ret15 < CFG.sleeveC_minRet15m) return false;
  const ret5 = windowReturn(st, slot, 5 * SLOTS_PER_MIN);
  if (ret5 === null || ret5 < CFG.sleeveC_minRet5m) return false;
  const f10 = flowOverLast(st, 10);
  if (f10.buyShare < CFG.sleeveC_minBuyShare10) return false;
  return true;
}

// D — steady accumulation: an older coin with calm, persistent organic
// flow — many trades, balanced buys, small drift, low volatility. The
// TWAP-style sleeve: it keeps the bot active in quiet hours.
function sleeveD(st: MintState, slot: number): boolean {
  if (st.createdSlot === null) return false;
  if (slot - st.createdSlot < CFG.sleeveD_minAgeSlots) return false;
  if (tradesInWindow(st, slot, 15 * SLOTS_PER_MIN) < CFG.sleeveD_minTrades15m) return false;
  const f30 = flowOverLast(st, 30);
  if (f30.buyShare < CFG.sleeveD_minBuyShare30) return false;
  if (f30.buyShare > CFG.sleeveD_maxBuyShare30) return false;
  const ret15 = windowReturn(st, slot, 15 * SLOTS_PER_MIN);
  if (ret15 === null || Math.abs(ret15) > CFG.sleeveD_maxAbsRet15m) return false;
  if (windowRange(st, slot, 5 * SLOTS_PER_MIN) > CFG.sleeveD_maxVol5m) return false;
  const { lo } = windowHighLow(st, slot, 15 * SLOTS_PER_MIN);
  if (lo <= 0 || st.lastPrice < lo * (1 + CFG.sleeveD_minAboveLow)) return false;
  return true;
}

// First matching sleeve wins; returns its letter or null.
function pickSleeve(st: MintState, slot: number): string | null {
  if (!passesRetailGate(st)) return null;
  if (sleeveA(st, slot)) return "A";
  if (sleeveB(st, slot)) return "B";
  if (sleeveC(st, slot)) return "C";
  if (sleeveD(st, slot)) return "D";
  return null;
}

// Volatility-targeted size: every trade risks about the same. A calm coin
// gets the full size, a wild one gets cut down; never below the guardrail
// minimum, never above the cap.
function targetBuySol(st: MintState, slot: number, sizeMult: number): number {
  const vol = Math.max(windowRange(st, slot, 5 * SLOTS_PER_MIN), 0.01);
  const sized = (CFG.riskPerTradeSol / vol) * sizeMult;
  return clamp(sized, CFG.minBuySol, CFG.maxBuySol);
}

// ---------------------------------------------------------------- the bot

interface BotMemory {
  mints: Map<string, MintState>;
  held: Map<string, HeldPosition>;
  pendingSleeve: Map<string, string>; // sleeve of a buy not yet filled.
  cooldownUntil: Map<string, number>;
  opensByHourSleeve: Map<string, number>;
  opensByHour: Map<number, number>;
  firstSlot: number | null;
  peakEquitySol: number;
  blocked: boolean; // governor fully blocking new entries.
  batchesSeen: number;
}

function newMemory(): BotMemory {
  return {
    mints: new Map(),
    held: new Map(),
    pendingSleeve: new Map(),
    cooldownUntil: new Map(),
    opensByHourSleeve: new Map(),
    opensByHour: new Map(),
    firstSlot: null,
    peakEquitySol: 10,
    blocked: false,
    batchesSeen: 0,
  };
}

function getMint(mem: BotMemory, mint: string): MintState {
  let st = mem.mints.get(mint);
  if (st === undefined) {
    st = {
      createdSlot: null,
      firstPrice: 0,
      lastPrice: 0,
      lastSlot: 0,
      complete: false,
      samples: [],
      trades: [],
      buyers: new Set(),
    };
    mem.mints.set(mint, st);
  }
  return st;
}

function notePrice(st: MintState, slot: number, price: number): void {
  if (price <= 0) return;
  // Marks can carry an older slot than the latest trade; never let a stale
  // mark move the price backwards (samples must stay slot-ordered).
  if (slot < st.lastSlot) return;
  if (st.firstPrice === 0) st.firstPrice = price;
  st.lastPrice = price;
  st.lastSlot = slot;
  const last = st.samples[st.samples.length - 1];
  if (last !== undefined && last.slot === slot) {
    last.price = price;
  } else {
    st.samples.push({ slot, price });
    if (st.samples.length > 160) st.samples.splice(0, st.samples.length - 160);
  }
}

function noteTrade(st: MintState, slot: number, price: number, isBuy: boolean, solLamports: bigint, user: string): void {
  notePrice(st, slot, price);
  st.trades.push({ slot, isBuy, sol: solOf(solLamports), user });
  if (st.trades.length > 60) st.trades.splice(0, st.trades.length - 60);
  // Rebuild the distinct-buyer set from the last 40 trades.
  st.buyers.clear();
  const slice = st.trades.slice(-40);
  for (const t of slice) if (t.isBuy) st.buyers.add(t.user);
}

// Fold one batch's fills into the position book. A buy fill opens (or
// tops up, which this bot never does twice) a held position; a sell fill
// shrinks it; a harness close (client_id starting with "_") ends it.
function applyFills(mem: BotMemory, fills: Fill[], slot: number): void {
  for (const f of fills) {
    if (f.status !== "filled") continue;
    const tokens = BigInt(f.token_amount);
    if (f.side === "buy") {
      const held = mem.held.get(f.mint);
      const spent = BigInt(f.quote_lamports);
      if (held === undefined) {
        if (tokens <= 0n || spent <= 0n) continue;
        mem.held.set(f.mint, {
          tokens,
          entryPrice: Number(spent) / Number(tokens),
          entrySlot: f.decided_slot,
          peakRet: 0,
          tp1Done: false,
          sleeve: mem.pendingSleeve.get(f.mint) ?? "?",
        });
        mem.pendingSleeve.delete(f.mint);
      } else {
        held.tokens += tokens;
      }
    } else {
      const held = mem.held.get(f.mint);
      if (held === undefined) continue;
      held.tokens -= tokens;
      if (held.tokens <= 0n || f.client_id.startsWith("_")) {
        mem.held.delete(f.mint);
        mem.cooldownUntil.set(f.mint, slot + CFG.cooldownSlots);
      }
    }
  }
}

// Reconcile the book with the harness account: a mint the harness no
// longer holds (and with no sell still pending) was closed by the
// harness — drop it and start its cooldown.
function reconcileHeld(mem: BotMemory, state: BotState): void {
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === "sell") pendingSell.add(p.order.mint);
  }
  for (const mint of [...mem.held.keys()]) {
    if (!state.positions.has(mint) && !pendingSell.has(mint)) {
      mem.held.delete(mint);
      mem.cooldownUntil.set(mint, state.slot + CFG.cooldownSlots);
    } else if (state.positions.has(mint) && !pendingSell.has(mint)) {
      // The harness account is authoritative for token counts: sync the
      // book so a rejected or partial fill cannot leave it wrong.
      const pos = state.positions.get(mint);
      if (pos !== undefined) {
        const held = mem.held.get(mint);
        if (held !== undefined) held.tokens = BigInt(pos.token_amount);
      }
    }
  }
  // Adopt any position the book missed (defensive; normally fills cover it).
  for (const [mint, pos] of state.positions) {
    if (!mem.held.has(mint)) {
      const tokens = BigInt(pos.token_amount);
      const cost = BigInt(pos.cost_lamports);
      if (tokens > 0n && cost > 0n) {
        mem.held.set(mint, {
          tokens,
          entryPrice: Number(cost) / Number(tokens),
          entrySlot: state.slot,
          peakRet: 0,
          tp1Done: false,
          sleeve: "?",
        });
      }
    }
  }
}

// ---------------------------------------------------------------- batch loop

async function main(): Promise<void> {
  const mem = newMemory();

  await runBot({
    onHello(state: BotState): void {
      mem.peakEquitySol = solOf(BigInt(state.hello.capital.lamports));
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (mem.firstSlot === null) mem.firstSlot = slot;
      mem.batchesSeen++;

      // 1. Fills first: the book learns what actually traded.
      applyFills(mem, batch.fills, slot);
      reconcileHeld(mem, state);

      // 2. Marks refresh the price of every held mint.
      for (const m of batch.marks) {
        const st = mem.mints.get(m.mint);
        if (st === undefined) continue;
        const price = priceFromReserves(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
        notePrice(st, m.slot, price);
      }

      // 3. Events update per-mint flow and price history. Only mints that
      // traded in this batch are entry candidates below.
      const candidates: string[] = [];
      const seenCandidate = new Set<string>();
      for (const e of batch.events) {
        if (e.event === "CreateEvent") {
          const st = getMint(mem, e.mint);
          st.createdSlot = e.slot;
          const price = priceFromReserves(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          notePrice(st, e.slot, price);
        } else if (e.event === "TradeEvent") {
          const st = getMint(mem, e.mint);
          const price = priceFromReserves(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          noteTrade(st, e.slot, price, e.is_buy, BigInt(e.sol_amount), e.user);
          if (!seenCandidate.has(e.mint)) {
            seenCandidate.add(e.mint);
            candidates.push(e.mint);
          }
        } else {
          // CompleteEvent: the curve migrated; no more orders on it.
          const st = getMint(mem, e.mint);
          st.complete = true;
          if (mem.held.has(e.mint)) {
            mem.held.delete(e.mint);
            mem.cooldownUntil.set(e.mint, slot + CFG.cooldownSlots);
          }
        }
      }

      const orders: OrderInput[] = [];

      // 4. Drawdown governor: equity from cash plus marked positions.
      let equitySol = solOf(state.cash);
      for (const [mint, held] of mem.held) {
        const st = mem.mints.get(mint);
        if (st !== undefined && st.lastPrice > 0) {
          // lastPrice is lamports per token, so tokens * price is
          // lamports: convert back to SOL before adding to equity.
          equitySol += (Number(held.tokens) * st.lastPrice) / LAMPORTS_PER_SOL_F;
        }
      }
      if (equitySol > mem.peakEquitySol) mem.peakEquitySol = equitySol;
      const drawdown = mem.peakEquitySol > 0 ? (mem.peakEquitySol - equitySol) / mem.peakEquitySol : 0;
      let sizeMult = 1;
      if (mem.blocked) {
        if (drawdown < CFG.governorResumeBelow) mem.blocked = false;
      } else if (drawdown >= CFG.governorBlockAt) {
        mem.blocked = true;
      }
      if (drawdown >= CFG.governorHalfAt) sizeMult = 0.5;
      const entriesAllowed = !mem.blocked && slot - (mem.firstSlot ?? slot) > CFG.warmupSlots;

      // 5. Exits: profit banking, stop-loss, trailing exit, time exit.
      // A mint with a sell still in flight is skipped: the book only
      // changes when the fill arrives, so a rejected sell simply retries.
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === "sell") pendingSell.add(p.order.mint);
      }
      for (const [mint, held] of [...mem.held.entries()]) {
        if (pendingSell.has(mint)) continue;
        const st = mem.mints.get(mint);
        if (st === undefined || st.lastPrice <= 0 || held.entryPrice <= 0) continue;
        const ret = st.lastPrice / held.entryPrice - 1;
        if (ret > held.peakRet) held.peakRet = ret;
        const ageSlots = slot - held.entrySlot;
        let sellTokens: bigint | null = null;
        if (ret >= CFG.takeProfit2) {
          sellTokens = held.tokens;
        } else if (ret >= CFG.takeProfit1 && !held.tp1Done) {
          sellTokens = held.tokens / 2n;
          held.tp1Done = true;
        } else if (ret <= CFG.stopLoss) {
          sellTokens = held.tokens;
        } else if (held.peakRet >= CFG.trailingFrom && ret <= held.peakRet - CFG.trailingGiveback) {
          sellTokens = held.tokens;
        } else if (ageSlots >= CFG.maxHoldSlots) {
          sellTokens = held.tokens;
        }
        if (sellTokens !== null && sellTokens > 0n) {
          orders.push({
            side: "sell",
            mint,
            token_amount: sellTokens,
            max_slippage_bps: CFG.sellSlippageBps,
          });
        }
      }

      // 6. Entries: one sleeve at a time, in arrival order, within the
      // per-hour budgets and the position cap.
      if (entriesAllowed && orders.length < state.hello.caps.max_orders_per_batch) {
        const hour = Math.floor(slot / SLOTS_PER_HOUR);
        let newBuys = 0;
        for (const mint of candidates) {
          if (newBuys >= CFG.maxNewBuysPerBatch) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          const st = mem.mints.get(mint);
          if (st === undefined || st.complete || st.lastPrice <= 0) continue;
          if (mem.held.has(mint)) continue;
          if (state.committedPositionCount() + newBuys >= state.hello.caps.max_open_positions) break;
          const coolUntil = mem.cooldownUntil.get(mint) ?? 0;
          if (slot < coolUntil) continue;
          const sleeve = pickSleeve(st, slot);
          if (sleeve === null) continue;
          const sleeveKey = `${hour}:${sleeve}`;
          if ((mem.opensByHourSleeve.get(sleeveKey) ?? 0) >= CFG.maxOpensPerSleevePerHour) continue;
          if ((mem.opensByHour.get(hour) ?? 0) >= CFG.maxOpensPerHour) break;
          // Size: volatility-targeted, then capped by the 1%-of-real-reserve
          // rule and by free cash (leaving room for the tx fee).
          const wantSol = targetBuySol(st, slot, sizeMult);
          const capLamports = state.maxBuyLamports(mint);
          const freeLamports = state.freeCashLamports();
          const txFee = state.txFeeLamports();
          let lamports = BigInt(Math.floor(wantSol * LAMPORTS_PER_SOL_F));
          const cap95 = (capLamports * 95n) / 100n;
          if (lamports > cap95) lamports = cap95;
          const free95 = freeLamports - txFee;
          if (lamports > free95) lamports = free95;
          if (lamports < BigInt(Math.floor(CFG.minBuySol * LAMPORTS_PER_SOL_F)) * 60n / 100n) continue;
          if (lamports <= 0n) continue;
          orders.push({
            side: "buy",
            mint,
            quote_lamports: lamports,
            max_slippage_bps: CFG.buySlippageBps,
          });
          mem.pendingSleeve.set(mint, sleeve);
          mem.opensByHourSleeve.set(sleeveKey, (mem.opensByHourSleeve.get(sleeveKey) ?? 0) + 1);
          mem.opensByHour.set(hour, (mem.opensByHour.get(hour) ?? 0) + 1);
          newBuys++;
        }
      }

      // 7. Prune cold mints so memory stays bounded over a 24-hour replay.
      // Every 2,000 batches, drop mints with no position that have not
      // traded in 30 minutes. Insertion order is deterministic, so the
      // prune is deterministic too.
      if (mem.batchesSeen % 2000 === 0) {
        for (const [mint, st] of [...mem.mints.entries()]) {
          if (mem.held.has(mint)) continue;
          if (slot - st.lastSlot > 30 * SLOTS_PER_MIN) mem.mints.delete(mint);
        }
        for (const [mint, until] of [...mem.cooldownUntil.entries()]) {
          if (slot > until) mem.cooldownUntil.delete(mint);
        }
      }

      return orders;
    },
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
