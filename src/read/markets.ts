/**
 * Reads markets from the chain: the factory's list, each market's launch details, its live open
 * interest, caps, capital, funding and leverage, and its price adapter's last accepted price.
 */
import { erc20Abi, getAddress, type Address, type PublicClient } from "viem";
import { marketFactoryAbi, perpMarketAbi, poolTwapAdapterAbi } from "../generated/abis.js";
import { notional } from "../math/market.js";
import { windDownFrom } from "../math/windDown.js";
import {
  priceStatusOf,
  TIER_INDEX,
  tierOf,
  type MarginToken,
  type PriceStatus,
  type Tier,
  type TierParams,
} from "../types.js";

/**
 * The margin token `factory` names, with the symbol and decimals the token reports. Every amount
 * the SDK reads or sends is in units of these decimals.
 */
export async function readMarginToken(
  client: PublicClient,
  factory: Address,
): Promise<MarginToken> {
  const address = getAddress(
    await client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "usdc" }),
  );
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { address, symbol, decimals };
}

/** Both tiers' preset numbers, read from the factory. */
export async function readTierParams(
  client: PublicClient,
  factory: Address,
): Promise<Record<Tier, TierParams>> {
  const read = (tier: Tier) =>
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "tierParams",
      args: [TIER_INDEX[tier]],
    });
  const [guarded, standard] = await Promise.all([read("guarded"), read("standard")]);
  return { guarded, standard };
}

/** A market's launch details: fixed once it is created. */
export interface MarketInfo {
  address: Address;
  /** Position in the factory's list; higher is newer. */
  index: number;
  pool: Address;
  token: Address;
  adapter: Address;
  tier: Tier;
  creator: Address;
  /** UTC seconds. */
  createdAt: bigint;
  /** The token's symbol, or null when its contract does not answer. */
  symbol: string | null;
}

export type ListedMarket =
  { ok: true; info: MarketInfo } | { ok: false; address: Address; index: number };

/** `market`'s launch details, as the factory recorded them. */
export async function readMarketInfo(
  client: PublicClient,
  factory: Address,
  market: Address,
  index = -1,
): Promise<MarketInfo> {
  const info = await client.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "info",
    args: [market],
  });
  const symbol = await client
    .readContract({ address: info.token, abi: erc20Abi, functionName: "symbol" })
    .catch(() => null);
  return {
    address: getAddress(market),
    index,
    pool: info.pool,
    token: info.token,
    adapter: info.adapter,
    tier: tierOf(info.tier),
    creator: info.creator,
    createdAt: info.createdAt,
    symbol,
  };
}

/**
 * Every market the factory has launched, newest first, with its launch details. A market whose
 * details cannot be read comes back as `{ ok: false }`, so one broken market never hides the rest.
 */
export async function listMarkets(client: PublicClient, factory: Address): Promise<ListedMarket[]> {
  const count = await client.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "marketCount",
  });
  const indexes = Array.from({ length: Number(count) }, (_, i) => Number(count) - 1 - i);
  const listed = await Promise.all(
    indexes.map(async (index) => ({
      index,
      address: await client.readContract({
        address: factory,
        abi: marketFactoryAbi,
        functionName: "marketAt",
        args: [BigInt(index)],
      }),
    })),
  );
  return Promise.all(
    listed.map(async ({ index, address }): Promise<ListedMarket> => {
      try {
        return { ok: true, info: await readMarketInfo(client, factory, address, index) };
      } catch {
        return { ok: false, address, index };
      }
    }),
  );
}

/** The factory's market at `address`; null when the factory never launched one there. */
export async function findMarket(
  client: PublicClient,
  factory: Address,
  address: Address,
): Promise<MarketInfo | null> {
  const listed = await listMarkets(client, factory);
  const key = address.toLowerCase();
  const entry = listed.find((m) => (m.ok ? m.info.address : m.address).toLowerCase() === key);
  if (!entry) return null;
  if (!entry.ok) throw new Error(`Market ${address} could not be read just now.`);
  return entry.info;
}

/** A market's live figures. Amounts are in the margin token's units. */
export interface MarketLive {
  /** False once a later market replaced this one on the same pool. */
  active: boolean;
  /** The adapter's last accepted price: margin token per whole token, 18 decimals. */
  price: bigint;
  /** UTC seconds the price refers to. */
  priceTime: bigint;
  priceStatus: PriceStatus;
  longSize: bigint;
  shortSize: bigint;
  longOpenInterest: bigint;
  shortOpenInterest: bigint;
  /** |long - short| at the last price. */
  skewNotional: bigint;
  /** Which side is crowded, or null when balanced. */
  skewSide: "long" | "short" | null;
  skewCap: bigint;
  /** Open interest each side may reach. */
  openInterestCap: bigint;
  /** Creator stake plus liquidity: the capital that backs the skew. */
  vaultSize: bigint;
  insurance: bigint;
  /**
   * When anyone may close the positions left (UTC seconds), or null while the market is not
   * winding down. A winding-down market is close-only.
   */
  windDownOpensAt: bigint | null;
}

