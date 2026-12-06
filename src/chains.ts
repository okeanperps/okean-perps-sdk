import type { Chain } from "viem";

/**
 * The chains Okean Perps runs on. Each is a separate deployment with its own contracts and
 * accounts; nothing moves between them. Both are defined here on purpose: chain lists in other
 * libraries carry a different chain under the Elysium name. Each is a viem chain, for
 * createPublicClient and createWalletClient.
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

/** Every chain the SDK serves, Robinhood Chain first. */
export const chains = [robinhood, elysium] as const;

export type OkeanChainId = (typeof chains)[number]["id"];

export function isOkeanChainId(id: number): id is OkeanChainId {
  return chains.some((chain) => chain.id === id);
}

/** The chain with this id; throws for a chain Okean Perps does not run on. */
export function chainById(id: number): Chain {
  const chain = chains.find((c) => c.id === id);
  if (!chain) throw new Error(`Okean Perps does not run on chain ${id}.`);
  return chain;
}
