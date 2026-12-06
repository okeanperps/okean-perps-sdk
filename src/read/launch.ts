/**
 * Reads what launching a market needs: a token's margin-token pools on the Uniswap v3 factory the
 * market factory accepts, each pool's registration and market, whether each tier qualifies yet,
 * and which pools are deep enough to launch on. Every number comes from the chain; the tiers' from
 * `MarketFactory.tierParams`.
 */
import { erc20Abi, getAddress, zeroAddress, type Address, type PublicClient } from "viem";
import { toOkeanError, type OkeanContractError } from "../errors.js";
import {
  marketFactoryAbi,
  uniswapV3FactoryAbi,
  uniswapV3PoolLaunchAbi,
  uniswapV3PoolTicksAbi,
} from "../generated/abis.js";
import {
  bandLiquidity,
  bandRange,
  boundaryTicks,
  capFor,
  harmonicLiquidity,
  HISTORY_WINDOW,
  meanTick,
  MIN_TICK_SPACING,
  moveCost,
  quotePrice,
} from "../math/poolDepth.js";
import { TIER_INDEX, TIERS, type Tier, type TierParams } from "../types.js";

/** The fee levels a Uniswap v3 factory enables by default, in hundredths of a basis point. */
export const FEE_LEVELS = [100, 500, 3000, 10000] as const;
/** Fee levels whose tick spacing is below the factory's minimum of 10. */
const TOO_FINE = new Set<number>([100]);

export interface FoundPool {
  address: Address;
  fee: number;
  /** Margin token the pool holds, as a plain sign of its depth. */
  marginBalance: bigint;
  /** Its fee level is too fine for a market (tick spacing under 10). */
  tooFine: boolean;
  /** UTC seconds the factory started watching it; null if never registered. */
  registeredAt: bigint | null;
  /** The pool's current market, if any. */
  market: Address | null;
}

/** Every margin-token pool of `token` on the Uniswap v3 factory the market factory accepts. */
export async function findPools(
  client: PublicClient,
  factory: Address,
  token: Address,
): Promise<FoundPool[]> {
  const [dex, margin] = await Promise.all([
    client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "dexFactory" }),
    client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "usdc" }),
  ]);
  const pools = await Promise.all(
    FEE_LEVELS.map(async (fee) => ({
      fee,
      address: await client.readContract({
        address: dex,
        abi: uniswapV3FactoryAbi,
        functionName: "getPool",
        args: [token, margin, fee],
      }),
    })),
  );
  return Promise.all(
    pools
      .filter((p) => p.address !== zeroAddress)
      .map(async ({ fee, address }): Promise<FoundPool> => {
        const [marginBalance, reg, market] = await Promise.all([
          client.readContract({
            address: margin,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [address],
          }),
          client.readContract({
            address: factory,
            abi: marketFactoryAbi,
            functionName: "registration",
            args: [address],
          }),
          client.readContract({
            address: factory,
            abi: marketFactoryAbi,
            functionName: "marketOf",
            args: [address],
          }),
        ]);
        return {
          address: getAddress(address),
          fee,
          marginBalance,
          tooFine: TOO_FINE.has(fee),
          registeredAt: reg.registeredAt === 0n ? null : reg.registeredAt,
          market: market === zeroAddress ? null : market,
        };
      }),
  );
}

export interface TierReadiness {
  tier: Tier;
  /** UTC seconds the tier's watch period ends for this pool. */
  readyAt: bigint;
  /** What a launch would get now, from the factory's preview; null when it refuses to say. */
  moveCost: bigint | null;
  maxOpenInterest: bigint | null;
  /** True when the factory's preview answers and the pool is deep enough for the tier. */
  qualifies: boolean;
  /** Why the factory's preview refused, such as PoolTooYoung; null when it answered. */
  error: OkeanContractError | null;
}

/** Whether each tier could launch on `pool` now, and why not, from the factory's own preview. */
export async function readTierReadiness(
  client: PublicClient,
  factory: Address,
  pool: Address,
  registeredAt: bigint,
  params: Record<Tier, TierParams>,
): Promise<TierReadiness[]> {
  return Promise.all(
    TIERS.map(async (tier): Promise<TierReadiness> => {
      const readyAt = registeredAt + params[tier].minPoolAge;
      try {
        const [cost, maxOpenInterest] = await client.readContract({
          address: factory,
          abi: marketFactoryAbi,
          functionName: "preview",
          args: [pool, TIER_INDEX[tier]],
        });
        return {
          tier,
          readyAt,
          moveCost: cost,
          maxOpenInterest,
          qualifies: cost >= params[tier].minMoveCost,
          error: null,
        };
      } catch (error) {
        const revert = toOkeanError(error);
        if (!revert) throw error;
        return {
          tier,
          readyAt,
          moveCost: null,
          maxOpenInterest: null,
          qualifies: false,
          error: revert,
        };
      }
    }),
  );
}

