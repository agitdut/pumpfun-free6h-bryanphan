// Six-hour pump.fun paper replay bot (agent-fun/replay/v2).
//
// Idea: fresh bonding-curve coins that are already attracting a broad set of
// distinct buyers, with buy volume clearly dominating sell volume and price
// trending up without being wildly extended, tend to keep moving for a few
// minutes. The bot buys a small, reserve-capped slice of such coins and
// leaves quickly: take-profit, stop-loss, a trailing stop once in profit,
// a flow-reversal exit, or a hard time stop. Small size plus fast turnover
// keeps drawdown contained while still trading many distinct coins.
//
// Protocol: newline-delimited JSON. The harness sends one "hello", then a
// "batch" per slot (events, marks, fills, account), then "done". We answer
// every batch with exactly one reply echoing its seq and carrying our orders
// for that slot. Everything is deterministic: no clocks, no randomness, no
// network, stdlib only.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000;

// ---- strategy constants -------------------------------------------------
const MAX_POSITIONS = 4; // harness cap is 5; keep one slot of headroom
const TARGET_ORDER_SOL = 0.3; // per-entry size before the reserve cap binds
const MIN_ORDER_SOL = 0.03; // comfortably above the 0.01 SOL round-trip bar
const RESERVE_FRACTION = 0.0095; // stay under the 1%-of-real-reserve cap
const MIN_REAL_SOL = 1; // curve must already hold some real SOL
const MAX_REAL_SOL = 12; // early curves only; late/heavy ones rarely pay fees
const MIN_BUYS = 9; // recent buy trades required
const MIN_BUYERS = 8; // distinct recent buyers required (broad interest)
const MIN_FLOW_RATIO = 6.5; // recent buy volume must dwarf sell volume
const MIN_MOMENTUM = 0.21; // price gain over the lookback window
const MAX_EXTENSION = 2.5; // price vs first-seen price ceiling
const MAX_PEAK_DRAWDOWN = 0.16; // do not catch a coin already rolling over
const LOOKBACK_SLOTS = 160; // momentum / flow window (~1 minute of slots)
const TAKE_PROFIT = 0.16; // momentum bursts are short; bank them fast
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.08; // trailing stop arms after this gain
const TRAIL_GIVEBACK = 0.055; // exit if price falls this far from peak
const MAX_HOLD_SLOTS = 350; // hard time stop
const COOLDOWN_SLOTS = 500; // per-mint re-entry cooldown after an exit
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2000;

// ---- per-mint state -----------------------------------------------------
interface FlowPoint {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}
interface MintState {
  firstSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  lastTradeSlot: number;
  prices: { slot: number; price: number }[];
  flow: FlowPoint[];
  completed: boolean;
}
interface Position {
  mint: string;
  entrySlot: number;
  entryPrice: number; // SOL per token unit, from the fill
  peakPrice: number;
  exitSent: boolean;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const cooldownUntil = new Map<string, number>();
let orderCounter = 0;
let startSlot = -1;

function priceOf(virtualSol: unknown, virtualToken: unknown): number {
  const sol = Number(virtualSol);
  const tok = Number(virtualToken);
  if (!Number.isFinite(sol) || !Number.isFinite(tok) || tok <= 0) return 0;
  return sol / tok;
}

function stateFor(mint: string, slot: number, price: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      firstSlot: slot,
      firstPrice: price,
      price,
      peakPrice: price,
      realSol: 0,
      lastTradeSlot: slot,
      prices: [],
      flow: [],
      completed: false,
    };
    mints.set(mint, s);
  }
  return s;
}

function pruneWindow(s: MintState, slot: number): void {
  const cutoff = slot - LOOKBACK_SLOTS;
  while (s.flow.length > 0 && s.flow[0].slot < cutoff) s.flow.shift();
  while (s.prices.length > 2 && s.prices[0].slot < cutoff) s.prices.shift();
}

// Score a mint as an entry candidate; returns order size in SOL or 0.
function entrySize(s: MintState, slot: number): number {
  if (s.completed || s.price <= 0) return 0;
  if (s.realSol < MIN_REAL_SOL || s.realSol > MAX_REAL_SOL) return 0;
  if (slot - s.lastTradeSlot > 12) return 0; // must still be active
  if (s.firstPrice > 0 && s.price / s.firstPrice > MAX_EXTENSION) return 0;
  if (s.peakPrice > 0 && s.price < s.peakPrice * (1 - MAX_PEAK_DRAWDOWN)) return 0;

  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const f of s.flow) {
    if (f.buySol > 0) {
      buys += 1;
      buySol += f.buySol;
      if (f.buyer) buyers.add(f.buyer);
    }
    sellSol += f.sellSol;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return 0;
  if (buySol < MIN_FLOW_RATIO * Math.max(sellSol, 0.05)) return 0;

  // Momentum: price now vs the oldest sample still inside the window.
  const base = s.prices.length > 0 ? s.prices[0].price : s.firstPrice;
  if (base <= 0 || s.price / base - 1 < MIN_MOMENTUM) return 0;

  const size = Math.min(TARGET_ORDER_SOL, s.realSol * RESERVE_FRACTION);
  return size >= MIN_ORDER_SOL ? size : 0;
}

