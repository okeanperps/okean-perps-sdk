import { describe, expect, it } from "vitest";
import {
  capUseBps,
  expectedFill,
  leverageOf,
  limitPrice,
  marginFor,
  notional,
  positionAfter,
  tradingFeeFor,
} from "../src/math/market.js";
import { MARGIN_DECIMALS, USDC, WAD } from "./fixtures.js";

describe("order maths, as the market does it", () => {
  it("fills at the worse of mark and reference, or the mark without a reference", () => {
    expect(expectedFill(true, WAD, (WAD * 101n) / 100n)).toBe((WAD * 101n) / 100n);
    expect(expectedFill(false, WAD, (WAD * 101n) / 100n)).toBe(WAD);
    expect(expectedFill(true, WAD, null)).toBe(WAD);
  });

  it("moves the limit against the trader, rounding a buy up", () => {
    expect(limitPrice(true, WAD, 100n)).toBe((WAD * 101n) / 100n);
    expect(limitPrice(false, WAD, 100n)).toBe((WAD * 99n) / 100n);
    expect(limitPrice(true, 3n, 100n)).toBe(4n);
  });

  it("needs notional over leverage as margin, rounded up", () => {
    expect(marginFor(300n * USDC, 30_000n)).toBe(100n * USDC);
    expect(marginFor(1n, 30_000n)).toBe(1n);
  });

  it("charges the trading fee on the whole size at the fill, rounded up", () => {
    // 100 tokens at 2 USDC, 6 bps: 0.12 USDC.
    expect(tradingFeeFor(100n * WAD, 2n * WAD, 6n, MARGIN_DECIMALS)).toBe(120_000n);
    expect(tradingFeeFor(-100n * WAD, 2n * WAD, 6n, MARGIN_DECIMALS)).toBe(120_000n);
    expect(tradingFeeFor(1n, 1n, 6n, MARGIN_DECIMALS)).toBe(1n);
  });

  const flat = { size: 0n, entryPrice: 0n, margin: 100n * USDC, pendingFunding: 0n };
  const fill = (price: bigint, pnl = 0n, fees = 0n) => ({
    fillPrice: price,
    realizedPnl: pnl,
    profitPaid: pnl > 0n ? pnl : 0n,
    fees,
  });

  it("opens at the fill and takes fees and funding from margin", () => {
    expect(
      positionAfter({ ...flat, pendingFunding: 2n * USDC }, 10n * WAD, fill(WAD, 0n, USDC)),
    ).toEqual({ size: 10n * WAD, entryPrice: WAD, margin: 97n * USDC });
  });

  it("averages the entry on an increase, rounding against the trader", () => {
    const long = { ...flat, size: 1n * WAD, entryPrice: 1n };
    expect(positionAfter(long, 1n * WAD, fill(2n)).entryPrice).toBe(2n);
    const short = { ...flat, size: -1n * WAD, entryPrice: 1n };
    expect(positionAfter(short, -1n * WAD, fill(2n)).entryPrice).toBe(1n);
  });

  it("keeps the entry on a reduce, resets it on a flip and clears it on a close", () => {
    const long = { ...flat, size: 10n * WAD, entryPrice: WAD };
    expect(positionAfter(long, -4n * WAD, fill(2n * WAD, 4n * USDC))).toEqual({
      size: 6n * WAD,
      entryPrice: WAD,
      margin: 104n * USDC,
    });
    expect(positionAfter(long, -15n * WAD, fill(2n * WAD)).entryPrice).toBe(2n * WAD);
    expect(positionAfter(long, -10n * WAD, fill(2n * WAD)).entryPrice).toBe(0n);
  });

  it("books only the profit actually paid under a haircut", () => {
    const long = { ...flat, size: 10n * WAD, entryPrice: WAD };
    const haircut = {
      fillPrice: 2n * WAD,
      realizedPnl: 10n * USDC,
      profitPaid: 6n * USDC,
      fees: 0n,
    };
    expect(positionAfter(long, -10n * WAD, haircut).margin).toBe(106n * USDC);
  });

  it("never leaves margin below zero", () => {
    expect(positionAfter(flat, 10n * WAD, fill(WAD, 0n, 200n * USDC)).margin).toBe(0n);
  });

  it("states leverage as notional over margin", () => {
    expect(leverageOf(300n * WAD, WAD, 100n * USDC, MARGIN_DECIMALS)).toBe(30_000n);
    expect(leverageOf(300n * WAD, WAD, 0n, MARGIN_DECIMALS)).toBeNull();
  });
});

describe("notional and the cap in use, in the margin token's decimals", () => {
  it("prices size x price in the margin token's units, rounded down", () => {
    expect(notional(3n * WAD, WAD / 2n, MARGIN_DECIMALS)).toBe(1_500_000n);
    expect(notional(1n, 1n, MARGIN_DECIMALS)).toBe(0n);
  });

  it("follows the margin token's decimals", () => {
    expect(notional(3n * WAD, WAD / 2n, 18)).toBe(15n * 10n ** 17n);
    expect(tradingFeeFor(100n * WAD, 2n * WAD, 6n, 18)).toBe(12n * 10n ** 16n);
    expect(leverageOf(300n * WAD, WAD, 100n * WAD, 18)).toBe(30_000n);
    expect(() => notional(1n, 1n, 37)).toThrow(RangeError);
    expect(() => notional(1n, 1n, 1.5)).toThrow(RangeError);
  });

  it("gives the larger side's share of the cap", () => {
    const row = {
      longOpenInterest: 1_000n * USDC,
      shortOpenInterest: 400n * USDC,
      openInterestCap: 4_000n * USDC,
    };
    expect(capUseBps(row)).toBe(2_500n);
    expect(capUseBps({ ...row, shortOpenInterest: 3_000n * USDC })).toBe(7_500n);
    expect(capUseBps({ ...row, openInterestCap: 0n })).toBeNull();
  });
});
