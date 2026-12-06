import { maxUint256, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { marketFactoryAbi } from "../../src/contracts.js";
import { isOkeanError } from "../../src/errors.js";
import {
  findLaunchablePools,
  findPools,
  readLaunchablePools,
  readTierReadiness,
} from "../../src/read/launch.js";
import { listMarkets, readTierParams } from "../../src/read/markets.js";
import type { TierParams } from "../../src/types.js";
import { approveMarginToken, launchMarket, registerPool } from "../../src/write.js";
import { USDC } from "../fixtures.js";
import { artifact, startChain, type LocalChain, type Signer } from "./anvil.js";
import { claimUsdc, deployFactory, FEE, GUARDED, newPool, type Deployed } from "./launch.js";

let chain: LocalChain;
let deployed: Deployed;
let creator: Signer;
let tiers: Record<"guarded" | "standard", TierParams>;
/** Registered through the SDK, with position boundaries thinning the band above the price. */
let watched: { token: Address; pool: Address };
/** Never registered. */
let fresh: { token: Address; pool: Address };

const poolAbi = () => artifact("MockLaunchPool").abi;

beforeAll(async () => {
  chain = await startChain();
  deployed = await deployFactory(chain);
  creator = await chain.newSigner();
  await claimUsdc(creator, deployed.usdc);
  tiers = await readTierParams(chain.publicClient, deployed.factory);
  watched = await newPool(chain, deployed, "WCH");
  fresh = await newPool(chain, deployed, "NEW");
  await chain.write(watched.pool, poolAbi(), "setTickNet", [-276_300, -5n * 10n ** 18n]);
  await chain.write(watched.pool, poolAbi(), "setTickNet", [-276_420, 2n * 10n ** 18n]);
}, 120_000);

afterAll(() => chain?.stop());

describe("finding and registering pools", () => {
  it("registers a pool through the write helper and finds it with its registration", async () => {
    const before = await findPools(chain.publicClient, deployed.factory, watched.token);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ address: watched.pool, fee: FEE, registeredAt: null });

    await chain.confirm(
      await registerPool(creator.wallet, { factory: deployed.factory, pool: watched.pool }),
    );
    const [found] = await findPools(chain.publicClient, deployed.factory, watched.token);
    expect(found?.registeredAt).not.toBeNull();
    expect(found?.market).toBeNull();

    const again = await registerPool(creator.wallet, {
      factory: deployed.factory,
      pool: watched.pool,
    }).catch((e: unknown) => e);
    expect(isOkeanError(again, "AlreadyRegistered")).toBe(true);
  });

  it("explains, per tier, why the factory will not launch on a pool still being watched", async () => {
    const [found] = await findPools(chain.publicClient, deployed.factory, watched.token);
    const readiness = await readTierReadiness(
      chain.publicClient,
      deployed.factory,
      watched.pool,
      found!.registeredAt!,
      tiers,
    );
    expect(readiness.map((r) => r.tier)).toEqual(["guarded", "standard"]);
    for (const r of readiness) {
      expect(r.readyAt).toBe(found!.registeredAt! + tiers[r.tier].minPoolAge);
      expect(r.qualifies).toBe(false);
      expect(r.error?.errorName).toBe("PoolTooYoung");
    }
  });

  it("lists pools a Guarded market can launch on, unregistered ones included", async () => {
    // An hour of price history: past the 30 minutes every pool must answer for, inside the watch.
    await chain.increaseTime(3600);
    const read = await readLaunchablePools(chain.publicClient, deployed.factory, [
      watched.pool,
      fresh.pool,
    ]);
    expect(read.pools.map((p) => p.pool).sort()).toEqual([fresh.pool, watched.pool].sort());
    const byPool = new Map(read.pools.map((p) => [p.pool, p]));
    expect(byPool.get(fresh.pool)?.stage).toEqual({ kind: "unregistered" });
    expect(byPool.get(watched.pool)?.stage.kind).toBe("watching");
    for (const pool of read.pools) {
      expect(pool.depthSource).toBe("computed");
      expect(pool.moveCost).toBeGreaterThanOrEqual(tiers.guarded.minMoveCost);
      expect(Number(pool.twapPrice) / 1e18).toBeCloseTo(1, 1);
    }
    // The boundaries above the price thin the band, so it costs less to move than the fresh pool.
    expect(byPool.get(watched.pool)!.moveCost).toBeLessThan(byPool.get(fresh.pool)!.moveCost);
  });
});

describe("the depth worked out here, against the factory's own", () => {
  it("gives exactly the factory's preview, with the band and the liquidity since registration", async () => {
    await chain.increaseTime(24 * 3600 + 60);
    const stillWatching = { ...tiers.guarded, minPoolAge: 10n ** 9n, minMoveCost: 0n };
    const computed = await readLaunchablePools(
      chain.publicClient,
      deployed.factory,
      [watched.pool],
      stillWatching,
    );
    const [cost, cap] = await chain.read<readonly [bigint, bigint]>(
      deployed.factory,
      marketFactoryAbi,
      "preview",
      [watched.pool, GUARDED],
    );
    expect(computed.pools[0]).toMatchObject({
      depthSource: "computed",
      moveCost: cost,
      guardedCap: cap,
    });

    const ready = await findLaunchablePools(chain.publicClient, deployed.factory, watched.token);
    expect(ready.pools[0]).toMatchObject({
      pool: watched.pool,
      stage: { kind: "ready" },
      depthSource: "factory",
      moveCost: cost,
      guardedCap: cap,
    });
  });
});

describe("launching a market through the write helpers", () => {
  it("refuses a stake under the tier's minimum, then launches with it", async () => {
    const factory = deployed.factory;
    await chain.confirm(
      await approveMarginToken(creator.wallet, {
        token: deployed.usdc,
        spender: factory,
        amount: maxUint256,
      }),
    );
    const low = await launchMarket(creator.wallet, {
      factory,
      pool: watched.pool,
      tier: "guarded",
      stake: tiers.guarded.minCreatorStake - USDC,
    }).catch((e: unknown) => e);
    expect(isOkeanError(low, "StakeBelowMinimum")).toBe(true);

    await chain.confirm(
      await launchMarket(creator.wallet, {
        factory,
        pool: watched.pool,
        tier: "guarded",
        stake: tiers.guarded.minCreatorStake,
      }),
    );
    const [entry] = await listMarkets(chain.publicClient, factory);
    if (!entry?.ok) throw new Error("market not readable");
    expect(entry.info).toMatchObject({
      pool: watched.pool,
      token: watched.token,
      tier: "guarded",
      creator: creator.account.address,
    });
    const after = await findLaunchablePools(chain.publicClient, factory, watched.token);
    expect(after.pools).toHaveLength(0);
  });
});
