/**
 * Transactions for trading, the vault and launching markets. Each `build…` function returns the
 * contract call (address, ABI, function and arguments) for viem's simulateContract, writeContract
 * or encodeFunctionData; each write helper sends it from a viem WalletClient and returns the
 * transaction hash. A revert is thrown as an OkeanContractError.
 *
 * Amounts (margin, stakes, vault deposits) are in the margin token's own units, with the decimals
 * readMarginToken reads from the factory; sizes are whole tokens with 18 decimals and prices are
 * margin token per whole token with 18 decimals.
 *
 * On a testnet, claimFromFaucet claims the test dollar token that is its margin token.
 */
import { erc20Abi, type Address, type Hash, type WalletClient } from "viem";
import { factoryAbi, faucetTokenAbi, marketAbi, testToolsFor } from "./contracts.js";
import { toOkeanError } from "./errors.js";
import { TIER_INDEX, type Tier } from "./types.js";

function positive(value: bigint, what: string): bigint {
  if (value <= 0n) throw new RangeError(`${what} must be above zero.`);
  return value;
}

/** Lets `spender` (a market, or the factory for a stake) take up to `amount` of the margin token. */
export function buildApprove(p: { token: Address; spender: Address; amount: bigint }) {
  return {
    address: p.token,
    abi: erc20Abi,
    functionName: "approve",
    args: [p.spender, p.amount],
  } as const;
}

/** Adds `amount` of margin to the sender's account in `market`. */
export function buildDepositMargin(p: { market: Address; amount: bigint }) {
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "depositMargin",
    args: [positive(p.amount, "The amount")],
  } as const;
}

/** Takes `amount` of free margin out of `market`. */
export function buildWithdrawMargin(p: { market: Address; amount: bigint }) {
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "withdrawMargin",
    args: [positive(p.amount, "The amount")],
  } as const;
}

/**
 * Opens, adds to, reduces or flips a position by `sizeDelta` (signed: positive buys, negative
 * sells). `limitPrice` is the worst fill accepted: the highest for a buy, the lowest for a sell.
 */
export function buildTrade(p: { market: Address; sizeDelta: bigint; limitPrice: bigint }) {
  if (p.sizeDelta === 0n) throw new RangeError("The size must not be zero.");
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "trade",
    args: [p.sizeDelta, p.limitPrice],
  } as const;
}

/** Opens or adds to a long or short of `size` (18 decimals) at no worse than `limitPrice`. */
export function buildOpenPosition(p: {
  market: Address;
  side: "long" | "short";
  size: bigint;
  limitPrice: bigint;
}) {
  const size = positive(p.size, "The size");
  return buildTrade({
    market: p.market,
    sizeDelta: p.side === "long" ? size : -size,
    limitPrice: p.limitPrice,
  });
}

/**
 * Closes the sender's whole position at no worse than `limitPrice`: the lowest accepted for a long
 * (it sells), the highest for a short. previewClose works one out.
 */
export function buildClosePosition(p: { market: Address; limitPrice: bigint }) {
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "close",
    args: [p.limitPrice],
  } as const;
}

/** Deposits `amount` into `market`'s vault for shares. */
export function buildDepositLiquidity(p: { market: Address; amount: bigint }) {
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "depositLiquidity",
    args: [positive(p.amount, "The amount")],
  } as const;
}

/** Starts the vault's withdrawal cooldown for `shares`; replaces any earlier request. */
export function buildRequestWithdrawal(p: { market: Address; shares: bigint }) {
  return {
    address: p.market,
    abi: marketAbi,
    functionName: "requestWithdrawal",
    args: [positive(p.shares, "The shares")],
  } as const;
}

/** Takes a matured withdrawal request out of `market`'s vault. */
export function buildWithdrawLiquidity(p: { market: Address }) {
  return { address: p.market, abi: marketAbi, functionName: "withdrawLiquidity" } as const;
}

/**
 * Starts the factory's watch on `pool`, the first step to launching a market on it, asking the
 * pool to keep `cardinalityNext` price readings (0 keeps what it has).
 */