export type PoolStage =
  /** Never registered: registering starts the watch period. */
  | { kind: "unregistered" }
  /** Registered; Guarded can launch at `readyAt` (UTC seconds). */
  | { kind: "watching"; registeredAt: bigint; readyAt: bigint }
  /** Watched long enough: a Guarded market can launch now. */
  | { kind: "ready"; registeredAt: bigint };

export interface LaunchablePool {
  pool: Address;
  token: Address;
  name: string | null;
  symbol: string | null;
  /** Fee level in hundredths of a basis point, e.g. 3000 for 0.30%. */
  fee: number;
  tickSpacing: number;
  stage: PoolStage;
  /** Margin-token units it costs to move the pool's price 2%, as the factory reckons it. */
  moveCost: bigint;
  /** The open-interest cap a Guarded market launched now would get. */
  guardedCap: bigint;
  /**
   * "factory": from the factory's own `preview`. "computed": the factory refuses to answer before
   * the watch period ends, so this is the same calculation done here (see math/poolDepth); for a
   * pool not registered yet it covers the last 30 minutes only.
   */
  depthSource: "factory" | "computed";
  /** 30-minute time-averaged price: margin token per whole token, 18 decimals. */
  twapPrice: bigint;
}

/** Null for a read that reverts, so one unreadable value drops its pool rather than the batch. */
function maybe<T>(read: Promise<T>): Promise<T | null> {
  return read.catch(() => null);
}

/** One pool, read at `blockNumber`; null when it cannot launch a Guarded market. */
async function readOne(
  client: PublicClient,
  factory: Address,
  pool: Address,
  guarded: TierParams,
  margin: { address: Address; decimals: number },
  block: { number: bigint; timestamp: bigint },
): Promise<LaunchablePool | null> {
  const blockNumber = block.number;
  const now = block.timestamp;
  const at = { blockNumber } as const;
  const p = { address: pool, abi: uniswapV3PoolLaunchAbi, ...at } as const;
  const [token0, token1, fee, tickSpacing, observed, reg, market] = await Promise.all([
    maybe(client.readContract({ ...p, functionName: "token0" })),
    maybe(client.readContract({ ...p, functionName: "token1" })),
    maybe(client.readContract({ ...p, functionName: "fee" })),
    maybe(
      client.readContract({
        address: pool,
        abi: uniswapV3PoolTicksAbi,
        functionName: "tickSpacing",
        ...at,
      }),
    ),
    maybe(client.readContract({ ...p, functionName: "observe", args: [[HISTORY_WINDOW, 0]] })),
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "registration",
      args: [pool],
      ...at,
    }),
    client.readContract({
      address: factory,
      abi: marketFactoryAbi,
      functionName: "marketOf",
      args: [pool],
      ...at,
    }),
  ]);
  if (token0 === null || token1 === null || fee === null || tickSpacing === null) return null;
  const marginKey = margin.address.toLowerCase();
  const stableIsToken1 = token1.toLowerCase() === marginKey;
  if (!stableIsToken1 && token0.toLowerCase() !== marginKey) return null;
  const token = getAddress(stableIsToken1 ? token0 : token1);

  // PoolDepth.read: a pool that cannot answer for 30 minutes counts as no depth. A pool with a
  // market, live or replaced, is not one to launch on.
  if (!observed || market !== zeroAddress || tickSpacing < MIN_TICK_SPACING) return null;
  const [[tickThen, tickNow], [perLiquidityThen, perLiquidityNow]] = observed;
  if (
    tickThen === undefined ||
    tickNow === undefined ||
    perLiquidityThen === undefined ||
    perLiquidityNow === undefined
  ) {
    return null;
  }
  const tick = meanTick(tickThen, tickNow, HISTORY_WINDOW);
  if (tick === null) return null;

  // MarketFactory._launchCap: the lower of the last 30 minutes' liquidity and, once registered,
  // the liquidity since registration. In the block the pool was registered nothing has been
  // watched yet, so the 30-minute figure stands in.
  const recent = harmonicLiquidity(BigInt(HISTORY_WINDOW), perLiquidityThen, perLiquidityNow);
  const { registeredAt } = reg;
  const watched =
    registeredAt === 0n || registeredAt === now
      ? recent
      : harmonicLiquidity(now - registeredAt, reg.secondsPerLiquidityX128, perLiquidityNow);
  const liquidity = recent < watched ? recent : watched;
  // The band never holds more than `liquidity`, so this bounds the cost from above.
  if (moveCost(tick, liquidity, stableIsToken1) < guarded.minMoveCost) return null;

  const readyAt = registeredAt + guarded.minPoolAge;
  const stage: PoolStage =
    registeredAt === 0n
      ? { kind: "unregistered" }
      : now < readyAt
        ? { kind: "watching", registeredAt, readyAt }
        : { kind: "ready", registeredAt };

  const t = { address: token, abi: erc20Abi, ...at } as const;
  const [name, symbol, decimals] = await Promise.all([
    maybe(client.readContract({ ...t, functionName: "name" })),
    maybe(client.readContract({ ...t, functionName: "symbol" })),
    maybe(client.readContract({ ...t, functionName: "decimals" })),
  ]);
  // MarketFactory._checkPool refuses a token without decimals or with more than 18.
  if (decimals === null || decimals > 18) return null;

  let cost: bigint;
  let cap: bigint;
  let depthSource: LaunchablePool["depthSource"];
  if (stage.kind === "ready") {
    const preview = await maybe(
      client.readContract({
        address: factory,
        abi: marketFactoryAbi,
        functionName: "preview",
        args: [pool, TIER_INDEX.guarded],
        ...at,
      }),
    );
    // The factory refuses: the pool cannot answer for 30 minutes any more.
    if (!preview) return null;
    [cost, cap] = preview;
    depthSource = "factory";
  } else {
    cost = moveCost(
      tick,
      await bandOf(client, pool, tick, tickSpacing, liquidity, at),
      stableIsToken1,
    );
    cap = capFor(cost, guarded.openInterestShareBps);
    depthSource = "computed";
  }
  if (cost < guarded.minMoveCost) return null;

  return {
    pool: getAddress(pool),
    token,
    name,
    symbol,
    fee,
    tickSpacing,
    stage,
    moveCost: cost,
    guardedCap: cap,
    depthSource,
    twapPrice: quotePrice(tick, stableIsToken1, decimals, margin.decimals),
  };
}

