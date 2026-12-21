// Solana hourly paper-trading entry.
//
// Approach: rank the universe by multi-horizon log momentum, penalise
// recent volatility, and hold only the strongest few names. Rebalancing
// is deliberately infrequent (every 12 bars, after 12 bars of history)
// and a small hysteresis band keeps a still-positive holding from being
// churned out over a marginal ranking change. Two hard exits run on
// every bar regardless of the rebalance clock: a position down 6% from
// cost, or down 5% across the trailing six bars, is sold in full.
//
// Entries cap acceptable slippage at 60 bps so a large up-gap is not
// chased, while ordinary rotation sells allow 100 bps. Position size
// targets 24% of equity for each of at most three fresh names, winners
// are topped back up when they fall below four fifths of target, and a
// late-window guardrail rotates a minimum slice if fewer than eight
// fills have landed by bar 60, so the run stays rankable.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  horizons: [
    { bars: 6, weight: 1 },
    { bars: 12, weight: 1 },
    { bars: 24, weight: 1 },
    { bars: 48, weight: 0.5 },
  ],
  slots: 3,
  targetBps: 2400n,
  rebalanceGap: 12,
  minBars: 12,
  volPenalty: 0.1,
  hysteresis: 0.0015,
  buySlippageBps: 60,
  sellSlippageBps: 100,
  costStop: 0.06,
  trailingStop: 0.05,
  minFills: 8,
} as const;

// Close history per symbol, warm-up bars included; plus the two pieces
// of bookkeeping the rules need across batches.
const closesBySymbol = new Map<string, number[]>();
// Far in the past, so the first bar with enough history may rebalance.
let lastRebalanceSeq = -1_000_000;
let filledCount = 0;

/**
 * Momentum score for one symbol, or null when there is not yet enough
 * history to judge it. Each horizon contributes its log return scaled
 * by the square root of its length; horizons without data are skipped
 * and the weights renormalised. Once thirteen closes exist, the
 * population volatility of the last twelve hourly log returns is
 * subtracted at a tenth of its size.
 */
