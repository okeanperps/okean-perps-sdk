/**
 * The market factory's depth check, computed here exactly as the contracts compute it, for pools
 * the factory's own `preview` view cannot answer yet (it reverts until a pool is registered and its
 * watch period has passed). Each function mirrors one contract function, named beside it, with the
 * same integer arithmetic and rounding; nothing here is an estimate.
 *
 * - `sqrtPriceAtTick`: TickMath.getSqrtPriceAtTick
 * - `moveCost`, `harmonicLiquidity`, `meanTick`: PoolDepth
 * - `bandLiquidity`, `bandRange`: PoolBand.bandLiquidity
 * - `quotePrice`: TickPrice.quotePrice
 */
import { BPS } from "./market.js";

export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;
/** PoolDepth.MOVE_TICKS: 1.0001^198 = 1.019996, a price move just under 2%. */
export const MOVE_TICKS = 198;
/** PoolBand.MAX_BAND_TICKS: a band with more position boundaries counts as no depth. */
export const MAX_BAND_TICKS = 64;
/** PoolBand.MIN_TICK_SPACING: the narrowest tick spacing a launch pool may have. */
export const MIN_TICK_SPACING = 10;
/** MarketFactory.HISTORY_WINDOW (PricingConstants.MARK_WINDOW): the 30-minute window. */
export const HISTORY_WINDOW = 1_800;

const Q96 = 1n << 96n;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

const MULTIPLIERS: ReadonlyArray<readonly [number, bigint]> = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

/** sqrt(1.0001^tick) as a Q64.96 number, rounded up: TickMath.getSqrtPriceAtTick. */
export function sqrtPriceAtTick(tick: number): bigint {
  const absTick = Math.abs(tick);
  if (!Number.isInteger(tick) || absTick > MAX_TICK) throw new RangeError(`Invalid tick ${tick}`);
  let price = absTick & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  for (const [bit, multiplier] of MULTIPLIERS) {
    if (absTick & bit) price = (price * multiplier) >> 128n;
  }
  if (tick > 0) price = MAX_UINT256 / price;
  return (price + (1n << 32n) - 1n) >> 32n;
}

/**
 * Stablecoin (raw units) to add to the pool to raise the token's price 2%, with `liquidity` in
 * range at `tick`, rounded down; zero when the move would leave the tick range: PoolDepth.moveCost.
 */
export function moveCost(tick: number, liquidity: bigint, usdcIsToken1: boolean): bigint {
  if (liquidity === 0n) return 0n;
  if (usdcIsToken1) {
    if (tick < MIN_TICK || tick > MAX_TICK - MOVE_TICKS) return 0n;
    const lo = sqrtPriceAtTick(tick);
    const hi = sqrtPriceAtTick(tick + MOVE_TICKS);
    return (liquidity * (hi - lo)) / Q96;
  }
  if (tick < MIN_TICK + MOVE_TICKS || tick > MAX_TICK) return 0n;
  const upper = sqrtPriceAtTick(tick);
  const lower = sqrtPriceAtTick(tick - MOVE_TICKS);
  return ((liquidity << 96n) * (upper - lower)) / upper / lower;
}

/**
 * Harmonic-mean in-range liquidity over `secondsElapsed` from two readings of the pool's
 * cumulative seconds per liquidity, which may wrap: PoolDepth.harmonicLiquidity.
 */
export function harmonicLiquidity(secondsElapsed: bigint, start: bigint, end: bigint): bigint {
  const delta = BigInt.asUintN(160, end - start);
  if (secondsElapsed === 0n || delta === 0n) return 0n;
  const l = (secondsElapsed * (1n << 128n)) / delta;
  return l > MAX_UINT128 ? MAX_UINT128 : l;
}

/**
 * Mean tick over `window` seconds from two cumulative ticks, rounded towards negative infinity as
 * the pool's own oracle does; null outside the tick range: the tick half of PoolDepth.read.
 */