/**
 * The thinnest liquidity within 2% of `tick`, as PoolBand reads it from the pool's tick bitmap
 * and boundaries; zero when the band cannot be read, as PoolBand counts it.
 */
async function bandOf(
  client: PublicClient,
  pool: Address,
  tick: number,
  tickSpacing: number,
  liquidity: bigint,
  at: { blockNumber: bigint },
): Promise<bigint> {
  const range = bandRange(tick, tickSpacing);
  if (!range) return 0n;
  const ticks = { address: pool, abi: uniswapV3PoolTicksAbi, ...at } as const;
  const words = await Promise.all(
    range.words.map((word) =>
      maybe(client.readContract({ ...ticks, functionName: "tickBitmap", args: [word] })),
    ),
  );
  const bitmap = new Map<number, bigint>();
  for (const [i, word] of range.words.entries()) {
    const bits = words[i];
    if (bits === null || bits === undefined) return 0n;
    bitmap.set(word, bits);
  }
  const boundaries = boundaryTicks(range.first, range.last, tickSpacing, bitmap);
  if (!boundaries) return 0n;
  const nets = await Promise.all(
    boundaries.map((t) =>
      maybe(client.readContract({ ...ticks, functionName: "ticks", args: [t] })),
    ),
  );
  const band: { tick: number; net: bigint }[] = [];
  for (const [i, t] of boundaries.entries()) {
    const info = nets[i];
    if (info === null || info === undefined) return 0n;
    band.push({ tick: t, net: info[1] });
  }
  return bandLiquidity(tick, liquidity, band);
}

export interface LaunchablePoolsRead {
  /** UTC seconds of the block everything was read at. */
  blockTime: bigint;
  /** Deepest first. */
  pools: LaunchablePool[];
}

/**
 * Of `pools`, those a Guarded market could launch on, now or once registered and watched: deep
 * enough for the tier, with no market yet. Every figure is read at one block; deepest first.
 * `guarded` is the Guarded tier's presets, read from the factory unless given.
 */
export async function readLaunchablePools(
  client: PublicClient,
  factory: Address,
  pools: readonly Address[],
  guarded?: TierParams,
): Promise<LaunchablePoolsRead> {
  const block = await client.getBlock({ blockTag: "latest" });
  const at = { blockNumber: block.number } as const;
  const [params, marginAddress] = await Promise.all([
    guarded ??
      client.readContract({
        address: factory,
        abi: marketFactoryAbi,
        functionName: "tierParams",
        args: [TIER_INDEX.guarded],
        ...at,
      }),
    client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "usdc", ...at }),
  ]);
  const decimals = await client.readContract({
    address: marginAddress,
    abi: erc20Abi,
    functionName: "decimals",
    ...at,
  });
  const margin = { address: marginAddress, decimals };
  const read = await Promise.all(
    pools.map((pool) => readOne(client, factory, pool, params, margin, block)),
  );
  return {
    blockTime: block.timestamp,
    pools: read
      .filter((p): p is LaunchablePool => p !== null)
      .sort((a, b) => (b.moveCost > a.moveCost ? 1 : b.moveCost < a.moveCost ? -1 : 0)),
  };
}

/** `token`'s margin-token pools a Guarded market could launch on, deepest first. */
export async function findLaunchablePools(
  client: PublicClient,
  factory: Address,
  token: Address,
  guarded?: TierParams,
): Promise<LaunchablePoolsRead> {
  const found = await findPools(client, factory, token);
  return readLaunchablePools(
    client,
    factory,
    found.filter((p) => !p.tooFine && p.market === null).map((p) => p.address),
    guarded,
  );
}
