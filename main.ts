// "Breadth, Then a Runner" — deterministic paper-trading bot for
// pumpfun-replay/v2 (agent-fun/replay/v2 wire protocol, spoken directly:
// one JSON line in, one reply line out; no dependencies, no clock, no
// randomness, no network, no lookahead, no hardcoded coins).
//
// Thesis, inherited from a sibling entry and then sharpened: on fresh
// pump.fun curves the first vertical candle is usually exit liquidity.
// What separates the minority that keep running is breadth — many distinct
// buyers arriving recently, sustained net SOL inflow, little sell pressure,
// no single whale painting the tape, and a real reserve deep enough that
// our capped order is not the market. Three changes versus that sibling,
// aimed at a crowded field where only a handful of places pay and a
// break-even grind cannot place:
//
//  1. Recency + concentration gates. Cumulative buyer counts can be stale
//     or manufactured by one wallet. Tier 1 now also requires enough buyers
//     whose *latest* buy is recent, and caps the largest single buy as a
//     share of all buy SOL.
//  2. Depth-aware ranking. The per-order cap is a share of real reserve, so
//     a shallow curve silently shrinks a conviction stake to probe size.
//     Candidates are ranked partly by reserve depth, so scarce slots go to
//     coins where conviction can actually be expressed.
//  3. Bank half, run half. At +45% the bot sells half the position instead
//     of all of it; the remainder runs with a raised (roughly break-even)
//     stop, a higher second target and a trailing give-back. The banked
//     half keeps the fast-hands discipline that worked; the runner keeps
//     the right tail that a top-5-of-hundreds payout actually rewards.
//
// A pace tier of minimum-size probes still protects the >=20-coin guardrail
// in a 6-hour window, and every resolved order is reconciled from
// batch.fills: a failed sell is retried under the same exit rules instead
// of stranding its slot, a failed buy hands its pace count back (the mint
// stays burned — one attempt per mint, ever).
//
// Slot counts assume roughly 4-5 slots per second on the sampled stream,
// so 300 slots is about a minute.

const LAMPORTS = 1_000_000_000n;

// ---- entry gates (tier 1: full conviction) ---------------------------------
const MIN_AGE_SLOTS = 150; // ~30s: let the launch scramble settle
const MAX_AGE_SLOTS = 12_000; // ~45min: breadth that takes longer is stale
const MIN_UNIQUE_BUYERS = 14; // breadth, not a few wallets painting the tape
const MIN_RECENT_BUYERS = 8; // ...and at least this many bought recently
const RECENT_WINDOW_SLOTS = 600; // ~2min: "recently"
const MIN_BUYS = 18;
const MAX_SELL_SHARE = 0.3; // cumulative sell SOL / buy SOL ceiling
const MAX_WHALE_SHARE = 0.45; // largest single buy / all buy SOL ceiling
const MIN_RESERVE_SOL = 3; // depth: our capped order must not be the market
const MAX_RESERVE_SOL = 40; // beyond this the easy multiple is gone
const MIN_LIFT = 1.3; // price vs first sight: confirmed, not flat
const MAX_LIFT = 3.5; // ...but not parabolic; refuse to chase height
const MIN_FLOW_SOL = 0.6; // decayed net inflow still arriving, strongly
const FLOW_HALF_LIFE_SLOTS = 300; // ~1 minute memory for the flow score
const STALE_TRADE_SLOTS = 120; // last trade must be recent
const MAX_BUYS_PER_BATCH = 2; // diversify entry timing across batches

