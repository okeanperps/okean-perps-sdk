import { erc20Abi, type Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testToolsFor } from "../../src/contracts.js";
import { describeError, isOkeanError } from "../../src/errors.js";
import { readFaucet } from "../../src/read/faucet.js";
import { readMarginToken } from "../../src/read/markets.js";
import { claimFromFaucet } from "../../src/write.js";
import { USDC } from "../fixtures.js";
import { startChain, type LocalChain, type Signer } from "./anvil.js";
import { deployFactory, type Deployed } from "./launch.js";

const DAY = 24n * 3600n;

let chain: LocalChain;
let deployed: Deployed;
let tusdg: Address;
let claimer: Signer;

beforeAll(async () => {
  chain = await startChain();
  deployed = await deployFactory(chain);
  tusdg = await chain.deploy("TestUSDG");
  claimer = await chain.newSigner();
}, 120_000);

afterAll(() => chain?.stop());

const balanceOf = (token: Address, account: Address) =>
  chain.publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account],
  });

describe("the testnet faucet", () => {
  it("claims once a day, and says when the next claim opens", async () => {
    const token = deployed.usdc;
    const account = claimer.account.address;
    expect(await readFaucet(chain.publicClient, token, account)).toEqual({
      amount: 25_000n * USDC,
      cooldown: DAY,
      nextClaimAt: null,
    });

    await chain.confirm(await claimFromFaucet(claimer.wallet, { token }));
    expect(await balanceOf(token, account)).toBe(25_000n * USDC);
    const { timestamp } = await chain.publicClient.getBlock();
    const after = await readFaucet(chain.publicClient, token, account);
    expect(after.nextClaimAt).toBe(timestamp + DAY);

    const again = await claimFromFaucet(claimer.wallet, { token }).catch((e: unknown) => e);
    expect(isOkeanError(again, "FaucetCooldown")).toBe(true);
    if (isOkeanError(again, "FaucetCooldown")) expect(again.args[0]).toBe(after.nextClaimAt);
    const margin = await readMarginToken(chain.publicClient, deployed.factory);
    expect(margin.symbol).toBe(testToolsFor(99801).marginToken.symbol);
    expect(describeError(again, margin)).toMatch(
      /^This account can claim from the faucet again at /,
    );

    await chain.increaseTime(Number(DAY));
    expect((await readFaucet(chain.publicClient, token, account)).nextClaimAt).toBeNull();
    await chain.confirm(await claimFromFaucet(claimer.wallet, { token }));
    expect(await balanceOf(token, account)).toBe(50_000n * USDC);
  });

  it("serves tUSDG with the same faucet ABI, under the symbol the testnet lists", async () => {
    const symbol = await chain.publicClient.readContract({
      address: tusdg,
      abi: erc20Abi,
      functionName: "symbol",
    });
    expect(symbol).toBe(testToolsFor(46630).marginToken.symbol);
    await chain.confirm(await claimFromFaucet(claimer.wallet, { token: tusdg }));
    expect(await balanceOf(tusdg, claimer.account.address)).toBe(25_000n * USDC);
  });
});
