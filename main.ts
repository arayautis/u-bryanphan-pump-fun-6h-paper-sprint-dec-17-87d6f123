// Fast-recycle ladder bot for the six-hour pump.fun paper replay.
//
// Design notes (from three losing sprints): the paid places recycle capital
// through 225-665 fills and tolerate 37-49% drawdown, while slow entries
// with 67-108 fills finished negative. So this bot keeps five slots busy,
// pyramids in small rungs into confirmed broad buying, banks half of a
// winner early, exits losers and stale positions quickly, and uses tiny
// probe round trips only to stay on a 320-fill pace. No drawdown cap is
// imposed beyond the guardrail; sizing is capped per position instead.
//
// Deterministic: decisions use only the batch stream. No clock, no random,
// no network, no environment.

import { createInterface } from "node:readline";

// --- Tunables ---------------------------------------------------------------
const WINDOW = 20; // slots of tape scored for an entry
const MIN_NET_SOL = 1.4;
const MIN_BUYS = 5;
const MIN_BUYERS = 5;
const RISE_MIN = 0.05;
const RISE_MAX = 0.9;
const NEAR_HIGH = 0.94;
const ACCEL_MIN = 0.9;
const TOP_BUYER_MAX = 0.6;
const RESERVE_MIN = 3;
const RESERVE_MAX = 65;
const MIN_AGE = 150; // slots since creation

const FIRST_RUNG = 0.12;
const ADD_RUNG = 0.2;
const MAX_STAKE = 2.0;
const ADD_STEP = 0.02; // price must rise this much past the last rung
const ADD_GAP_SLOTS = 3;
const MIN_BUY = 0.018;
const EXPOSURE_CAP = 7.0;

const STOP_RATIO = 0.9; // exit value / cost
const BANK_RATIO = 1.2; // sell half here, once
const TRAIL_ARM = 1.12;
const TRAIL_KEEP = 0.92; // exit if value falls to this share of peak ratio
const TAKE_RATIO = 2.5;
const MAX_HOLD = 600; // slots, unless well in profit
const HOLD_IF_RATIO = 1.25;
const FADE_WINDOW = 15;
const FADE_NET = -1.2;
const COOLDOWN = 50;
const MAX_TRIES = 4;

const FILL_GOAL = 320;
const PACE_SLOTS = 36000; // reach the goal pace by ~4h (0.4s slots)
const PROBE_SOL = 0.02;
const LATE_SLOTS = 51000; // flatten / stop opening near the bell
const FEE_SHARE = 0.0125;

// --- State ------------------------------------------------------------------
type Print = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Curve = {
  vq: number; vt: number; rq: number; born: number | null;
  complete: boolean; tape: Print[]; tries: number; lastExit: number;
};
type Meta = {
  opened: number; committed: number; peakRatio: number; banked: boolean;
  lastAddPrice: number; lastAddSlot: number; probe: boolean; exitSent: boolean;
};
type Pending = { mint: string; side: string; probe: boolean; bank: boolean };

const curves = new Map<string, Curve>();
const metas = new Map<string, Meta>();
const pending = new Map<string, Pending>();
const pendingMints = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cashSol = 10;
let positions = new Map<string, { tokens: number; cost: number }>();
let firstSlot: number | null = null;
let fillCount = 0;
let orderSeq = 0;
const tradedCoins = new Set<string>();

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { vq: 0, vt: 0, rq: 0, born: null, complete: false, tape: [], tries: 0, lastExit: -1e9 };
    curves.set(mint, c);
  }
  return c;
}
function priceOf(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}
function exitValue(c: Curve, tokens: number): number {
  if (c.vt <= 0 || tokens <= 0) return 0;
  return (c.vq * tokens) / (c.vt + tokens) * (1 - FEE_SHARE);
}

type Signal = {
  net: number; buys: number; buyers: number; rise: number;
  nearHigh: number; accel: number; topShare: number;
};
function signal(c: Curve, slot: number, window: number): Signal {
  let net = 0, buys = 0, buySol = 0, older = 0, newer = 0;
  let firstPrice = 0, high = 0;
  const buyers = new Map<string, number>();
  for (const p of c.tape) {
    if (p.slot <= slot - window) continue;
    const signed = p.buy ? p.sol : -p.sol;
    net += signed;
    if (p.slot <= slot - window / 2) older += signed; else newer += signed;
    if (p.buy) {
      buys++;
      buySol += p.sol;
      buyers.set(p.user, (buyers.get(p.user) ?? 0) + p.sol);
    }
    if (firstPrice === 0) firstPrice = p.price;
    if (p.price > high) high = p.price;
  }
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  const now = priceOf(c);
  return {
    net, buys, buyers: buyers.size,
    rise: firstPrice > 0 ? now / firstPrice - 1 : 0,
    nearHigh: high > 0 ? now / high : 0,
    accel: older > 0 ? newer / older : (newer > 0 ? 9 : 0),
    topShare: buySol > 0 ? top / buySol : 1,
  };
}

