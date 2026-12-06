/**
 * Order and position maths, as the market contract does it and as the Okean Perps app shows it.
 * Sizes are whole tokens with 18 decimals (positive long, negative short), prices are margin-token
 * per whole token with 18 decimals, and amounts are in the margin token's own units, whose
 * decimals are read from the factory (see readMarginToken).
 */

export const BPS = 10_000n;
export const WAD = 10n ** 18n;

/** Size and price both carry 18 decimals: size x price / 10^(36 - decimals) is margin-token units. */
function sizePriceScale(marginDecimals: number): bigint {
  if (!Number.isInteger(marginDecimals) || marginDecimals < 0 || marginDecimals > 36) {
    throw new RangeError(`Invalid margin-token decimals ${marginDecimals}`);
  }
  return 10n ** BigInt(36 - marginDecimals);
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/** `size` at `price`, in margin-token units, rounded down. */
export function notional(size: bigint, price: bigint, marginDecimals: number): bigint {
  return (size * price) / sizePriceScale(marginDecimals);
}

/** Share of the open-interest cap the larger side uses, in basis points; null without a cap. */
export function capUseBps(figures: {
  longOpenInterest: bigint;
  shortOpenInterest: bigint;
  openInterestCap: bigint;
}): bigint | null {
  if (figures.openInterestCap === 0n) return null;
  const larger =
    figures.longOpenInterest > figures.shortOpenInterest
      ? figures.longOpenInterest
      : figures.shortOpenInterest;
  return (larger * BPS) / figures.openInterestCap;
}

/**
 * The price a buy or sell fills at as the market computes it: the worse for the trader of the
 * mark and the entry reference, or the mark while the reference cannot be read.
 */
export function expectedFill(buy: boolean, mark: bigint, reference: bigint | null): bigint {
  if (reference === null) return mark;
  if (buy) return mark > reference ? mark : reference;
  return mark < reference ? mark : reference;
}

/** The limit a trade is sent with: `price` moved against the trader by `slippageBps`. */
export function limitPrice(buy: boolean, price: bigint, slippageBps: bigint): bigint {
  return buy ? (price * (BPS + slippageBps) + BPS - 1n) / BPS : (price * (BPS - slippageBps)) / BPS;
}

/** Margin a position of `notionalAmount` needs at `leverageBps` (10,000 = 1x), rounded up. */
export function marginFor(notionalAmount: bigint, leverageBps: bigint): bigint {
  return (notionalAmount * BPS + leverageBps - 1n) / leverageBps;
}

/** Trading fee on `size` at `price`, in margin-token units, rounded up as the market charges it. */
export function tradingFeeFor(
  size: bigint,
  price: bigint,
  feeBps: bigint,
  marginDecimals: number,
): bigint {
  const scale = sizePriceScale(marginDecimals) * BPS;
  return (abs(size) * price * feeBps + scale - 1n) / scale;
}

export interface PositionAfter {
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
}

/**
 * The position a trade of `delta` leaves, as the market books it: PnL realized on the reduced
 * part, the entry averaged on an increase or reset on a flip, fees and funding taken from margin.
 * `fill` is what the market reports for the trade (see previewTrade).
 */
export function positionAfter(
  before: { size: bigint; entryPrice: bigint; margin: bigint; pendingFunding: bigint },
  delta: bigint,
  fill: { fillPrice: bigint; realizedPnl: bigint; profitPaid: bigint; fees: bigint },
): PositionAfter {
  const s0 = before.size;
  const s1 = s0 + delta;
  const buy = delta > 0n;
  const reduce = s0 !== 0n && s0 > 0n !== buy ? (abs(delta) < abs(s0) ? abs(delta) : abs(s0)) : 0n;
  const open = abs(delta) - reduce;

  let entryPrice: bigint;
  if (s1 === 0n) entryPrice = 0n;
  else if (open === 0n) entryPrice = before.entryPrice;
  else if (s0 === 0n || reduce > 0n) entryPrice = fill.fillPrice;
  else {
    // Rounded against the trader, as the market does: up for a long, down for a short.
    const num = abs(s0) * before.entryPrice + open * fill.fillPrice;
    const total = abs(s0) + open;
    entryPrice = s0 > 0n ? (num + total - 1n) / total : num / total;
  }

  const pnl = fill.realizedPnl > 0n ? fill.profitPaid : fill.realizedPnl;
  let margin = before.margin - before.pendingFunding + pnl - fill.fees;
  if (margin < 0n) margin = 0n;
  return { size: s1, entryPrice, margin };
}

/** Leverage, in basis points, of `size` at `price` on `margin`; null without margin. */
export function leverageOf(
  size: bigint,
  price: bigint,
  margin: bigint,
  marginDecimals: number,
): bigint | null {
  if (margin <= 0n) return null;
  return (notional(abs(size), price, marginDecimals) * BPS) / margin;
}
