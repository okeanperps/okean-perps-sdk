import type { Address } from "viem";

/** A market's risk tier: preset numbers from the factory, never typed in by anyone. */
export type Tier = "guarded" | "standard";

/** A price adapter's status: live, close-only once stale, paused once much older. */
export type PriceStatus = "live" | "closeOnly" | "paused";

/** Order of the contracts' Tier enum (MarketTiers.Tier). */
export const TIERS: readonly Tier[] = ["guarded", "standard"];

/** Each tier's value in the contracts' Tier enum. */
export const TIER_INDEX: Record<Tier, number> = { guarded: 0, standard: 1 };

/** Order of the contracts' PriceStatus enum (IPriceAdapter). */
const PRICE_STATUSES: readonly PriceStatus[] = ["live", "closeOnly", "paused"];

/** The contracts' PriceStatus enum value by name. */
export function priceStatusOf(value: number): PriceStatus {
  return PRICE_STATUSES[value] ?? "paused";
}

/** The contracts' Tier enum value by name. */
export function tierOf(value: number): Tier {
  return TIERS[value] ?? "guarded";
}

/** The stablecoin a deployment's markets take as margin, as its token reports itself. */
export interface MarginToken {
  address: Address;
  symbol: string;
  /** Every margin, stake, fee and vault amount is in units of this many decimals. */
  decimals: number;
}

/** A tier's preset numbers, as `MarketFactory.tierParams` reports them. */
export interface TierParams {
  /** Whole multiple, e.g. 3n for 3x. */
  maxLeverage: bigint;
  maintenanceMarginBps: bigint;
  skewCapRatioBps: bigint;
  maxFundingBpsPerHour: bigint;
  maxSkewFeeBps: bigint;
  /** Margin-token units. */
  minCreatorStake: bigint;
  liquidationTargetBps: bigint;
  /** Seconds a pool must be watched before this tier can launch on it. */
  minPoolAge: bigint;
  /** Margin-token units it must cost to move the pool's price 2%. */
  minMoveCost: bigint;
  openInterestShareBps: bigint;
  moveCapBps: bigint;
}
