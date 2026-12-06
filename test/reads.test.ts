import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { readAccount } from "../src/read/account.js";
import {
  readFunding,
  readMarginToken,
  readMarkets,
  readMarketTerms,
  readTierParams,
} from "../src/read/markets.js";
import { readVault } from "../src/read/vault.js";
import { randomAddress, USDC, WAD } from "./fixtures.js";

type Read = { address: Address; functionName: string; args?: readonly unknown[] };

/**
 * A factory with one readable market and one that reverts; every read has a fixed answer, as in
 * the app's own tests.
 */
function fakeChain(overrides: Record<string, unknown> = {}, decimals = 6) {
  const factory = randomAddress();
  const market = randomAddress();
  const broken = randomAddress();
  const adapter = randomAddress();
  const pool = randomAddress();
  const token = randomAddress();
  const margin = randomAddress();
  const creator = randomAddress();
  const params = {
    maxLeverage: 3n,
    maintenanceMarginBps: 1667n,
    skewCapRatioBps: 5000n,
    maxFundingBpsPerHour: 10n,
    maxSkewFeeBps: 50n,
    minCreatorStake: 2000n * USDC,
    liquidationTargetBps: 2500n,
    minPoolAge: 86_400n,
    minMoveCost: 10_000n * USDC,
    openInterestShareBps: 2500n,
    moveCapBps: 100n,
  };
  const answers: Record<string, unknown> = {
    source: `0x${"11".repeat(32)}`,
    lastPrice: 2n * WAD,
    lastUpdatedAt: 1_000n,
    status: 1,
    entryReference: [false, 0n],
    moveCapBps: 100n,
    longSize: 10n * WAD,
    shortSize: 0n,
    backing: 3_000n * USDC,
    insurance: 15n * USDC,
    openInterestCap: 5_000n * USDC,
    skewCap: 1_000n * USDC,
    fundingRate: 10n ** 14n,
    longFundingIndex: 7n,
    shortFundingIndex: -7n,
    lastFundingTime: 900n,
    pendingFunding: 3n * USDC,
    haircutRatio: WAD,
    TRADING_FEE_BPS: 6n,
    MIN_POSITION_NOTIONAL: 10n * USDC,
    closeExpiredOpensAt: 0n,
    creatorStake: 1_000n * USDC,
    lpAssets: 2_000n * USDC,
    totalShares: 2_000n * USDC,
    navForDeposit: 2_200n * USDC,
    navForWithdrawal: 2_100n * USDC,
    freeCapital: 1_500n * USDC,
    insuranceTarget: 50n * USDC,
    traderClaims: 7n * USDC,
    vaultIncome: 90n * USDC,
    vaultPaid: 20n * USDC,
    WITHDRAWAL_COOLDOWN: 86_400n,
    WITHDRAWAL_WINDOW: 172_800n,
    sharesOf: 300n * USDC,
    withdrawalRequest: [100n * USDC, 5_000n],
    margin: 40n * USDC,
    positions: [-5n * WAD, 2n * WAD, 0n],
    equity: 35n * USDC,
    maintenanceMargin: 2n * USDC,
    withdrawable: 20n * USDC,
    isLiquidatable: false,
    liquidationPrice: [true, 8n * WAD],
    ...overrides,
  };
  const calls: string[] = [];
  const readContract = async ({ address, functionName, args = [] }: Read): Promise<unknown> => {
    calls.push(functionName);
    if (address === factory) {
      if (functionName === "marketCount") return 2n;
      if (functionName === "marketAt") return args[0] === 0n ? market : broken;
      if (functionName === "marketOf") return market;
      if (functionName === "tierParams") return params;
      if (functionName === "usdc") return margin;
      if (functionName === "info" && args[0] === market) {
        return { pool, token, adapter, tier: 0, creator, maxOpenInterest: 0n, createdAt: 1n };
      }
    }
    if (address === margin && functionName === "symbol") return "USDG";
    if (address === margin && functionName === "decimals") return decimals;
    if (address === token && functionName === "symbol") return "TKN";
    if (functionName === "maxLeverageBps") return args[0] ? 25_000n : 30_000n;
    if ((address === market || address === adapter) && functionName in answers) {
      return answers[functionName];
    }
    throw new Error(`unexpected call ${functionName}`);
  };
  return {
    factory,
    market,
    broken,
    margin,
    params,
    calls,
    client: { readContract } as unknown as PublicClient,
  };
}

