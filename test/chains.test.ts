import { createPublicClient, http, isAddress } from "viem";
import { describe, expect, it } from "vitest";
import { chainById, chains, elysium, isOkeanChainId, robinhood } from "../src/chains.js";
import {
  deploymentFor,
  deployments,
  factoryAbi,
  factoryAddress,
  marketAbi,
  marketFactoryAbi,
  perpMarketAbi,
} from "../src/contracts.js";

describe("chains", () => {
  it("defines Robinhood Chain mainnet with ETH for gas", () => {
    expect(robinhood).toMatchObject({
      id: 4663,
      name: "Robinhood Chain",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      testnet: false,
    });
    expect(robinhood.rpcUrls.default.http).toEqual(["https://rpc.mainnet.chain.robinhood.com"]);
  });

  it("defines Elysium mainnet with HYPE for gas, not any other chain of that name", () => {
    expect(elysium).toMatchObject({
      id: 99901,
      name: "Elysium",
      nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      testnet: false,
    });
    expect(elysium.rpcUrls.default.http).toEqual(["https://rpc.elysium.kinetiq.xyz"]);
  });

  it("finds a chain by id and refuses any other", () => {
    expect(chains.map((c) => c.id)).toEqual([4663, 99901]);
    expect(chainById(4663)).toBe(robinhood);
    expect(chainById(99901)).toBe(elysium);
    expect(() => chainById(99801)).toThrow("does not run on chain 99801");
    expect(isOkeanChainId(4663)).toBe(true);
    expect(isOkeanChainId(1)).toBe(false);
  });

  it("works as a viem chain", () => {
    const client = createPublicClient({ chain: robinhood, transport: http() });
    expect(client.chain.id).toBe(4663);
  });
});

describe("deployments and ABIs, as copied from the okean-perps repository", () => {
  it("has a factory, a deployer and the Uniswap v3 factory on each chain", () => {
    for (const chain of chains) {
      const d = deploymentFor(chain.id);
      expect(d.chainId).toBe(chain.id);
      expect(d.deployBlock).toBeGreaterThan(0);
      for (const address of [
        d.contracts.MarketFactory,
        d.contracts.MarketDeployer,
        d.external.UniswapV3Factory,
      ]) {
        expect(isAddress(address, { strict: true })).toBe(true);
      }
      expect(factoryAddress(chain.id)).toBe(d.contracts.MarketFactory);
    }
    expect(Object.keys(deployments)).toEqual(["4663", "99901"]);
    expect(() => factoryAddress(99801)).toThrow("does not run on chain 99801");
  });

  it("keeps each chain's contracts apart", () => {
    expect(factoryAddress(4663)).not.toBe(factoryAddress(99901));
  });

  it("carries the functions the SDK calls, and the margin token's errors", () => {
    const names = (abi: readonly { type: string; name?: string }[], type: string) =>
      abi.filter((i) => i.type === type).map((i) => i.name);
    expect(names(marketFactoryAbi, "function")).toEqual(
      expect.arrayContaining(["createMarket", "registerPool", "preview", "tierParams", "usdc"]),
    );
    expect(names(perpMarketAbi, "function")).toEqual(
      expect.arrayContaining([
        "trade",
        "close",
        "depositMargin",
        "depositLiquidity",
        "fundingRate",
      ]),
    );
    expect(names(marketAbi, "error")).toEqual(
      expect.arrayContaining(["SlippageExceeded", "ERC20InsufficientAllowance"]),
    );
    expect(names(factoryAbi, "error")).toEqual(
      expect.arrayContaining(["PoolTooYoung", "ERC20InsufficientBalance"]),
    );
    expect(names(marketAbi, "error")).not.toContain("FaucetCooldown");
  });
});
