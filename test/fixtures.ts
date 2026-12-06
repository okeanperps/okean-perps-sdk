/**
 * The figures the Okean Perps app's own tests use, so the SDK is checked against the same numbers.
 */
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";

export function randomAddress(): Address {
  return privateKeyToAddress(generatePrivateKey());
}

export const WAD = 10n ** 18n;
/** One whole unit of a 6-decimal margin token, as every deployed market uses. */
export const USDC = 10n ** 6n;
export const MARGIN_DECIMALS = 6;