describe("reads, against fixed answers", () => {
  it("reads the margin token the factory names, with its own decimals", async () => {
    const { client, factory, margin } = fakeChain({}, 18);
    expect(await readMarginToken(client, factory)).toEqual({
      address: margin,
      symbol: "USDG",
      decimals: 18,
    });
  });

  it("reads both tiers' presets from the factory", async () => {
    const { client, factory, params } = fakeChain();
    expect(await readTierParams(client, factory)).toEqual({ guarded: params, standard: params });
  });

  it("lists every market, newest first, with open interest in the margin token's decimals", async () => {
    const { client, factory, market, broken } = fakeChain();
    const rows = await readMarkets(client, factory);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ ok: false, address: broken, index: 1 });
    expect(rows[1]).toMatchObject({
      ok: true,
      address: market,
      index: 0,
      tier: "guarded",
      symbol: "TKN",
      active: true,
      priceStatus: "closeOnly",
      longOpenInterest: 20n * USDC,
      shortOpenInterest: 0n,
      skewNotional: 20n * USDC,
      skewSide: "long",
      vaultSize: 3_000n * USDC,
      windDownOpensAt: null,
    });

    const wide = fakeChain({}, 18);
    const [, row] = await readMarkets(wide.client, wide.factory);
    expect(row).toMatchObject({ ok: true, longOpenInterest: 20n * WAD });
  });

  it("reads a market's trading terms, and null for an address the factory never launched", async () => {
    const { client, factory, market, params } = fakeChain();
    expect(await readMarketTerms(client, factory, market)).toMatchObject({
      params,
      active: true,
      price: 2n * WAD,
      priceStatus: "closeOnly",
      reference: null,
      fundingRate: 10n ** 14n,
      maxLeverageBps: { long: 25_000n, short: 30_000n },
      minPositionNotional: 10n * USDC,
      windDownOpensAt: null,
    });
    expect(await readMarketTerms(client, factory, randomAddress())).toBeNull();
    const { client: c2, factory: f2, broken } = fakeChain();
    await expect(readMarketTerms(c2, f2, broken)).rejects.toThrow("could not be read");
  });

  it("reads funding, with what an account owes only when one is named", async () => {
    const { client, market } = fakeChain();
    const account = randomAddress();
    expect(await readFunding(client, market)).toEqual({
      ratePerHour: 10n ** 14n,
      longFundingIndex: 7n,
      shortFundingIndex: -7n,
      lastFundingTime: 900n,
    });
    expect((await readFunding(client, market, account)).pending).toBe(3n * USDC);
  });

  it("reads an account's position with the market's liquidation price, and its shares", async () => {
    const { client, factory, market, broken } = fakeChain({ closeExpiredOpensAt: 9_000n });
    const state = await readAccount(client, factory, randomAddress());
    expect(state.unreadable).toEqual([broken]);
    expect(state.positions).toHaveLength(1);
    expect(state.positions[0]).toMatchObject({
      size: -5n * WAD,
      entryPrice: 2n * WAD,
      margin: 40n * USDC,
      pendingFunding: 3n * USDC,
      liquidationPrice: 8n * WAD,
      markPrice: 2n * WAD,
      priceStatus: "closeOnly",
      windDownOpensAt: 9_000n,
    });
    expect(state.positions[0]!.market.address).toBe(market);
    expect(state.liquidity[0]).toMatchObject({
      shares: 300n * USDC,
      value: 315n * USDC,
      request: { shares: 100n * USDC, availableAt: 5_000n, closesAt: 177_800n },
      writtenOff: false,
    });
  });

  it("reads no liquidation price where the market has none", async () => {
    const { client, factory } = fakeChain({ liquidationPrice: [false, 0n] });
    const state = await readAccount(client, factory, randomAddress());
    expect(state.positions[0]!.liquidationPrice).toBeNull();
  });

  it("reads a vault and one account's part in it", async () => {
    const { client, factory, market } = fakeChain({ positions: [0n, 0n, 0n], margin: 0n });
    const vault = await readVault(client, factory, market, randomAddress());
    expect(vault?.figures).toMatchObject({
      backing: 3_000n * USDC,
      cooldown: 86_400n,
      window: 172_800n,
      priceStatus: "closeOnly",
    });
    expect(vault?.account).toMatchObject({
      shares: 300n * USDC,
      value: 315n * USDC,
      request: { shares: 100n * USDC, availableAt: 5_000n, closesAt: 177_800n },
    });
    expect(await readVault(client, factory, randomAddress())).toBeNull();
  });
});