function shouldExit(pos: Position, s: MintState, slot: number): boolean {
  if (s.completed) return true;
  const gain = pos.entryPrice > 0 ? s.price / pos.entryPrice - 1 : 0;
  if (gain >= TAKE_PROFIT) return true;
  if (gain <= STOP_LOSS) return true;
  if (
    pos.peakPrice > pos.entryPrice * (1 + TRAIL_ARM) &&
    s.price < pos.peakPrice * (1 - TRAIL_GIVEBACK)
  ) {
    return true;
  }
  // Flow reversal: sellers suddenly dominate the recent window.
  let buySol = 0;
  let sellSol = 0;
  for (const f of s.flow) {
    if (slot - f.slot <= 40) {
      buySol += f.buySol;
      sellSol += f.sellSol;
    }
  }
  if (sellSol > 0.6 && sellSol > 2.5 * Math.max(buySol, 0.02)) return true;
  if (slot - pos.entrySlot >= MAX_HOLD_SLOTS) return true;
  return false;
}

function handleBatch(msg: any): any[] {
  const slot: number = msg.slot ?? 0;
  if (startSlot < 0) startSlot = slot;
  const orders: any[] = [];

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (p > 0) stateFor(ev.mint, slot, p);
    } else if (ev.event === "CompleteEvent") {
      const s = mints.get(ev.mint);
      if (s) s.completed = true;
    } else if (ev.event === "TradeEvent") {
      const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (p <= 0) continue;
      const s = stateFor(ev.mint, slot, p);
      s.price = p;
      if (p > s.peakPrice) s.peakPrice = p;
      s.realSol = Number(ev.real_sol_reserves ?? 0) / LAMPORTS_PER_SOL;
      s.lastTradeSlot = slot;
      const sol = Number(ev.sol_amount ?? 0) / LAMPORTS_PER_SOL;
      s.flow.push({
        slot,
        buySol: ev.is_buy ? sol : 0,
        sellSol: ev.is_buy ? 0 : sol,
        buyer: ev.is_buy ? String(ev.user ?? "") : null,
      });
      s.prices.push({ slot, price: p });
      pruneWindow(s, slot);
    }
  }

  for (const mark of msg.marks ?? []) {
    const s = mints.get(mark.mint);
    if (!s) continue;
    const p = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (p > 0) {
      s.price = p;
      if (p > s.peakPrice) s.peakPrice = p;
    }
    const real = Number(mark.real_quote_reserves ?? 0) / LAMPORTS_PER_SOL;
    if (real > 0) s.realSol = real;
  }

  // Record fills so positions carry a real entry price.
  for (const fill of msg.fills ?? []) {
    if (fill.side === "buy") {
      pendingBuys.delete(fill.mint);
      if (fill.status === "filled") {
        const quote = Number(fill.quote_lamports ?? 0);
        const tokens = Number(fill.token_amount ?? 0);
        positions.set(fill.mint, {
          mint: fill.mint,
          entrySlot: slot,
          entryPrice: tokens > 0 ? quote / tokens : 0,
          peakPrice: 0,
          exitSent: false,
        });
      }
    } else if (fill.side === "sell" && fill.status === "filled") {
      positions.delete(fill.mint);
      cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
    } else if (fill.side === "sell") {
      const pos = positions.get(fill.mint);
      if (pos) pos.exitSent = false; // retry the exit next batch
    }
  }

  // Reconcile with the account snapshot (source of truth for holdings).
  const held = new Map<string, string>();
  for (const p of msg.account?.positions ?? []) {
    if (Number(p.token_amount ?? 0) > 0) held.set(p.mint, String(p.token_amount));
  }
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint) && !pendingBuys.has(mint)) positions.delete(mint);
  }

  // Exits first, so a freed slot can be reused in the same batch.
  for (const pos of positions.values()) {
    const s = mints.get(pos.mint);
    if (!s || pos.exitSent) continue;
    if (s.price > pos.peakPrice) pos.peakPrice = s.price;
    const tokens = held.get(pos.mint);
    if (tokens && shouldExit(pos, s, slot)) {
      pos.exitSent = true;
      orders.push({
        side: "sell",
        client_id: `x${orderCounter++}`,
        mint: pos.mint,
        token_amount: tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // Entries: rank candidates by recent buy volume, strongest first.
  const openCount = positions.size + pendingBuys.size;
  if (openCount < MAX_POSITIONS && orders.length < 8) {
    const candidates: { mint: string; size: number; heat: number }[] = [];
    for (const [mint, s] of mints) {
      if (positions.has(mint) || pendingBuys.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const size = entrySize(s, slot);
      if (size > 0) {
        let heat = 0;
        for (const f of s.flow) heat += f.buySol;
        candidates.push({ mint, size, heat });
      }
    }
    candidates.sort((a, b) => b.heat - a.heat || (a.mint < b.mint ? -1 : 1));
    let slotsLeft = MAX_POSITIONS - openCount;
    for (const c of candidates) {
      if (slotsLeft <= 0 || orders.length >= 8) break;
      pendingBuys.add(c.mint);
      slotsLeft -= 1;
      orders.push({
        side: "buy",
        client_id: `b${orderCounter++}`,
        mint: c.mint,
        quote_lamports: String(Math.floor(c.size * LAMPORTS_PER_SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  // Bound memory: drop stale mints we neither hold nor watch.
  if (mints.size > 4000) {
    for (const [mint, s] of mints) {
      if (!positions.has(mint) && slot - s.lastTradeSlot > 3000) mints.delete(mint);
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") return; // hello needs no reply; batches do
  if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // "done" needs no reply.
});
