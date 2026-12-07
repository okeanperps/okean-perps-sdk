import type { Chain } from "viem";

/**
 * The chains Okean Perps runs on. Each is a separate deployment with its own contracts and
 * accounts; nothing moves between them. All are defined here on purpose: chain lists in other
 * libraries carry a different chain under the Elysium name. Each is a viem chain, for
 * createPublicClient and createWalletClient. The mainnets are the default; the testnets are
 * listed apart and carry `testnet: true`.
 */

/** Robinhood Chain mainnet: gas in ETH. */
export const robinhood = {
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: { name: "Robinhood Chain explorer", url: "https://robinhoodchain.blockscout.com" },
  },
  testnet: false,
} as const satisfies Chain;

/** Elysium mainnet: gas in HYPE. */
export const elysium = {
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: {
    default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/explorer" },
  },
  testnet: false,
} as const satisfies Chain;

/**
 * Elysium testnet: gas in HYPE, tUSDC margin with a faucet. Not the chain other libraries call
 * elysiumTestnet, which is a different chain.
 */
export const elysiumTestnet = {
  id: 99801,
  name: "Elysium Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: {
    default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" },
  },
  testnet: true,
} as const satisfies Chain;

/** Robinhood Chain testnet: gas in ETH, tUSDG margin with a faucet. */
export const robinhoodTestnet = {
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: {
      name: "Robinhood Chain testnet explorer",
      url: "https://explorer.testnet.chain.robinhood.com",
    },
  },
  testnet: true,
} as const satisfies Chain;

/** The mainnets, Robinhood Chain first: the chains the SDK serves by default. */
export const chains = [robinhood, elysium] as const;

/** The testnets, for trying Okean Perps with test tokens. */
export const testnets = [elysiumTestnet, robinhoodTestnet] as const;

const everyChain = [...chains, ...testnets] as const;

/** A chain Okean Perps runs on, mainnet or testnet. */
export type OkeanChainId = (typeof everyChain)[number]["id"];
export type MainnetChainId = (typeof chains)[number]["id"];
export type TestnetChainId = (typeof testnets)[number]["id"];

export function isOkeanChainId(id: number): id is OkeanChainId {
  return everyChain.some((chain) => chain.id === id);
}

export function isTestnetChainId(id: number): id is TestnetChainId {
  return testnets.some((chain) => chain.id === id);
}

/** The chain with this id, mainnet or testnet; throws for a chain Okean Perps does not run on. */
export function chainById(id: number): Chain {
  const chain = everyChain.find((c) => c.id === id);
  if (!chain) throw new Error(`Okean Perps does not run on chain ${id}.`);
  return chain;
}
