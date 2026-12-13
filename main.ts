// Pump.fun Paper Sprint bot: aggressive momentum pyramiding with trailing exits.
// Wire protocol agent-fun/replay/v2: read hello, then one batch per slot, reply orders.
// Deterministic: no clock, no env, no Math.random. All decisions from batch data only.

const SOL = 1_000_000_000;

// ---- tunable parameters (v5: creator-signal runner concentration) ----
// v1..v4 all lost ~-6..-10 SOL: generic momentum/dip/sniper/free-option churn dies
// to fees and adverse selection. Aggregate dev stats: at the moment a curve's real
// reserve crosses ~10 SOL, coins whose creator bought a SMALL amount (0-1 SOL, skin
// in the game but not a bundle dump) reach 40 SOL real ~40% of the time vs ~21% base,
// median max-price multiple ~2x. v5 concentrates on those runners, pyramids as the
// reserve grows, trails wide, cuts losers, protects the 50% drawdown guardrail.
const P = {
  entryMinRealSol: 3.0,
  entryMaxRealSol: 40.0,
  entryMaxAgeSlots: 1500,
  creatorBuyMax: 1.0,       // creator bought more than this = bundle, skip
  maxBuyers: 50,
  minBuyShare: 0.50,
  crashFloor: -0.12,
  addMaxRealSol: 86.0,
  maxPosFrac: 0.50,
  buyEquityFrac: 0.14,
  trailStop: 0.22,
  trailArmPnl: 0.40,
  hardStop: 0.30,
  takeProfit: 2.5,
  timeStopSlots: 1500,
  timeStopMinPnl: 0.10,
  cooldownSlots: 400,
  buySlippageBps: 1500,
  tpSlippageBps: 3000,
  stopSlippageBps: 10000,
  maxOrders: 15,
};

type Curve = {
  mint: string;
  vTok: bigint; vQuote: bigint; rTok: bigint; rQuote: bigint;
  complete: boolean;
  createdSlot: number | null;
  firstSeenSlot: number;
  // sampled price history: [slot, price]
  hist: Array<[number, number]>;
  // recent flow window aggregates, decayed lazily
  flowSlot: number; buyVol: number; sellVol: number; nBuy: number; nSell: number;
  lastTradeSlot: number;
  creator: string | null;
  creatorBought: number;
  creatorSold: boolean;
  buyers: Set<string>;
};

type PosInfo = {
  entrySlot: number;
  peakPrice: number;
  lastBuySlot: number;
};

const curves = new Map<string, Curve>();
const posInfo = new Map<string, PosInfo>();
const cooldownUntil = new Map<string, number>();
const pendingBuyMints = new Set<string>();
const pendingSellMints = new Set<string>();
const pendingById = new Map<string, { side: string; mint: string }>();
let cash = 10 * SOL;
let positions = new Map<string, { tokens: bigint; cost: number }>();
let maxOpen = 5;
let maxOrderBps = 100;
let orderSeq = 0;
let peakEquity = 10 * SOL;
let curSlot = 0;

function priceOf(c: Curve): number {
  if (c.vTok === 0n) return 0;
  return Number(c.vQuote) / Number(c.vTok);
}
function realSol(c: Curve): number { return Number(c.rQuote) / SOL; }

// estimated SOL proceeds (lamports, before fees) selling `tokens` into the curve
function sellValue(c: Curve, tokens: bigint): number {
  if (tokens === 0n || c.vTok === 0n) return 0;
  const t = Number(tokens);
  return (Number(c.vQuote) * t) / (Number(c.vTok) + t);
}

function retOver(c: Curve, slots: number): number | null {
  const h = c.hist;
  if (h.length < 2) return null;
  const nowP = h[h.length - 1][1];
  const target = curSlot - slots;
  // oldest sample at or before target, else earliest sample if it is old enough
  let base: number | null = null;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i][0] <= target) { base = h[i][1]; break; }
  }
  if (base === null) {
    if (curSlot - h[0][0] < slots * 0.5) return null;
    base = h[0][1];
  }
  if (base <= 0) return null;
  return nowP / base - 1;
}

function decayFlow(c: Curve): void {
  const dt = curSlot - c.flowSlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 60); // 60-slot half-life
  c.buyVol *= f; c.sellVol *= f; c.nBuy *= f; c.nSell *= f;
  c.flowSlot = curSlot;
}

function getCurve(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, vTok: 0n, vQuote: 0n, rTok: 0n, rQuote: 0n, complete: false,
      createdSlot: null, firstSeenSlot: curSlot, hist: [], flowSlot: curSlot,
      buyVol: 0, sellVol: 0, nBuy: 0, nSell: 0, lastTradeSlot: -1,
      creator: null, creatorBought: 0, creatorSold: false, buyers: new Set<string>(),
    };
    curves.set(mint, c);
  }
  return c;
}

