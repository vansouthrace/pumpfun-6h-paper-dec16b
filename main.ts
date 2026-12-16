// Crowd-Gated Pyramid: a deterministic paper-trading bot for the pumpfun-replay
// template (6h forward window, 10 SOL paper capital, max 5 open positions, each
// buy capped at 1% of the coin's real SOL reserve, round trips on >= 20 coins).
//
// Most new pump.fun coins go to zero and fees (125 bps curve + tx fees) punish
// spray-and-pray. The only entries that make real money in this format are the
// rare coins where a crowd shows up early and keeps buying. So this bot:
//   1. probes small, only after a coin proves crowd demand (many distinct buyers,
//      buy volume dominating sell volume, price up but not yet parabolic);
//   2. pyramids into proven winners with repeated capped adds while flow holds;
//   3. harvests in stages (+80%, +200%) and trails the rest, so a mooner pays
//      for the many small probe losses;
//   4. cuts losers fast (hard stop, flow reversal, time stop) and rotates, which
//      is also how the 20-coin round-trip guardrail gets met.
//
// Self-contained: speaks agent-fun/replay/v2 directly (one JSON line per batch on
// stdin, one reply line on stdout). No clock, no randomness, no network, no env
// reads, so the two graded executions produce byte-identical action logs.

import { createInterface } from 'node:readline';

type AnyObj = Record<string, any>;

const SOL = 1_000_000_000n;
const PROBE_LAMPORTS = 220_000_000n; // 0.22 SOL first bite (capped by reserve rule)
const MIN_BUY = 25_000_000n; // 0.025 SOL: comfortably above the 0.01 round-trip floor
const MAX_ADDS = 7;
const ADD_MIN_GAP_SLOTS = 120;
const HARD_STOP = -0.38;
const TIME_STOP_SLOTS = 2200; // ~15 min: no follow-through, rotate out
const TRAIL_ARM = 0.6; // trailing exit arms at +60%
const TRAIL_GIVEBACK = 0.38; // sell the rest after a 38% fall from peak value
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2500;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  price0: number; // virtual quote/token at creation
  price: number; // latest virtual quote/token
  realQuote: bigint;
  buyers: Set<string>;
  buyerVol: Map<string, number>;
  creatorSold: number;
  buyVol: number;
  sellVol: number;
  trades: number;
  ticks: TradeTick[]; // recent flow, capped
  complete: boolean;
  decided: boolean; // already probed once (never re-probe a coin we exited)
  entrySlot: number;
  adds: number;
  lastAddSlot: number;
  peakValueRatio: number; // peak mark value / cost
  harvested1: boolean;
  harvested2: boolean;
}

let hello: AnyObj | null = null;
let cash = 0n;
let firstSlot = -1;
let orderCounter = 0;
const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, string>(); // client_id -> mint
const pendingMints = new Set<string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: slot,
      creator: '',
      price0: 0,
      price: 0,
      realQuote: 0n,
      buyers: new Set(),
      buyerVol: new Map(),
      creatorSold: 0,
      buyVol: 0,
      sellVol: 0,
      trades: 0,
      ticks: [],
      complete: false,
      decided: false,
      entrySlot: -1,
      adds: 0,
      lastAddSlot: -1,
      peakValueRatio: 0,
      harvested1: false,
      harvested2: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function maxBuy(c: Coin): bigint {
  const bps = BigInt(hello?.caps?.max_order_bps_of_real_reserve ?? 100);
  return (c.realQuote * bps) / 10_000n;
}

function markValue(c: Coin, tokens: bigint): number {
  // tokens are 6-decimal units; price is lamports per raw token unit scaled by
  // reserves ratio, so value = tokens * virtualQuote / virtualToken. We track
  // price = virtualQuote / virtualToken as a float; magnitudes are safe here.
  return Number(tokens) * c.price;
}

function recentFlow(c: Coin, slot: number, windowSlots: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const users = new Set<string>();
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const t = c.ticks[i];
    if (slot - t.slot > windowSlots) break;
    if (t.buy) {
      buy += t.sol;
      users.add(t.user);
    } else {
      sell += t.sol;
    }
  }
  return { buy, sell, buyers: users.size };
}

function equityEstimate(): number {
  let eq = Number(cash);
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) eq += markValue(c, pos.tokens);
  }
  return eq;
}

