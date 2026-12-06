/**
 * Vault share maths, as the market contract rounds it. Shares carry the margin token's decimals:
 * the first deposit gets one share per margin-token unit.
 */
import { WAD } from "./market.js";

/** What a vault's share maths needs, as readVault reports it. */
export interface ShareFigures {
  lpAssets: bigint;
  totalShares: bigint;
  /** Liquidity value used to price new shares. */
  navForDeposit: bigint;
  /** Liquidity value used to redeem shares. */
  navForWithdrawal: bigint;
  /** Liquidity that can leave now without leaving the skew unbacked. */
  freeCapital: bigint;
}

export interface WithdrawalRequest {
  shares: bigint;
  /** UTC seconds from which it can be taken. */
  availableAt: bigint;
  /** UTC seconds after which it has expired. */
  closesAt: bigint;
}

/** Margin-token value of one share, 1e18 = one whole token; exactly 1 in an empty vault. */
export function shareValue(nav: bigint, totalShares: bigint): bigint {
  return totalShares === 0n ? WAD : (nav * WAD) / totalShares;
}

/** `shares` at the withdrawal value, in margin-token units. */
export function sharesValue(
  shares: bigint,
  figures: Pick<ShareFigures, "totalShares" | "navForWithdrawal">,
): bigint {
  return figures.totalShares === 0n
    ? 0n
    : (shares * figures.navForWithdrawal) / figures.totalShares;
}

/**
 * True when the vault's liquidity is zero with shares still issued. Those shares are worth
 * nothing; the next deposit writes them off and is priced as the first.
 */
export function writeOffPending(figures: Pick<ShareFigures, "lpAssets" | "totalShares">): boolean {
  return figures.lpAssets === 0n && figures.totalShares !== 0n;
}

/** Shares a deposit of `amount` would get now, as the contract rounds them; null when it would refuse. */
export function sharesForDeposit(
  amount: bigint,
  figures: Pick<ShareFigures, "lpAssets" | "totalShares" | "navForDeposit">,
): bigint | null {
  if (figures.totalShares === 0n || writeOffPending(figures)) return amount;
  if (figures.navForDeposit === 0n) return null;
  const shares = (amount * figures.totalShares) / figures.navForDeposit;
  return shares === 0n ? null : shares;
}

/**
 * What withdrawing `shares` would pay now: their value at the withdrawal price, capped by the free
 * capital. A capped payout burns shares in proportion and leaves the rest queued.
 */
export function withdrawalPayout(
  shares: bigint,
  figures: Pick<ShareFigures, "totalShares" | "navForWithdrawal" | "freeCapital">,
): { value: bigint; payout: bigint; capped: boolean } {
  const value = sharesValue(shares, figures);
  const payout = value < figures.freeCapital ? value : figures.freeCapital;
  return { value, payout, capped: payout < value };
}

/**
 * An account's withdrawal request as it stands against the shares it holds. A request left with
 * no shares means they were written off: it redeems nothing, so it is dropped.
 */
export function heldShares(
  shares: bigint,
  requestShares: bigint,
  availableAt: bigint,
  window: bigint,
): { request: WithdrawalRequest | null; writtenOff: boolean } {
  if (requestShares === 0n) return { request: null, writtenOff: false };
  if (shares === 0n) return { request: null, writtenOff: true };
  return {
    request: { shares: requestShares, availableAt, closesAt: availableAt + window },
    writtenOff: false,
  };
}

export type RequestStatus = "cooling" | "open" | "expired";

/** Where a withdrawal request stands at `now` (UTC seconds). */
export function requestStatus(request: WithdrawalRequest, now: bigint): RequestStatus {
  if (now < request.availableAt) return "cooling";
  if (now <= request.closesAt) return "open";
  return "expired";
}
