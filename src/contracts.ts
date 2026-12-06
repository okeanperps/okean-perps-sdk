import type { Address } from "viem";
import { isOkeanChainId, type OkeanChainId } from "./chains.js";
import {
  erc20ErrorsAbi,
  marketFactoryAbi,
  perpMarketAbi,
  poolTwapAdapterAbi,
  uniswapV3FactoryAbi,
  uniswapV3PoolLaunchAbi,
  uniswapV3PoolTicksAbi,
} from "./generated/abis.js";
import { deployments } from "./generated/deployments.js";

export {
  erc20ErrorsAbi,
  marketFactoryAbi,
  perpMarketAbi,
  poolTwapAdapterAbi,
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
  contracts: { MarketFactory: Address; MarketDeployer: Address };
  /** The Uniswap v3 factory whose pools markets are priced from. */
  external: { UniswapV3Factory: Address };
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

/** The market's functions with the margin token's errors, so a failed transfer inside decodes. */
export const marketAbi = [...perpMarketAbi, ...erc20ErrorsAbi] as const;

/** The factory's functions with the margin token's errors, for the stake transfer. */
export const factoryAbi = [...marketFactoryAbi, ...erc20ErrorsAbi] as const;