// ---- pace tier (tier 2: minimum-size breadth probes) -----------------------
// The guardrail wants round trips on at least 20 coins in a 6-hour window
// (~100k slots), but tier 1 alone fires far less often than that. Rather
// than loosen tier 1 and bleed, the bot tracks its entry pace: when it falls
// behind the pace that reaches PACE_TARGET_ENTRIES by PACE_WINDOW_SLOTS, it
// takes the best available breadth candidate at probe size (just above the
// 0.01 SOL round-trip minimum). Conviction gets size; pace-keeping does not.
const PACE_WINDOW_SLOTS = 100_000; // ~6 hours of slots
const PACE_TARGET_ENTRIES = 26; // 20 guardrail coins + failed/rejected slack
const PACE_LAG_TOLERANCE = 2; // entries behind pace before probes start
const PROBE_STAKE_LAMPORTS = (LAMPORTS * 21n) / 1_000n; // 0.021 SOL
const PROBE_MIN_BUYERS = 7;
const PROBE_MIN_RECENT_BUYERS = 4;
const PROBE_MIN_BUYS = 9;
const PROBE_MAX_SELL_SHARE = 0.5;
const PROBE_MIN_RESERVE_SOL = 2.2; // cap (1% of reserve) must cover the probe
const PROBE_MIN_LIFT = 1.08;
const PROBE_MAX_LIFT = 5.0;
const PROBE_MIN_FLOW_SOL = 0.2;
// Far behind pace (quiet window): widen the probe net, still at probe size.
const PROBE_DESPERATE_LAG = 6;
const PROBE_DESPERATE_MIN_BUYERS = 4;
const PROBE_DESPERATE_MIN_FLOW_SOL = 0.05;
const PROBE_DESPERATE_MAX_SELL_SHARE = 0.7;

// ---- sizing ----------------------------------------------------------------
// Tier-1 wanted stake is conviction-scaled in decide() (0.30-0.60 SOL).
const MIN_STAKE_LAMPORTS = (LAMPORTS * 2n) / 100n; // 0.02 SOL floor
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;

// ---- exits -----------------------------------------------------------------
// Fast hands on the first half, patience on the second. Banking everything
// at +45% caps the right tail; letting everything run gave it back. So:
// sell half at +45%, then the runner only has to defend roughly break-even
// while a second target and a trailing give-back harvest a real move.
const STOP_MULT = 0.82; // hard stop vs cost (fees included in cost)
const BANK_MULT = 1.45; // sell half here
const RUNNER_STOP_MULT = 1.02; // after banking, defend break-even + fees
const RUNNER_TARGET_MULT = 2.2; // sell the rest here
const TRAIL_ARM_MULT = 1.2; // trailing once modestly ahead (pre-bank)
const RUNNER_TRAIL_ARM_MULT = 1.6; // runner trailing arms higher
const TRAIL_GIVEBACK = 0.88; // exit on a 12% give-back from the peak
const DISTRIBUTION_FLOW_SOL = -0.25; // decayed flow this negative = dumping
const DISTRIBUTION_MAX_MULT = 1.05; // only bail on flow if not already winning
const MAX_HOLD_SLOTS = 1_000; // ~4min: breadth either pays quickly or it lied
const RUNNER_MAX_HOLD_SLOTS = 1_800; // banked half paid for this patience
const DEAD_MONEY_SLOTS = 550; // underwater + no inflow by now = thesis dead
const DEAD_MONEY_MAX_MULT = 0.97;
const DEAD_MONEY_MAX_FLOW_SOL = 0.1;
const PARABOLIC_LIFT = 2.8; // above this, never buy the exact peak tick
const MIN_RESERVE_HOLD_SOL = 0.8; // depth vanished: leave

// ---- wire + state ------------------------------------------------------------

interface Curve {
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  complete: boolean;
}

interface Holding {
  tokenAmount: bigint;
  costLamports: bigint;
}

interface Pending {
  side: string;
  mint: string;
  amount: bigint; // quote lamports for a buy; 0 for a sell
  partial: boolean; // a bank-half sell, not a full exit
}

interface MintStats {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  buys: number;
  buySol: number;
  sellSol: number;
  maxSingleBuySol: number;
  buyers: Map<string, number>; // buyer -> slot of their latest buy
  flow: number; // decayed net inflow, SOL
  flowSlot: number; // slot the flow score was last decayed to
  entered: boolean; // one entry per mint, ever
  entrySlot: number; // slot our buy was decided (valid once entered)
  peakMult: number; // best value/cost multiple seen while held
  sellSent: boolean; // a sell (full or partial) is already in flight
  banked: boolean; // the bank-half sell has filled; runner rules apply
}

const curves = new Map<string, Curve>();
const stats = new Map<string, MintStats>();
// Mints ever bought, kept apart from stats so pruning old per-mint state
// (below) can never resurrect a mint for a second entry.
const enteredMints = new Set<string>();
const pending = new Map<string, Pending>();
let positions = new Map<string, Holding>();
let cashLamports = 0n;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 10;
let txFeeLamports = 0n;
let firstBatchSlot = -1; // pace clock starts at the first batch seen
let entriesDecided = 0; // buys decided so far, both tiers
let nextClientId = 1;

