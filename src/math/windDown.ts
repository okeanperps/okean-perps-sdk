/**
 * A market's wind-down: its creator can make it close-only, one way, and from closeExpiredOpensAt
 * anyone may close the positions left, without fees.
 */

/** The contract's closeExpiredOpensAt: null for zero, while the market is not winding down. */
export function windDownFrom(opensAt: bigint): bigint | null {
  return opensAt === 0n ? null : opensAt;
}

/** Whether anyone may close the positions left at `now` (UTC seconds). */
export function closeExpiredOpen(opensAt: bigint | null, now: bigint): boolean {
  return opensAt !== null && now >= opensAt;
}
