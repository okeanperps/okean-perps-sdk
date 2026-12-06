/**
 * Reads a market's vault from the chain: its capital, insurance, share value and withdrawal
 * timing, and one account's shares and request. Amounts are in the margin token's units.
 */
import type { Address, PublicClient } from "viem";
import { marketFactoryAbi, perpMarketAbi, poolTwapAdapterAbi } from "../generated/abis.js";
import { heldShares, sharesValue, type WithdrawalRequest } from "../math/vault.js";
import { windDownFrom } from "../math/windDown.js";
import { priceStatusOf, type PriceStatus } from "../types.js";
import { findMarket, type MarketInfo } from "./markets.js";

export interface VaultFigures {
  /** False once a later market replaced this one on the same pool. */
  active: boolean;
  priceStatus: PriceStatus;
  /** Creator stake plus liquidity: the capital that backs the skew. */
  backing: bigint;
  creatorStake: bigint;
  /** What liquidity providers' shares own. */
  lpAssets: bigint;
  totalShares: bigint;
  /** Liquidity value used to price new shares. */
  navForDeposit: bigint;
  /** Liquidity value used to redeem shares. */
  navForWithdrawal: bigint;
  /** Liquidity that can leave now without leaving the skew unbacked. */
  freeCapital: bigint;
  insurance: bigint;
  insuranceTarget: bigint;
  /** Traders' net unrealized profit at the mark. */
  traderClaims: bigint;
  /** Share of a winner's profit paid now, 1e18 = in full. */
  haircutRatio: bigint;
  vaultIncome: bigint;
  vaultPaid: bigint;
  /** Seconds from a withdrawal request until it can be taken. */
  cooldown: bigint;
  /** Seconds a matured request stays open. */
  window: bigint;
  /** When anyone may close the positions left (UTC seconds) while winding down; else null. */
  windDownOpensAt: bigint | null;
}

export interface VaultAccount {
  shares: bigint;
  /** Shares at the withdrawal value per share. */
  value: bigint;
  /** An account with margin or a position in a market cannot provide its liquidity. */
  margin: bigint;
  size: bigint;
  request: WithdrawalRequest | null;
  /** True when this account's shares were written off after the vault's liquidity hit zero. */
  writtenOff: boolean;
}

export interface VaultState {
  info: MarketInfo;
  figures: VaultFigures;
  account: VaultAccount | null;
}

/** `info`'s vault figures. */
export async function readVaultFigures(
  client: PublicClient,
  factory: Address,
  info: MarketInfo,
): Promise<VaultFigures> {
  const market = { address: info.address, abi: perpMarketAbi } as const;
  const [
    current,
    status,
    creatorStake,
    lpAssets,
    totalShares,
    navForDeposit,
    navForWithdrawal,
    freeCapital,
    insurance,
    insuranceTarget,
    traderClaims,
    haircutRatio,
    vaultIncome,
    vaultPaid,
    cooldown,
    window,
    windDownOpensAt,
  ] = await Promise.all([
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "marketOf",
      args: [info.pool],
    }),
    client.readContract({ address: info.adapter, abi: poolTwapAdapterAbi, functionName: "status" }),
    client.readContract({ ...market, functionName: "creatorStake" }),
    client.readContract({ ...market, functionName: "lpAssets" }),
    client.readContract({ ...market, functionName: "totalShares" }),
    client.readContract({ ...market, functionName: "navForDeposit" }),
    client.readContract({ ...market, functionName: "navForWithdrawal" }),
    client.readContract({ ...market, functionName: "freeCapital" }),
    client.readContract({ ...market, functionName: "insurance" }),
    client.readContract({ ...market, functionName: "insuranceTarget" }),
    client.readContract({ ...market, functionName: "traderClaims" }),
    client.readContract({ ...market, functionName: "haircutRatio" }),
    client.readContract({ ...market, functionName: "vaultIncome" }),
    client.readContract({ ...market, functionName: "vaultPaid" }),
    client.readContract({ ...market, functionName: "WITHDRAWAL_COOLDOWN" }),
    client.readContract({ ...market, functionName: "WITHDRAWAL_WINDOW" }),
    client.readContract({ ...market, functionName: "closeExpiredOpensAt" }),
  ]);
  return {
    active: current.toLowerCase() === info.address.toLowerCase(),
    priceStatus: priceStatusOf(status),
    backing: creatorStake + lpAssets,
    creatorStake,
    lpAssets,
    totalShares,
    navForDeposit,
    navForWithdrawal,
    freeCapital,
    insurance,
    insuranceTarget,
    traderClaims,
    haircutRatio,
    vaultIncome,
    vaultPaid,
    cooldown,
    window,
    windDownOpensAt: windDownFrom(windDownOpensAt),
  };
}

/** `account`'s shares, request, margin and size in `info`'s market. */
export async function readVaultAccount(
  client: PublicClient,
  info: MarketInfo,
  figures: Pick<VaultFigures, "totalShares" | "navForWithdrawal" | "window">,
  account: Address,
): Promise<VaultAccount> {
  const market = { address: info.address, abi: perpMarketAbi } as const;
  const [shares, [requestShares, availableAt], margin, [size]] = await Promise.all([
    client.readContract({ ...market, functionName: "sharesOf", args: [account] }),
    client.readContract({ ...market, functionName: "withdrawalRequest", args: [account] }),
    client.readContract({ ...market, functionName: "margin", args: [account] }),
    client.readContract({ ...market, functionName: "positions", args: [account] }),
  ]);
  return {
    shares,
    value: sharesValue(shares, figures),
    margin,
    size,
    ...heldShares(shares, requestShares, availableAt, figures.window),
  };
}

/**
 * The factory's market at `market` with its vault, and `account`'s part in it when given. Null
 * when the factory never launched a market there, so no other contract is read as one.
 */
export async function readVault(
  client: PublicClient,
  factory: Address,
  market: Address,
  account?: Address,
): Promise<VaultState | null> {
  const info = await findMarket(client, factory, market);
  if (!info) return null;
  const figures = await readVaultFigures(client, factory, info);
  const mine = account ? await readVaultAccount(client, info, figures, account) : null;
  return { info, figures, account: mine };
}
