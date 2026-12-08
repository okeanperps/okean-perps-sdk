/**
 * Okean quantum accounts: smart-contract wallets whose funds leave only with an OQA1 signature,
 * while an everyday key may trade inside allowed Okean markets within a daily cap. These helpers
 * create and adopt an account, read its next one-time key, and sign and send execute(), rotate()
 * and everyday() calls.
 *
 * A one-time key that signs two messages can be forged. So every message goes through a pending
 * store: its call is reserved for the leaf before it is checked and signed, the signed message is
 * stored before it is sent, and while its leaf is the account's nextLeaf the helpers only ever
 * sign or send that same call again.
 *
 * For now quantum accounts run on the testnets only. The account protects the funds held in it;
 * the chains themselves still use ordinary elliptic-curve keys.
 */
import {
  BaseError,
  bytesToHex,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  stringToHex,
  toFunctionSelector,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { chains } from "../chains.js";
import { send } from "../send.js";
import {
  encodePqSig,
  OQA1_LEAVES,
  oqa1Sign,
  oqa1Verify,
  quantumKeysFor,
  type DerivedQuantumKeys,
  type QuantumSignature,
  type QuantumTree,
} from "./oqa1.js";
import {
  indexedDbStore,
  memoryStore,
  StoreKeyExistsError,
  type QuantumAddStore,
} from "./stores.js";

/** The account functions and views the helpers use, with the names and types of OQA1 rev 2. */
export const quantumAccountAbi = [
  {
    type: "function",
    name: "execute",
    stateMutability: "nonpayable",
    inputs: [
      { name: "target", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
      { name: "gas", type: "uint256" },
      { name: "pqSig", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "everyday",
    stateMutability: "nonpayable",
    inputs: [
      { name: "target", type: "address" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "rotate",
    stateMutability: "nonpayable",
    inputs: [
      { name: "newPubSeed", type: "bytes32" },
      { name: "newRoot", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "nextLeaf",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "root",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "pubSeed",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "everydayKey",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "dailyCap",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "setEverydayKey",
    stateMutability: "nonpayable",
    inputs: [{ name: "newEverydayKey", type: "address" }],
    outputs: [],
  },
  {
    type: "function",
    name: "setDailyCap",
    stateMutability: "nonpayable",
    inputs: [{ name: "newDailyCap", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "allowMarket",
    stateMutability: "nonpayable",
    inputs: [{ name: "market", type: "address" }],
    outputs: [],
  },
  {
    type: "function",
    name: "hadRoot",
    stateMutability: "view",
    inputs: [{ name: "root", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "hadPubSeed",
    stateMutability: "view",
    inputs: [{ name: "pubSeed", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "MAX_CALL_GAS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "error",
    name: "WrongLeaf",
    inputs: [
      { name: "expected", type: "uint256" },
      { name: "given", type: "uint256" },
    ],
  },
  { type: "error", name: "TreeUsedUp", inputs: [] },
  { type: "error", name: "LastLeafIsForRotate", inputs: [] },
  { type: "error", name: "InvalidSignature", inputs: [] },
  { type: "error", name: "NotEnoughGas", inputs: [] },
  {
    type: "error",
    name: "CallGasTooHigh",
    inputs: [
      { name: "gas", type: "uint256" },
      { name: "max", type: "uint256" },
    ],
  },
  { type: "error", name: "RotateFailed", inputs: [] },
  { type: "error", name: "InvalidRotate", inputs: [] },
] as const;

/** The factory's record of each account it creates. */
const accountCreatedEvent = {
  type: "event",
  name: "AccountCreated",
  inputs: [
    { name: "account", type: "address", indexed: true },
    { name: "everydayKey", type: "address", indexed: true },
    { name: "pubSeed", type: "bytes32", indexed: false },
    { name: "root", type: "bytes32", indexed: false },
    { name: "dailyCap", type: "uint256", indexed: false },
  ],
} as const;

/** The factory's functions and event the helpers use. */
export const quantumAccountFactoryAbi = [
  {
    type: "function",
    name: "createAccount",
    stateMutability: "nonpayable",
    inputs: [
      { name: "everydayKey", type: "address" },
      { name: "pubSeed", type: "bytes32" },
      { name: "root", type: "bytes32" },
      { name: "dailyCap", type: "uint256" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "predictAddress",
    stateMutability: "view",
    inputs: [
      { name: "pubSeed", type: "bytes32" },
      { name: "root", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
  accountCreatedEvent,
] as const;

const MESSAGE_TAG = stringToHex("OQA1msg", { size: 32 });
const ROTATE_SELECTOR = toFunctionSelector("rotate(bytes32,bytes32)");
/** The calldata length of a plain rotate: selector and two words. */
const ROTATE_DATA_BYTES = 68;
/** The least inner gas the account accepts for its last leaf's rotate(), and the default. */
export const ROTATE_GAS = 100_000n;
/** Gas the account needs beyond the inner call's, as its execute() checks it. */
export const CALL_OVERHEAD = 40_000n;
const ZERO_ROOT = `0x${"00".repeat(32)}`;

/** Roots, public seeds and calldata as stored and compared: lowercase hex. */
const lower = <T extends string>(value: T) => value.toLowerCase() as T;

/**
 * The call a quantum signature authorises. `gas` is the inner call's minimum gas: the account
 * refuses to start the call with less, and calls with exactly that much.
 */
export interface QuantumCall {
  target: Address;
  value?: bigint;
  data?: Hex;
  gas: bigint;
}

/**
 * The digest signed for execute(): keccak256(abi.encode(bytes32("OQA1msg"), chainId, account,
 * bytes32 root, uint256 leaf, target, value, uint256 gas, keccak256(data))).
 */
export function quantumDigest(p: {
  chainId: number | bigint;
  account: Address;
  root: Hex;
  leaf: number | bigint;
  call: QuantumCall;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        MESSAGE_TAG,
        BigInt(p.chainId),
        p.account,
        lower(p.root),
        BigInt(p.leaf),
        p.call.target,
        p.call.value ?? 0n,
        p.call.gas,
        keccak256(p.call.data ?? "0x"),
      ],
    ),
  );
}

/**
 * Whether `call` is a plain rotate() on `account`, exactly as the account checks it for its last
 * leaf: the account itself as target, no value, and nothing but the selector and two words.
 */
export function isRotateCall(account: Address, call: QuantumCall): boolean {
  const data = call.data ?? "0x";
  return (
    lower(call.target) === lower(account) &&
    (call.value ?? 0n) === 0n &&
    data.length === 2 + 2 * ROTATE_DATA_BYTES &&
    lower(data.slice(0, 10)) === ROTATE_SELECTOR
  );
}

/** The bounds a signed call's inner gas must respect to be able to land. */
export interface QuantumSigningLimits {
  /** The account's MAX_CALL_GAS. */
  maxCallGas: bigint;
  /** The chain's block gas limit. */
  blockGasLimit: bigint;
}

/**
 * The most inner gas a message may sign: the account's MAX_CALL_GAS, and no more than half a
 * block once the account's own overhead is added.
 */
export function maxSignableGas(limits: QuantumSigningLimits): bigint {
  const halfBlock = limits.blockGasLimit / 2n - CALL_OVERHEAD;
  return halfBlock < limits.maxCallGas ? halfBlock : limits.maxCallGas;
}

/** The account's MAX_CALL_GAS and the block gas limit, at `blockNumber`. */
export async function readSigningLimits(
  client: PublicClient,
  account: Address,
  blockNumber: bigint,
): Promise<QuantumSigningLimits> {
  const [maxCallGas, block] = await Promise.all([
    client.readContract({
      address: account,
      abi: quantumAccountAbi,
      functionName: "MAX_CALL_GAS",
      blockNumber,
    }),
    client.getBlock({ blockNumber }),
  ]);
  return { maxCallGas, blockGasLimit: block.gasLimit };
}

/** The new public seed and root a rotate() call carries. */
function rotateArgs(data: Hex): { newPubSeed: Hex; newRoot: Hex } {
  const [newPubSeed, newRoot] = decodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }],
    `0x${data.slice(10)}`,
  );
  return { newPubSeed: lower(newPubSeed), newRoot: lower(newRoot) };
}

/** Whether the account has ever had a rotate's new root and new public seed. */
export interface QuantumRotateHistory {
  /** The account's hadRoot(newRoot). */
  hadRoot: boolean;
  /** The account's hadPubSeed(newPubSeed). */
  hadPubSeed: boolean;
}

/**
 * hadRoot and hadPubSeed of the new tree a rotate() call carries, read at `blockNumber`: a
 * rotate to a tree the account has had is refused by the account.
 */
export async function readRotateHistory(
  client: PublicClient,
  account: Address,
  data: Hex,
  blockNumber: bigint,
): Promise<QuantumRotateHistory> {
  const { newPubSeed, newRoot } = rotateArgs(data);
  const read = { address: account, abi: quantumAccountAbi, blockNumber } as const;
  const [hadRoot, hadPubSeed] = await Promise.all([
    client.readContract({ ...read, functionName: "hadRoot", args: [newRoot] }),
    client.readContract({ ...read, functionName: "hadPubSeed", args: [newPubSeed] }),
  ]);
  return { hadRoot, hadPubSeed };
}

/**
 * Signs `call` from `account` with one-time key `leaf` of `tree`, which must be the account's
 * nextLeaf and root. Refuses what could never land, since the leaf may sign no other message:
 * gas of zero or above maxSignableGas(limits), and at the last leaf anything but a plain rotate()
 * with at least ROTATE_GAS to a non-zero root and public seed the account has never had, which
 * needs `rotateHistory` (see readRotateHistory). The signature is checked against the root before
 * it is returned.
 *
 * It signs whatever passes these checks: executeQuantum and rotateQuantumAccount reserve the
 * leaf in a pending store first, and are the way to sign for an account in use.
 */
export function signQuantumCall(p: SignableCall): {
  digest: Hex;
  signature: QuantumSignature;
  pqSig: Hex;
} {
  checkSignable(p);
  const root = lower(p.tree.root);
  const digest = quantumDigest({ ...p, root });
  const signature = oqa1Sign(p.tree, p.leaf, digest);
  if (!oqa1Verify(p.tree.keys.pubSeed, root, digest, signature)) {
    throw new Error(
      "This tree does not match its keys: forget the stored tree and build it again.",
    );
  }
  return { digest, signature, pqSig: encodePqSig(signature) };
}

/** What signQuantumCall signs, and what it checks first. */
export interface SignableCall {
  tree: QuantumTree;
  chainId: number | bigint;
  account: Address;
  leaf: number;
  call: QuantumCall;
  limits: QuantumSigningLimits;
  /** Required at the last leaf; refused for any rotate() when either is true. */
  rotateHistory?: QuantumRotateHistory | undefined;
}

/**
 * Every check signQuantumCall makes before it signs, without signing: throws if `p` could never
 * land.
 */
export function checkSignable(
  p: Omit<SignableCall, "tree"> & { tree: Pick<QuantumTree, "root" | "keys"> },
): void {
  if (p.call.gas <= 0n) throw new RangeError("The inner call's gas must be above zero.");
  const most = maxSignableGas(p.limits);
  if (p.call.gas > most) {
    throw new RangeError(`The inner call's gas must be at most ${most}, so the message can land.`);
  }
  if (p.leaf >= OQA1_LEAVES) {
    throw new Error("This account has used every one-time key of its tree.");
  }
  const root = lower(p.tree.root);
  if (p.leaf === OQA1_LEAVES - 1) {
    if (!isRotateCall(p.account, p.call)) {
      throw new Error(
        "Only one one-time key is left: it signs only a plain rotate() of the account to a new tree.",
      );
    }
    if (p.call.gas < ROTATE_GAS) {
      throw new RangeError(`The last key's rotate() needs at least ${ROTATE_GAS} gas.`);
    }
    const { newPubSeed, newRoot } = rotateArgs(p.call.data ?? "0x");
    if (newRoot === ZERO_ROOT || newRoot === root || newPubSeed === lower(p.tree.keys.pubSeed)) {
      throw new Error("The last key's rotate() must move to a new, non-zero root and public seed.");
    }
    if (!p.rotateHistory) {
      throw new Error(
        "The last key's rotate() needs the account's hadRoot and hadPubSeed for the new tree.",
      );
    }
  }
  if (p.rotateHistory && isRotateCall(p.account, p.call)) {
    if (p.rotateHistory.hadRoot || p.rotateHistory.hadPubSeed) {
      throw new Error("This account has had that tree before: a rotate() must move to a new one.");
    }
  }
}

/**
 * The call reserved for one leaf, and once signed the execute() kept until it lands. A
 * reservation has no digest or pqSig: no signature for it exists yet. Hex values are lowercase.
 */
export interface PendingQuantumMessage {
  chainId: number;
  account: Address;
  root: Hex;
  leaf: number;
  target: Address;
  value: bigint;
  gas: bigint;
  data: Hex;
  /** A random id of the writer that reserved the leaf. Only that writer drops the reservation. */
  owner?: string;
  digest?: Hex;
  pqSig?: Hex;
}

/** A pending message that has been signed. */
export type SignedQuantumMessage = PendingQuantumMessage & { digest: Hex; pqSig: Hex };

/** Whether a pending message has been signed, or is only a reservation. */
export function isSignedMessage(message: PendingQuantumMessage): message is SignedQuantumMessage {
  return message.pqSig !== undefined && message.digest !== undefined;
}

/**
 * Where each leaf's call is reserved, and its signed message kept until it lands, by pendingKey.
 * A leaf is reserved with add(), insert-if-absent, which fails with a StoreKeyExistsError when the
 * leaf already holds a call. Everything after that goes through replace(), compare-and-set: the
 * signature is written only into the very reservation it was signed for, and a reservation is
 * dropped only by its owner while it is still unsigned. A custom store must make replace()
 * atomic. Processes that share an account must share one pending store.
 */
export type QuantumPendingStore = QuantumAddStore<PendingQuantumMessage>;

/** The pending store key of the message for one chain, account, root and leaf. */
export function pendingKey(chainId: number, account: Address, root: Hex, leaf: number): string {
  return `oqa1-pending:${chainId}:${lower(account)}:${lower(root)}:${leaf}`;
}

/** A pending store in memory, for one process. */
export function memoryPendingStore(): QuantumPendingStore {
  return memoryStore<PendingQuantumMessage>();
}

function isPendingMessage(value: unknown): value is PendingQuantumMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.owner !== undefined && typeof m.owner !== "string") return false;
  const signed = typeof m.digest === "string" && typeof m.pqSig === "string";
  const reserved = m.digest === undefined && m.pqSig === undefined;
  return (
    typeof m.chainId === "number" &&
    typeof m.leaf === "number" &&
    typeof m.value === "bigint" &&
    typeof m.gas === "bigint" &&
    ["account", "root", "target", "data"].every((field) => typeof m[field] === "string") &&
    (signed || reserved)
  );
}

/** A pending store in the browser's IndexedDB, kept across visits; leaves are reserved with add(). */
export function indexedDbPendingStore(
  options: { name?: string; factory?: IDBFactory } = {},
): QuantumPendingStore {
  return indexedDbStore(options.name ?? "okean-quantum-pending", isPendingMessage, options.factory);
}

/**
 * Thrown when the account's live leaf already holds a different call: signed (send it again with
 * resendPending), or reserved and not yet signed (finish it with executeQuantum and that call).
 */
export class PendingMessageError extends Error {
  override readonly name = "PendingMessageError";
  constructor(readonly pending: PendingQuantumMessage) {
    super(
      isSignedMessage(pending)
        ? `A different message is already signed for leaf ${pending.leaf}. Send that one again ` +
            "with resendPending: signing a second message with one leaf would let it be forged."
        : `Leaf ${pending.leaf} is reserved for a different call, not yet signed. Finish it with ` +
            "executeQuantum and that call: a leaf signs one message only.",
    );
  }
}

/**
 * Thrown when the leaf's reservation changed while its call was being signed: another writer
 * dropped, finished or replaced it. The new signature was discarded and nothing was sent.
 * `current` is what the leaf holds now, if anything; a signed message there can be sent with
 * resendPending.
 */
export class QuantumReservationLostError extends Error {
  override readonly name = "QuantumReservationLostError";
  constructor(
    readonly leaf: number,
    readonly current: PendingQuantumMessage | undefined,
  ) {
    super(
      `The reservation of leaf ${leaf} changed while it was being signed, so the signature was ` +
        "discarded and nothing was sent." +
        (current && isSignedMessage(current)
          ? " A signed message is stored for the leaf: send it with resendPending."
          : ""),
    );
  }
}

/**
 * Thrown when the inner call, run from the account before signing, would fail. Nothing was
 * signed and the leaf's reservation was dropped: its key is still unused.
 */
export class QuantumSimulationError extends Error {
  override readonly name = "QuantumSimulationError";
  constructor(
    /** The target's error, when the revert named one the account's ABI knows. */
    readonly errorName: string | undefined,
    options?: { cause?: unknown },
  ) {
    super(
      `The call would fail${errorName ? ` (${errorName})` : ""}, so nothing was signed. Its key ` +
        "is still unused.",
      options,
    );
  }
}

function sameCall(message: PendingQuantumMessage, call: QuantumCall): boolean {
  return (
    lower(message.target) === lower(call.target) &&
    message.value === (call.value ?? 0n) &&
    message.gas === call.gas &&
    lower(message.data) === lower(call.data ?? "0x")
  );
}

/** The account's next one-time key: the only leaf it accepts. */
export async function readNextLeaf(
  client: PublicClient,
  account: Address,
  blockNumber?: bigint,
): Promise<number> {
  const leaf = await client.readContract({
    address: account,
    abi: quantumAccountAbi,
    functionName: "nextLeaf",
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
  return Number(leaf);
}

/**
 * The account's live leaf, root and public seed, all read at one block (the latest unless
 * given), with the root and seed in lowercase.
 */
export async function readQuantumAccount(
  client: PublicClient,
  account: Address,
  blockNumber?: bigint,
): Promise<{ nextLeaf: number; root: Hex; pubSeed: Hex; blockNumber: bigint }> {
  const at = blockNumber ?? (await client.getBlockNumber());
  const read = { address: account, abi: quantumAccountAbi, blockNumber: at } as const;
  const [nextLeaf, root, pubSeed] = await Promise.all([
    readNextLeaf(client, account, at),
    client.readContract({ ...read, functionName: "root" }),
    client.readContract({ ...read, functionName: "pubSeed" }),
  ]);
  return { nextLeaf, root: lower(root), pubSeed: lower(pubSeed), blockNumber: at };
}

/** The address `factory` gives the account of the tree (`pubSeed`, `root`). */
export async function predictQuantumAccount(
  client: PublicClient,
  p: { factory: Address; pubSeed: Hex; root: Hex; blockNumber?: bigint },
): Promise<Address> {
  return client.readContract({
    address: p.factory,
    abi: quantumAccountFactoryAbi,
    functionName: "predictAddress",
    args: [lower(p.pubSeed), lower(p.root)],
    ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }),
  });
}

/** Rotations searched when adopting an account: over four million one-time keys' worth. */
const MAX_ROTATIONS = 4096;

/**
 * The keys of `account` on the client's chain, derived from `master`. Adopts only the one account
 * this master's first tree makes on `factory`: the account's public seed must be one `master`
 * derives for this chain, and the account must be `factory.predictAddress` of the tree it was
 * created with, which is this master's rotation-0 tree. For an account that has rotated, that
 * tree's root is read from the factory's AccountCreated log, searched from `fromBlock` (by
 * default the chain's first block). Refuses any other account, such as a second account made
 * with the same tree, one from another chain or one from another master secret.
 */
export async function adoptQuantumAccount(
  client: PublicClient,
  p: { account: Address; master: Hex; factory: Address; fromBlock?: bigint },
): Promise<DerivedQuantumKeys & { root: Hex; nextLeaf: number; blockNumber: bigint }> {
  const chainId = await client.getChainId();
  testnetOnly(chainId);
  const live = await readQuantumAccount(client, p.account);
  let keys: DerivedQuantumKeys | undefined;
  for (let rotation = 0; rotation < MAX_ROTATIONS && !keys; rotation++) {
    const candidate = quantumKeysFor(p.master, chainId, rotation);
    if (lower(candidate.pubSeed) === live.pubSeed) keys = candidate;
  }
  if (!keys) {
    throw new Error(
      `This account's public seed is not one this secret derives for chain ${chainId}: it will not be used.`,
    );
  }
  const first = quantumKeysFor(p.master, chainId, 0);
  const firstRoot =
    keys.rotation === 0 ? live.root : await createdRoot(client, p, live.blockNumber);
  const predicted = await predictQuantumAccount(client, {
    factory: p.factory,
    pubSeed: first.pubSeed,
    root: firstRoot,
    blockNumber: live.blockNumber,
  });
  if (lower(predicted) !== lower(p.account)) {
    throw new Error(
      "This account is not the one the factory makes for this secret's tree: it will not be used.",
    );
  }
  return { ...keys, root: live.root, nextLeaf: live.nextLeaf, blockNumber: live.blockNumber };
}

/** The root `account` was created with, from the factory's AccountCreated log. */
async function createdRoot(
  client: PublicClient,
  p: { account: Address; factory: Address; fromBlock?: bigint },
  toBlock: bigint,
): Promise<Hex> {
  const logs = await client.getLogs({
    address: p.factory,
    event: accountCreatedEvent,
    args: { account: p.account },
    fromBlock: p.fromBlock ?? 0n,
    toBlock,
  });
  const created = logs[0]?.args;
  if (!created?.root) throw new Error("The factory has no record of creating this account.");
  return lower(created.root);
}

function testnetOnly(chainId: number) {
  if (chains.some((chain) => chain.id === chainId)) {
    throw new Error("Quantum accounts run on the testnets only for now.");
  }
}

function chainIdOf(wallet: WalletClient): number {
  if (!wallet.chain) throw new Error("The wallet client has no chain: create it with one.");
  testnetOnly(wallet.chain.id);
  return wallet.chain.id;
}

/** Creates an account for `tree`'s root and public seed, with an everyday key and daily cap. */
export function buildCreateQuantumAccount(p: {
  factory: Address;
  everydayKey: Address;
  tree: Pick<QuantumTree, "root" | "keys">;
  /** Most the everyday key may deposit or approve per day, in the margin token's units. */
  dailyCap: bigint;
}) {
  if (p.dailyCap < 0n) throw new RangeError("The daily cap must not be negative.");
  return {
    address: p.factory,
    abi: quantumAccountFactoryAbi,
    functionName: "createAccount",
    args: [p.everydayKey, lower(p.tree.keys.pubSeed), lower(p.tree.root), p.dailyCap],
  } as const;
}

/** A created account, with what it holds compared with what was asked. */
export interface CreatedQuantumAccount {
  hash: Hash;
  account: Address;
  everydayKey: Address;
  dailyCap: bigint;
  /**
   * What differs from the request. The factory makes one account per tree and returns an
   * existing one unchanged, so someone may have created it first with other settings; both can
   * be changed through execute().
   */
  differences: { field: "everydayKey" | "dailyCap"; asked: string; actual: string }[];
}

/**
 * Thrown by createQuantumAccount when the account holds another everyday key or daily cap than
 * asked: someone created it first. `created` is the account as it is. Before any allowMarket on
 * it, set the everyday key and daily cap through execute() (setEverydayKeyCall, setDailyCapCall).
 */
export class QuantumAccountDifferencesError extends Error {
  override readonly name = "QuantumAccountDifferencesError";
  constructor(readonly created: CreatedQuantumAccount) {
    super(
      `The account was created with other settings: ${created.differences
        .map((d) => `${d.field} is ${d.actual}, not ${d.asked}`)
        .join("; ")}. Change them through execute() before allowing any market.`,
    );
  }
}

/**
 * Creates the account of a tree derived from the master secret for the wallet's chain at
 * rotation 0, waits for it, and compares the everyday key and daily cap asked for with those the
 * account has. Throws a QuantumAccountDifferencesError on any difference, unless
 * `acceptDifferences` is true, when they are returned in `differences`.
 */
export async function createQuantumAccount(
  wallet: WalletClient,
  client: PublicClient,
  p: Parameters<typeof buildCreateQuantumAccount>[0] & {
    tree: { keys: DerivedQuantumKeys };
    acceptDifferences?: boolean;
  },
): Promise<CreatedQuantumAccount> {
  const chainId = chainIdOf(wallet);
  if (p.tree.keys.chainId !== chainId || p.tree.keys.rotation !== 0) {
    throw new Error(
      `A new account on chain ${chainId} needs the tree derived for that chain at rotation 0.`,
    );
  }
  const account = await predictQuantumAccount(client, {
    factory: p.factory,
    pubSeed: p.tree.keys.pubSeed,
    root: p.tree.root,
  });
  const hash = await send(wallet, buildCreateQuantumAccount(p));
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Creating the account failed.");
  const read = { address: account, abi: quantumAccountAbi, blockNumber: receipt.blockNumber };
  const [everydayKey, dailyCap] = await Promise.all([
    client.readContract({ ...read, functionName: "everydayKey" }),
    client.readContract({ ...read, functionName: "dailyCap" }),
  ]);
  const differences: CreatedQuantumAccount["differences"] = [];
  if (lower(everydayKey) !== lower(p.everydayKey)) {
    differences.push({ field: "everydayKey", asked: p.everydayKey, actual: everydayKey });
  }
  if (dailyCap !== p.dailyCap) {
    differences.push({ field: "dailyCap", asked: `${p.dailyCap}`, actual: `${dailyCap}` });
  }
  const created = { hash, account, everydayKey, dailyCap, differences };
  if (differences.length > 0 && p.acceptDifferences !== true) {
    throw new QuantumAccountDifferencesError(created);
  }
  return created;
}

/** Inner gas for the settings calls below, well above what they use. */
export const SETTINGS_GAS = 100_000n;

/** The call that sets the account's everyday key, to sign with executeQuantum. */
export function setEverydayKeyCall(account: Address, everydayKey: Address): QuantumCall {
  return {
    target: account,
    value: 0n,
    data: encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "setEverydayKey",
      args: [everydayKey],
    }),
    gas: SETTINGS_GAS,
  };
}

/** The call that sets the account's daily cap, to sign with executeQuantum. */
export function setDailyCapCall(account: Address, dailyCap: bigint): QuantumCall {
  if (dailyCap < 0n) throw new RangeError("The daily cap must not be negative.");
  return {
    target: account,
    value: 0n,
    data: encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "setDailyCap",
      args: [dailyCap],
    }),
    gas: SETTINGS_GAS,
  };
}

/** execute(target, value, data, gas, pqSig) on `account`. */
export function buildQuantumExecute(p: { account: Address; call: QuantumCall; pqSig: Hex }) {
  return {
    address: p.account,
    abi: quantumAccountAbi,
    functionName: "execute",
    args: [p.call.target, p.call.value ?? 0n, p.call.data ?? "0x", p.call.gas, p.pqSig],
  } as const;
}

function callOf(message: PendingQuantumMessage): QuantumCall {
  return { target: message.target, value: message.value, data: message.data, gas: message.gas };
}

function sendPending(wallet: WalletClient, message: SignedQuantumMessage): Promise<Hash> {
  return send(
    wallet,
    buildQuantumExecute({ account: message.account, call: callOf(message), pqSig: message.pqSig }),
  );
}

/** The name of the lock the helpers hold for one account on one chain. */
export function quantumLockName(chainId: number, account: Address): string {
  return `oqa1-account:${chainId}:${lower(account)}`;
}

/** The tail of each lock name's queue in this process. */
const mutexes = new Map<string, Promise<unknown>>();

/** Runs `run` after every earlier holder of `name` in this process has finished. */
async function withMutex<T>(name: string, run: () => Promise<T>): Promise<T> {
  const before = mutexes.get(name) ?? Promise.resolve();
  const turn = before.then(run, run);
  const tail = turn.then(
    () => undefined,
    () => undefined,
  );
  mutexes.set(name, tail);
  try {
    return await turn;
  } finally {
    if (mutexes.get(name) === tail) mutexes.delete(name);
  }
}

/**
 * Runs `run` holding the account's lock: always an in-process mutex, so calls in one script or
 * page take turns, and also navigator.locks where it exists, so tabs and workers of one site
 * take turns too.
 */
async function withAccountLock<T>(
  chainId: number,
  account: Address,
  run: () => Promise<T>,
): Promise<T> {
  const name = quantumLockName(chainId, account);
  return withMutex(name, () => {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks as LockManager | undefined;
    if (typeof locks?.request !== "function") return run();
    return locks.request(name, { mode: "exclusive" }, run) as Promise<T>;
  });
}

/**
 * The gas eth_call needs so the call itself gets `gas`: the transaction's intrinsic cost, with
 * the calldata floor, on top.
 */
function simulationGas(call: QuantumCall): bigint {
  const bytes = (call.data ?? "0x").slice(2).match(/../g) ?? [];
  const zeros = BigInt(bytes.filter((b) => b === "00").length);
  const others = BigInt(bytes.length) - zeros;
  const standard = 21_000n + call.gas + 4n * zeros + 16n * others;
  const floor = 21_000n + 10n * zeros + 40n * others;
  return standard > floor ? standard : floor;
}

/**
 * Runs the inner call alone from the account at `blockNumber`, as execute() would make it, with
 * its value, data and gas. Never runs execute() and needs no signature. Throws a
 * QuantumSimulationError if it would fail.
 */
async function simulateInnerCall(
  client: PublicClient,
  account: Address,
  call: QuantumCall,
  blockNumber: bigint,
): Promise<void> {
  try {
    await client.call({
      account,
      to: call.target,
      value: call.value ?? 0n,
      data: call.data ?? "0x",
      gas: simulationGas(call),
      blockNumber,
    });
  } catch (error) {
    let name: string | undefined;
    const raw = error instanceof BaseError ? revertData(error) : undefined;
    if (raw) {
      try {
        name = decodeErrorResult({ abi: quantumAccountAbi, data: raw }).errorName;
      } catch {
        // Not one of the account's errors.
      }
    }
    throw new QuantumSimulationError(name, { cause: error });
  }
}

/** The revert data an eth_call error carries, if any. */
function revertData(error: BaseError): Hex | undefined {
  const hex = (value: unknown): value is Hex => typeof value === "string" && value.startsWith("0x");
  const found = error.walk((e) => {
    const data = (e as { data?: unknown }).data;
    return hex(data) || hex((data as { data?: unknown } | undefined)?.data);
  }) as { data?: Hex | { data?: Hex } } | null;
  const data = found?.data;
  return typeof data === "string" ? data : data?.data;
}

type LiveAccount = Awaited<ReturnType<typeof readQuantumAccount>>;
type ExecuteParams = {
  account: Address;
  tree: QuantumTree;
  call: QuantumCall;
  pending: QuantumPendingStore;
  /** Run the inner call from the account before signing, refusing it if it fails. Default true. */
  simulate?: boolean;
};

/**
 * Signs `call` with the account's next one-time key and sends execute() from `wallet` (any
 * account may send it: the signature is the authority).
 *
 * The whole of it holds the account's lock: an in-process mutex, and navigator.locks where it
 * exists. The account is read at one block, and every check uses that block. In order:
 * 1. The leaf is reserved for this call in `pending` (insert-if-absent). If it already holds a
 *    signed message for the same call, that message is sent again exactly as stored; a reserved,
 *    unsigned one for the same call is finished; a different call is refused with a
 *    PendingMessageError.
 * 2. Every check runs before any signature exists: gas within maxSignableGas, the last leaf's
 *    rotate rules including the account's hadRoot and hadPubSeed, and unless `simulate` is false
 *    the inner call run alone from the account (QuantumSimulationError). A failed check drops the
 *    reservation and throws, so the key stays unused.
 * 3. The call is signed, the signed message is stored under the reservation, and then sent.
 * Refuses keys that are not the account's tree.
 */
export async function executeQuantum(
  wallet: WalletClient,
  client: PublicClient,
  p: ExecuteParams,
): Promise<Hash> {
  const chainId = chainIdOf(wallet);
  return withAccountLock(chainId, p.account, () => executeHeld(wallet, client, chainId, p));
}

/** A random id for one writer's reservation. */
function newOwner(): string {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Reserves the live leaf for `call`. Returns the stored entry: this writer's new reservation, an
 * unsigned reservation of another writer for the same call (which may be finished but never
 * dropped), or a signed message for the same call to send again. A different call is refused.
 */
async function reserve(
  pending: QuantumPendingStore,
  key: string,
  reservation: PendingQuantumMessage,
  call: QuantumCall,
): Promise<PendingQuantumMessage> {
  let stored = await pending.get(key);
  if (!stored) {
    try {
      await pending.add(key, reservation);
      return reservation;
    } catch (error) {
      if (!(error instanceof StoreKeyExistsError)) throw error;
      // Another writer reserved this leaf first: theirs is the leaf's call.
      stored = await pending.get(key);
      if (!stored) throw error;
    }
  }
  if (!sameCall(stored, call)) throw new PendingMessageError(stored);
  return stored;
}

/** executeQuantum's work, for a caller that already holds the account's lock. */
async function executeHeld(
  wallet: WalletClient,
  client: PublicClient,
  chainId: number,
  p: ExecuteParams,
  live?: LiveAccount,
): Promise<Hash> {
  if (!wallet.account?.address) {
    throw new Error("The wallet client has no account: create it with one.");
  }
  const state = live ?? (await readQuantumAccount(client, p.account));
  if (state.root !== lower(p.tree.root) || state.pubSeed !== lower(p.tree.keys.pubSeed)) {
    throw new Error("These keys are not the account's current tree.");
  }
  const key = pendingKey(chainId, p.account, state.root, state.nextLeaf);
  const owner = newOwner();
  const reserved = await reserve(
    p.pending,
    key,
    {
      chainId,
      account: lower(p.account),
      root: state.root,
      leaf: state.nextLeaf,
      target: lower(p.call.target),
      value: p.call.value ?? 0n,
      gas: p.call.gas,
      data: lower(p.call.data ?? "0x"),
      owner,
    },
    p.call,
  );
  if (isSignedMessage(reserved)) return sendPending(wallet, reserved);

  let signed: SignedQuantumMessage;
  try {
    const [limits, rotateHistory] = await Promise.all([
      readSigningLimits(client, p.account, state.blockNumber),
      isRotateCall(p.account, p.call)
        ? readRotateHistory(client, p.account, p.call.data ?? "0x", state.blockNumber)
        : undefined,
    ]);
    const signable = { ...p, chainId, leaf: state.nextLeaf, limits, rotateHistory };
    // Every check signQuantumCall makes, before anything is signed.
    checkSignable(signable);
    if (p.simulate !== false) {
      await simulateInnerCall(client, p.account, p.call, state.blockNumber);
    }
    const { digest, pqSig } = signQuantumCall({ ...signable, tree: p.tree });
    signed = { ...reserved, digest, pqSig };
  } catch (error) {
    // No signature exists. Only this writer's own reservation is dropped, and only while it is
    // still unsigned: another writer's same-call reservation is theirs to finish.
    if (reserved.owner === owner) await p.pending.replace(key, reserved, undefined);
    throw error;
  }
  // The signature goes only into the reservation it was signed for. Anything else there now
  // means another writer moved on: the signature is discarded and nothing is sent.
  if (!(await p.pending.replace(key, reserved, signed))) {
    throw new QuantumReservationLostError(state.nextLeaf, await p.pending.get(key));
  }
  return sendPending(wallet, signed);
}

/**
 * Sends again the signed message for the account's live leaf, if there is one; null when there
 * is none. A leaf reserved but not signed is refused with a PendingMessageError: finish it with
 * executeQuantum. Anyone may send a signed message, and it passed the signer's checks, so while
 * its leaf is live it can land. Holds the account's lock like executeQuantum.
 */
export async function resendPending(
  wallet: WalletClient,
  client: PublicClient,
  p: { account: Address; pending: QuantumPendingStore },
): Promise<Hash | null> {
  const chainId = chainIdOf(wallet);
  return withAccountLock(chainId, p.account, async () => {
    const live = await readQuantumAccount(client, p.account);
    const stored = await p.pending.get(pendingKey(chainId, p.account, live.root, live.nextLeaf));
    if (!stored) return null;
    if (!isSignedMessage(stored)) throw new PendingMessageError(stored);
    return sendPending(wallet, stored);
  });
}

/**
 * Moves the account to `next`, the tree `master` derives for the following rotation, through a
 * plain rotate() signed with the current tree, with at least ROTATE_GAS. Adopts the account first
 * (see adoptQuantumAccount), holds its lock and goes through the pending store like
 * executeQuantum, so every check, including the account's hadRoot and hadPubSeed for the next
 * tree, runs before anything is signed. Refuses a next tree that is not that derivation, or whose
 * root is zero, the current one or one the account has had.
 */
export async function rotateQuantumAccount(
  wallet: WalletClient,
  client: PublicClient,
  p: {
    account: Address;
    master: Hex;
    factory: Address;
    fromBlock?: bigint;
    tree: QuantumTree;
    next: Pick<QuantumTree, "root" | "keys">;
    pending: QuantumPendingStore;
    gas?: bigint;
  },
): Promise<Hash> {
  const chainId = chainIdOf(wallet);
  const gas = p.gas ?? ROTATE_GAS;
  if (gas < ROTATE_GAS) throw new RangeError(`A rotate() needs at least ${ROTATE_GAS} gas.`);
  return withAccountLock(chainId, p.account, async () => {
    const adopted = await adoptQuantumAccount(client, p);
    if (adopted.chainId !== chainId) {
      throw new Error("The wallet and the client are on different chains.");
    }
    const expected = quantumKeysFor(p.master, adopted.chainId, adopted.rotation + 1);
    if (
      lower(p.next.keys.pubSeed) !== lower(expected.pubSeed) ||
      lower(p.next.keys.seed) !== lower(expected.seed)
    ) {
      throw new Error(`The next tree must be the one derived for rotation ${expected.rotation}.`);
    }
    const nextRoot = lower(p.next.root);
    if (nextRoot === ZERO_ROOT || nextRoot === adopted.root) {
      throw new Error("The next tree's root must be new and not zero.");
    }
    const data = encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "rotate",
      args: [lower(expected.pubSeed), nextRoot],
    });
    const live = await readQuantumAccount(client, p.account, adopted.blockNumber);
    return executeHeld(
      wallet,
      client,
      chainId,
      {
        account: p.account,
        tree: p.tree,
        pending: p.pending,
        call: { target: p.account, value: 0n, data, gas },
      },
      live,
    );
  });
}

/**
 * everyday(target, data): a call into an allowed Okean market or its vault, or the margin
 * token's approve() for one, sent by the account's everyday key.
 */
export function buildEveryday(p: { account: Address; target: Address; data: Hex }) {
  return {
    address: p.account,
    abi: quantumAccountAbi,
    functionName: "everyday",
    args: [p.target, p.data],
  } as const;
}

export async function everyday(
  wallet: WalletClient,
  p: Parameters<typeof buildEveryday>[0],
): Promise<Hash> {
  chainIdOf(wallet);
  return send(wallet, buildEveryday(p));
}