function momentumScore(symbol: string): number | null {
  const closes = closesBySymbol.get(symbol);
  if (!closes || closes.length < 7) return null;
  const last = closes[closes.length - 1];
  let weighted = 0;
  let weightSum = 0;
  for (const { bars, weight } of CFG.horizons) {
    if (closes.length > bars) {
      weighted += (weight * Math.log(last / closes[closes.length - 1 - bars])) / Math.sqrt(bars);
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  let score = weighted / weightSum;
  if (closes.length >= 13) {
    const recent: number[] = [];
    for (let i = closes.length - 12; i < closes.length; i++) {
      recent.push(Math.log(closes[i] / closes[i - 1]));
    }
    const mean = recent.reduce((sum, r) => sum + r, 0) / recent.length;
    const variance = recent.reduce((sum, r) => sum + (r - mean) ** 2, 0) / recent.length;
    score -= CFG.volPenalty * Math.sqrt(variance);
  }
  return score;
}

/** Current market value of the holding in `symbol`, zero when flat. */
function holdingValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  return held ? state.value(symbol, held.qty) : 0n;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledCount++;
    }
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) closes.push(Number(close));
      closesBySymbol.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const orders: OrderInput[] = [];
    const stoppedOut = new Set<string>();

    // Hard exits first, on every bar: deep enough under cost, or a
    // sharp enough six-bar slide, and the whole position goes at any
    // slippage. Stopped names are remembered so the rebalance below
    // neither keeps nor re-buys them this bar.
    for (const [symbol, held] of state.positions) {
      const closes = closesBySymbol.get(symbol) ?? [];
      const value = holdingValue(state, symbol);
      const versusCost = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const sixBarSlide =
        closes.length > 6 ? Math.log(closes[closes.length - 1] / closes[closes.length - 7]) : 0;
      if (versusCost < -CFG.costStop || sixBarSlide < -CFG.trailingStop) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: 10_000 });
        stoppedOut.add(symbol);
      }
    }

    // Rank every symbol that has a score, strongest first.
    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, score: momentumScore(symbol) }))
      .filter((row): row is { symbol: string; score: number } => row.score !== null)
      .sort((a, b) => b.score - a.score);
    const historyReady =
      ranked.length > 0 && (closesBySymbol.get(ranked[0].symbol)?.length ?? 0) >= CFG.minBars;

    if (historyReady && seq - lastRebalanceSeq >= CFG.rebalanceGap) {
      lastRebalanceSeq = seq;
      const scoreBySymbol = new Map(ranked.map((row) => [row.symbol, row.score]));

      // Desired book: the top names, positive scores only.
      const wanted = ranked
        .slice(0, CFG.slots)
        .filter((row) => row.score > 0)
        .map((row) => row.symbol);
      const cutScore = ranked.length >= CFG.slots ? ranked[CFG.slots - 1].score : -Infinity;

      // Anything held but not wanted is sold, unless its score is
      // still positive and within the hysteresis band of the cut, in
      // which case it may stay as one extra holding.
      for (const [symbol, held] of state.positions) {
        if (wanted.includes(symbol) || stoppedOut.has(symbol)) continue;
        const score = scoreBySymbol.get(symbol) ?? -Infinity;
        if (score > 0 && score > cutScore - CFG.hysteresis && wanted.length < CFG.slots + 1) {
          wanted.push(symbol);
        } else {
          orders.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: CFG.sellSlippageBps,
          });
        }
      }

      // Fresh names may only fill the slots not already taken by kept
      // holdings; kept holdings are topped up separately below.
      const keptHoldings = wanted.filter(
        (symbol) => state.positions.has(symbol) && !stoppedOut.has(symbol),
      );
      const openSlots = Math.max(0, CFG.slots - keptHoldings.length);
      const targetNotional = (CFG.targetBps * state.equity) / BPS;
      const weightCapNotional = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let spendableCash = state.cash;

      // Queue a buy for at most `amount`, clamped by the cash still
      // unspent this bar and by the per-symbol weight cap, and
      // dropped entirely when what remains is below the venue minimum.
      const queueBuy = (symbol: string, amount: bigint) => {
        let notional = amount;
        if (notional > spendableCash) notional = spendableCash;
        const capHeadroom = weightCapNotional - holdingValue(state, symbol);
        if (notional > capHeadroom) notional = capHeadroom;
        if (notional < minNotional) return;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: CFG.buySlippageBps,
        });
        spendableCash -= notional;
      };

      for (const symbol of wanted.filter((s) => !state.positions.has(s)).slice(0, openSlots)) {
        queueBuy(symbol, targetNotional);
      }
      for (const symbol of keptHoldings) {
        const current = holdingValue(state, symbol);
        if (current * 5n < targetNotional * 4n) queueBuy(symbol, targetNotional - current);
      }
    }

    // Rankability insurance: if bar 60 arrives with fewer than eight
    // fills and nothing else to do, rotate a minimum-size slice --
    // sell a quarter of the first holding when it is comfortably
    // large, otherwise buy twice the minimum of the top-ranked name.
    if (orders.length === 0 && seq >= 60 && filledCount < CFG.minFills) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const firstHolding = [...state.positions.entries()][0];
      if (firstHolding && state.value(firstHolding[0], firstHolding[1].qty) > minNotional * 4n) {
        orders.push({
          side: 'sell',
          symbol: firstHolding[0],
          qty: firstHolding[1].qty / 4n,
          max_slippage_bps: 10_000,
        });
      } else if (state.cash > minNotional * 2n && ranked.length > 0) {
        orders.push({
          side: 'buy',
          symbol: ranked[0].symbol,
          notional_quote_units: minNotional * 2n,
          max_slippage_bps: 10_000,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
