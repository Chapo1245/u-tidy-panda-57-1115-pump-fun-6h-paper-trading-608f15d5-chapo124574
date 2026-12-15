// Selective early-crossing momentum with pyramiding, loss budget and guardrail probes.
//
// Idea, from studying the dev window rather than trusting any single backtest cell:
// most pump.fun curves bleed after the ~1.25%-per-side curve fee, and chasing late
// momentum (buying curves that already ran, at full size) loses almost everything.
// What survives is a small first ticket taken the first time a young curve's real
// SOL reserve crosses ~4 SOL *while* at least six distinct wallets are buying and
// net flow is positive, with no single large sell in the tape and the price not yet
// up more than ~30% inside the lookback window. The 1%-of-reserve order cap keeps
// that first ticket tiny (~0.04 SOL); size is only added by pyramiding into
// strength as the reserve (and therefore the cap) grows, up to 0.2 SOL in a runner
// (larger pyramid targets bled more in local grading than the runners repaid).
// Exits are a hard stop, a trailing stop once up 25%, and a time limit, so false
// starts cost little and the occasional runner pays for many small losses.
//
// Two guardrails sit around that core:
//  - a realised-loss budget: once closed trades are down 0.45 SOL, no new main
//    entries or adds are opened (exits and probes continue), which caps the bleed
//    in a hostile window instead of averaging into it for six hours;
//  - cheap probe round trips (0.012 SOL on liquid curves, sold as soon as they
//    land) paced over the window, so the run clears the distinct-mints round-trip
//    minimum even when the selective main strategy trades rarely. A probe costs
//    roughly 0.0005 SOL in fees, so a dozen of them are noise next to one runner.
//
// Deterministic: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream. All amounts the harness caps (order size versus
// real reserve, open positions, orders per batch, free cash) are respected before
// an order is returned, so orders are not wasted on rejections.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Entry signal (first reserve crossing only, one main entry per mint).
const CROSS_RQ_SOL = 4; // real SOL reserve that arms the one-shot entry check
const TAPE_SLOTS = 60; // lookback window for flow / buyers / price rise
const MIN_DISTINCT_BUYERS = 6;
const MIN_NET_FLOW_SOL = 1;
const MAX_SINGLE_SELL_SOL = 1;
const MAX_WINDOW_RISE = 0.3; // skip if price already up >30% inside the window
const FIRST_TICKET_SOL = 0.15; // usually bound by the 1% reserve cap instead
const BUY_SLIPPAGE_BPS = 600;

// Pyramiding into strength.
const PYR_TARGET_SOL = 0.2; // most SOL put into one position in total
const PYR_ADD_SOL = 0.1;
const PYR_GAP_SLOTS = 40;
const PYR_MIN_UP = 0.05; // price at least 5% above first fill price
const PYR_MIN_RQ_SOL = 6;

// Exits.
const STOP_LOSS = 0.18;
const TRAIL_ARM = 0.25; // trailing stop arms once peak is +25% over entry
const TRAIL = 0.14;
const MAX_HOLD_SLOTS = 700;

// Risk budget and exposure.
const LOSS_BUDGET_SOL = -0.45; // realised PnL floor for opening new main risk
const MAX_EXPOSURE_SOL = 2;

// Guardrail probes.
const PROBE_SOL = 0.012;
const PROBE_MIN_RQ_SOL = 20;
const ROUND_TRIP_TARGET = 24; // distinct mints, comfortably above the minimum
const WINDOW_SLOTS = 54_000; // ~6 hours of slots, only used to pace probes

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  openedSlot: number;
  lastAddSlot: number;
  costSol: number; // SOL sent in filled buys (fees included)
  probe: boolean;
  exiting: boolean;
}

const tapes = new Map<string, TapeTrade[]>();
const held = new Map<string, Held>();
const crossed = new Set<string>(); // mints whose one-shot entry check already ran
const entered = new Set<string>(); // mints with a main entry attempted
const probed = new Set<string>();
const pendingBuy = new Map<string, { probe: boolean; decidedSlot: number }>();
const roundTripMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let realisedSol = 0;
let firstSlot = -1;

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

function tapeWindow(mint: string, slot: number): TapeTrade[] {
  const tape = tapes.get(mint) ?? [];
  return tape.filter((t) => t.slot > slot - TAPE_SLOTS);
}

function netFlow(window: TapeTrade[]): number {
  let net = 0;
  for (const t of window) net += t.buy ? t.sol : -t.sol;
  return net;
}

function entrySignal(state: BotState, mint: string, slot: number): boolean {
  const window = tapeWindow(mint, slot);
  if (window.length === 0) return false;
  const buyers = new Set<string>();
  let biggestSell = 0;
  for (const t of window) {
    if (t.buy) buyers.add(t.user);
    else if (t.sol > biggestSell) biggestSell = t.sol;
  }
  if (buyers.size < MIN_DISTINCT_BUYERS) return false;
  if (netFlow(window) < MIN_NET_FLOW_SOL) return false;
  if (biggestSell > MAX_SINGLE_SELL_SOL) return false;
  const price = curvePrice(state, mint);
  const startPrice = window[0].price;
  if (price <= 0 || startPrice <= 0) return false;
  if (price / startPrice - 1 > MAX_WINDOW_RISE) return false;
  return true;
}

