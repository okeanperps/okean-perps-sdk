/**
 * Deploys the factory and launches markets on mock pools, as the Okean Perps app's own
 * integration tests do, with the same pool figures.
 */
import { getContractAddress, maxUint256, type Address } from "viem";
import { marketFactoryAbi } from "../../src/contracts.js";
import { randomAddress, USDC } from "../fixtures.js";
import { artifact, type LocalChain, type Signer } from "./anvil.js";

export const FEE = 3000;
/** About 1 USDC per token for an 18-decimal token with USDC as token1. */
export const ONE_USDC_TICK = -276_324;
/** Deep enough for both tiers: about 199,000 USDC to move the price 2%. */
export const DEEP = 2n * 10n ** 19n;
export const GUARDED = 0;
export const STANDARD = 1;

export interface Deployed {
  factory: Address;
  usdc: Address;
  dex: Address;
}

export interface Launched extends Deployed {
  guardedMarket: Address;
  standardMarket: Address;
}

/** Claims test USDC from its faucet for `signer`. */
export async function claimUsdc(signer: Signer, usdc: Address) {
  await signer.write(usdc, artifact("TestUSDC").abi, "claim");
}

/** Deploys the factory with its deployer, a mock DEX factory and test USDC. */
export async function deployFactory(chain: LocalChain): Promise<Deployed> {
  const usdc = await chain.deploy("TestUSDC");
  const dex = await chain.deploy("MockDexFactory");
  const poolBand = await chain.deploy("PoolBand");
  const nonce = await chain.publicClient.getTransactionCount({ address: chain.account.address });
  const predicted = getContractAddress({ from: chain.account.address, nonce: BigInt(nonce + 1) });
  const deployer = await chain.deploy("MarketDeployer", [predicted]);
  const factory = await chain.deploy("MarketFactory", [usdc, randomAddress(), dex, deployer], {
    PoolBand: poolBand,
  });
  if (factory !== predicted) throw new Error("factory address differs from the deployer's");
  return { factory, usdc, dex };
}

/** A new 18-decimal token and its mock USDC pool, known to the mock DEX factory. */
export async function newPool(
  chain: LocalChain,
  deployed: Deployed,
  symbol: string,
): Promise<{ token: Address; pool: Address }> {
  const token = await chain.deploy("MockERC20Decimals", [symbol, symbol, 18]);
  const pool = await chain.deploy("MockLaunchPool", [
    token,
    deployed.usdc,
    deployed.dex,
    FEE,
    ONE_USDC_TICK,
    DEEP,
  ]);
  await chain.write(deployed.dex, artifact("MockDexFactory").abi, "setPool", [
    token,
    deployed.usdc,
    FEE,
    pool,
  ]);
  return { token, pool };
}

/** Pushes a fresh price to `market`'s adapter. */
export async function updatePrice(chain: LocalChain, factory: Address, market: Address) {
  const info = await chain.read<{ adapter: Address }>(factory, marketFactoryAbi, "info", [market]);
  await chain.write(info.adapter, artifact("PoolTwapAdapter").abi, "update");
}

/**
 * Deploys the factory with test USDC, then launches a Guarded and a Standard market on two fresh
 * pools, each with its tier's minimum stake and a fresh price.
 */
export async function launchTwoMarkets(chain: LocalChain): Promise<Launched> {
  const deployed = await deployFactory(chain);
  const { factory, usdc } = deployed;
  await claimUsdc(chain, usdc);
  await chain.write(usdc, artifact("TestUSDC").abi, "approve", [factory, maxUint256]);

  async function launch(pool: Address, tier: number, stake: bigint): Promise<Address> {
    await chain.write(factory, marketFactoryAbi, "createMarket", [pool, tier, stake]);
    return chain.read<Address>(factory, marketFactoryAbi, "marketOf", [pool]);
  }

  const guarded = await newPool(chain, deployed, "GRD");
  const standard = await newPool(chain, deployed, "STD");
  for (const { pool } of [guarded, standard]) {
    await chain.write(factory, marketFactoryAbi, "registerPool", [pool, 0]);
  }
  await chain.increaseTime(24 * 3600 + 60);
  const guardedMarket = await launch(guarded.pool, GUARDED, 2_000n * USDC);
  await chain.increaseTime(6 * 24 * 3600);
  const standardMarket = await launch(standard.pool, STANDARD, 5_000n * USDC);

  await chain.increaseTime(60);
  for (const market of [guardedMarket, standardMarket]) {
    await updatePrice(chain, factory, market);
  }
  return { ...deployed, guardedMarket, standardMarket };
}