export type Market = MarketInfo & MarketLive;

/** `info`'s live figures, with amounts in `marginToken`'s units. */
export async function readMarketLive(
  client: PublicClient,
  factory: Address,
  info: MarketInfo,
  marginToken: Pick<MarginToken, "decimals">,
): Promise<MarketLive> {
  const market = { address: info.address, abi: perpMarketAbi } as const;
  const adapter = { address: info.adapter, abi: poolTwapAdapterAbi } as const;
  const [
    current,
    longSize,
    shortSize,
    backing,
    insurance,
    openInterestCap,
    skewCap,
    price,
    status,
    updatedAt,
    windDownOpensAt,
  ] = await Promise.all([
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "marketOf",
      args: [info.pool],
    }),
    client.readContract({ ...market, functionName: "longSize" }),
    client.readContract({ ...market, functionName: "shortSize" }),
    client.readContract({ ...market, functionName: "backing" }),
    client.readContract({ ...market, functionName: "insurance" }),
    client.readContract({ ...market, functionName: "openInterestCap" }),
    client.readContract({ ...market, functionName: "skewCap" }),
    client.readContract({ ...adapter, functionName: "lastPrice" }),
    client.readContract({ ...adapter, functionName: "status" }),
    client.readContract({ ...adapter, functionName: "lastUpdatedAt" }),
    client.readContract({ ...market, functionName: "closeExpiredOpensAt" }),
  ]);
  const d = marginToken.decimals;
  const skew = longSize - shortSize;
  return {
    active: current.toLowerCase() === info.address.toLowerCase(),
    price,
    priceTime: updatedAt,
    priceStatus: priceStatusOf(status),
    longSize,
    shortSize,
    longOpenInterest: notional(longSize, price, d),
    shortOpenInterest: notional(shortSize, price, d),
    skewNotional: notional(skew < 0n ? -skew : skew, price, d),
    skewSide: skew > 0n ? "long" : skew < 0n ? "short" : null,
    skewCap,
    openInterestCap,
    vaultSize: backing,
    insurance,
    windDownOpensAt: windDownFrom(windDownOpensAt),
  };
}

export type MarketRow = ({ ok: true } & Market) | { ok: false; address: Address; index: number };

/**
 * Every market the factory has launched, newest first, with its live figures. A market that cannot
 * be read comes back as `{ ok: false }`. The margin token is read from the factory unless given.
 */
export async function readMarkets(
  client: PublicClient,
  factory: Address,
  marginToken?: Pick<MarginToken, "decimals">,
): Promise<MarketRow[]> {
  const [listed, token] = await Promise.all([
    listMarkets(client, factory),
    marginToken ?? readMarginToken(client, factory),
  ]);
  return Promise.all(
    listed.map(async (entry): Promise<MarketRow> => {
      if (!entry.ok) return entry;
      try {
        const live = await readMarketLive(client, factory, entry.info, token);
        return { ok: true, ...entry.info, ...live };
      } catch {
        return { ok: false, address: entry.info.address, index: entry.info.index };
      }
    }),
  );
}

/** One market with its live figures; null when the factory never launched a market there. */
export async function readMarket(
  client: PublicClient,
  factory: Address,
  address: Address,
  marginToken?: Pick<MarginToken, "decimals">,
): Promise<Market | null> {
  const [info, token] = await Promise.all([
    findMarket(client, factory, address),
    marginToken ?? readMarginToken(client, factory),
  ]);
  if (!info) return null;
  return { ...info, ...(await readMarketLive(client, factory, info, token)) };
}

/** What trading a market needs: its tier's presets and the market's own trading views. */
export interface MarketTerms {
  info: MarketInfo;
  params: TierParams;
  active: boolean;
  price: bigint;
  /** UTC seconds the price refers to. */
  priceTime: bigint;
  priceStatus: PriceStatus;
  /** The entry reference (a short time-average); null while it cannot be read. */
  reference: bigint | null;
  /** Largest move one price update may make. */
  moveCapBps: bigint;
  longSize: bigint;
  shortSize: bigint;
  openInterestCap: bigint;
  skewCap: bigint;
  /** Funding per hour as a share of price, 1e18 = 100%; positive when longs pay. */
  fundingRate: bigint;
  /** Largest leverage each side may open at now, in basis points (10,000 = 1x). */
  maxLeverageBps: { long: bigint; short: bigint };
  /** Share of a winner's profit paid now, 1e18 = in full. */
  haircutRatio: bigint;
  tradingFeeBps: bigint;
  /** Smallest position, as notional in margin-token units. */
  minPositionNotional: bigint;
  windDownOpensAt: bigint | null;
}

