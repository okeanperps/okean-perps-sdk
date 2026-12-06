import { erc20Abi, maxUint256, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeError, isOkeanError, OkeanContractError } from "../../src/errors.js";
import {
  expectedFill,
  limitPrice,
  notional,
  positionAfter,
  tradingFeeFor,
} from "../../src/math/market.js";
import { sharesForDeposit, withdrawalPayout } from "../../src/math/vault.js";
import {
  liquidationPriceFor,
  previewClose,
  previewTrade,
  readAccount,
  readAccountIn,
  readIsBacker,
} from "../../src/read/account.js";
import {
  findMarket,
  readFunding,
  readMarginToken,
  readMarkets,
  readMarketTerms,
  readTierParams,
} from "../../src/read/markets.js";
import { readVault } from "../../src/read/vault.js";
import {
  approveMarginToken,
  closePosition,
  depositLiquidity,
  depositMargin,
  openPosition,
  requestWithdrawal,
  withdrawLiquidity,
} from "../../src/write.js";
import { USDC, WAD } from "../fixtures.js";
import { startChain, type LocalChain, type Signer } from "./anvil.js";
import { claimUsdc, launchTwoMarkets, type Launched } from "./launch.js";

let chain: LocalChain;
let launched: Launched;
let trader: Signer;
let lp: Signer;

beforeAll(async () => {
  chain = await startChain();
  launched = await launchTwoMarkets(chain);
  trader = await chain.newSigner();
  lp = await chain.newSigner();
  await claimUsdc(trader, launched.usdc);
  await claimUsdc(lp, launched.usdc);
}, 120_000);

afterAll(() => chain?.stop());

const balance = (account: Address) =>
  chain.publicClient.readContract({
    address: launched.usdc,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account],
  });

describe("reads against the real factory and markets", () => {
  it("reads the margin token, with its own decimals, from the factory", async () => {
    const token = await readMarginToken(chain.publicClient, launched.factory);
    expect(token.address).toBe(launched.usdc);
    expect(token.decimals).toBe(6);
    expect(token.symbol.length).toBeGreaterThan(0);
  });

  it("lists both markets with their live figures and tier presets", async () => {
    const rows = await readMarkets(chain.publicClient, launched.factory);
    expect(rows.map((r) => r.ok && r.address)).toEqual([
      launched.standardMarket,
      launched.guardedMarket,
    ]);
    for (const row of rows) {
      if (!row.ok) throw new Error("market not readable");
      expect(row).toMatchObject({ active: true, priceStatus: "live", skewSide: null });
      expect(row.openInterestCap).toBeGreaterThan(0n);
    }
    const tiers = await readTierParams(chain.publicClient, launched.factory);
    const terms = (await readMarketTerms(
      chain.publicClient,
      launched.factory,
      launched.guardedMarket,
    ))!;
    expect(terms.params).toEqual(tiers.guarded);
    expect(terms.fundingRate).toBe(0n);
    expect(terms.maxLeverageBps.long).toBe(tiers.guarded.maxLeverage * 10_000n);
    expect(terms.moveCapBps).toBe(tiers.guarded.moveCapBps);
  });
});

