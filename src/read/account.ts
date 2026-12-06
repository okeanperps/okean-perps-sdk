/**
 * Reads one account's positions, margin and vault shares from the chain, and what a trade or a
 * close would do, as the market itself computes it.
 */
import { maxUint256, type Address, type PublicClient } from "viem";
import { marketAbi } from "../contracts.js";
import { perpMarketAbi, poolTwapAdapterAbi } from "../generated/abis.js";
import { toOkeanError } from "../errors.js";
import { BPS } from "../math/market.js";
import { heldShares, type WithdrawalRequest } from "../math/vault.js";
import { windDownFrom } from "../math/windDown.js";
import { priceStatusOf, type PriceStatus } from "../types.js";
import { listMarkets, type MarketInfo } from "./markets.js";

/** An account's position and margin in one market. Amounts are in the margin token's units. */
export interface Position {
  market: MarketInfo;
  /** Signed, 18 decimals: positive long, negative short. Zero when only margin is left. */
  size: bigint;
  /** Average entry: margin token per whole token, 18 decimals. */
  entryPrice: bigint;
  margin: bigint;
  /** Margin after funding, plus unrealized PnL at the mark. */
  equity: bigint;
  maintenance: bigint;
  withdrawable: bigint;
  /** Funding owed now: positive means the account pays. */
  pendingFunding: bigint;
  liquidatable: boolean;
  /**
   * Mark at which the position becomes liquidatable (at or below it for a long, at or above it
   * for a short), from the market's own view; null without a position or when there is none.
   */
  liquidationPrice: bigint | null;
  markPrice: bigint;
  priceStatus: PriceStatus;
  /** When anyone may close the position (UTC seconds) in a market winding down; else null. */
  windDownOpensAt: bigint | null;
}

/** An account's vault shares in one market. */
export interface Liquidity {
  market: MarketInfo;
  shares: bigint;
  /** Shares at the withdrawal value per share, in margin-token units. */
  value: bigint;
  /** The shares asked to withdraw and when; null without a request. */
  request: WithdrawalRequest | null;
  /** True when the shares were written off after the vault's liquidity hit zero. */
  writtenOff: boolean;
}

/** `account`'s position, margin and vault shares in one market; null for what it does not hold. */
export async function readAccountIn(
  client: PublicClient,
  account: Address,
  info: MarketInfo,
): Promise<{ position: Position | null; liquidity: Liquidity | null }> {
  const market = { address: info.address, abi: perpMarketAbi } as const;
  const [[size, entryPrice], margin, shares, [requestShares, availableAt]] = await Promise.all([
    client.readContract({ ...market, functionName: "positions", args: [account] }),
    client.readContract({ ...market, functionName: "margin", args: [account] }),
    client.readContract({ ...market, functionName: "sharesOf", args: [account] }),
    client.readContract({ ...market, functionName: "withdrawalRequest", args: [account] }),
  ]);

  let position: Position | null = null;
  if (size !== 0n || margin !== 0n) {
    const adapter = { address: info.adapter, abi: poolTwapAdapterAbi } as const;
    const [
      equity,
      maintenance,
      withdrawable,
      pendingFunding,
      liquidatable,
      [liquidationOk, liquidationPrice],
      markPrice,
      status,
      windDownOpensAt,
    ] = await Promise.all([
      client.readContract({ ...market, functionName: "equity", args: [account] }),
      client.readContract({ ...market, functionName: "maintenanceMargin", args: [account] }),
      client.readContract({ ...market, functionName: "withdrawable", args: [account] }),
      client.readContract({ ...market, functionName: "pendingFunding", args: [account] }),
      client.readContract({ ...market, functionName: "isLiquidatable", args: [account] }),
      client.readContract({ ...market, functionName: "liquidationPrice", args: [account] }),
      client.readContract({ ...adapter, functionName: "lastPrice" }),
      client.readContract({ ...adapter, functionName: "status" }),
      client.readContract({ ...market, functionName: "closeExpiredOpensAt" }),
    ]);
    position = {
      market: info,
      size,
      entryPrice,
      margin,
      equity,
      maintenance,
      withdrawable,
      pendingFunding,
      liquidatable,
      liquidationPrice: size !== 0n && liquidationOk ? liquidationPrice : null,
      markPrice,
      priceStatus: priceStatusOf(status),
      windDownOpensAt: windDownFrom(windDownOpensAt),
    };
  }

  let liquidity: Liquidity | null = null;
  if (shares !== 0n || requestShares !== 0n) {
    const [nav, totalShares, window] = await Promise.all([
      client.readContract({ ...market, functionName: "navForWithdrawal" }),
      client.readContract({ ...market, functionName: "totalShares" }),
      client.readContract({ ...market, functionName: "WITHDRAWAL_WINDOW" }),
    ]);
    liquidity = {
      market: info,
      shares,
      value: totalShares === 0n ? 0n : (shares * nav) / totalShares,
      ...heldShares(shares, requestShares, availableAt, window),
    };
  }
  return { position, liquidity };
}

