import { describe, expect, it } from "vitest";
import {
  bandLiquidity,
  bandRange,
  boundaryTicks,
  capFor,
  harmonicLiquidity,
  MAX_BAND_TICKS,
  MAX_TICK,
  meanTick,
  MIN_TICK,
  MOVE_TICKS,
  moveCost,
  quotePrice,
  sqrtPriceAtTick,
} from "../src/math/poolDepth.js";

const Q96 = 2n ** 96n;
const Q128 = 2n ** 128n;

describe("sqrtPriceAtTick, as TickMath.getSqrtPriceAtTick", () => {
  it("matches the library's fixed points", () => {
    expect(sqrtPriceAtTick(0)).toBe(Q96);
    expect(sqrtPriceAtTick(MIN_TICK)).toBe(4295128739n);
    expect(sqrtPriceAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n);
  });

  it("follows sqrt(1.0001^tick) and rises with the tick", () => {
    let previous = 0n;
    for (const tick of [-500_000, -276_324, -1, 1, 198, 50_000, 400_000]) {
      const value = sqrtPriceAtTick(tick);
      const expected = Math.pow(1.0001, tick / 2) * Number(Q96);
      expect(Math.abs(Number(value) / expected - 1)).toBeLessThan(1e-9);
      expect(value).toBeGreaterThan(previous);
      previous = value;
    }
  });

  it("refuses a tick outside the range", () => {
    expect(() => sqrtPriceAtTick(MAX_TICK + 1)).toThrow(RangeError);
    expect(() => sqrtPriceAtTick(0.5)).toThrow(RangeError);
  });
});

describe("moveCost, as PoolDepth.moveCost", () => {
  it("costs about 199,000 to move the test pool 2%", () => {
    // The integration fixture's pool: about 1 per token, 2e19 liquidity, stablecoin as token1.
    const cost = moveCost(-276_324, 2n * 10n ** 19n, true);
    expect(Number(cost) / 1e6).toBeGreaterThan(198_000);
    expect(Number(cost) / 1e6).toBeLessThan(200_000);
  });

  it("uses the pool's own amount formulas, rounded down", () => {
    const L = 10n ** 18n;
    const up = (L * (sqrtPriceAtTick(MOVE_TICKS) - sqrtPriceAtTick(0))) / Q96;
    expect(moveCost(0, L, true)).toBe(up);
    const upper = sqrtPriceAtTick(0);
    const lower = sqrtPriceAtTick(-MOVE_TICKS);
    expect(moveCost(0, L, false)).toBe(((L << 96n) * (upper - lower)) / upper / lower);
  });

  it("is zero without liquidity or when the move leaves the tick range", () => {
    expect(moveCost(0, 0n, true)).toBe(0n);
    expect(moveCost(MAX_TICK - MOVE_TICKS + 1, 10n ** 18n, true)).toBe(0n);
    expect(moveCost(MIN_TICK + MOVE_TICKS - 1, 10n ** 18n, false)).toBe(0n);
  });
});

describe("harmonicLiquidity and meanTick, as PoolDepth", () => {
  it("recovers a steady liquidity from seconds per liquidity", () => {
    // A power of two, so the round trip is exact.
    const L = 2n ** 60n;
    expect(harmonicLiquidity(1800n, 7n, 7n + (1800n * Q128) / L)).toBe(L);
  });

  it("handles a cumulative that wrapped, and nothing elapsed", () => {
    const top = 2n ** 160n;
    const delta = 1800n * Q128;
    expect(harmonicLiquidity(1800n, top - 10n, delta - 10n)).toBe(1n);
    expect(harmonicLiquidity(0n, 1n, 2n)).toBe(0n);
    expect(harmonicLiquidity(10n, 3n, 3n)).toBe(0n);
  });

  it("caps at the largest 128-bit value", () => {
    expect(harmonicLiquidity(1800n, 0n, 1n)).toBe(Q128 - 1n);
  });

  it("rounds the mean tick towards negative infinity, as the oracle does", () => {
    expect(meanTick(0n, 1801n, 1800)).toBe(1);
    expect(meanTick(0n, -1801n, 1800)).toBe(-2);
    expect(meanTick(0n, -1800n, 1800)).toBe(-1);
    expect(meanTick(100n, 100n + 1800n * -276_324n, 1800)).toBe(-276_324);
  });

  it("refuses an average outside the tick range", () => {
    expect(meanTick(0n, BigInt(MAX_TICK + 1) * 1800n, 1800)).toBeNull();
    expect(meanTick(0n, 1n, 0)).toBeNull();
  });
});

describe("the band, as PoolBand.bandLiquidity", () => {
  it("walks the spaced ticks within 2% of the tick", () => {
    expect(bandRange(0, 60)).toEqual({ first: -3, last: 3, words: [-1, 0] });
    expect(bandRange(MAX_TICK - 100, 60)).toBeNull();
  });

  it("finds the boundaries set in the bitmap, ascending", () => {
    // Spaced ticks -2 and 2 (ticks -120 and 120): bit 254 of word -1 and bit 2 of word 0.
    const bitmap = new Map([
      [-1, 1n << 254n],
      [0, 1n << 2n],
    ]);
    expect(boundaryTicks(-3, 3, 60, bitmap)).toEqual([-120, 120]);
  });

  it("counts a band with too many boundaries as unreadable", () => {
    const full = new Map([
      [-1, 2n ** 256n - 1n],
      [0, 2n ** 256n - 1n],
    ]);
    expect(boundaryTicks(-100, 100, 1, full)).toBeNull();
    expect(boundaryTicks(-31, 32, 1, full)).toHaveLength(MAX_BAND_TICKS);
  });

  it("takes the thinnest liquidity up or down", () => {
    // Up: crossing 120 removes 400. Down: crossing -120 removes the 300 it added.
    const boundaries = [
      { tick: -120, net: 300n },
      { tick: 120, net: -400n },
    ];
    expect(bandLiquidity(0, 1000n, boundaries)).toBe(600n);
    expect(bandLiquidity(0, 1000n, [{ tick: -120, net: 1200n }])).toBe(0n);
    expect(bandLiquidity(0, 0n, boundaries)).toBe(0n);
    expect(bandLiquidity(0, 1000n, [])).toBe(1000n);
  });
});

describe("quotePrice and capFor", () => {
  it("prices a whole token in the stablecoin with 18 decimals", () => {
    // One raw stablecoin unit per raw token at tick 0: 1e12 per whole 18-decimal token.
    expect(quotePrice(0, true, 18, 6)).toBe(10n ** 30n);
    const aboutOne = Number(quotePrice(-276_324, true, 18, 6)) / 1e18;
    expect(aboutOne).toBeGreaterThan(0.99);
    expect(aboutOne).toBeLessThan(1.01);
    // The same pool with the token as token1 reads the inverse tick.
    const inverse = Number(quotePrice(276_324, false, 18, 6)) / 1e18;
    expect(Math.abs(inverse / aboutOne - 1)).toBeLessThan(1e-9);
  });

  it("gives the tier's share of the move cost as the open-interest cap", () => {
    expect(capFor(10_000n * 10n ** 6n, 2_500n)).toBe(2_500n * 10n ** 6n);
    expect(capFor(9n, 2_500n)).toBe(2n);
  });
});