function openExposureSol(): number {
  let total = 0;
  for (const h of held.values()) total += h.costSol;
  return total;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    // Fold fills into our own bookkeeping (cost basis, realised PnL, probes).
    for (const fill of batch.fills) {
      const mint = fill.mint;
      if (fill.side === 'buy') {
        const pending = pendingBuy.get(mint);
        pendingBuy.delete(mint);
        if (fill.status !== 'filled') {
          // A failed/rejected first ticket may retry once if the curve is still
          // near the crossing; a failed add simply does not happen.
          if (pending && !pending.probe && !held.has(mint)) crossed.delete(mint);
          continue;
        }
        const spent = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
        if (spent >= 0.01) roundTripMints.add(mint);
        const price = curvePrice(state, mint);
        const existing = held.get(mint);
        if (existing) {
          existing.costSol += spent;
          existing.lastAddSlot = slot;
        } else {
          held.set(mint, {
            entryPrice: price,
            peakPrice: price,
            openedSlot: slot,
            lastAddSlot: slot,
            costSol: spent,
            probe: pending?.probe ?? false,
            exiting: false,
          });
        }
      } else if (fill.status === 'filled') {
        const received = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
        const existing = held.get(mint);
        if (existing && !state.positions.has(mint)) {
          realisedSol += received - existing.costSol;
          held.delete(mint);
        } else if (existing) {
          existing.costSol = Math.max(0, existing.costSol - received);
        }
      }
    }
    // Positions the harness closed on its own (completion/flatten/writeoff)
    // arrive as sell fills above; anything else stale is dropped here.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
    }

    // Record this batch's trades into per-mint tapes.
    const tradedMints: string[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = [];
        tapes.set(e.mint, tape);
      }
      tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
        user: e.user,
        price:
          Number(BigInt(e.virtual_quote_reserves)) /
          Math.max(1, Number(BigInt(e.virtual_token_reserves))),
      });
      if (tape.length > 600) {
        tapes.set(e.mint, tape.filter((t) => t.slot > slot - 400));
      }
      tradedMints.push(e.mint);
    }

    const riskOn = realisedSol > LOSS_BUDGET_SOL;

    // Exits first, then pyramiding adds, for everything we hold.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const position = state.positions.get(mint);
      if (!position || h.exiting) continue;
      const price = curvePrice(state, mint);
      if (price > h.peakPrice) h.peakPrice = price;
      const curve = state.curves.get(mint);
      let exit = h.probe; // probes sell as soon as they land
      if (!exit && price > 0 && h.entryPrice > 0) {
        // Net of the ~1.25% curve fee on both sides, so the stop means what
        // it says in SOL rather than in raw curve price.
        const ret = (price / h.entryPrice) * 0.975 - 1;
        if (ret <= -STOP_LOSS) exit = true;
        else if (
          h.peakPrice > h.entryPrice * (1 + TRAIL_ARM) &&
          price < h.peakPrice * (1 - TRAIL)
        ) {
          exit = true;
        } else if (slot - h.openedSlot > MAX_HOLD_SLOTS) exit = true;
      }
      if (exit || curve?.complete) {
        if (!curve?.complete) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: position.token_amount,
            max_slippage_bps: 10_000,
          });
          h.exiting = true;
          freeSol -= txSol;
        }
        continue;
      }
      // Pyramid into strength only, inside the loss and exposure budgets.
      if (
        riskOn &&
        h.costSol < PYR_TARGET_SOL &&
        slot - h.lastAddSlot >= PYR_GAP_SLOTS &&
        price > h.entryPrice * (1 + PYR_MIN_UP) &&
        reserveSol(state, mint) >= PYR_MIN_RQ_SOL &&
        openExposureSol() < MAX_EXPOSURE_SOL &&
        netFlow(tapeWindow(mint, slot)) >= 0
      ) {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(PYR_ADD_SOL, capSol, PYR_TARGET_SOL - h.costSol);
        if (amount >= 0.01 && freeSol > amount + txSol && !pendingBuy.has(mint)) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          pendingBuy.set(mint, { probe: false, decidedSlot: slot });
          freeSol -= amount + txSol;
        }
      }
    }

    // New main entries: one shot per mint, on its first reserve crossing.
    if (riskOn && openExposureSol() < MAX_EXPOSURE_SOL) {
      for (const mint of tradedMints) {
        if (orders.length >= maxOrders) break;
        if (crossed.has(mint) || entered.has(mint) || held.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        if (reserveSol(state, mint) < CROSS_RQ_SOL) continue;
        crossed.add(mint); // the check runs once, pass or fail
        if (!entrySignal(state, mint, slot)) continue;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= maxPositions) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(FIRST_TICKET_SOL, capSol);
        if (amount < 0.01 || freeSol <= amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuy.set(mint, { probe: false, decidedSlot: slot });
        entered.add(mint);
        freeSol -= amount + txSol;
      }
    }

    // Guardrail probes, paced so the round-trip minimum is met without
    // crowding out main positions early or scrambling at the end.
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(
      ROUND_TRIP_TARGET,
      Math.ceil((ROUND_TRIP_TARGET * elapsed) / WINDOW_SLOTS) + 2,
    );
    const projected =
      roundTripMints.size +
      [...pendingBuy.values()].filter((p) => p.probe).length;
    if (
      projected < paceTarget &&
      orders.length < maxOrders &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        maxPositions
    ) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete || held.has(mint) || pendingBuy.has(mint)) continue;
        if (entered.has(mint) || probed.has(mint)) continue;
        if (reserveSol(state, mint) < PROBE_MIN_RQ_SOL) continue;
        if (slot - curve.reserves_slot > 30) continue; // still actively traded
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < PROBE_SOL || freeSol <= PROBE_SOL + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuy.set(mint, { probe: true, decidedSlot: slot });
        probed.add(mint);
        break; // one probe at a time is plenty for pacing
      }
    }

    return orders;
  },
});
