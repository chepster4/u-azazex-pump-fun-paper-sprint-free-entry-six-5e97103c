// Patient Sniper: a selective paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Written from scratch for this competition.
//
// Idea (learned from the live leaderboard: the only profitable entry, #1 "Patient Radius
// YD615", made +0.32% on 76 fills over 38 coins while every over-trading bot bled out on
// fees): be picky, be patient, exit tight. A round trip costs ~2.5% in curve fees plus two
// tx fees, so a coin must move well past that to pay. Most pump.fun coins die; the edge is
// breadth across many small, carefully filtered shots, not size on any one coin.
//
// Entry: a coin becomes a buy only when ALL of these hold over a medium lookback window:
//   * it survived its launch dump (old enough since its CreateEvent),
//   * it has real liquidity in a band (enough SOL to exit, not so much that it is already
//     a mature coin that has had its run),
//   * buying is broad-based and sustained: many buys, many distinct buyers, real net SOL
//     inflow, still accelerating (or at least steady) in the second half of the window,
//   * price rose moderately over the window and sits near its window high, but has NOT
//     spiked vertically in the last few slots (no chasing a vertical candle),
//   * no single wallet dominates the buying (anti-bundle / anti-whale).
// One fixed-size shot per entry, no pyramiding: a false start costs little, and breadth
// (many coins) is what clears the 20-coin guardrail and diversifies the skewed outcomes.
//
// Exit: the first of a take-profit, a stop-loss, a wide trailing stop once the position
// is up enough to arm it, or a hard time limit. The trailing stop is wide (15%) on
// purpose: pump.fun winners are fat-tailed, and a tight trail banks too early. There is
// deliberately NO fade exit: backtests showed selling on short-term net outflow cut
// positions that later ran. Positions are valued net of curve fees and the sell tx fee,
// against the cost the account reports (fees included), so the thresholds are true net
// returns. A coin whose creator has sold is never bought: creator sales mark likely rugs
// and, measured on the dev window, cut the chance of a +20% move from 45% to 27%.
//
// Deterministic by construction: no clock, no randomness, no environment; iteration only
// over insertion-ordered maps fed by the batch stream, and every decision is a pure
// function of the events seen so far.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Real SOL reserve band at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Buys / distinct buyers / net SOL inflow over the window. */
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  minWindowBuySol: number;
  /** Price rise over the window, minus 1 (lower and upper bound). */
  minPriceUp: number;
  maxPriceUp: number;
  /** Net inflow in the newer half must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Spike guard: price this many slots ago must be at least last / (1 + spikeMax). */
  spikeWindow: number;
  spikeMax: number;
  /** SOL to put into one position (capped by the 1%-of-real-reserve order cap). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits, as multiples of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Fade window (slots) and the net outflow that triggers an exit (SOL). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most filled entries per coin over the run. */
  maxEntries: number;
  /** Skip a coin once its creator has sold any amount (creator sales mark likely rugs). */
  excludeCreatorSold: boolean;
}

export const DEFAULT_PARAMS: Params = {
  window: 180,
  minAge: 500,
  minRqSol: 3,
  maxRqSol: 50,
  minBuys: 10,
  minBuyers: 10,
  minNetSol: 3,
  minWindowBuySol: 4.0,
  minPriceUp: 0.08,
  maxPriceUp: 0.3,
  accel: 0.8,
  nearHigh: 0.97,
  maxBuyerShare: 0.35,
  spikeWindow: 15,
  spikeMax: 0.2,
  stakeSol: 0.12,
  minBuySol: 0.02,
  buySlipBps: 1500,
  takeProfit: 1.12,
  stopLoss: 0.9,
  trailArm: 1.06,
  trail: 0.15,
  fadeWindow: 45,
  // Fade exit effectively disabled: on the dev window, selling on short-term net outflow
  // cut positions that later ran; the trailing stop and time limit do the exiting instead.
  fadeNetSol: 1e9,
  maxHold: 3600,
  cooldown: 600,
  maxEntries: 2,
  excludeCreatorSold: true,
};

const LAMPORTS = 1e9;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Open {
  opened: number;
  peakValue: number;
  filled: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  const keep = Math.max(p.window, p.fadeWindow, p.spikeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price of the latest trade at or before `slot`, or -1 when the tape has none. */
  const priceAt = (t: Tape, slot: number): number => {
    let price = -1;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= slot) {
        price = tr.price;
        break;
      }
    }
    return price;
  };

  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (p.excludeCreatorSold && t.creatorSold) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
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
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol || buySol < p.minWindowBuySol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    // Still accelerating (or at least steady) into the second half of the window.
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    // No vertical spike in the last few slots: don't chase the top of a candle.
    const old = priceAt(t, now - p.spikeWindow);
    if (old > 0 && last > old * (1 + p.spikeMax)) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator !== null && !e.is_buy && e.user === t.creator) t.creatorSold = true;
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const curveFee =
        (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;

      // Drop intents whose buy never landed (rejected / failed) and which hold nothing.
      for (const [mint, o] of open) {
        if (!o.filled && !state.positions.has(mint) && !pendingByMint.has(mint)) open.delete(mint);
      }

      // Exits first.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) continue;
        if (curve === undefined || curve.complete) continue;
        if (!o.filled) {
          o.filled = true;
          tapeOf(mint).entries++;
        }
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - curveFee) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > o.peakValue) o.peakValue = value;
        let exit = o.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * p.takeProfit) exit = true;
        if (!exit && value <= cost * p.stopLoss) exit = true;
        if (!exit && o.peakValue >= cost * p.trailArm && value <= o.peakValue * (1 - p.trail)) {
          exit = true;
        }
        if (!exit && flow(t, now, p.fadeWindow) <= -p.fadeNetSol) exit = true;
        if (!exit && now - o.opened > p.maxHold) exit = true;
        if (!exit) continue;
        o.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsLeft > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (slotsLeft <= 0) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (open.has(mint) || pendingByMint.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!entrySignal(t, now, rqSol)) continue;
          const capLamports = state.maxBuyLamports(mint);
          const stakeLamports = BigInt(Math.floor(p.stakeSol * LAMPORTS));
          let amount = stakeLamports < (capLamports * 9n) / 10n ? stakeLamports : (capLamports * 9n) / 10n;
          if (amount > BigInt(Math.floor((free - tx) * LAMPORTS))) {
            amount = BigInt(Math.floor((free - tx) * LAMPORTS));
          }
          if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          free -= Number(amount) / LAMPORTS + tx;
          slotsLeft--;
          open.set(mint, { opened: now, peakValue: 0, filled: false, exiting: false });
        }
      }

      // Bookkeeping: when a filled position is gone and nothing is pending for it, the
      // round trip is over: start the re-entry cooldown for that coin.
      for (const [mint, o] of open) {
        const t = tapes.get(mint)!;
        if (o.filled && !state.positions.has(mint) && !pendingByMint.has(mint)) {
          t.lastExit = now;
          open.delete(mint);
        }
      }
      return orders;
    },
  };
}
