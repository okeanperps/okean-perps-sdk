/**
 * Formatting for on-chain integers, without floating point, as the Okean Perps app shows them.
 */

const MINUS = "−";

function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Rounds |value| / 10^decimals to `dp` places, half away from zero, as [int, fraction]. */
function roundAbs(value: bigint, decimals: number, dp: number): [string, string] {
  const abs = value < 0n ? -value : value;
  let scaled: bigint;
  if (dp >= decimals) {
    scaled = abs * 10n ** BigInt(dp - decimals);
  } else {
    const divisor = 10n ** BigInt(decimals - dp);
    scaled = (abs + divisor / 2n) / divisor;
  }
  const digits = scaled.toString().padStart(dp + 1, "0");
  return [digits.slice(0, digits.length - dp), digits.slice(digits.length - dp)];
}

/** Fixed-point amount with thousands separators, e.g. 1234567n, 6, 2 -> "1.23". */
export function formatFixed(value: bigint, decimals: number, dp: number): string {
  const [intPart, frac] = roundAbs(value, decimals, dp);
  const isZero = /^0*$/.test(intPart + frac);
  const sign = value < 0n && !isZero ? MINUS : "";
  return `${sign}${group(intPart)}${dp > 0 ? `.${frac}` : ""}`;
}

/** A margin-token amount to 2 places. */
export function formatAmount(units: bigint, decimals: number): string {
  return formatFixed(units, decimals, 2);
}

/** Vault shares to 4 places; shares carry the margin token's decimals. */
export function formatShares(shares: bigint, decimals: number): string {
  return formatFixed(shares, decimals, 4);
}

/** UTC date and time from unix seconds, e.g. "2026-12-03 14:05 UTC". */
export function formatUtc(seconds: bigint | number): string {
  const iso = new Date(Number(seconds) * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
