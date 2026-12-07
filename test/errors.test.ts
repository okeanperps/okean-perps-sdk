import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  RawContractError,
  UserRejectedRequestError,
} from "viem";
import { describe, expect, it } from "vitest";
import { marketAbi } from "../src/contracts.js";
import {
  describeError,
  isOkeanError,
  OkeanContractError,
  okeanErrorsAbi,
  toOkeanError,
} from "../src/errors.js";
import { randomAddress, USDC, WAD } from "./fixtures.js";

const usdc = { symbol: "USDC", decimals: 6 };

/** A revert of `errorName` as viem reports a failed contract call. */
function reverted(errorName: string, args: readonly unknown[] = []) {
  const data = encodeErrorResult({ abi: okeanErrorsAbi, errorName, args } as never);
  const cause = new ContractFunctionRevertedError({ abi: marketAbi, data, functionName: "trade" });
  return new ContractFunctionExecutionError(cause, {
    abi: marketAbi,
    functionName: "trade",
    args: [1n, 1n],
    contractAddress: randomAddress(),
  });
}

describe("typed contract errors", () => {
  it("decodes a revert by name with its typed arguments", () => {
    const error = toOkeanError(reverted("InsufficientMargin", [250n * USDC, 100n * USDC]));
    expect(error).toBeInstanceOf(OkeanContractError);
    expect(error?.errorName).toBe("InsufficientMargin");
    expect(error?.args).toEqual([250n * USDC, 100n * USDC]);
    if (error?.is("InsufficientMargin")) {
      const [needed, held] = error.args;
      expect(needed - held).toBe(150n * USDC);
    }
  });

  it("narrows with isOkeanError and keeps viem's error as the cause", () => {
    const original = reverted("SlippageExceeded", [2n * WAD, WAD]);
    const error = toOkeanError(original);
    expect(isOkeanError(error, "SlippageExceeded")).toBe(true);
    expect(isOkeanError(error, "NoPosition")).toBe(false);
    expect(isOkeanError(original, "SlippageExceeded")).toBe(false);
    expect(error?.cause).toBe(original);
    expect(toOkeanError(error)).toBe(error);
  });

  it("decodes errors without arguments, and the factory's and the token's", () => {
    expect(toOkeanError(reverted("NoPosition"))?.args).toEqual([]);
    expect(toOkeanError(reverted("PoolTooYoung", [1_800_000_000n]))?.errorName).toBe(
      "PoolTooYoung",
    );
    expect(
      toOkeanError(reverted("ERC20InsufficientAllowance", [randomAddress(), 0n, 1n]))?.errorName,
    ).toBe("ERC20InsufficientAllowance");
  });

  it("lists each error once, the testnet faucet's included", () => {
    const names = okeanErrorsAbi.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["FaucetCooldown", "ERC20InsufficientBalance"]));
  });

  it("decodes revert data viem kept raw", () => {
    const data = encodeErrorResult({ abi: okeanErrorsAbi, errorName: "WindingDown" });
    const raw = new BaseError("call failed", { cause: new RawContractError({ data }) });
    expect(toOkeanError(raw)?.errorName).toBe("WindingDown");
  });

  it("answers null for anything that is not one of the contracts' reverts", () => {
    expect(toOkeanError(new Error("network down"))).toBeNull();
    expect(toOkeanError("text")).toBeNull();
    const unknown = new BaseError("failed", {
      cause: new RawContractError({ data: "0xdeadbeef00" }),
    });
    expect(toOkeanError(unknown)).toBeNull();
  });
});

describe("describeError", () => {
  it("explains a revert in plain words, in the margin token's units", () => {
    expect(describeError(reverted("InsufficientMargin", [250n * USDC, 100n * USDC]), usdc)).toBe(
      "This needs 250.00 USDC of margin and the account has 100.00 USDC.",
    );
    const usdg = { symbol: "USDG", decimals: 18 };
    expect(describeError(reverted("StakeBelowMinimum", [WAD, 2_000n * WAD]), usdg)).toBe(
      "This tier needs a stake of at least 2,000.00 USDG.",
    );
  });

  it("shows times in UTC", () => {
    expect(describeError(reverted("PoolTooYoung", [1_800_000_000n]), usdc)).toBe(
      "This tier opens for this pool at 2027-01-15 08:00 UTC.",
    );
    expect(describeError(reverted("FaucetCooldown", [1_800_000_000n]), usdc)).toBe(
      "This account can claim from the faucet again at 2027-01-15 08:00 UTC.",
    );
  });

  it("names an error it has no words for, and explains wallet refusals", () => {
    expect(describeError(reverted("ZeroAddress"), usdc)).toBe(
      "The contract refused this (ZeroAddress).",
    );
    const rejected = new BaseError("rejected", {
      cause: new UserRejectedRequestError(new Error("no")),
    });
    expect(describeError(rejected, usdc)).toBe("You cancelled the request in your wallet.");
    expect(describeError(new Error("network down"), usdc)).toBe("network down");
  });
});
