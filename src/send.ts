import type { Address, Hash, WalletClient } from "viem";
import { toOkeanError } from "./errors.js";

export type Call = {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: unknown;
};

/** Sends `call` from `wallet`'s account on `wallet`'s chain; a known revert is typed. */
export async function send(wallet: WalletClient, call: Call): Promise<Hash> {
  const account = wallet.account;
  if (!account) throw new Error("The wallet client has no account: create it with one.");
  try {
    return await wallet.writeContract({
      ...call,
      account,
      chain: wallet.chain ?? null,
    } as Parameters<WalletClient["writeContract"]>[0]);
  } catch (error) {
    throw toOkeanError(error) ?? error;
  }
}
