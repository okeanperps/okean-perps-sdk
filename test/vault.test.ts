import { describe, expect, it } from "vitest";
import {
  heldShares,
  requestStatus,
  sharesForDeposit,
  sharesValue,
  shareValue,
  withdrawalPayout,
  writeOffPending,
  type ShareFigures,
} from "../src/math/vault.js";
import { closeExpiredOpen, windDownFrom } from "../src/math/windDown.js";
import { USDC, WAD } from "./fixtures.js";

function figures(overrides: Partial<ShareFigures> = {}): ShareFigures {
  return {
    lpAssets: 2_000n * USDC,
    totalShares: 2_000n * USDC,
    navForDeposit: 2_200n * USDC,
    navForWithdrawal: 2_100n * USDC,
    freeCapital: 1_500n * USDC,
    ...overrides,
  };
}

describe("share maths", () => {
  it("prices a share in the margin token, at exactly 1 in an empty vault", () => {
    expect(shareValue(0n, 0n)).toBe(WAD);
    expect(shareValue(2_100n * USDC, 2_000n * USDC)).toBe((105n * WAD) / 100n);
  });

  it("values shares at the withdrawal price, and none in an empty vault", () => {
    expect(sharesValue(200n * USDC, figures())).toBe(210n * USDC);
    expect(sharesValue(200n * USDC, figures({ totalShares: 0n }))).toBe(0n);
  });

  it("gives a first deposit one share per unit, and later ones at the deposit value", () => {
    expect(sharesForDeposit(100n * USDC, figures({ totalShares: 0n }))).toBe(100n * USDC);
    // 2,000 shares over 2,200 USDC: 110 USDC buys 100 shares.
    expect(sharesForDeposit(110n * USDC, figures())).toBe(100n * USDC);
    expect(sharesForDeposit(100n * USDC, figures({ navForDeposit: 0n }))).toBeNull();
    expect(sharesForDeposit(1n, figures({ navForDeposit: 10n ** 18n }))).toBeNull();
  });

  it("prices a deposit as the first once liquidity is zero with shares left, as the write-off does", () => {
    const empty = figures({ lpAssets: 0n, totalShares: 2_000n * USDC, navForDeposit: 0n });
    expect(writeOffPending(empty)).toBe(true);
    expect(sharesForDeposit(500n * USDC, empty)).toBe(500n * USDC);
    expect(writeOffPending(figures())).toBe(false);
    expect(writeOffPending(figures({ lpAssets: 0n, totalShares: 0n }))).toBe(false);
  });

  it("drops a request whose shares were written off, and keeps one for shares held", () => {
    expect(heldShares(0n, 0n, 0n, 100n)).toEqual({ request: null, writtenOff: false });
    expect(heldShares(0n, 50n, 1_000n, 100n)).toEqual({ request: null, writtenOff: true });
    expect(heldShares(80n, 50n, 1_000n, 100n)).toEqual({
      request: { shares: 50n, availableAt: 1_000n, closesAt: 1_100n },
      writtenOff: false,
    });
  });

  it("caps a withdrawal at the free capital", () => {
    expect(withdrawalPayout(200n * USDC, figures())).toEqual({
      value: 210n * USDC,
      payout: 210n * USDC,
      capped: false,
    });
    expect(withdrawalPayout(200n * USDC, figures({ freeCapital: 50n * USDC }))).toEqual({
      value: 210n * USDC,
      payout: 50n * USDC,
      capped: true,
    });
  });

  it("follows a request through its wait, its window and its expiry, as the contract does", () => {
    const request = { shares: 1n, availableAt: 1_000n, closesAt: 2_000n };
    expect(requestStatus(request, 999n)).toBe("cooling");
    expect(requestStatus(request, 1_000n)).toBe("open");
    expect(requestStatus(request, 2_000n)).toBe("open");
    expect(requestStatus(request, 2_001n)).toBe("expired");
  });
});

describe("wind-down", () => {
  it("reads zero as not winding down", () => {
    expect(windDownFrom(0n)).toBeNull();
    expect(windDownFrom(1_900_000_000n)).toBe(1_900_000_000n);
  });

  it("opens the close of expired positions at closeExpiredOpensAt, not a second before", () => {
    expect(closeExpiredOpen(null, 2_000_000_000n)).toBe(false);
    expect(closeExpiredOpen(1_000n, 999n)).toBe(false);
    expect(closeExpiredOpen(1_000n, 1_000n)).toBe(true);
  });
});