/** The factory's market at `address` with its trading terms; null if it never launched one there. */
export async function readMarketTerms(
  client: PublicClient,
  factory: Address,
  address: Address,
): Promise<MarketTerms | null> {
  const info = await findMarket(client, factory, address);
  if (!info) return null;
  const market = { address: info.address, abi: perpMarketAbi } as const;
  const adapter = { address: info.adapter, abi: poolTwapAdapterAbi } as const;
  const source = await client.readContract({ ...market, functionName: "source" });
  const [
    params,
    current,
    price,
    priceTime,
    status,
    [referenceOk, reference],
    moveCapBps,
    longSize,
    shortSize,
    openInterestCap,
    skewCap,
    fundingRate,
    maxLong,
    maxShort,
    haircutRatio,
    tradingFeeBps,
    minPositionNotional,
    windDownOpensAt,
  ] = await Promise.all([
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "tierParams",
      args: [TIER_INDEX[info.tier]],
    }),
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "marketOf",
      args: [info.pool],
    }),
    client.readContract({ ...adapter, functionName: "lastPrice" }),
    client.readContract({ ...adapter, functionName: "lastUpdatedAt" }),
    client.readContract({ ...adapter, functionName: "status" }),
    client.readContract({ ...adapter, functionName: "entryReference", args: [source] }),
    client.readContract({ ...adapter, functionName: "moveCapBps" }),
    client.readContract({ ...market, functionName: "longSize" }),
    client.readContract({ ...market, functionName: "shortSize" }),
    client.readContract({ ...market, functionName: "openInterestCap" }),
    client.readContract({ ...market, functionName: "skewCap" }),
    client.readContract({ ...market, functionName: "fundingRate" }),
    client.readContract({ ...market, functionName: "maxLeverageBps", args: [true] }),
    client.readContract({ ...market, functionName: "maxLeverageBps", args: [false] }),
    client.readContract({ ...market, functionName: "haircutRatio" }),
    client.readContract({ ...market, functionName: "TRADING_FEE_BPS" }),
    client.readContract({ ...market, functionName: "MIN_POSITION_NOTIONAL" }),
    client.readContract({ ...market, functionName: "closeExpiredOpensAt" }),
  ]);
  return {
    info,
    params,
    active: current.toLowerCase() === info.address.toLowerCase(),
    price,
    priceTime,
    priceStatus: priceStatusOf(status),
    reference: referenceOk ? reference : null,
    moveCapBps,
    longSize,
    shortSize,
    openInterestCap,
    skewCap,
    fundingRate,
    maxLeverageBps: { long: maxLong, short: maxShort },
    haircutRatio,
    tradingFeeBps,
    minPositionNotional,
    windDownOpensAt: windDownFrom(windDownOpensAt),
  };
}

/** A market's funding, as its own views report it. */
export interface Funding {
  /** Per hour as a share of price, 1e18 = 100%; positive when longs pay. */
  ratePerHour: bigint;
  /** Cumulative funding paid per whole token by each side: margin token, 18 decimals. */
  longFundingIndex: bigint;
  shortFundingIndex: bigint;
  /** UTC seconds the indexes were last brought up to date. */
  lastFundingTime: bigint;
  /** What `account` owes now, positive when it pays; only when an account is given. */
  pending?: bigint;
}

/** `market`'s funding rate and indexes, and what `account` owes now when given. */
export async function readFunding(
  client: PublicClient,
  market: Address,
  account?: Address,
): Promise<Funding> {
  const m = { address: market, abi: perpMarketAbi } as const;
  const [ratePerHour, longFundingIndex, shortFundingIndex, lastFundingTime, pending] =
    await Promise.all([
      client.readContract({ ...m, functionName: "fundingRate" }),
      client.readContract({ ...m, functionName: "longFundingIndex" }),
      client.readContract({ ...m, functionName: "shortFundingIndex" }),
      client.readContract({ ...m, functionName: "lastFundingTime" }),
      account
        ? client.readContract({ ...m, functionName: "pendingFunding", args: [account] })
        : undefined,
    ]);
  const funding: Funding = { ratePerHour, longFundingIndex, shortFundingIndex, lastFundingTime };
  if (pending !== undefined) funding.pending = pending;
  return funding;
}