export function meanTick(
  startCumulative: bigint,
  endCumulative: bigint,
  window: number,
): number | null {
  if (window <= 0) return null;
  const delta = BigInt.asIntN(56, endCumulative - startCumulative);
  const span = BigInt(window);
  let avg = delta / span;
  if (delta < 0n && delta % span !== 0n) avg -= 1n;
  if (avg < BigInt(MIN_TICK) || avg > BigInt(MAX_TICK)) return null;
  return Number(avg);
}

function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/**
 * The spaced ticks PoolBand walks for `tick` and the bitmap words holding them, or null when the
 * band leaves the tick range (PoolBand then reports no depth).
 */
export function bandRange(
  tick: number,
  spacing: number,
): { first: number; last: number; words: number[] } | null {
  const lo = tick - MOVE_TICKS;
  const hi = tick + MOVE_TICKS;
  if (lo < MIN_TICK || hi > MAX_TICK) return null;
  const first = floorDiv(lo, spacing) + 1;
  const last = floorDiv(hi, spacing);
  const words: number[] = [];
  for (let w = first >> 8; w <= last >> 8; w++) words.push(w);
  return { first, last, words };
}

/**
 * The initialized ticks between `first` and `last` (spaced), ascending, as PoolBand._boundaries
 * finds them in the bitmap; null when there are more than MAX_BAND_TICKS (unreadable).
 */
export function boundaryTicks(
  first: number,
  last: number,
  spacing: number,
  bitmap: ReadonlyMap<number, bigint>,
): number[] | null {
  const found: number[] = [];
  for (let c = first; c <= last; c++) {
    const bits = bitmap.get(c >> 8) ?? 0n;
    if (bits === 0n) {
      c = ((c >> 8) + 1) * 256 - 1;
      continue;
    }
    if ((bits & (1n << BigInt(c & 0xff))) === 0n) continue;
    if (found.length === MAX_BAND_TICKS) return null;
    found.push(c * spacing);
  }
  return found;
}

/**
 * The thinnest in-range liquidity within 2% of `tick`, up or down, given `liquidity` in range at
 * `tick` and the net liquidity of each position boundary in the band (ascending):
 * PoolBand.bandLiquidity after its reads.
 */
export function bandLiquidity(
  tick: number,
  liquidity: bigint,
  boundaries: ReadonlyArray<{ tick: number; net: bigint }>,
): bigint {
  if (liquidity === 0n) return 0n;
  let low = liquidity;
  let run = liquidity;
  for (const b of boundaries) {
    if (b.tick > tick) {
      run += b.net;
      if (run < low) low = run;
    }
  }
  run = liquidity;
  for (const b of [...boundaries].reverse()) {
    if (b.tick <= tick) {
      run -= b.net;
      if (run < low) low = run;
    }
  }
  return low <= 0n ? 0n : low;
}

/**
 * Stablecoin per one whole token, 18 decimals, at `tick`: TickPrice.quotePrice.
 * @param baseIsToken0 True when the priced token is the pool's token0.
 */
export function quotePrice(
  tick: number,
  baseIsToken0: boolean,
  baseDecimals: number,
  quoteDecimals: number,
): bigint {
  const sqrtRatio = sqrtPriceAtTick(tick);
  const scale = 10n ** BigInt(baseDecimals + 18);
  let scaled: bigint;
  if (sqrtRatio <= MAX_UINT128) {
    const ratioX192 = sqrtRatio * sqrtRatio;
    scaled = baseIsToken0 ? (ratioX192 * scale) >> 192n : ((1n << 192n) * scale) / ratioX192;
  } else {
    const ratioX128 = (sqrtRatio * sqrtRatio) >> 64n;
    scaled = baseIsToken0 ? (ratioX128 * scale) >> 128n : ((1n << 128n) * scale) / ratioX128;
  }
  return scaled / 10n ** BigInt(quoteDecimals);
}

/** The open-interest cap a tier gives for `cost`: MarketFactory._launchCap's last line. */
export function capFor(cost: bigint, openInterestShareBps: bigint): bigint {
  return (cost * openInterestShareBps) / BPS;
}
