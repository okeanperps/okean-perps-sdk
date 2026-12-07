import {
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  keccak256,
  maxUint256,
  parseTransaction,
  type Chain,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { elysiumTestnet, robinhood, robinhoodTestnet } from "../src/chains.js";
import { factoryAbi, faucetTokenAbi, marketAbi, testToolsFor } from "../src/contracts.js";
import { isOkeanError, okeanErrorsAbi } from "../src/errors.js";
import {
  buildApprove,
  buildClosePosition,
  buildDepositLiquidity,
  buildDepositMargin,
  buildFaucetClaim,
  buildLaunchMarket,
  buildOpenPosition,
  buildRegisterPool,
  buildRequestWithdrawal,
  buildTrade,
  buildWithdrawLiquidity,
  buildWithdrawMargin,
  claimFromFaucet,
  depositMargin,
  launchMarket,
  openPosition,
} from "../src/write.js";
import { randomAddress, USDC, WAD } from "./fixtures.js";

describe("transaction builders", () => {
  const market = randomAddress();
  const factory = randomAddress();
  const pool = randomAddress();

  it("builds each market call with its arguments", () => {
    expect(buildDepositMargin({ market, amount: 250n * USDC })).toMatchObject({
      address: market,
      functionName: "depositMargin",
      args: [250n * USDC],
    });
    expect(buildWithdrawMargin({ market, amount: USDC }).functionName).toBe("withdrawMargin");
    expect(buildTrade({ market, sizeDelta: -3n * WAD, limitPrice: WAD }).args).toEqual([
      -3n * WAD,
      WAD,
    ]);
    expect(buildClosePosition({ market, limitPrice: maxUint256 }).args).toEqual([maxUint256]);
    expect(buildDepositLiquidity({ market, amount: 500n * USDC }).functionName).toBe(
      "depositLiquidity",
    );
    expect(buildRequestWithdrawal({ market, shares: 7n }).args).toEqual([7n]);
    expect(buildWithdrawLiquidity({ market })).toMatchObject({
      address: market,
      functionName: "withdrawLiquidity",
    });
    const token = randomAddress();
    expect(buildApprove({ token, spender: market, amount: 9n })).toMatchObject({
      address: token,
      functionName: "approve",
      args: [market, 9n],
    });
  });

  it("opens a long as a buy and a short as a sell", () => {
    const long = buildOpenPosition({ market, side: "long", size: 2n * WAD, limitPrice: WAD });
    const short = buildOpenPosition({ market, side: "short", size: 2n * WAD, limitPrice: WAD });
    expect(long.args).toEqual([2n * WAD, WAD]);
    expect(short.args).toEqual([-2n * WAD, WAD]);
  });

  it("builds the factory's calls, with the tier by name", () => {
    expect(buildRegisterPool({ factory, pool }).args).toEqual([pool, 0]);
    expect(buildRegisterPool({ factory, pool, cardinalityNext: 200 }).args).toEqual([pool, 200]);
    expect(
      buildLaunchMarket({ factory, pool, tier: "standard", stake: 5_000n * USDC }),
    ).toMatchObject({
      address: factory,
      functionName: "createMarket",
      args: [pool, 1, 5_000n * USDC],
    });
  });

  it("refuses an empty amount, size or stake before anything is sent", () => {
    expect(() => buildDepositMargin({ market, amount: 0n })).toThrow(RangeError);
    expect(() => buildTrade({ market, sizeDelta: 0n, limitPrice: WAD })).toThrow(RangeError);
    expect(() => buildOpenPosition({ market, side: "long", size: -1n, limitPrice: WAD })).toThrow(
      RangeError,
    );
    expect(() => buildLaunchMarket({ factory, pool, tier: "guarded", stake: 0n })).toThrow(
      RangeError,
    );
  });
});

/** A wallet on `chain` whose node answers from `revert` when set, and records what it is sent. */
function fakeWallet(revert?: Hex, chain: Chain = robinhood) {
  const sent: Hex[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case "eth_chainId":
        return `0x${chain.id.toString(16)}`;
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getBlockByNumber":
        return { baseFeePerGas: "0x1", number: "0x1", timestamp: "0x1" };
      case "eth_maxPriorityFeePerGas":
      case "eth_gasPrice":
        return "0x1";
      case "eth_estimateGas":
        if (revert) throw Object.assign(new Error("execution reverted"), { code: 3, data: revert });
        return "0x5208";
      case "eth_sendRawTransaction": {
        const raw = (params as [Hex])[0];
        sent.push(raw);
        return keccak256(raw);
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const wallet = createWalletClient({
    account: privateKeyToAccount(generatePrivateKey()),
    chain,
    transport: custom({ request }),
  });
  return { wallet, sent };
}

describe("write helpers", () => {
  it("signs and sends the call from the wallet's account on its chain", async () => {
    const { wallet, sent } = fakeWallet();
    const market = randomAddress();
    const hash = await openPosition(wallet, {
      market,
      side: "short",
      size: 3n * WAD,
      limitPrice: WAD,
    });
    expect(sent).toHaveLength(1);
    expect(hash).toBe(keccak256(sent[0]!));
    const tx = parseTransaction(sent[0]!);
    expect(tx.chainId).toBe(4663);
    expect(tx.to?.toLowerCase()).toBe(market.toLowerCase());
    expect(decodeFunctionData({ abi: marketAbi, data: tx.data! })).toEqual({
      functionName: "trade",
      args: [-3n * WAD, WAD],
    });
  });

  it("sends the factory's launch with the stake in the margin token's units", async () => {
    const { wallet, sent } = fakeWallet();
    const pool = randomAddress();
    await launchMarket(wallet, {
      factory: randomAddress(),
      pool,
      tier: "guarded",
      stake: 2_000n * USDC,
    });
    const tx = parseTransaction(sent[0]!);
    expect(decodeFunctionData({ abi: factoryAbi, data: tx.data! }).args).toEqual([
      pool,
      0,
      2_000n * USDC,
    ]);
  });

  it("throws a typed error when the call would revert, and sends nothing", async () => {
    const data = encodeErrorResult({
      abi: okeanErrorsAbi,
      errorName: "ERC20InsufficientAllowance",
      args: [randomAddress(), 0n, 250n * USDC],
    });
    const { wallet, sent } = fakeWallet(data);
    const error = await depositMargin(wallet, {
      market: randomAddress(),
      amount: 250n * USDC,
    }).catch((e: unknown) => e);
    expect(isOkeanError(error, "ERC20InsufficientAllowance")).toBe(true);
    if (isOkeanError(error, "ERC20InsufficientAllowance")) expect(error.args[2]).toBe(250n * USDC);
    expect(sent).toHaveLength(0);
  });

  it("needs a wallet with an account", async () => {
    const wallet = createWalletClient({
      chain: robinhood,
      transport: custom({ request: async () => null }),
    });
    await expect(depositMargin(wallet, { market: randomAddress(), amount: USDC })).rejects.toThrow(
      "no account",
    );
  });
});

describe("the testnet faucet", () => {
  it("builds the claim, which takes no arguments", () => {
    const token = randomAddress();
    expect(buildFaucetClaim({ token })).toMatchObject({
      address: token,
      functionName: "claim",
      args: [],
    });
  });

  it("claims the margin token of the testnet the wallet is on", async () => {
    for (const chain of [elysiumTestnet, robinhoodTestnet]) {
      const { wallet, sent } = fakeWallet(undefined, chain);
      await claimFromFaucet(wallet);
      const tx = parseTransaction(sent[0]!);
      expect(tx.chainId).toBe(chain.id);
      expect(tx.to?.toLowerCase()).toBe(testToolsFor(chain.id).marginToken.address.toLowerCase());
      expect(decodeFunctionData({ abi: faucetTokenAbi, data: tx.data! }).functionName).toBe(
        "claim",
      );
    }
  });

  it("claims a token given outright", async () => {
    const { wallet, sent } = fakeWallet(undefined, elysiumTestnet);
    const token = randomAddress();
    await claimFromFaucet(wallet, { token });
    expect(parseTransaction(sent[0]!).to?.toLowerCase()).toBe(token.toLowerCase());
  });

  it("has no faucet to claim on a mainnet, and sends nothing", async () => {
    const { wallet, sent } = fakeWallet();
    await expect(claimFromFaucet(wallet)).rejects.toThrow("not an Okean Perps testnet");
    expect(sent).toHaveLength(0);
  });

  it("throws the cooldown as a typed error with the next claim's time", async () => {
    const availableAt = 1_800_000_000n;
    const data = encodeErrorResult({
      abi: okeanErrorsAbi,
      errorName: "FaucetCooldown",
      args: [availableAt],
    });
    const { wallet, sent } = fakeWallet(data, robinhoodTestnet);
    const error = await claimFromFaucet(wallet).catch((e: unknown) => e);
    expect(isOkeanError(error, "FaucetCooldown")).toBe(true);
    if (isOkeanError(error, "FaucetCooldown")) expect(error.args[0]).toBe(availableAt);
    expect(sent).toHaveLength(0);
  });
});