export function buildRegisterPool(p: {
  factory: Address;
  pool: Address;
  cardinalityNext?: number;
}) {
  return {
    address: p.factory,
    abi: factoryAbi,
    functionName: "registerPool",
    args: [p.pool, p.cardinalityNext ?? 0],
  } as const;
}

/**
 * Launches the market for `pool` on `tier`, with `stake` of the margin token as the creator's
 * first-loss stake (at least the tier's minCreatorStake; approve the factory for it first).
 */
export function buildLaunchMarket(p: {
  factory: Address;
  pool: Address;
  tier: Tier;
  stake: bigint;
}) {
  return {
    address: p.factory,
    abi: factoryAbi,
    functionName: "createMarket",
    args: [p.pool, TIER_INDEX[p.tier], positive(p.stake, "The stake")],
  } as const;
}

/**
 * Claims the faucet amount of test dollar token `token` for the sender, at most once per
 * cooldown. Testnets only.
 */
export function buildFaucetClaim(p: { token: Address }) {
  return {
    address: p.token,
    abi: faucetTokenAbi,
    functionName: "claim",
    args: [],
  } as const;
}

type Call = { address: Address; abi: readonly unknown[]; functionName: string; args?: unknown };

/** Sends `call` from `wallet`'s account on `wallet`'s chain. */
async function send(wallet: WalletClient, call: Call): Promise<Hash> {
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

export function approveMarginToken(wallet: WalletClient, p: Parameters<typeof buildApprove>[0]) {
  return send(wallet, buildApprove(p));
}

export function depositMargin(wallet: WalletClient, p: Parameters<typeof buildDepositMargin>[0]) {
  return send(wallet, buildDepositMargin(p));
}

export function withdrawMargin(wallet: WalletClient, p: Parameters<typeof buildWithdrawMargin>[0]) {
  return send(wallet, buildWithdrawMargin(p));
}

export function trade(wallet: WalletClient, p: Parameters<typeof buildTrade>[0]) {
  return send(wallet, buildTrade(p));
}

export function openPosition(wallet: WalletClient, p: Parameters<typeof buildOpenPosition>[0]) {
  return send(wallet, buildOpenPosition(p));
}

export function closePosition(wallet: WalletClient, p: Parameters<typeof buildClosePosition>[0]) {
  return send(wallet, buildClosePosition(p));
}

export function depositLiquidity(
  wallet: WalletClient,
  p: Parameters<typeof buildDepositLiquidity>[0],
) {
  return send(wallet, buildDepositLiquidity(p));
}

export function requestWithdrawal(
  wallet: WalletClient,
  p: Parameters<typeof buildRequestWithdrawal>[0],
) {
  return send(wallet, buildRequestWithdrawal(p));
}

export function withdrawLiquidity(
  wallet: WalletClient,
  p: Parameters<typeof buildWithdrawLiquidity>[0],
) {
  return send(wallet, buildWithdrawLiquidity(p));
}

export function registerPool(wallet: WalletClient, p: Parameters<typeof buildRegisterPool>[0]) {
  return send(wallet, buildRegisterPool(p));
}

export function launchMarket(wallet: WalletClient, p: Parameters<typeof buildLaunchMarket>[0]) {
  return send(wallet, buildLaunchMarket(p));
}

/**
 * Claims from the faucet of `token`, by default the margin token of the testnet `wallet` is on.
 * A claim inside the cooldown throws an OkeanContractError named FaucetCooldown, whose argument is
 * when the next claim is allowed.
 */
export async function claimFromFaucet(
  wallet: WalletClient,
  p: { token?: Address } = {},
): Promise<Hash> {
  const token = p.token ?? faucetTokenOf(wallet);
  return send(wallet, buildFaucetClaim({ token }));
}

function faucetTokenOf(wallet: WalletClient): Address {
  if (!wallet.chain) throw new Error("The wallet client has no chain: give the token to claim.");
  return testToolsFor(wallet.chain.id).marginToken.address;
}
