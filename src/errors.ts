/**
 * Typed errors for contract reverts. Every revert the markets, the factory, the price adapters,
 * the margin token and a testnet's faucet can raise is decoded by name from their ABIs, with its
 * arguments typed.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  UserRejectedRequestError,
  type ContractErrorArgs,
  type ContractErrorName,
  type Hex,
} from "viem";
import {
  erc20ErrorsAbi,
  faucetTokenAbi,
  marketFactoryAbi,
  perpMarketAbi,
  poolTwapAdapterAbi,
  runeLauncherAbi,
} from "./generated/abis.js";
import { formatAmount, formatShares, formatUtc } from "./math/format.js";
import type { MarginToken } from "./types.js";

const everything = [
  ...perpMarketAbi,
  ...marketFactoryAbi,
  ...poolTwapAdapterAbi,
  ...erc20ErrorsAbi,
  ...faucetTokenAbi,
  ...runeLauncherAbi,
];
type ErrorItem = Extract<(typeof everything)[number], { type: "error" }>;

/** Every error the contracts can revert with, each once. */
export const okeanErrorsAbi: readonly ErrorItem[] = everything.filter(
  (item, i): item is ErrorItem =>
    item.type === "error" &&
    everything.findIndex((other) => other.type === "error" && other.name === item.name) === i,
);

export type OkeanErrorName = ContractErrorName<typeof okeanErrorsAbi>;
export type OkeanErrorArgs<N extends OkeanErrorName> = ContractErrorArgs<typeof okeanErrorsAbi, N>;

const KNOWN = new Set<string>(okeanErrorsAbi.map((item) => item.name));

/** A contract revert, by the error's name in the contracts, with its arguments. */
export class OkeanContractError<N extends OkeanErrorName = OkeanErrorName> extends Error {
  override readonly name = "OkeanContractError";
  readonly errorName: N;
  readonly args: OkeanErrorArgs<N>;

  constructor(errorName: N, args: OkeanErrorArgs<N>, options?: { cause?: unknown }) {
    super(`The contract refused this (${errorName}).`, options);
    this.errorName = errorName;
    this.args = args;
  }

  /** Whether this is the revert `name`, narrowing its arguments' type. */
  is<M extends OkeanErrorName>(name: M): this is OkeanContractError<M> {
    return (this.errorName as string) === name;
  }
}

function fromData(data: Hex, cause: unknown): OkeanContractError | null {
  try {
    const decoded = decodeErrorResult({ abi: okeanErrorsAbi, data });
    return new OkeanContractError(
      decoded.errorName,
      (decoded.args ?? []) as OkeanErrorArgs<OkeanErrorName>,
      { cause },
    );
  } catch {
    return null;
  }
}

/**
 * `error` as an OkeanContractError when it is a revert of one of the contracts' errors, whether
 * viem decoded it already or only kept the revert data; null for anything else.
 */
export function toOkeanError(error: unknown): OkeanContractError | null {
  if (error instanceof OkeanContractError) return error;
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError) {
    const name = reverted.data?.errorName;
    if (name !== undefined && KNOWN.has(name)) {
      return new OkeanContractError(
        name as OkeanErrorName,
        (reverted.data?.args ?? []) as OkeanErrorArgs<OkeanErrorName>,
        { cause: error },
      );
    }
    if (reverted.raw) return fromData(reverted.raw, error);
  }
  const withData = error.walk((e) => {
    const data = (e as { data?: unknown }).data;
    return typeof data === "string" && /^0x[0-9a-fA-F]{8}/.test(data);
  }) as { data?: Hex } | null;
  return withData?.data ? fromData(withData.data, error) : null;
}

/** Whether `error` is the contract revert `name`, narrowing it with its arguments. */
export function isOkeanError<N extends OkeanErrorName>(
  error: unknown,
  name: N,
): error is OkeanContractError<N> {
  return error instanceof OkeanContractError && error.is(name);
}