function equity(): number {
  let eq = cash;
  for (const [mint, p] of positions) {
    const c = curves.get(mint);
    if (c) eq += sellValue(c, p.tokens) * 0.985;
  }
  return eq;
}

function decide(batch: any): any[] {
  curSlot = batch.slot;
  const orders: any[] = [];

  // ---- fold fills / account ----
  for (const f of batch.fills ?? []) {
    const pend = pendingById.get(f.client_id);
    if (pend) {
      pendingById.delete(f.client_id);
      if (pend.side === 'buy') pendingBuyMints.delete(pend.mint);
      else pendingSellMints.delete(pend.mint);
    }
  }
  cash = Number(BigInt(batch.account.cash_lamports));
  const newPos = new Map<string, { tokens: bigint; cost: number }>();
  for (const p of batch.account.positions ?? []) {
    const t = BigInt(p.token_amount);
    if (t > 0n) newPos.set(p.mint, { tokens: t, cost: Number(BigInt(p.cost_lamports)) });
  }
  // positions that vanished (sold / completed / flattened): start cooldown
  for (const mint of positions.keys()) {
    if (!newPos.has(mint)) {
      posInfo.delete(mint);
      cooldownUntil.set(mint, curSlot + P.cooldownSlots);
    }
  }
  positions = newPos;

  // ---- fold marks ----
  for (const m of batch.marks ?? []) {
    const c = getCurve(m.mint);
    c.vTok = BigInt(m.virtual_token_reserves);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.rTok = BigInt(m.real_token_reserves);
    c.rQuote = BigInt(m.real_quote_reserves);
  }

  // ---- fold events, aggregate this batch's flow per mint ----
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = getCurve(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      if (e.creator) c.creator = e.creator;
      c.vTok = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.rTok = BigInt(e.real_token_reserves);
      c.rQuote = 0n;
    } else if (e.event === 'TradeEvent') {
      c.vTok = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.rTok = BigInt(e.real_token_reserves);
      c.rQuote = BigInt(e.real_quote_reserves);
      decayFlow(c);
      const amt = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / SOL;
      if (!c.creator && e.creator) c.creator = e.creator;
      if (e.is_buy) {
        c.buyVol += amt; c.nBuy += 1;
        if (c.buyers.size < 500) c.buyers.add(e.user);
        if (e.user === c.creator) c.creatorBought += amt;
      } else {
        c.sellVol += amt; c.nSell += 1;
        if (e.user === c.creator) c.creatorSold = true;
      }
      c.lastTradeSlot = e.slot;
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  // sample prices for touched + held mints
  for (const mint of touched) {
    const c = curves.get(mint)!;
    const p = priceOf(c);
    if (p > 0) {
      const h = c.hist;
      if (h.length && h[h.length - 1][0] === curSlot) h[h.length - 1][1] = p;
      else h.push([curSlot, p]);
      if (h.length > 400) h.splice(0, h.length - 400);
    }
  }
  for (const mint of positions.keys()) {
    const c = curves.get(mint);
    if (!c) continue;
    const p = priceOf(c);
    if (p <= 0) continue;
    let info = posInfo.get(mint);
    if (!info) {
      info = { entrySlot: curSlot, peakPrice: p, lastBuySlot: curSlot };
      posInfo.set(mint, info);
    }
    if (p > info.peakPrice) info.peakPrice = p;
  }

  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const sizeScale = drawdown > 0.35 ? 0.4 : 1.0; // protect the 50% drawdown guardrail

  const push = (o: any) => {
    if (orders.length >= P.maxOrders) return false;
    o.client_id = 'o' + (++orderSeq);
    orders.push(o);
    pendingById.set(o.client_id, { side: o.side, mint: o.mint });
    if (o.side === 'buy') pendingBuyMints.add(o.mint);
    else pendingSellMints.add(o.mint);
    return true;
  };

  // ---- exits first: free slots and cash for rotation ----
  let sellingCount = 0;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    const info = posInfo.get(mint);
    if (!c || c.complete || pendingSellMints.has(mint)) continue;
    const p = priceOf(c);
    if (p <= 0) continue;
    const estPnl = pos.cost > 0 ? (sellValue(c, pos.tokens) * 0.985) / pos.cost - 1 : 0;
    const fromPeak = info && info.peakPrice > 0 ? p / info.peakPrice - 1 : 0;
    const rShort = retOver(c, 40) ?? 0;
    const held = info ? curSlot - info.entrySlot : 0;
    let sellSlip = -1;
    if (estPnl >= P.takeProfit) sellSlip = P.tpSlippageBps;            // bank a multi-x
    if (estPnl >= P.trailArmPnl && fromPeak <= -P.trailStop) sellSlip = 3000;
    if (held > P.timeStopSlots && estPnl < P.timeStopMinPnl) sellSlip = 3000; // stale
    if (realSol(c) > 88) sellSlip = 3000;                              // near migration, bank it
    if (estPnl <= -P.hardStop) sellSlip = P.stopSlippageBps;           // hard stop pays up
    if (sellSlip >= 0) {
      if (push({ side: 'sell', mint, token_amount: pos.tokens.toString(), max_slippage_bps: sellSlip })) sellingCount++;
    }
  }

  // ---- score candidates touched recently ----
  type Cand = { c: Curve; score: number; rShort: number; rLong: number };
  const cands: Cand[] = [];
  for (const mint of touched) {
    const c = curves.get(mint)!;
    if (c.complete || c.creatorSold) continue;
    const rs = realSol(c);
    decayFlow(c);
    const totVol = c.buyVol + c.sellVol;
    if (totVol <= 0) continue;
    const buyShare = c.buyVol / totVol;
    const rShort = retOver(c, 40) ?? 0;
    const rLong = retOver(c, 200) ?? 0;
    if (rShort < P.crashFloor) continue;
    const held = positions.has(mint);
    if (held) {
      if (rs > P.addMaxRealSol) continue;
      if (buyShare < 0.45) continue;
      if (rShort < -0.03) continue; // only pyramid into strength, not into a slide
      const pos = positions.get(mint)!;
      const estPnl = pos.cost > 0 ? (sellValue(c, pos.tokens) * 0.985) / pos.cost - 1 : 0;
      if (estPnl < -0.15) continue; // never average down a loser
    } else {
      if (rs < P.entryMinRealSol || rs > P.entryMaxRealSol) continue;
      const born = c.createdSlot ?? c.firstSeenSlot;
      if (curSlot - born > P.entryMaxAgeSlots) continue;
      if (c.creatorBought > P.creatorBuyMax || c.creatorBought <= 0.03) continue; // need small creator skin
      if (c.buyers.size > P.maxBuyers) continue;            // already crowded / late
      if (buyShare < P.minBuyShare) continue;
      const cd = cooldownUntil.get(mint) ?? 0;
      if (curSlot < cd) continue;
    }
    // creator with small skin in the game is the strongest known feature
    const creatorBonus = c.creatorBought > 0.03 && c.creatorBought <= 1.0 ? 1.0 : 0.0;
    const score = creatorBonus + rShort + (buyShare - 0.5) + Math.min(rs, 40) / 80 - c.buyers.size / 100;
    cands.push({ c, score, rShort, rLong });
  }
  cands.sort((a, b) => b.score - a.score);

  // ---- buys: concentrate on the best runners, pyramid as reserve grows ----
  let committed = new Set<string>([...positions.keys(), ...pendingBuyMints]).size - sellingCount;
  for (const cand of cands) {
    if (orders.length >= P.maxOrders) break;
    const mint = cand.c.mint;
    if (pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;
    const held = positions.has(mint);
    if (!held && committed >= maxOpen) continue;
    if (drawdown > 0.45 && !held) continue; // protect drawdown guardrail
    const cap = Math.floor((Number(cand.c.rQuote) * maxOrderBps) / 10000);
    if (cap < 0.01 * SOL) continue;
    const posCost = held ? positions.get(mint)!.cost : 0;
    const roomByPos = Math.floor(eq * P.maxPosFrac * sizeScale) - posCost;
    if (roomByPos < 0.01 * SOL) continue;
    const size = Math.min(cap, roomByPos, Math.floor(eq * P.buyEquityFrac * sizeScale));
    if (size < 0.01 * SOL) continue;
    if (push({ side: 'buy', mint, quote_lamports: String(size), max_slippage_bps: P.buySlippageBps })) {
      if (!held) committed++;
      const info = posInfo.get(mint);
      if (info) info.lastBuySlot = curSlot;
    }
  }

  return orders;
}

// ---- stdin line loop ----
let buf = '';
let helloSeen = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      helloSeen = true;
      cash = Number(BigInt(msg.capital.lamports));
      peakEquity = cash;
      maxOpen = msg.caps?.max_open_positions ?? 5;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      P.maxOrders = Math.min(P.maxOrders, msg.caps?.max_orders_per_batch ?? 16);
    } else if (msg.type === 'batch') {
      if (!helloSeen) throw new Error('batch before hello');
      let orders: any[] = [];
      try {
        orders = decide(msg);
      } catch (err) {
        console.error('decide error', err);
        orders = [];
      }
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
