/**
 * Reads the rune launcher (testnets only): runes-style launches that end in a perp market. Anyone
 * etches a rune with fixed terms and anyone mints it at the mint price; minted out, it is sealed
 * and its pool opens, and after the market factory's watch period its perp market opens. A rune
 * whose mint window ends short of the cap fails, and its holders refund.
 */
import type { Address, PublicClient } from "viem";
import { runeLauncherAbi } from "../generated/abis.js";

/** A rune's stage, as the launcher's status reports it. */
export type RuneStatusName = "minting" | "mintedOut" | "sealed" | "open" | "failed";

/** The launcher's Status enum, in order. */
export const RUNE_STATUSES: readonly RuneStatusName[] = [
  "minting",
  "mintedOut",
  "sealed",
  "open",
  "failed",
];

export interface RuneTerms {
  /** Tokens (18 decimals) each mint gives. */
  amountPerMint: bigint;
  /** What one mint costs, in the margin token's units. */
  mintPrice: bigint;
  /** How many mints there are; the raise is mintCap × mintPrice. */
  mintCap: bigint;
  /** First second mints are open, and first second they are closed (UTC seconds). */
  mintStart: bigint;
  mintEnd: bigint;
  /** The etcher's premine, in basis points of the minted supply, 0 to 1000. */
  premineBps: number;
  /** Most mints one wallet may make; 0 for no limit. */
  maxMintsPerWallet: bigint;
}

export interface RuneStatus {
  status: RuneStatusName;
  /** For a sealed rune, when its market can open (UTC seconds); null otherwise. */
  opensAt: bigint | null;
}

export interface Rune extends RuneStatus {
  id: bigint;
  token: Address;
  pool: Address;
  etcher: Address;
  terms: RuneTerms;
  /** Mints sold. */
  minted: bigint;
  /** When the rune was sealed (UTC seconds); null before. */
  sealedAt: bigint | null;
  /** Its market, and the contract that created it; null before the market opens. */
  market: Address | null;
  creator: Address | null;
  /** Dollars the launcher holds for it: the raise, a refund pot, the stake, or zero once open. */
  usdcHeld: bigint;
  /** The creator stake reserved at the seal. */
  stake: bigint;
}

const ZERO: Address = "0x0000000000000000000000000000000000000000";

function contract(launcher: Address) {
  return { address: launcher, abi: runeLauncherAbi } as const;
}

/** Rune `runeId`'s status; for a sealed rune, also when its market can open. */
export async function readRuneStatus(
  client: PublicClient,
  launcher: Address,
  runeId: bigint,
): Promise<RuneStatus> {
  const [status, opensAt] = await client.readContract({
    ...contract(launcher),
    functionName: "status",
    args: [runeId],
  });
  const name = RUNE_STATUSES[status];
  if (name === undefined) throw new Error(`Unknown rune status ${status}.`);
  return { status: name, opensAt: name === "sealed" ? opensAt : null };
}

/** Rune `runeId`, with its status. An unknown id reverts as UnknownRune. */
export async function readRune(
  client: PublicClient,
  launcher: Address,
  runeId: bigint,
): Promise<Rune> {
  const [r, status] = await Promise.all([
    client.readContract({ ...contract(launcher), functionName: "rune", args: [runeId] }),
    readRuneStatus(client, launcher, runeId),
  ]);
  return {
    id: runeId,
    token: r.token,
    pool: r.pool,
    etcher: r.etcher,
    terms: {
      amountPerMint: r.terms.amountPerMint,
      mintPrice: r.terms.mintPrice,
      mintCap: r.terms.mintCap,
      mintStart: r.terms.mintStart,
      mintEnd: r.terms.mintEnd,
      premineBps: r.terms.premineBps,
      maxMintsPerWallet: r.terms.maxMintsPerWallet,
    },
    minted: r.minted,
    sealedAt: r.sealedAt === 0n ? null : r.sealedAt,
    market: r.market === ZERO ? null : r.market,
    creator: r.creator === ZERO ? null : r.creator,
    usdcHeld: r.usdcHeld,
    stake: r.stake,
    ...status,
  };
}

/** How many runes have been etched. Ids run from 1 to this count. */
export async function readRuneCount(client: PublicClient, launcher: Address): Promise<bigint> {
  return client.readContract({ ...contract(launcher), functionName: "runeCount" });
}

/** The id of the rune at `index`, oldest first (index + 1). */
export async function readRuneAt(
  client: PublicClient,
  launcher: Address,
  index: bigint,
): Promise<bigint> {
  return client.readContract({ ...contract(launcher), functionName: "runeAt", args: [index] });
}

/**
 * The runes etched, newest first: up to `limit` of them, starting below id `before` (the newest
 * when not given). Each is read in full; use the indexer's /v1/runes for long lists.
 */
export async function listRunes(
  client: PublicClient,
  launcher: Address,
  options: { limit?: number; before?: bigint } = {},
): Promise<Rune[]> {
  const count = await readRuneCount(client, launcher);
  const top =
    options.before !== undefined && options.before - 1n < count ? options.before - 1n : count;
  const limit = BigInt(options.limit ?? 20);
  const ids: bigint[] = [];
  for (let id = top; id >= 1n && BigInt(ids.length) < limit; id--) ids.push(id);
  return Promise.all(ids.map((id) => readRune(client, launcher, id)));
}

/** The rune etched under `name`'s letters, spacers ignored; null when there is none. */
export async function findRuneByName(
  client: PublicClient,
  launcher: Address,
  name: string,
): Promise<bigint | null> {
  const id = await client.readContract({
    ...contract(launcher),
    functionName: "runeIdOf",
    args: [name],
  });
  return id === 0n ? null : id;
}

/** Mints `account` has made of rune `runeId`. */
export async function readMintsOf(
  client: PublicClient,
  launcher: Address,
  runeId: bigint,
  account: Address,
): Promise<bigint> {
  return client.readContract({
    ...contract(launcher),
    functionName: "mintsOf",
    args: [runeId, account],
  });
}

/**
 * The most mints `account`, having made `accountMints`, can still make of `rune`: what is left
 * under the mint cap, and under the wallet cap when there is one.
 */
export function mintsAllowed(rune: Pick<Rune, "terms" | "minted">, accountMints: bigint): bigint {
  const left = rune.terms.mintCap - rune.minted;
  const cap = rune.terms.maxMintsPerWallet;
  const wallet = cap === 0n ? left : cap - accountMints;
  const most = wallet < left ? wallet : left;
  return most > 0n ? most : 0n;
}