function decide(slot: number): AnyObj[] {
  const orders: AnyObj[] = [];
  if (!hello) return orders;
  const caps = hello.caps ?? {};
  const maxOrders = Math.min(caps.max_orders_per_batch ?? 16, 16);
  const maxPositions = caps.max_open_positions ?? 5;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const txFee = BigInt(hello.fees?.base_fee_lamports ?? '5000')
    + BigInt(hello.fees?.priority_fee_lamports ?? '100000');

  const push = (o: AnyObj): boolean => {
    if (orders.length >= maxOrders) return false;
    o.client_id = `o${++orderCounter}`;
    orders.push(o);
    pending.set(o.client_id, o.mint);
    pendingMints.add(o.mint);
    return true;
  };

  // ---- exits and harvests on held coins ----
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    const value = markValue(c, pos.tokens);
    const cost = Number(pos.cost);
    if (cost <= 0) continue;
    const ratio = value / cost;
    if (ratio > c.peakValueRatio) c.peakValueRatio = ratio;
    const ret = ratio - 1;
    const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const flow = recentFlow(c, slot, 600);
    const flowDead = heldSlots > 500 && flow.buy < flow.sell * 0.7 && ret < 0.25;

    let sellTokens: bigint | null = null;
    if (ret <= HARD_STOP) sellTokens = pos.tokens;
    else if (c.peakValueRatio - 1 >= TRAIL_ARM && ratio <= c.peakValueRatio * (1 - TRAIL_GIVEBACK)) sellTokens = pos.tokens;
    else if (heldSlots >= TIME_STOP_SLOTS && ret < 0.12) sellTokens = pos.tokens;
    else if (flowDead) sellTokens = pos.tokens;
    else if (!c.harvested2 && ret >= 2.0) {
      sellTokens = (pos.tokens * 45n) / 100n;
      c.harvested2 = true;
    } else if (!c.harvested1 && ret >= 0.8) {
      sellTokens = (pos.tokens * 32n) / 100n;
      c.harvested1 = true;
    }
    if (sellTokens !== null && sellTokens > 0n) {
      push({ side: 'sell', mint, token_amount: sellTokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // ---- pyramid adds into proven winners ----
  const eq = equityEstimate();
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || c.complete || pendingMints.has(mint) || c.adds >= MAX_ADDS) continue;
    if (slot - c.lastAddSlot < ADD_MIN_GAP_SLOTS) continue;
    const ratio = Number(pos.cost) > 0 ? markValue(c, pos.tokens) / Number(pos.cost) : 0;
    if (ratio < 1.35) continue; // only add to strength
    const flow = recentFlow(c, slot, 600);
    if (flow.buy < flow.sell * 1.6 || flow.buyers < 3) continue;
    const cap = maxBuy(c);
    // Ladder: each add is bigger, funded by the position's own proof, but never
    // more than ~18% of equity in one capped bite.
    let amount = BigInt(Math.floor(Number(PROBE_LAMPORTS) * Math.pow(1.55, c.adds + 1)));
    const eqCap = BigInt(Math.floor(eq * 0.18));
    if (amount > eqCap) amount = eqCap;
    if (amount > cap) amount = cap;
    if (amount < MIN_BUY) continue;
    if (cash - amount < txFee * 4n) continue;
    if (push({ side: 'buy', mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS })) {
      c.adds += 1;
      c.lastAddSlot = slot;
      cash -= amount + txFee; // reserve locally until the fill reports back
    }
  }

  // ---- fresh probes: crowd-gated entries ----
  // Guardrail pacing: 20 distinct round-tripped coins. As the 6h window passes
  // with too few, loosen the gate in steps (smaller probes, faster rotation).
  const covered = new Set([...roundTripped, ...boughtMints]).size;
  const urgency = covered >= 20 ? 0 : elapsed > 38_000 ? 3 : elapsed > 24_000 ? 2 : elapsed > 12_000 ? 1 : 0;
  const minBuyers = [8, 7, 5, 3][urgency];
  const minTrades = [14, 11, 8, 5][urgency];
  // Equity ladder: once harvested wins have grown the bankroll past the starting
  // 10 SOL, probes scale up with it (the reserve cap still binds every bite);
  // after losses they shrink, so a cold streak cannot bleed the guardrail away.
  const ladder = Math.max(0.6, Math.min(2.2, eq / Number(10n * SOL)));
  const probeSize = urgency >= 2
    ? 60_000_000n
    : BigInt(Math.floor(Number(PROBE_LAMPORTS) * ladder));

  let slotsFree = maxPositions - positions.size
    - [...pendingMints].filter((m) => !positions.has(m)).length;
  if (slotsFree > 0) {
    const cands: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (c.decided || c.complete || positions.has(c.mint) || pendingMints.has(c.mint)) continue;
      const age = slot - c.createdSlot;
      if (age < 0 || age > 3600) continue; // crowd must show up early
      if (c.buyers.size < minBuyers || c.trades < minTrades) continue;
      if (c.price0 <= 0 || c.price <= 0) continue;
      const multiple = c.price / c.price0;
      if (multiple < 1.12 || multiple > 4.5) continue; // proven, not parabolic
      if (c.buyVol < c.sellVol * 2.2 + 1.5) continue; // SOL volumes, buy-dominated
      // Concentration guard: a "crowd" that is really one wallet wash-buying, or a
      // creator already dumping into the pump, is the classic rug shape. Skip both.
      let topBuyer = 0;
      for (const v of c.buyerVol.values()) if (v > topBuyer) topBuyer = v;
      if (c.buyVol > 0 && topBuyer / c.buyVol > 0.45) continue;
      if (c.creatorSold > 0.35) continue;
      const flow = recentFlow(c, slot, 900);
      if (flow.buy < flow.sell * 1.5 || flow.buyers < Math.max(3, minBuyers - 3)) continue;
      if (maxBuy(c) < MIN_BUY) continue;
      const score = c.buyers.size * 2 + Math.min(20, c.buyVol) + multiple * 3 - age / 600;
      cands.push({ c, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of cands) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      let amount = probeSize;
      const cap = maxBuy(c);
      if (amount > cap) amount = cap;
      // Keep a cash buffer so adds and exits never starve on tx fees.
      if (cash - amount < SOL / 2n) amount = cash - SOL / 2n;
      if (amount < MIN_BUY) continue;
      if (push({ side: 'buy', mint: c.mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS })) {
        c.decided = true;
        c.entrySlot = slot;
        c.lastAddSlot = slot;
        cash -= amount + txFee;
        slotsFree -= 1;
      }
    }
  }
  return orders;
}

function applyBatch(batch: AnyObj): void {
  const slot = batch.slot as number;
  if (firstSlot < 0) firstSlot = slot;
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = coin(e.mint, slot);
      c.createdSlot = slot;
      c.creator = e.creator ?? e.user ?? '';
      const vt = Number(BigInt(e.virtual_token_reserves ?? '0'));
      const vq = Number(BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0'));
      if (vt > 0 && vq > 0) {
        c.price0 = vq / vt;
        c.price = c.price0;
      }
      c.realQuote = 0n;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint, slot);
      const vt = Number(BigInt(e.virtual_token_reserves ?? '0'));
      const vq = Number(BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0'));
      if (vt > 0 && vq > 0) {
        c.price = vq / vt;
        if (c.price0 <= 0) c.price0 = c.price;
      }
      c.realQuote = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
      c.trades += 1;
      const sol = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / 1e9;
      if (e.is_buy) {
        c.buyVol += sol;
        if (e.user) {
          c.buyers.add(e.user);
          c.buyerVol.set(e.user, (c.buyerVol.get(e.user) ?? 0) + sol);
        }
      } else {
        c.sellVol += sol;
        if (e.user && c.creator && e.user === c.creator) c.creatorSold += sol;
      }
      c.ticks.push({ slot, buy: !!e.is_buy, sol, user: e.user ?? '' });
      if (c.ticks.length > 160) c.ticks.splice(0, c.ticks.length - 160);
    } else if (e.event === 'CompleteEvent') {
      coin(e.mint, slot).complete = true;
    }
  }
  for (const mark of batch.marks ?? []) {
    const c = coin(mark.mint, slot);
    const vt = Number(BigInt(mark.virtual_token_reserves ?? '0'));
    const vq = Number(BigInt(mark.virtual_quote_reserves ?? '0'));
    if (vt > 0 && vq > 0) c.price = vq / vt;
    c.realQuote = BigInt(mark.real_quote_reserves ?? '0');
  }
  for (const fill of batch.fills ?? []) {
    const mint = pending.get(fill.client_id) ?? fill.mint;
    pending.delete(fill.client_id);
    if (mint) pendingMints.delete(mint);
    if (fill.status === 'filled' && fill.side === 'buy') boughtMints.add(fill.mint);
    if (fill.status === 'filled' && fill.side === 'sell' && boughtMints.has(fill.mint)) {
      roundTripped.add(fill.mint);
    }
    if (fill.status === 'rejected' && fill.side === 'buy') {
      const c = coins.get(fill.mint);
      if (c && !positions.has(fill.mint)) c.decided = false; // may retry if still gated-in
    }
  }
  const account = batch.account ?? {};
  cash = BigInt(account.cash_lamports ?? '0');
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    seen.add(p.mint);
    positions.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports ?? '0') });
    const c = coin(p.mint, slot);
    if (c.entrySlot < 0) c.entrySlot = slot;
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) positions.delete(mint);
  }
  // Bound memory: forget stale undecided coins nobody bought.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && slot - c.createdSlot > 7200) coins.delete(mint);
      if (coins.size <= 3000) break;
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: AnyObj;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg;
    cash = BigInt(msg.capital?.lamports ?? '0');
    return;
  }
  if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg.slot);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  // done: no reply
});