export interface AccountState {
  positions: Position[];
  liquidity: Liquidity[];
  /** Markets that could not be read just now. */
  unreadable: Address[];
}

/** Everything `account` holds across the factory's markets, newest market first. */
export async function readAccount(
  client: PublicClient,
  factory: Address,
  account: Address,
): Promise<AccountState> {
  const listed = await listMarkets(client, factory);
  const state: AccountState = { positions: [], liquidity: [], unreadable: [] };
  const results = await Promise.all(
    listed.map(async (entry) => {
      if (!entry.ok) return { address: entry.address, result: null };
      try {
        return {
          address: entry.info.address,
          result: await readAccountIn(client, account, entry.info),
        };
      } catch {
        return { address: entry.info.address, result: null };
      }
    }),
  );
  for (const { address, result } of results) {
    if (!result) {
      state.unreadable.push(address);
      continue;
    }
    if (result.position) state.positions.push(result.position);
    if (result.liquidity) state.liquidity.push(result.liquidity);
  }
  return state;
}

/** Whether `account` backs `market` (its creator or a liquidity provider), so it cannot trade it. */
export async function readIsBacker(
  client: PublicClient,
  info: Pick<MarketInfo, "address" | "creator">,
  account: Address,
): Promise<boolean> {
  if (info.creator.toLowerCase() === account.toLowerCase()) return true;
  return client.readContract({
    address: info.address,
    abi: perpMarketAbi,
    functionName: "isBacker",
    args: [account],
  });
}

/**
 * The market's liquidation price for a position of `size` entered at `entryPrice` with `margin`,
 * such as one a trade would leave; null when there is none.
 */
export async function liquidationPriceFor(
  client: PublicClient,
  market: Address,
  size: bigint,
  entryPrice: bigint,
  margin: bigint,
): Promise<bigint | null> {
  const [ok, price] = await client.readContract({
    address: market,
    abi: perpMarketAbi,
    functionName: "liquidationPriceFor",
    args: [size, entryPrice, margin],
  });
  return ok ? price : null;
}

/** What a trade or close would do, as the market reports it. Amounts in margin-token units. */
export interface Fill {
  fillPrice: bigint;
  realizedPnl: bigint;
  /** The part of a profit paid now, after any haircut. */
  profitPaid: bigint;
  tradingFee: bigint;
  skewFee: bigint;
}

/** Simulates a market write from `account`, throwing an OkeanContractError when it would revert. */
async function simulate(
  client: PublicClient,
  account: Address,
  market: Address,
  functionName: "trade" | "close",
  args: readonly [bigint, bigint] | readonly [bigint],
): Promise<Fill> {
  try {
    const { result } = await client.simulateContract({
      account,
      address: market,
      abi: marketAbi,
      functionName,
      args,
    } as Parameters<typeof client.simulateContract>[0]);
    return result as Fill;
  } catch (error) {
    throw toOkeanError(error) ?? error;
  }
}

/** What `trade(sizeDelta, limitPrice)` from `account` would do now, as the market computes it. */
export function previewTrade(
  client: PublicClient,
  market: Address,
  account: Address,
  sizeDelta: bigint,
  limitPrice: bigint,
): Promise<Fill> {
  return simulate(client, account, market, "trade", [sizeDelta, limitPrice]);
}

/** Most a close may fill worse than its simulated price, in basis points, unless told otherwise. */
export const CLOSE_SLIPPAGE_BPS = 100n;

/**
 * What closing `account`'s position of `size` would do now, as the market computes it, with the
 * limit to send the close with: the simulated fill moved against the account by `slippageBps`.
 * A long closes by selling, so its limit is the lowest price accepted; a short buys.
 */
export async function previewClose(
  client: PublicClient,
  market: Address,
  account: Address,
  size: bigint,
  slippageBps: bigint = CLOSE_SLIPPAGE_BPS,
): Promise<Fill & { limitPrice: bigint }> {
  const selling = size > 0n;
  const fill = await simulate(client, account, market, "close", [selling ? 0n : maxUint256]);
  const limitPrice = selling
    ? (fill.fillPrice * (BPS - slippageBps)) / BPS
    : (fill.fillPrice * (BPS + slippageBps) + BPS - 1n) / BPS;
  return { ...fill, limitPrice };
}