type Args = readonly unknown[];
const big = (args: Args, i: number) => (typeof args[i] === "bigint" ? (args[i] as bigint) : 0n);

type Token = Pick<MarginToken, "symbol" | "decimals">;

/** Each revert in plain words, given its arguments and the margin token. */
const MESSAGES: Partial<Record<OkeanErrorName, (args: Args, m: Token) => string>> = {
  NoPosition: () => "There is no open position to close.",
  ZeroAmount: () => "Enter an amount above zero.",
  ZeroSize: () => "Enter a size above zero.",
  WithdrawTooLarge: (a, m) =>
    `You can withdraw at most ${formatAmount(big(a, 1), m.decimals)} ${m.symbol} from this market right now.`,
  InsufficientMargin: (a, m) =>
    `This needs ${formatAmount(big(a, 0), m.decimals)} ${m.symbol} of margin and the account has ${formatAmount(big(a, 1), m.decimals)} ${m.symbol}.`,
  SlippageExceeded: () =>
    "The price moved past your limit before the transaction ran. Check the new price and try again.",
  PriceNotLive: () =>
    "This market's price is not live. Closing a position and withdrawing margin stay open.",
  MarkOutsideEntryBand: () =>
    "The market price is too far from its short-term average to trade right now. Closing stays open.",
  ReferenceUnavailable: () => "The market's reference price cannot be read right now.",
  PositionBelowMinimum: () =>
    "What would be left is under the market's minimum position size. Close the position in full.",
  OpenInterestCapExceeded: () => "This market is at its size cap.",
  SkewCapExceeded: () => "This trade would push the market past its skew cap.",
  SelfTrade: () =>
    "One account cannot both trade a market and back its vault. This account already does the other here: it has margin or a position, or it created the market or provides its liquidity. Use another account for this.",
  DepositsPaused: () =>
    "Vault deposits open only while the market's price is live and its reference price can be read. Withdrawals stay open.",
  VaultEmpty: () =>
    "This vault's liquidity is worth nothing at the deposit price right now, so new shares cannot be priced.",
  ZeroShares: () => "This amount is too small to buy a vault share.",
  InsufficientShares: (a, m) =>
    `You hold ${formatShares(big(a, 1), m.decimals)} shares, fewer than requested.`,
  NoWithdrawalRequest: () => "Request a withdrawal first.",
  WithdrawalNotReady: (a) => `The withdrawal opens at ${formatUtc(big(a, 0))}.`,
  WithdrawalExpired: (a) =>
    `The withdrawal window closed at ${formatUtc(big(a, 0))}. Request a new withdrawal.`,
  NoFreeCapital: () =>
    "All of this vault's capital is backing open positions right now. Try again later.",
  PriceOutOfRange: () => "The market's price is outside the range it can trade at.",
  SideSizeExceeded: () => "This side of the market is at the largest size it can hold.",
  CreatorStakeBelowMinimum: (a, m) =>
    `New positions are closed: the creator's stake is ${formatAmount(big(a, 0), m.decimals)} ${m.symbol}, under the tier's ${formatAmount(big(a, 1), m.decimals)} ${m.symbol} minimum. Closing stays open.`,
  NotGenuinePool: () => "This is not a pool of the Uniswap v3 factory the market factory accepts.",
  NotUsdcPool: (_a, m) => `This pool does not pair its token with the factory's ${m.symbol}.`,
  UnsupportedDecimals: (a) => `Tokens with ${big(a, 0)} decimals are not supported; at most 18.`,
  TickSpacingTooNarrow: () =>
    "This pool's fee level is too fine for a market. Use a pool with a fee of 0.05% or more.",
  AlreadyRegistered: () => "This pool is already registered; its watch period has started.",
  PoolNotRegistered: () => "Register this pool first; launch opens after its watch period.",
  PoolTooYoung: (a) => `This tier opens for this pool at ${formatUtc(big(a, 0))}.`,
  InsufficientHistory: () =>
    "The pool does not have 30 minutes of price history yet. It builds as the pool trades.",
  InsufficientDepth: (a, m) =>
    `Moving this pool's price 2% costs ${formatAmount(big(a, 0), m.decimals)} ${m.symbol}; this tier needs ${formatAmount(big(a, 1), m.decimals)} ${m.symbol}.`,
  MarketExists: () =>
    "This pool already has a market. It can be replaced only once that market is inactive.",
  StakeBelowMinimum: (a, m) =>
    `This tier needs a stake of at least ${formatAmount(big(a, 1), m.decimals)} ${m.symbol}.`,
  NotCreator: () => "Only this market's creator can do this.",
  WindingDown: () =>
    "This market is winding down, so it is close-only: new positions, size increases and vault deposits are refused. Closing, reducing and withdrawals stay open.",
  WindDownAlreadyStarted: () => "This market's wind-down has already started.",
  WindDownNotExpired: (a) =>
    big(a, 0) === 0n
      ? "This market is not winding down, so its positions cannot be closed by others."
      : `Positions left in this market can be closed by anyone from ${formatUtc(big(a, 0))}.`,
  LiquidationsPaused: () => "Liquidations are paused while the price is paused.",
  AccountHealthy: () => "This account is above maintenance and cannot be liquidated.",
  ERC20InsufficientBalance: (_a, m) => `Your ${m.symbol} balance is too low for this.`,
  ERC20InsufficientAllowance: (_a, m) => `Allow the contract to use your ${m.symbol} first.`,
  FaucetCooldown: (a) => `This account can claim from the faucet again at ${formatUtc(big(a, 0))}.`,
  InvalidName: () =>
    "A rune name is 1 to 26 letters A to Z, with single • between words, as in OKEAN•PERPS.",
  InvalidSymbol: () => "A rune symbol is 1 to 6 characters, with no control characters.",
  NameTaken: (a) => `Rune ${big(a, 0)} already has these letters, however they are spaced.`,
  InvalidAmountPerMint: () => "Each mint must give some tokens.",
  InvalidMintPrice: () => "The mint price must be above zero.",
  InvalidMintCap: () => "The mint cap must be at least one mint.",
  InvalidMintWindow: () => "Minting must end after it starts, and after now.",
  PremineTooHigh: () => "The premine is at most 10% of the minted supply.",
  InvalidWalletCap: () => "The mints per wallet cannot be above the mint cap.",
  RaiseTooSmall: (a, m) =>
    `Moving this rune's pool 2% would cost ${formatAmount(big(a, 0), m.decimals)} ${m.symbol}; a market needs ${formatAmount(big(a, 1), m.decimals)} ${m.symbol}. Raise more: a higher mint price or more mints.`,
  UnknownRune: (a) => `There is no rune ${big(a, 0)}.`,
  WrongStatus: () => "This rune is not at the stage this needs.",
  MintNotStarted: (a) => `Minting opens at ${formatUtc(big(a, 0))}.`,
  MintCapExceeded: (a) => `Only ${big(a, 0)} mints are left.`,
  WalletCapExceeded: (a) => `This wallet can make ${big(a, 0)} more mints at most.`,
  NothingToRefund: () => "This wallet holds none of this rune's tokens to refund.",
  NotEtcher: () => "Only the rune's etcher can claim its creator fees.",
  NoCreatorFees: () => "There are no creator fees to claim yet.",
};

/**
 * `error` in plain words. Amounts are shown in `marginToken`'s units and named by its symbol, as
 * readMarginToken reports them.
 */
export function describeError(error: unknown, marginToken: Token): string {
  const revert = toOkeanError(error);
  if (revert) {
    const message = MESSAGES[revert.errorName];
    return message ? message(revert.args as Args, marginToken) : revert.message;
  }
  if (error instanceof BaseError && error.walk((e) => e instanceof UserRejectedRequestError)) {
    return "You cancelled the request in your wallet.";
  }
  if (error instanceof BaseError) return error.shortMessage;
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
