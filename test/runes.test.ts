import { readFileSync } from "node:fs";
import {
  BaseError,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionData,
  type Address,
  type PublicClient,
} from "viem";
import { describe, expect, it } from "vitest";
import { runeAbi, runeLauncherAbi, runeLauncherAddress } from "../src/contracts.js";
import { isOkeanError, okeanErrorsAbi, toOkeanError } from "../src/errors.js";
import {
  findRuneByName,
  listRunes,
  mintsAllowed,
  readMintsOf,
  readRune,
  readRuneStatus,
  type RuneTerms,
} from "../src/read/runes.js";
import {
  isRuneName,
  isRuneSymbol,
  normalizeRuneName,
  runeNameKey,
  runeNameProblem,
} from "../src/runes/names.js";
import {
  buildClaimRuneCreatorFees,
  buildEtchRune,
  buildMintRune,
  buildOpenRuneMarket,
  buildRefundRune,
  buildSealRune,
  runeMintCost,
} from "../src/write.js";
import { randomAddress, USDC, WAD } from "./fixtures.js";

interface Cases {
  names: { name: string; ok: boolean; key?: string; problem?: string }[];
  symbols: { symbol: string; ok: boolean }[];
}

/** The same cases the app's tests check, each checked against the contracts' RuneNames. */
const cases = JSON.parse(
  readFileSync(new URL("./fixtures/rune-names.json", import.meta.url), "utf8"),
) as Cases;

describe("rune name rules", () => {
  it("decide every shared case as the launcher does", () => {
    for (const c of cases.names) {
      expect(isRuneName(c.name), c.name).toBe(c.ok);
      if (c.ok) expect(runeNameKey(c.name)).toBe(c.key);
      else {
        expect(runeNameProblem(c.name)).toBe(c.problem);
        expect(() => runeNameKey(c.name)).toThrow(RangeError);
      }
    }
    for (const c of cases.symbols) expect(isRuneSymbol(c.symbol), c.symbol).toBe(c.ok);
  });

  it("reads typed names as the launcher would", () => {
    expect(normalizeRuneName(" okean.perps ")).toBe("OKEAN•PERPS");
    expect(normalizeRuneName("okean·perps")).toBe("OKEAN•PERPS");
    expect(runeNameKey("OKEAN•PERPS")).toBe(runeNameKey("OKEANPERPS"));
  });

  it("refuses a lone surrogate in a symbol", () => {
    expect(isRuneSymbol("A\ud800")).toBe(false);
    expect(isRuneSymbol("\udc00")).toBe(false);
  });
});

const terms: RuneTerms = {
  amountPerMint: 1000n * WAD,
  mintPrice: 5n * USDC,
  mintCap: 10_000n,
  mintStart: 1_800_000_000n,
  mintEnd: 1_800_086_400n,
  premineBps: 500,
  maxMintsPerWallet: 20n,
};

describe("rune transactions", () => {
  const launcher = randomAddress();

  it("build each call for the launcher", () => {
    const decode = (call: {
      abi: readonly unknown[];
      functionName: string;
      args: readonly unknown[];
    }) =>
      decodeFunctionData({
        abi: runeLauncherAbi,
        data: encode(call),
      });
    const etch = buildEtchRune({ launcher, name: "OKEAN•PERPS", symbol: "OKP", terms });
    expect(etch.address).toBe(launcher);
    expect(decode(etch)).toEqual({ functionName: "etch", args: ["OKEAN•PERPS", "OKP", terms] });
    expect(decode(buildMintRune({ launcher, runeId: 3n, count: 4n }))).toEqual({
      functionName: "mint",
      args: [3n, 4n],
    });
    for (const [build, name] of [
      [buildRefundRune, "refund"],
      [buildSealRune, "seal"],
      [buildOpenRuneMarket, "openMarket"],
      [buildClaimRuneCreatorFees, "claimCreatorFees"],
    ] as const) {
      expect(decode(build({ launcher, runeId: 7n }))).toEqual({ functionName: name, args: [7n] });
    }
    expect(runeMintCost(terms, 4n)).toBe(20n * USDC);
  });

  it("refuse what the launcher would refuse, before anything is sent", () => {
    const etch =
      (over: Partial<Parameters<typeof buildEtchRune>[0]>, t: Partial<RuneTerms> = {}) =>
      () =>
        buildEtchRune({
          launcher,
          name: "OKEAN",
          symbol: "OKP",
          ...over,
          terms: { ...terms, ...t },
        });
    expect(etch({ name: "okean" })).toThrow(/rune name/);
    expect(etch({ name: "OKEAN••PERPS" })).toThrow(/rune name/);
    expect(etch({ symbol: "TOOLONG" })).toThrow(/rune symbol/);
    expect(etch({}, { amountPerMint: 0n })).toThrow(/tokens per mint/);
    expect(etch({}, { mintPrice: 0n })).toThrow(/mint price/);
    expect(etch({}, { mintCap: 0n })).toThrow(/mint cap/);
    expect(etch({}, { mintEnd: terms.mintStart })).toThrow(/end after/);
    expect(etch({}, { premineBps: 1001 })).toThrow(/premine/);
    expect(etch({}, { maxMintsPerWallet: terms.mintCap + 1n })).toThrow(/per wallet/);
    expect(etch({}, { premineBps: 1000, maxMintsPerWallet: 0n })).not.toThrow();
    expect(() => buildMintRune({ launcher, runeId: 1n, count: 0n })).toThrow(/mints/);
  });

  it("decode the launcher's reverts by name", () => {
    const data = encodeErrorResult({ abi: runeAbi, errorName: "NameTaken", args: [4n] });
    const error = toOkeanError(Object.assign(new BaseError("reverted"), { data }));
    expect(isOkeanError(error, "NameTaken")).toBe(true);
    expect(error?.args).toEqual([4n]);
    for (const name of ["WrongStatus", "RaiseTooSmall", "InvalidName", "MintCapExceeded"]) {
      expect(okeanErrorsAbi.some((item) => item.name === name)).toBe(true);
    }
  });

  it("has the launcher on each testnet, and none elsewhere", () => {
    expect(runeLauncherAddress(46630)).toBe("0xc2F290f60192AE71e7c5f8B44B695eBA813bab7a");
    expect(runeLauncherAddress(99801)).toBe("0xFd008579515548B1860D6aB1C6806D9E4b7c86E3");
    expect(() => runeLauncherAddress(1)).toThrow(/not an Okean Perps testnet/);
    expect(() => runeLauncherAddress(4663)).toThrow(/not an Okean Perps testnet/);
    expect(() => runeLauncherAddress(99901)).toThrow(/not an Okean Perps testnet/);
  });
});

