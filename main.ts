// Breadth-gated relative-strength rotation with a dip-buy sleeve, for the
// agent-fun/bars-replay/v1 harness (solana-bars-1h, 72 hourly bars, long only).
//
// Idea: in a 72-bar window the main risk is being fully invested into a broad
// sell-off (buy-and-hold's drawdown) or chasing a vertical meme move one bar
// late (fills land at the next open). So gross exposure is gated by market
// breadth — how many of the 7 assets are up over the last 12h — and inside
// each regime capital goes to the strongest assets (relative strength), with
// a small sleeve that buys controlled dips that are already stabilising.
//
//   probe      bar 0: 6% each in SOL, WETH, RAY, WIF, so the book participates
//              from the first fill while breadth history is still building.
//   risk-on    breadth >= 5/7: ~95% gross, top-3 RS-12h at 25% + 4th at 20%.
//              Anti-chase: an asset up >6% in 6h is skipped unless breadth
//              is 7/7. SOL and JITOSOL are one slot; SOL is the one traded.
//   neutral    breadth 3-4: top-2 positive RS at 25% each + one dip at 12%.
//   risk-off   breadth <= 2: at most 30% gross, only dip-buys (down 2.5-6%
//              over 12h and stabilising: last bar green or close above its
//              3-bar EMA), 15% each, max two. Down >8%/12h is never caught.
//   exits      trailing stop from the peak close since entry (-5% memes/RAY,
//              -3.5% SOL/WETH), hard stop -6.5% from entry, 12h re-evaluation
//              drops bottom-2 RS when breadth < 4, minimum hold 6 bars except
//              stops, no fixed take-profit. Last 6 bars: no new buys and the
//              trailing stop tightens to -2.5%.
//   brakes     portfolio equity -6% from its peak halves gross; -10% goes to
//              cash except the probe names.
//   churn      rebalances only when a target moves >5% of equity or a name
//              enters/leaves the target set; max_slippage_bps = 100.
//   min trades fills are counted; if fewer than 10 by bar 48 (12 by bar 60),
//              small scheduled rotations (buy ~8% of an unheld name, sell it
//              5 bars later) top the count up explicitly.
//
// Deterministic: no clock, no randomness, no network — only hello/batch data.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 100;
const PROBE: Record<string, number> = { SOL: 0.06, WETH: 0.06, RAY: 0.06, WIF: 0.06 };
const MEME = new Set(['FARTCOIN', 'POPCAT', 'WIF', 'RAY']);
const TRADEABLE = ['FARTCOIN', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF']; // JITOSOL = SOL slot, never traded
const EVAL_EVERY = 6;
const ENDGAME_BAR = 66; // of the 72-bar scored window: no new buys from here
const MIN_HOLD = 6;
const CHURN = 0.05; // rebalance a name only past a 5%-of-equity target move

/** Close history per symbol, indexed by batch seq (warm-up bars included). */
const closes = new Map<string, (number | null)[]>();
/** Per held symbol: scored bar of entry, entry close, peak close since entry. */
const held = new Map<string, { entryBar: number; entryClose: number; peak: number }>();
/** Symbols bought only to top up the trade count, with the bar to sell them. */
const rotationSellAt = new Map<string, number>();
/** Scored bar until which a stopped-out symbol stays out of the target: a stop
 *  that is rebought on the next bar is just churn paying fees twice. */
const cooldownUntil = new Map<string, number>();
let fills = 0;
let probed = false;
let peakEquity = 0;
let brakeHalved = false;
let pendingRebalance = false;
let lastTargetKey = '';

const equityUsd = (s: BarsState) => Number(s.equity) / 10 ** s.hello.capital.quote_scale;
const cashUsd = (s: BarsState) => Number(s.cash) / 10 ** s.hello.capital.quote_scale;
const minNotionalUsd = (s: BarsState) =>
  Number(BigInt(s.hello.fees.min_notional_quote_units)) / 10 ** s.hello.capital.quote_scale;

function closeAt(symbol: string, seq: number): number | null {
  const arr = closes.get(symbol);
  if (!arr || seq < 0 || seq >= arr.length) return null;
  return arr[seq];
}
function ret(symbol: string, seq: number, lookback: number): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - lookback);
  if (now === null || then === null || then <= 0) return null;
  return now / then - 1;
}
function ema3(symbol: string, seq: number): number | null {
  const a = closeAt(symbol, seq - 2);
  const b = closeAt(symbol, seq - 1);
  const c = closeAt(symbol, seq);
  if (a === null || b === null || c === null) return null;
  const k = 0.5;
  return c * k + (b * k + a * (1 - k)) * (1 - k);
}
function positionUsd(s: BarsState, symbol: string): number {
  const p = s.positions.get(symbol);
  if (!p) return 0;
  return Number(s.value(symbol, p.qty)) / 10 ** s.hello.capital.quote_scale;
}
function buyOrder(s: BarsState, symbol: string, usd: number): OrderInput | null {
  const scale = 10 ** s.hello.capital.quote_scale;
  const notional = BigInt(Math.floor(usd * scale));
  if (usd < minNotionalUsd(s) * 1.01 || notional <= 0n) return null;
  const room = s.weightRoom(symbol);
  const capped = notional < room ? notional : (room * 97n) / 100n;
  if (capped < BigInt(s.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS };
}
function sellOrder(s: BarsState, symbol: string, fraction: number): OrderInput | null {
  const p = s.positions.get(symbol);
  if (!p || p.qty <= 0n) return null;
  const qty = fraction >= 0.999 ? p.qty : (p.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (qty <= 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Dip candidates: down 2.5-6% over 12h (never >8%), stabilising, shallowest first. */
function dipCandidates(seq: number, exclude: Set<string>): string[] {
  const out: { symbol: string; r12: number }[] = [];
  for (const symbol of TRADEABLE) {
    if (exclude.has(symbol)) continue;
    const r12 = ret(symbol, seq, 12);
    if (r12 === null || r12 > -0.025 || r12 < -0.06) continue;
    const now = closeAt(symbol, seq);
    const prev = closeAt(symbol, seq - 1);
    const e = ema3(symbol, seq);
    const stabilising = (now !== null && prev !== null && now > prev) || (now !== null && e !== null && now > e);
    if (stabilising) out.push({ symbol, r12 });
  }
  out.sort((a, b) => b.r12 - a.r12 || (a.symbol < b.symbol ? -1 : 1));
  return out.map((x) => x.symbol);
}

/** Target weights (fraction of equity) for this evaluation bar. */
function computeTarget(s: BarsState, seq: number, scored: number): Map<string, number> {
  const lookback = scored < 12 ? 6 : 12;
  let breadth = 0;
  let counted = 0;
  for (const { symbol } of s.hello.symbols) {
    const r = ret(symbol, seq, lookback);
    if (r === null) continue;
    counted++;
    if (r > 0) breadth++;
  }
  const ranked = TRADEABLE.map((symbol) => ({ symbol, rs: ret(symbol, seq, lookback), r6: ret(symbol, seq, 6) }))
    .filter((x): x is { symbol: string; rs: number; r6: number | null } => x.rs !== null)
    .sort((a, b) => b.rs - a.rs || (a.symbol < b.symbol ? -1 : 1));
  const bottom2 = new Set(ranked.slice(-2).map((x) => x.symbol));
  const chaseOk = (x: { r6: number | null }) => breadth >= 7 || x.r6 === null || x.r6 <= 0.06;
  const target = new Map<string, number>();

  if (counted > 0 && breadth >= 5) {
    const weights = [0.25, 0.25, 0.25, 0.2];
    let i = 0;
    for (const x of ranked) {
      if (i >= weights.length) break;
      if (!chaseOk(x)) continue;
      target.set(x.symbol, weights[i]);
      i++;
    }
  } else if (breadth >= 3) {
    const leaders = ranked.filter((x) => x.rs > 0 && chaseOk(x)).slice(0, 2);
    for (const x of leaders) target.set(x.symbol, 0.25);
    const dips = dipCandidates(seq, new Set(target.keys()));
    if (dips.length > 0) target.set(dips[0], 0.12);
    if (target.size < 3 && dips.length > 1) target.set(dips[1], 0.12);
  } else {
    for (const symbol of dipCandidates(seq, new Set()).slice(0, 2)) target.set(symbol, 0.15);
  }
  // 12h re-evaluation exit: bottom-2 RS is dropped when breadth is weak,
  // unless it is there as a deliberate dip-buy in the risk-off sleeve.
  if (breadth < 4 && breadth >= 3) for (const symbol of bottom2) target.delete(symbol);

  for (const symbol of [...target.keys()]) {
    if ((cooldownUntil.get(symbol) ?? -1) > scored) target.delete(symbol);
  }
  // Portfolio drawdown brake scales the whole book down.
  const eq = equityUsd(s);
  const dd = peakEquity > 0 ? eq / peakEquity - 1 : 0;
  if (dd <= -0.1) return new Map(Object.entries(PROBE));
  if (dd <= -0.06) for (const [k, v] of target) target.set(k, v / 2);
  return target;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    const scored = seq - state.warmupBars;
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      arr[seq] = c === null ? null : Number(c);
      closes.set(symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    if (state.warmingUp) return [];

    const eq = equityUsd(state);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? eq / peakEquity - 1 : 0;
    if (dd > -0.04) brakeHalved = false;

    // Track entries/peaks for whatever is held now.
    for (const symbol of [...held.keys()]) if (!state.positions.has(symbol)) held.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const now = closeAt(symbol, seq);
      const h = held.get(symbol);
      if (!h) {
        if (now !== null) held.set(symbol, { entryBar: scored, entryClose: now, peak: now });
      } else if (now !== null && now > h.peak) h.peak = now;
    }

    // --- stops and the hard brake run every bar, ahead of everything else
    const stopSells: OrderInput[] = [];
    const endgame = scored >= ENDGAME_BAR;
    for (const symbol of state.positions.keys()) {
      const h = held.get(symbol);
      const now = closeAt(symbol, seq);
      if (!h || now === null) continue;
      const trail = endgame ? 0.025 : MEME.has(symbol) ? 0.05 : 0.035;
      const stopped = now <= h.peak * (1 - trail) || now <= h.entryClose * (1 - 0.065);
      const rotationDue = rotationSellAt.has(symbol) && scored >= rotationSellAt.get(symbol)!;
      if (stopped || rotationDue) {
        const o = sellOrder(state, symbol, 1);
        if (o) stopSells.push(o);
        if (stopped) cooldownUntil.set(symbol, scored + 12);
        rotationSellAt.delete(symbol);
        held.delete(symbol);
      }
    }
    if (dd <= -0.1) {
      for (const symbol of state.positions.keys()) {
        if (symbol in PROBE) continue;
        if (stopSells.some((o) => o.symbol === symbol)) continue;
        const o = sellOrder(state, symbol, 1);
        if (o) stopSells.push(o);
      }
    } else if (dd <= -0.06 && !brakeHalved) {
      const gross = TRADEABLE.reduce((sum, x) => sum + positionUsd(state, x), 0);
      if (eq > 0 && gross / eq > 0.5) {
        for (const symbol of state.positions.keys()) {
          if (stopSells.some((o) => o.symbol === symbol)) continue;
          const o = sellOrder(state, symbol, 0.5);
          if (o) stopSells.push(o);
        }
        brakeHalved = true;
      }
    }
    if (stopSells.length > 0) return stopSells; // re-entry waits for the next evaluation

    // --- opening probe
    if (!probed) {
      probed = true;
      const orders: OrderInput[] = [];
      let cash = cashUsd(state);
      for (const [symbol, w] of Object.entries(PROBE)) {
        const usd = Math.min(w * eq, cash * 0.99);
        const o = buyOrder(state, symbol, usd);
        if (o) {
          orders.push(o);
          cash -= usd;
        }
      }
      return orders;
    }

    // --- minimum-trades insurance: explicit small rotations, never the
    // end-of-window flatten. Each rotation is a buy now, a sell 5 bars on.
    if (!endgame && (scored === 48 || scored === 54 || scored === 60)) {
      const need = scored === 60 ? 12 : 10;
      if (fills + rotationSellAt.size < need) {
        const orders: OrderInput[] = [];
        let cash = cashUsd(state);
        for (const symbol of TRADEABLE) {
          if (fills + rotationSellAt.size + orders.length * 2 >= need + 2) break;
          if (state.positions.has(symbol) || rotationSellAt.has(symbol)) continue;
          const usd = Math.min(0.08 * eq, cash * 0.9);
          const o = buyOrder(state, symbol, usd);
          if (o) {
            orders.push(o);
            rotationSellAt.set(symbol, scored + 5);
            cash -= usd;
          }
        }
        if (orders.length > 0) return orders;
      }
    }

    // --- scheduled breadth/RS re-evaluation (and the bar after stop sells,
    // when their proceeds are actually in cash)
    const evalBar = scored >= EVAL_EVERY && scored % EVAL_EVERY === 0;
    if (!evalBar && !pendingRebalance) return [];
    pendingRebalance = false;
    if (endgame) return [];

    const target = computeTarget(state, seq, scored);
    const prevTarget = new Set(lastTargetKey === '' ? [] : lastTargetKey.split(','));
    lastTargetKey = [...target.keys()].sort().join(',');

    const sells: OrderInput[] = [];
    const buys: { symbol: string; usd: number }[] = [];
    for (const symbol of TRADEABLE) {
      const cur = eq > 0 ? positionUsd(state, symbol) / eq : 0;
      const tgt = target.get(symbol) ?? 0;
      const diff = tgt - cur;
      // A name entering or leaving the target set trades at any size; a name
      // staying in it only trades past the churn band.
      const enteringOrLeaving = target.has(symbol) !== prevTarget.has(symbol);
      if (Math.abs(diff) <= CHURN && !enteringOrLeaving) continue;
      if (diff < -0.01 && cur > 0) {
        const h = held.get(symbol);
        const young = h !== undefined && scored - h.entryBar < MIN_HOLD;
        if (young && tgt > 0) continue; // min-hold: trims wait, full exits below still allowed only via stops
        if (young) continue;
        const o = sellOrder(state, symbol, Math.min(1, -diff / cur));
        if (o) sells.push(o);
      } else if (diff > 0.01) {
        buys.push({ symbol, usd: diff * eq });
      }
    }
    const orders: OrderInput[] = [...sells];
    let cash = cashUsd(state) * 0.995; // sell proceeds never fund same-reply buys
    for (const b of buys) {
      const usd = Math.min(b.usd, cash);
      const o = buyOrder(state, b.symbol, usd);
      if (o) {
        orders.push(o);
        cash -= usd;
      } else if (b.usd > CHURN * eq) {
        pendingRebalance = true; // retry next bar once sell proceeds land
      }
    }
    if (sells.length > 0 && buys.some((b) => b.usd > CHURN * eq)) pendingRebalance = true;
    return orders;
  },
});