function big(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return BigInt(value);
  return 0n;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function decayedFlow(s: MintStats, slot: number): number {
  const gap = Math.max(0, slot - s.flowSlot);
  return s.flow * Math.pow(0.5, gap / FLOW_HALF_LIFE_SLOTS);
}

function recentBuyers(s: MintStats, slot: number): number {
  let n = 0;
  for (const last of s.buyers.values()) {
    if (slot - last <= RECENT_WINDOW_SLOTS) n += 1;
  }
  return n;
}

function statsFor(mint: string, slot: number, price: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      firstSlot: slot,
      firstPrice: price,
      peakPrice: price,
      lastTradeSlot: slot,
      buys: 0,
      buySol: 0,
      sellSol: 0,
      maxSingleBuySol: 0,
      buyers: new Map<string, number>(),
      flow: 0,
      flowSlot: slot,
      entered: false,
      entrySlot: -1,
      peakMult: 0,
      sellSent: false,
      banked: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = { virtualQuote: 0n, virtualToken: 0n, realQuote: 0n, complete: false };
    curves.set(mint, c);
  }
  return c;
}

type Order = Record<string, unknown>;

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];

  // ---- exits first: freeing a slot matters more than a new entry ----------
  for (const [mint, holding] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    const s = stats.get(mint);
    const curve = curves.get(mint);
    if (s === undefined || curve === undefined || curve.complete || s.sellSent) continue;
    const price = priceOf(curve.virtualQuote, curve.virtualToken);
    if (price <= 0 || holding.costLamports <= 0n || holding.tokenAmount <= 0n) continue;
    // Approximate liquidation value at the marginal price; the curve's own
    // price impact on our small stake is second-order next to the fees.
    const mult = (Number(holding.tokenAmount) * price) / Number(holding.costLamports);
    if (mult > s.peakMult) s.peakMult = mult;
    const reserveSol = Number(curve.realQuote) / Number(LAMPORTS);
    const flow = decayedFlow(s, slot);
    const heldSlots = s.entrySlot >= 0 ? slot - s.entrySlot : 0;

    // Bank half once, then let the runner defend break-even. The partial
    // sell is skipped if it would leave a dust remainder not worth its
    // own exit fee; then the full-exit rules below simply take all of it
    // at the same trigger.
    if (
      !s.banked &&
      mult >= BANK_MULT &&
      mult < RUNNER_TARGET_MULT && // a jump straight past the runner target
      holding.tokenAmount > 2n // sells everything via the exit rules below
    ) {
      const half = holding.tokenAmount / 2n;
      const id = `o${nextClientId++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: half.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'sell', mint, amount: 0n, partial: true });
      s.sellSent = true;
      continue;
    }

    const stop = s.banked ? RUNNER_STOP_MULT : STOP_MULT;
    // Un-banked with a splittable position: only the runner target takes
    // everything at once (the bank branch handles BANK_MULT..target).
    // Dust that cannot split exits fully at BANK_MULT instead.
    const target =
      s.banked || holding.tokenAmount > 2n ? RUNNER_TARGET_MULT : BANK_MULT;
    const trailArm = s.banked ? RUNNER_TRAIL_ARM_MULT : TRAIL_ARM_MULT;
    const maxHold = s.banked ? RUNNER_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;
    // Dead money: still underwater after ~2min with inflow gone. Waiting
    // for the full max-hold only parks one of five slots; the stop and the
    // distribution exit both miss this slow bleed, so cut it explicitly.
    // A banked runner is exempt — its stop already defends break-even.
    const deadMoney =
      !s.banked &&
      heldSlots >= DEAD_MONEY_SLOTS &&
      mult <= DEAD_MONEY_MAX_MULT &&
      flow <= DEAD_MONEY_MAX_FLOW_SOL;
    const exit =
      mult <= stop ||
      mult >= target ||
      (s.peakMult >= trailArm && mult <= s.peakMult * TRAIL_GIVEBACK) ||
      (flow <= DISTRIBUTION_FLOW_SOL && mult <= DISTRIBUTION_MAX_MULT) ||
      deadMoney ||
      heldSlots >= maxHold ||
      reserveSol < MIN_RESERVE_HOLD_SOL;
    if (!exit) continue;
    const id = `o${nextClientId++}`;
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: holding.tokenAmount.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'sell', mint, amount: 0n, partial: false });
    s.sellSent = true;
  }

  // ---- entries: breadth-confirmed, depth-checked, never chasing -----------
  const committed = new Set<string>(positions.keys());
  // Free cash = snapshot cash minus every in-flight order's cost if it
  // fills: buy amounts plus one tx fee per pending order. Sells decided
  // above are already in pending, so their tx fees are charged here too.
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= txFeeLamports;
    if (p.side === 'buy') {
      free -= p.amount;
      committed.add(p.mint);
    }
  }
  let slotsFree = maxOpenPositions - committed.size;
  // Sells decided above do not free a slot until they fill, so slotsFree is
  // deliberately not credited for them.

  // How far behind the guardrail pace are we? Probes only fire on a lag.
  const elapsed = slot - firstBatchSlot;
  const paceDue = Math.min(
    PACE_TARGET_ENTRIES,
    Math.floor((elapsed / PACE_WINDOW_SLOTS) * PACE_TARGET_ENTRIES),
  );
  const paceLag = paceDue - entriesDecided;
  const probing = paceLag > PACE_LAG_TOLERANCE;
  const desperate = paceLag >= PROBE_DESPERATE_LAG;

  const candidates: {
    mint: string;
    score: number;
    probe: boolean;
    recent: number;
    flow: number;
  }[] = [];
  for (const mint of touched) {
    const s = stats.get(mint);
    const curve = curves.get(mint);
    if (s === undefined || curve === undefined || curve.complete) continue;
    if (s.entered || enteredMints.has(mint) || positions.has(mint)) continue;
    const age = slot - s.firstSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (slot - s.lastTradeSlot > STALE_TRADE_SLOTS) continue;
    if (s.buySol <= 0) continue;
    const reserveSol = Number(curve.realQuote) / Number(LAMPORTS);
    const price = priceOf(curve.virtualQuote, curve.virtualToken);
    if (price <= 0 || s.firstPrice <= 0) continue;
    const lift = price / s.firstPrice;
    const flow = decayedFlow(s, slot);
    const recent = recentBuyers(s, slot);
    const tier1 =
      s.buyers.size >= MIN_UNIQUE_BUYERS &&
      recent >= MIN_RECENT_BUYERS &&
      s.buys >= MIN_BUYS &&
      s.sellSol <= MAX_SELL_SHARE * s.buySol &&
      s.maxSingleBuySol <= MAX_WHALE_SHARE * s.buySol &&
      reserveSol >= MIN_RESERVE_SOL &&
      reserveSol <= MAX_RESERVE_SOL &&
      lift >= MIN_LIFT &&
      lift <= MAX_LIFT &&
      // Anti-chase: deep into a move, refuse the exact peak tick. Breadth
      // that is real survives a one-tick pullback; a vertical top print is
      // where the 2-slot latency fills worst. The mint is not burned by
      // skipping — a later batch can still take it off the peak.
      !(lift > PARABOLIC_LIFT && price >= s.peakPrice * 0.995) &&
      flow >= MIN_FLOW_SOL;
    const probe =
      !tier1 &&
      probing &&
      s.buyers.size >= (desperate ? PROBE_DESPERATE_MIN_BUYERS : PROBE_MIN_BUYERS) &&
      recent >= (desperate ? 2 : PROBE_MIN_RECENT_BUYERS) &&
      s.buys >= PROBE_MIN_BUYS &&
      s.sellSol <= (desperate ? PROBE_DESPERATE_MAX_SELL_SHARE : PROBE_MAX_SELL_SHARE) * s.buySol &&
      reserveSol >= PROBE_MIN_RESERVE_SOL &&
      lift >= PROBE_MIN_LIFT &&
      lift <= PROBE_MAX_LIFT &&
      flow >= (desperate ? PROBE_DESPERATE_MIN_FLOW_SOL : PROBE_MIN_FLOW_SOL);
    if (!tier1 && !probe) continue;
    // Rank by live breadth first (recent buyers are the scarcest signal),
    // then inflow, then depth — depth decides how much of the wanted stake
    // the per-order reserve cap actually lets through. Tier 1 always
    // outranks a probe.
    candidates.push({
      mint,
      score:
        (tier1 ? 1_000 : 0) +
        recent * 1.5 +
        s.buyers.size * 0.5 +
        flow * 4 +
        Math.log10(Math.max(1, reserveSol)) * 6,
      probe: !tier1,
      recent,
      flow,
    });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let buysThisBatch = 0;
  let probesThisBatch = 0;
  for (const c of candidates) {
    if (orders.length >= maxOrdersPerBatch || buysThisBatch >= MAX_BUYS_PER_BATCH) break;
    if (slotsFree <= 0) break;
    if (c.probe && probesThisBatch >= 1) continue; // at most one probe/batch
    const curve = curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    const cap = (curve.realQuote * BigInt(maxOrderBps)) / 10_000n;
    // Conviction-scaled wanted stake: 0.30 SOL at the tier-1 gate, up to
    // 0.60 SOL when recent breadth and live inflow are both far past it.
    // The reserve cap still binds on shallow curves, so the extra size only
    // ever expresses itself where depth can absorb it — exactly where a
    // crowded-field entry needs magnitude, not another minimum-size coin.
    const convictionSol = c.probe
      ? 0
      : 0.3 +
        Math.min(
          0.3,
          Math.max(0, c.recent - MIN_RECENT_BUYERS) * 0.01 +
            Math.max(0, c.flow - MIN_FLOW_SOL) * 0.06,
        );
    const wanted = c.probe
      ? PROBE_STAKE_LAMPORTS
      : BigInt(Math.round(convictionSol * Number(LAMPORTS)));
    const amount = cap < wanted ? cap : wanted;
    if (amount < MIN_STAKE_LAMPORTS) continue;
    if (free < amount + txFeeLamports) continue;
    const id = `o${nextClientId++}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint: c.mint, amount, partial: false });
    enteredMints.add(c.mint);
    const s = stats.get(c.mint);
    if (s !== undefined) {
      s.entered = true;
      s.entrySlot = slot;
      s.peakMult = 0;
      s.sellSent = false;
      s.banked = false;
    }
    free -= amount + txFeeLamports;
    slotsFree -= 1;
    buysThisBatch += 1;
    entriesDecided += 1;
    if (c.probe) probesThisBatch += 1;
  }

  return orders;
}

