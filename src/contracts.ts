import type { Address } from "viem";
import { isOkeanChainId, isTestnetChainId, type OkeanChainId } from "./chains.js";
import {
  erc20ErrorsAbi,
  faucetTokenAbi,
  marketFactoryAbi,
  perpMarketAbi,
  poolTwapAdapterAbi,
  runeLauncherAbi,
  testTokenLauncherAbi,
  uniswapV3FactoryAbi,
  uniswapV3PoolLaunchAbi,
  uniswapV3PoolTicksAbi,
} from "./generated/abis.js";
import { deployments } from "./generated/deployments.js";

export {
  erc20ErrorsAbi,
  faucetTokenAbi,
  marketFactoryAbi,
  perpMarketAbi,
  poolTwapAdapterAbi,
  runeLauncherAbi,
  testTokenLauncherAbi,
  uniswapV3FactoryAbi,
  uniswapV3PoolLaunchAbi,
  uniswapV3PoolTicksAbi,
};

/** Each chain's deployment, as the okean-perps repository records it. */
export { deployments };

export interface Deployment {
  chainId: OkeanChainId;
  /** The block read before the first deploy transaction: event history starts there. */
  deployBlock: number;
  contracts: {
    MarketFactory: Address;
    MarketDeployer: Address;
    /** The quantum account factory, on the chains that have one (the testnets for now). */
    QuantumAccountFactory?: Address;
  };
  /** The Uniswap v3 factory whose pools markets are priced from. */
  external: { UniswapV3Factory: Address };
  /** Testnets only: the test tokens and the launcher for trying Okean Perps. */
  testTools?: TestTools;
}

/** A testnet's test tools. */
export interface TestTools {
  /**
   * The test dollar token the factory takes as margin (tUSDC or tUSDG, 6 decimals). Anyone can
   * claim a fixed amount of it from its faucet once a day.
   */
  marginToken: { symbol: string; address: Address };
  /** Creates a test token with a pool to launch a market on. */
  TestTokenLauncher: Address;
  /** The rune launcher, once the testnet has one: runes-style launches that open a perp market. */
  RuneLauncher?: Address;
}

/** The deployment on `chainId`; throws for a chain Okean Perps does not run on. */
export function deploymentFor(chainId: number): Deployment {
  if (!isOkeanChainId(chainId)) throw new Error(`Okean Perps does not run on chain ${chainId}.`);
  return deployments[chainId];
}

/** The market factory on `chainId`: every market, tier and pool registration is read from it. */
export function factoryAddress(chainId: number): Address {
  return deploymentFor(chainId).contracts.MarketFactory;
}

/**
 * The quantum account factory on `chainId`, the `factory` the quantum account functions take;
 * throws for a chain without one.
 */
export function quantumFactoryAddress(chainId: number): Address {
  const factory = deploymentFor(chainId).contracts.QuantumAccountFactory;
  if (!factory) throw new Error(`Chain ${chainId} has no Okean Perps quantum account factory.`);
  return factory;
}

/** The test tools on testnet `chainId`; throws for a mainnet or a chain Okean Perps does not run on. */
export function testToolsFor(chainId: number): TestTools {
  const tools = isTestnetChainId(chainId) ? deployments[chainId].testTools : undefined;
  if (!tools)
    throw new Error(`Chain ${chainId} is not an Okean Perps testnet: it has no test tools.`);
  return tools;
}

/** The rune launcher on testnet `chainId`; throws for a chain without one. */
export function runeLauncherAddress(chainId: number): Address {
  const launcher = testToolsFor(chainId).RuneLauncher;
  if (!launcher) throw new Error(`Chain ${chainId} has no Okean Perps rune launcher yet.`);
  return launcher;
}

/** The rune launcher's functions with the margin token's errors, for the mint payment. */
export const runeAbi = [...runeLauncherAbi, ...erc20ErrorsAbi] as const;

/** The market's functions with the margin token's errors, so a failed transfer inside decodes. */
export const marketAbi = [...perpMarketAbi, ...erc20ErrorsAbi] as const;

/** The factory's functions with the margin token's errors, for the stake transfer. */
export const factoryAbi = [...marketFactoryAbi, ...erc20ErrorsAbi] as const;