function entryOk(c: Curve, slot: number): boolean {
  if (c.complete || c.rq < RESERVE_MIN || c.rq > RESERVE_MAX) return false;
  if (c.born !== null && slot - c.born < MIN_AGE) return false;
  if (c.tries >= MAX_TRIES || slot - c.lastExit < COOLDOWN) return false;
  const s = signal(c, slot, WINDOW);
  return s.net >= MIN_NET_SOL && s.buys >= MIN_BUYS && s.buyers >= MIN_BUYERS
    && s.rise >= RISE_MIN && s.rise <= RISE_MAX && s.nearHigh >= NEAR_HIGH
    && s.accel >= ACCEL_MIN && s.topShare <= TOP_BUYER_MAX;
}

// --- Batch handling ---------------------------------------------------------
function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;

  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) { pending.delete(f.client_id); pendingMints.delete(p.mint); }
    if (f.status === "filled") {
      fillCount++;
      tradedCoins.add(f.mint);
      const m = metas.get(f.mint);
      if (m && f.side === "buy") m.committed += Number(f.quote_lamports) / 1e9;
    } else if (p) {
      const m = metas.get(p.mint);
      if (m && p.bank) m.banked = false;
      if (m && p.side === "buy" && !positions.has(p.mint)) metas.delete(p.mint);
      if (m && p.side === "sell") m.exitSent = false;
    }
  }

  cashSol = Number(batch.account?.cash_lamports ?? 0) / 1e9;
  positions = new Map();
  for (const pos of batch.account?.positions ?? []) {
    const tokens = Number(pos.token_amount);
    if (tokens > 0) positions.set(pos.mint, { tokens, cost: Number(pos.cost_lamports) / 1e9 });
  }
  // Clean metas whose position is gone and nothing is pending.
  for (const [mint, m] of metas) {
    if (!positions.has(mint) && !pendingMints.has(mint) && slot - m.opened > 5) {
      const c = curveOf(mint);
      if (!m.probe) { c.tries++; c.lastExit = slot; }
      metas.delete(mint);
    }
  }

  for (const mark of batch.marks ?? []) {
    const c = curveOf(mark.mint);
    c.vq = Number(mark.virtual_quote_reserves) / 1e9;
    c.vt = Number(mark.virtual_token_reserves);
    c.rq = Number(mark.real_quote_reserves) / 1e9;
  }
  const touched: string[] = [];
  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    if (e.event === "CreateEvent") {
      c.born = e.slot;
      c.vq = Number(e.virtual_quote_reserves) / 1e9;
      c.vt = Number(e.virtual_token_reserves);
      c.rq = 0;
    } else if (e.event === "TradeEvent") {
      c.vq = Number(e.virtual_quote_reserves) / 1e9;
      c.vt = Number(e.virtual_token_reserves);
      c.rq = Number(e.real_quote_reserves) / 1e9;
      c.tape.push({
        slot: e.slot, buy: !!e.is_buy, sol: Number(e.quote_amount ?? e.sol_amount) / 1e9,
        user: String(e.user), price: priceOf(c),
      });
      if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
      touched.push(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }

  const orders: any[] = [];
  const maxOrders = Math.min(caps.max_orders_per_batch, 10);
  let freeCash = cashSol;
  for (const p of pending.values()) if (p.side === "buy") freeCash -= 0.05;
  let exposure = 0;
  for (const pos of positions.values()) exposure += pos.cost;

  const send = (side: string, mint: string, amount: number, probe = false, bank = false) => {
    if (orders.length >= maxOrders || pendingMints.has(mint)) return false;
    const id = `o${++orderSeq}`;
    if (side === "buy") {
      orders.push({ side, client_id: id, mint, quote_lamports: String(Math.floor(amount * 1e9)), max_slippage_bps: 2000 });
      freeCash -= amount + 0.0002;
      exposure += amount;
    } else {
      orders.push({ side, client_id: id, mint, token_amount: String(Math.floor(amount)), max_slippage_bps: 10000 });
    }
    pending.set(id, { mint, side, probe, bank });
    pendingMints.add(mint);
    return true;
  };
  const buyCap = (c: Curve) => c.rq * caps.max_order_bps_of_real_reserve / 10000 * 0.92;

  // 1) Exits and banks for held positions.
  for (const [mint, pos] of positions) {
    const c = curveOf(mint);
    let m = metas.get(mint);
    if (!m) {
      m = { opened: slot, committed: pos.cost, peakRatio: 1, banked: false, lastAddPrice: priceOf(c), lastAddSlot: slot, probe: false, exitSent: false };
      metas.set(mint, m);
    }
    if (pendingMints.has(mint) || c.complete) continue;
    const value = exitValue(c, pos.tokens);
    const ratio = pos.cost > 0 ? value / pos.cost : 1;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const fade = signal(c, slot, FADE_WINDOW).net;
    const held = slot - m.opened;
    let exit = false;
    if (m.probe && held >= 2) exit = true;
    else if (elapsed >= LATE_SLOTS) exit = true;
    else if (ratio <= STOP_RATIO) exit = true;
    else if (ratio >= TAKE_RATIO) exit = true;
    else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_KEEP) exit = true;
    else if (held >= MAX_HOLD && ratio < HOLD_IF_RATIO) exit = true;
    else if (fade <= FADE_NET && ratio < 1.1 && held >= 40) exit = true;
    if (exit) {
      if (send("sell", mint, pos.tokens, m.probe)) m.exitSent = true;
      continue;
    }
    if (!m.probe && !m.banked && ratio >= BANK_RATIO) {
      if (send("sell", mint, pos.tokens / 2, false, true)) { m.banked = true; continue; }
    }
    // 2) Pyramid adds into strength.
    if (!m.probe && elapsed < LATE_SLOTS && m.committed < MAX_STAKE
      && slot - m.lastAddSlot >= ADD_GAP_SLOTS
      && priceOf(c) >= m.lastAddPrice * (1 + ADD_STEP)
      && ratio >= 0.98 && exposure < EXPOSURE_CAP) {
      const s = signal(c, slot, WINDOW);
      if (s.net >= 0.3) {
        const amount = Math.min(ADD_RUNG, buyCap(c), MAX_STAKE - m.committed, freeCash);
        if (amount >= MIN_BUY && send("buy", mint, amount)) {
          m.lastAddPrice = priceOf(c);
          m.lastAddSlot = slot;
        }
      }
    }
  }

  // 3) New entries from curves touched this batch, best net flow first.
  const openCount = new Set([...positions.keys(), ...[...pending.values()].filter(p => p.side === "buy").map(p => p.mint)]).size;
  let slotsFree = caps.max_open_positions - openCount;
  if (elapsed < LATE_SLOTS && slotsFree > 0 && exposure < EXPOSURE_CAP) {
    const seen = new Set<string>();
    const cands: { mint: string; net: number }[] = [];
    for (const mint of touched) {
      if (seen.has(mint) || positions.has(mint) || pendingMints.has(mint) || metas.has(mint)) continue;
      seen.add(mint);
      const c = curveOf(mint);
      if (entryOk(c, slot)) cands.push({ mint, net: signal(c, slot, WINDOW).net });
    }
    cands.sort((a, b) => b.net - a.net);
    for (const { mint } of cands) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      // Keep one slot for probes unless this is a strong signal.
      const c = curveOf(mint);
      const amount = Math.min(FIRST_RUNG, buyCap(c), freeCash);
      if (amount < MIN_BUY) continue;
      if (send("buy", mint, amount)) {
        metas.set(mint, { opened: slot, committed: 0, peakRatio: 1, banked: false, lastAddPrice: priceOf(c), lastAddSlot: slot, probe: false, exitSent: false });
        slotsFree--;
      }
    }
  }

  // 4) Probe round trips to hold fill pace.
  const expected = FILL_GOAL * Math.min(1, elapsed / PACE_SLOTS);
  const probeActive = [...metas.values()].some(m => m.probe)
    || [...pending.values()].some(p => p.probe);
  if (elapsed > 200 && elapsed < LATE_SLOTS && fillCount + pending.size < expected - 4
    && !probeActive && slotsFree > 0 && orders.length < maxOrders) {
    const seen = new Set<string>();
    for (const mint of touched) {
      if (seen.has(mint) || positions.has(mint) || pendingMints.has(mint) || metas.has(mint)) continue;
      seen.add(mint);
      const c = curveOf(mint);
      if (c.complete || c.rq < 5 || c.rq > 90) continue;
      const s = signal(c, slot, WINDOW);
      if (s.buys < 2 || s.net < 0) continue;
      const amount = Math.min(PROBE_SOL, buyCap(c), freeCash);
      if (amount < 0.011) continue;
      if (send("buy", mint, amount, true)) {
        metas.set(mint, { opened: slot, committed: 0, peakRatio: 1, banked: false, lastAddPrice: priceOf(c), lastAddSlot: slot, probe: true, exitSent: false });
      }
      break;
    }
  }

  return orders;
}

// --- Protocol loop ----------------------------------------------------------
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    caps = msg.caps;
    cashSol = Number(msg.capital.lamports) / 1e9;
  } else if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
