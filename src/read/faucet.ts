/**
 * Reads a testnet's faucet: the test dollar token that is its margin token, of which anyone can
 * claim a fixed amount once per cooldown. Mainnets have no faucet.
 */
import type { Address, PublicClient } from "viem";
import { faucetTokenAbi } from "../generated/abis.js";

export interface Faucet {
  /** What one claim mints, in the token's units (6 decimals). */
  amount: bigint;
  /** Seconds between two claims from the same account. */
  cooldown: bigint;
  /** When `account` may claim next (UTC seconds); null when it may claim now. */
  nextClaimAt: bigint | null;
}

/** The faucet of test dollar token `token`, as `account` sees it. */
export async function readFaucet(
  client: PublicClient,
  token: Address,
  account: Address,
): Promise<Faucet> {
  const faucet = { address: token, abi: faucetTokenAbi } as const;
  const [amount, cooldown, nextClaimAt] = await Promise.all([
    client.readContract({ ...faucet, functionName: "FAUCET_AMOUNT" }),
    client.readContract({ ...faucet, functionName: "FAUCET_COOLDOWN" }),
    client.readContract({ ...faucet, functionName: "nextClaimAt", args: [account] }),
  ]);
  return { amount, cooldown, nextClaimAt: nextClaimAt === 0n ? null : nextClaimAt };
}