// ---- the line loop -----------------------------------------------------------

function onHello(msg: Record<string, unknown>): void {
  const caps = (msg.caps ?? {}) as Record<string, unknown>;
  if (typeof caps.max_open_positions === 'number') maxOpenPositions = caps.max_open_positions;
  if (typeof caps.max_order_bps_of_real_reserve === 'number') {
    maxOrderBps = caps.max_order_bps_of_real_reserve;
  }
  if (typeof caps.max_orders_per_batch === 'number') maxOrdersPerBatch = caps.max_orders_per_batch;
  const fees = (msg.fees ?? {}) as Record<string, unknown>;
  txFeeLamports = big(fees.base_fee_lamports) + big(fees.priority_fee_lamports);
  const capital = (msg.capital ?? {}) as Record<string, unknown>;
  cashLamports = big(capital.lamports);
}

function onBatch(msg: Record<string, unknown>): Order[] {
  const slot = typeof msg.slot === 'number' ? msg.slot : 0;
  if (firstBatchSlot < 0) firstBatchSlot = slot;

  // Account snapshot after fills.
  const account = (msg.account ?? {}) as Record<string, unknown>;
  cashLamports = big(account.cash_lamports);
  positions = new Map<string, Holding>();
  const rawPositions = Array.isArray(account.positions) ? account.positions : [];
  for (const raw of rawPositions) {
    const p = raw as Record<string, unknown>;
    const tokens = big(p.token_amount);
    if (typeof p.mint === 'string' && tokens > 0n) {
      positions.set(p.mint, { tokenAmount: tokens, costLamports: big(p.cost_lamports) });
    }
  }

  // Reconcile orders that resolved since the last batch; ignoring fills
  // strands state. A rejected/failed sell (slippage on a violent dump is
  // exactly when the stop fires) leaves the position held, so clear
  // sellSent and let the exit rules retry instead of parking the position
  // and its slot until flatten — for a bank-half sell that also means the
  // bank is retried, since banked only flips on a filled partial. A
  // rejected/failed buy never became an entry, so hand its pace count back
  // and let probes compensate on other mints; the mint itself stays burned
  // (entered) — one attempt per mint, no churn re-buying a curve that just
  // moved against the order. Harness closes (ids starting with `_`) match
  // no pending order and are ignored here.
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const raw of fills) {
    const f = raw as Record<string, unknown>;
    const id = typeof f.client_id === 'string' ? f.client_id : '';
    const mine = pending.get(id);
    if (mine === undefined) continue;
    pending.delete(id);
    const s = stats.get(mine.mint);
    if (f.status === 'filled') {
      if (mine.side === 'sell' && s !== undefined) {
        s.sellSent = false;
        if (mine.partial && positions.has(mine.mint)) {
          s.banked = true;
          s.peakMult = 0; // runner trailing re-arms from the bank point
        }
      }
    } else if (mine.side === 'sell') {
      if (s !== undefined && positions.has(mine.mint)) s.sellSent = false;
    } else if (entriesDecided > 0) {
      entriesDecided -= 1;
    }
  }

  // Marks refresh reserves for held/pending mints between their trades.
  const marks = Array.isArray(msg.marks) ? msg.marks : [];
  for (const raw of marks) {
    const m = raw as Record<string, unknown>;
    if (typeof m.mint !== 'string') continue;
    const curve = curveFor(m.mint);
    curve.virtualToken = big(m.virtual_token_reserves);
    curve.virtualQuote = big(m.virtual_quote_reserves);
    curve.realQuote = big(m.real_quote_reserves);
  }

  // Fold this batch's events into curve reserves and per-mint statistics.
  const touched = new Set<string>();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const raw of events) {
    const e = raw as Record<string, unknown>;
    if (typeof e.mint !== 'string') continue;
    const eventSlot = typeof e.slot === 'number' ? e.slot : slot;
    const curve = curveFor(e.mint);
    if (e.event === 'CreateEvent') {
      curve.virtualToken = big(e.virtual_token_reserves);
      curve.virtualQuote = big(e.virtual_quote_reserves);
      curve.realQuote = 0n;
      const p = priceOf(curve.virtualQuote, curve.virtualToken);
      statsFor(e.mint, eventSlot, p);
      continue;
    }
    if (e.event === 'CompleteEvent') {
      curve.complete = true;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    curve.virtualToken = big(e.virtual_token_reserves);
    curve.virtualQuote = big(e.virtual_quote_reserves);
    curve.realQuote = big(e.real_quote_reserves);
    const p = priceOf(curve.virtualQuote, curve.virtualToken);
    const s = statsFor(e.mint, eventSlot, p);
    if (s.firstPrice <= 0 && p > 0) s.firstPrice = p;
    if (p > s.peakPrice) s.peakPrice = p;
    const sol = Number(big(e.quote_amount)) / Number(LAMPORTS);
    s.flow = decayedFlow(s, eventSlot) + (e.is_buy === true ? sol : -sol);
    s.flowSlot = eventSlot;
    s.lastTradeSlot = eventSlot;
    if (e.is_buy === true) {
      s.buys += 1;
      s.buySol += sol;
      if (sol > s.maxSingleBuySol) s.maxSingleBuySol = sol;
      if (typeof e.user === 'string') s.buyers.set(e.user, eventSlot);
    } else {
      s.sellSol += sol;
    }
    touched.add(e.mint);
  }

  // Bound memory over a 6-hour stream of mostly-dead curves: once state
  // grows large, drop mints untouched for ~80 minutes that we neither hold
  // nor have orders in flight on. enteredMints above preserves the
  // one-entry-per-mint rule for anything pruned. Iteration order is
  // insertion order, so this stays deterministic.
  if (stats.size > 6_000) {
    const busy = new Set<string>(positions.keys());
    for (const p of pending.values()) busy.add(p.mint);
    for (const [mint, s] of stats) {
      if (busy.has(mint)) continue;
      if (slot - s.lastTradeSlot > 20_000) {
        stats.delete(mint);
        curves.delete(mint);
      }
    }
  }

  return decide(slot, touched);
}

let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk as string;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