/** The call's calldata, as a wallet would send it. */
function encode(call: { abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) {
  return encodeFunctionData(call as Parameters<typeof encodeFunctionData>[0]);
}

type Read = { address: Address; functionName: string; args?: readonly unknown[] };

/** A launcher with three runes: one minting, one sealed, one open. */
function fakeLauncher() {
  const launcher = randomAddress();
  const zero = "0x0000000000000000000000000000000000000000";
  const market = randomAddress();
  const runes = [1n, 2n, 3n].map((id) => ({
    token: randomAddress(),
    pool: randomAddress(),
    etcher: randomAddress(),
    terms,
    minted: id === 1n ? 40n : terms.mintCap,
    sealedAt: id === 1n ? 0n : 1_800_100_000n,
    creator: id === 3n ? randomAddress() : zero,
    market: id === 3n ? market : zero,
    usdcHeld: id === 3n ? 0n : 200n * USDC,
    stake: id === 1n ? 0n : 2000n * USDC,
  }));
  const status: Record<string, [number, bigint]> = {
    "1": [0, 0n],
    "2": [2, 1_800_186_400n],
    "3": [3, 0n],
  };
  const client = {
    readContract: ({ functionName, args = [] }: Read) => {
      switch (functionName) {
        case "runeCount":
          return Promise.resolve(3n);
        case "runeAt":
          return Promise.resolve((args[0] as bigint) + 1n);
        case "rune":
          return Promise.resolve(runes[Number(args[0] as bigint) - 1]);
        case "status":
          return Promise.resolve(status[String(args[0])]);
        case "runeIdOf":
          return Promise.resolve(args[0] === "OKEAN•PERPS" ? 2n : 0n);
        case "mintsOf":
          return Promise.resolve(6n);
        default:
          return Promise.reject(new Error(`unexpected ${functionName}`));
      }
    },
  } as unknown as PublicClient;
  return { client, launcher, market };
}

describe("rune reads", () => {
  it("read a rune with its status", async () => {
    const { client, launcher, market } = fakeLauncher();
    const minting = await readRune(client, launcher, 1n);
    expect(minting).toMatchObject({
      id: 1n,
      status: "minting",
      opensAt: null,
      minted: 40n,
      sealedAt: null,
      market: null,
      creator: null,
    });
    expect(minting.terms).toEqual(terms);
    expect(await readRuneStatus(client, launcher, 2n)).toEqual({
      status: "sealed",
      opensAt: 1_800_186_400n,
    });
    const open = await readRune(client, launcher, 3n);
    expect(open).toMatchObject({ status: "open", market, sealedAt: 1_800_100_000n });
  });

  it("list runes newest first, a page at a time", async () => {
    const { client, launcher } = fakeLauncher();
    expect((await listRunes(client, launcher)).map((r) => r.id)).toEqual([3n, 2n, 1n]);
    expect((await listRunes(client, launcher, { limit: 2 })).map((r) => r.id)).toEqual([3n, 2n]);
    expect((await listRunes(client, launcher, { limit: 2, before: 2n })).map((r) => r.id)).toEqual([
      1n,
    ]);
    expect(await listRunes(client, launcher, { before: 1n })).toEqual([]);
  });

  it("find a rune by name and read a wallet's mints", async () => {
    const { client, launcher } = fakeLauncher();
    expect(await findRuneByName(client, launcher, "OKEAN•PERPS")).toBe(2n);
    expect(await findRuneByName(client, launcher, "OTHER")).toBeNull();
    expect(await readMintsOf(client, launcher, 1n, randomAddress())).toBe(6n);
  });

  it("work out the mints a wallet can still make", () => {
    const rune = { terms, minted: 9_990n };
    expect(mintsAllowed(rune, 0n)).toBe(10n);
    expect(mintsAllowed({ terms, minted: 0n }, 6n)).toBe(14n);
    expect(mintsAllowed({ terms, minted: 0n }, 25n)).toBe(0n);
    // A wallet cap of zero is no limit: only the mints left count.
    const open = { terms: { ...terms, maxMintsPerWallet: 0n }, minted: 9_000n };
    expect(mintsAllowed(open, 500n)).toBe(1_000n);
  });
});
