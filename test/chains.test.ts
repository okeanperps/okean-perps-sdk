import { createPublicClient, http, isAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  chainById,
  chains,
  elysium,
  elysiumTestnet,
  isOkeanChainId,
  isTestnetChainId,
  robinhood,
  robinhoodTestnet,
  testnets,
} from "../src/chains.js";
import {
  deploymentFor,
  deployments,
  factoryAbi,
  factoryAddress,
  faucetTokenAbi,
  marketAbi,
  marketFactoryAbi,
  perpMarketAbi,
  quantumFactoryAddress,
  testTokenLauncherAbi,
  testToolsFor,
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

  it("defines Elysium testnet with HYPE for gas, marked as a testnet", () => {
    expect(elysiumTestnet).toMatchObject({
      id: 99801,
      name: "Elysium Testnet",
      nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      testnet: true,
    });
    expect(elysiumTestnet.rpcUrls.default.http).toEqual([
      "https://testnet-rpc.elysium.kinetiq.xyz",
    ]);
  });

  it("defines Robinhood Chain testnet with ETH for gas, marked as a testnet", () => {
    expect(robinhoodTestnet).toMatchObject({
      id: 46630,
      name: "Robinhood Chain Testnet",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      testnet: true,
    });
    expect(robinhoodTestnet.rpcUrls.default.http).toEqual([
      "https://rpc.testnet.chain.robinhood.com",
    ]);
  });

  it("serves the mainnets by default and lists the testnets apart", () => {
    expect(chains.map((c) => c.id)).toEqual([4663, 99901]);
    expect(chains.every((c) => !c.testnet)).toBe(true);
    expect(testnets.map((c) => c.id)).toEqual([99801, 46630]);
    expect(testnets.every((c) => c.testnet)).toBe(true);
  });

  it("finds a chain by id, mainnet or testnet, and refuses any other", () => {
    expect(chainById(4663)).toBe(robinhood);
    expect(chainById(99901)).toBe(elysium);
    expect(chainById(99801)).toBe(elysiumTestnet);
    expect(chainById(46630)).toBe(robinhoodTestnet);
    expect(() => chainById(1)).toThrow("does not run on chain 1");
    for (const id of [4663, 99901, 99801, 46630]) expect(isOkeanChainId(id)).toBe(true);
    expect(isOkeanChainId(1)).toBe(false);
    expect(isTestnetChainId(99801)).toBe(true);
    expect(isTestnetChainId(46630)).toBe(true);
    expect(isTestnetChainId(4663)).toBe(false);
    expect(isTestnetChainId(99901)).toBe(false);
  });

  it("works as a viem chain", () => {
    const client = createPublicClient({ chain: robinhood, transport: http() });
    expect(client.chain.id).toBe(4663);
  });
});

describe("deployments and ABIs, as copied from the okean-perps repository", () => {
  it("has a factory, a deployer and the Uniswap v3 factory on each chain", () => {
    for (const chain of [...chains, ...testnets]) {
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
    expect(Object.keys(deployments).sort()).toEqual(["4663", "46630", "99801", "99901"]);
    expect(() => factoryAddress(1)).toThrow("does not run on chain 1");
  });

  it("has test tools on each testnet only: the tUSDC or tUSDG margin token and the launcher", () => {
    expect(testToolsFor(99801).marginToken.symbol).toBe("tUSDC");
    expect(testToolsFor(46630).marginToken.symbol).toBe("tUSDG");
    for (const chain of testnets) {
      const tools = testToolsFor(chain.id);
      expect(isAddress(tools.marginToken.address, { strict: true })).toBe(true);
      expect(isAddress(tools.TestTokenLauncher, { strict: true })).toBe(true);
    }
    for (const chain of chains) {
      expect(deploymentFor(chain.id).testTools).toBeUndefined();
      expect(() => testToolsFor(chain.id)).toThrow("not an Okean Perps testnet");
    }
  });

  it("has the quantum account factory on each testnet only", () => {
    expect(quantumFactoryAddress(99801)).toBe("0x225d3f8670D52F201388929b318A924f5096C8D3");
    expect(quantumFactoryAddress(46630)).toBe("0x225d3f8670D52F201388929b318A924f5096C8D3");
    for (const chain of testnets) {
      expect(quantumFactoryAddress(chain.id)).toBe(
        deploymentFor(chain.id).contracts.QuantumAccountFactory,
      );
    }
    for (const chain of chains) {
      expect(deploymentFor(chain.id).contracts.QuantumAccountFactory).toBeUndefined();
      expect(() => quantumFactoryAddress(chain.id)).toThrow(
        "no Okean Perps quantum account factory",
      );
    }
    expect(() => quantumFactoryAddress(1)).toThrow("does not run on chain 1");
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
    expect(names(faucetTokenAbi, "function")).toEqual(
      expect.arrayContaining(["claim", "nextClaimAt", "FAUCET_AMOUNT", "FAUCET_COOLDOWN"]),
    );
    expect(names(faucetTokenAbi, "error")).toContain("FaucetCooldown");
    expect(names(testTokenLauncherAbi, "function")).toContain("launch");
  });
});