describe("trading through the write helpers", () => {
  it("books a trade as positionAfter predicts it, liquidation price and fee included", async () => {
    const market = launched.guardedMarket;
    const me = trader.account.address;
    const token = await readMarginToken(chain.publicClient, launched.factory);
    await chain.confirm(
      await approveMarginToken(trader.wallet, {
        token: token.address,
        spender: market,
        amount: maxUint256,
      }),
    );
    await chain.confirm(await depositMargin(trader.wallet, { market, amount: 200n * USDC }));

    const terms = (await readMarketTerms(chain.publicClient, launched.factory, market))!;
    // 300 tokens at about 1 USDC on 200 USDC: leveraged, within the crowded-side limit.
    const size = 300n * WAD;
    const limit = limitPrice(true, expectedFill(true, terms.price, terms.reference), 100n);
    const fill = await previewTrade(chain.publicClient, market, me, size, limit);
    expect(fill.tradingFee).toBe(
      tradingFeeFor(size, fill.fillPrice, terms.tradingFeeBps, token.decimals),
    );
    const before = { size: 0n, entryPrice: 0n, margin: 200n * USDC, pendingFunding: 0n };
    const predicted = positionAfter(before, size, {
      ...fill,
      fees: fill.tradingFee + fill.skewFee,
    });
    const predictedLiq = await liquidationPriceFor(
      chain.publicClient,
      market,
      predicted.size,
      predicted.entryPrice,
      predicted.margin,
    );

    await chain.confirm(
      await openPosition(trader.wallet, { market, side: "long", size, limitPrice: limit }),
    );
    const info = (await findMarket(chain.publicClient, launched.factory, market))!;
    const held = (await readAccountIn(chain.publicClient, me, info)).position!;
    expect(held.size).toBe(predicted.size);
    expect(held.entryPrice).toBe(predicted.entryPrice);
    expect(held.margin).toBe(predicted.margin);
    expect(predictedLiq).not.toBeNull();
    expect(held.liquidationPrice).toBe(predictedLiq);
    expect(held.liquidationPrice!).toBeLessThan(terms.price);

    const rows = await readMarkets(chain.publicClient, launched.factory, token);
    const row = rows.find((r) => r.ok && r.address === market);
    if (!row?.ok) throw new Error("market not readable");
    expect(row.skewSide).toBe("long");
    expect(row.longOpenInterest).toBe(notional(size, row.price, token.decimals));

    const funding = await readFunding(chain.publicClient, market, me);
    expect(funding.ratePerHour).toBeGreaterThan(0n);
    expect(funding.pending).toBeGreaterThanOrEqual(0n);
    expect(await readIsBacker(chain.publicClient, info, me)).toBe(false);
  });

  it("throws typed errors for a trade the market refuses, and sends nothing", async () => {
    const market = launched.guardedMarket;
    const terms = (await readMarketTerms(chain.publicClient, launched.factory, market))!;
    const tooLow = terms.price / 2n;
    const error = await openPosition(trader.wallet, {
      market,
      side: "long",
      size: 10n * WAD,
      limitPrice: tooLow,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OkeanContractError);
    expect(isOkeanError(error, "SlippageExceeded")).toBe(true);
    expect(describeError(error, { symbol: "USDC", decimals: 6 })).toMatch(/price moved past/);

    const stranger = await chain.newSigner();
    const refused = await previewTrade(
      chain.publicClient,
      market,
      stranger.account.address,
      10n * WAD,
      maxUint256,
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(OkeanContractError);
  });

  it("closes the whole position at the limit previewClose works out", async () => {
    const market = launched.guardedMarket;
    const me = trader.account.address;
    const before = await readAccount(chain.publicClient, launched.factory, me);
    const position = before.positions.find((p) => p.market.address === market)!;
    const preview = await previewClose(chain.publicClient, market, me, position.size);
    expect(preview.limitPrice).toBeLessThan(preview.fillPrice);

    await chain.confirm(
      await closePosition(trader.wallet, { market, limitPrice: preview.limitPrice }),
    );
    const info = (await findMarket(chain.publicClient, launched.factory, market))!;
    const after = (await readAccountIn(chain.publicClient, me, info)).position!;
    expect(after.size).toBe(0n);
    expect(after.liquidationPrice).toBeNull();
  });
});

describe("the vault through the write helpers", () => {
  it("deposits for the shares sharesForDeposit predicts, then withdraws what withdrawalPayout says", async () => {
    const market = launched.standardMarket;
    const me = lp.account.address;
    await chain.confirm(
      await approveMarginToken(lp.wallet, {
        token: launched.usdc,
        spender: market,
        amount: maxUint256,
      }),
    );
    const before = (await readVault(chain.publicClient, launched.factory, market, me))!;
    const amount = 1_000n * USDC;
    const predicted = sharesForDeposit(amount, before.figures);
    expect(predicted).not.toBeNull();
    await chain.confirm(await depositLiquidity(lp.wallet, { market, amount }));

    const held = (await readVault(chain.publicClient, launched.factory, market, me))!;
    expect(held.account?.shares).toBe(predicted);
    expect(await readIsBacker(chain.publicClient, held.info, me)).toBe(true);

    const shares = held.account!.shares;
    await chain.confirm(await requestWithdrawal(lp.wallet, { market, shares }));
    const early = await withdrawLiquidity(lp.wallet, { market }).catch((e: unknown) => e);
    expect(isOkeanError(early, "WithdrawalNotReady")).toBe(true);

    const waiting = (await readVault(chain.publicClient, launched.factory, market, me))!;
    expect(waiting.account?.request?.shares).toBe(shares);
    await chain.increaseTime(Number(waiting.figures.cooldown) + 1);
    const ready = (await readVault(chain.publicClient, launched.factory, market, me))!;
    const { payout } = withdrawalPayout(shares, ready.figures);
    const start = await balance(me);
    await chain.confirm(await withdrawLiquidity(lp.wallet, { market }));
    expect((await balance(me)) - start).toBe(payout);
  });
});
