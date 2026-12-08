/**
 * Okean quantum accounts: smart-contract wallets whose funds leave only with an OQA1 signature,
 * while an everyday key may trade inside allowed Okean markets within a daily cap. These helpers
 * create and adopt an account, read its next one-time key, and sign and send execute(), rotate()
 * and everyday() calls.
 *
 * A one-time key that signs two messages can be forged. So signed messages go through a pending
 * store: a message is stored before it is sent, and while its leaf is the account's nextLeaf the
 * helpers only ever send that same message again.
 *
 * For now quantum accounts run on the testnets only. The account protects the funds held in it;
 * the chains themselves still use ordinary elliptic-curve keys.
 */
import {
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
import { indexedDbStore, memoryStore, type QuantumStore } from "./stores.js";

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
] as const;

/** The factory function that creates an account. */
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
] as const;

const MESSAGE_TAG = stringToHex("OQA1msg", { size: 32 });
const ROTATE_SELECTOR = toFunctionSelector("rotate(bytes32,bytes32)");
/** The calldata length of a plain rotate: selector and two words. */
const ROTATE_DATA_BYTES = 68;
/** Inner gas signed for a rotate(), which only writes the account's own storage. */
export const ROTATE_GAS = 100_000n;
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

/**
 * Signs `call` from `account` with one-time key `leaf` of `tree`, which must be the account's
 * nextLeaf and root. The last leaf signs only a plain rotate(), so an account cannot run out of
 * keys unrotated. The signature is checked against the root before it is returned.
 */
export function signQuantumCall(p: {
  tree: QuantumTree;
  chainId: number | bigint;
  account: Address;
  leaf: number;
  call: QuantumCall;
}): { digest: Hex; signature: QuantumSignature; pqSig: Hex } {
  if (p.call.gas <= 0n) throw new RangeError("The inner call's gas must be above zero.");
  if (p.leaf >= OQA1_LEAVES) {
    throw new Error("This account has used every one-time key of its tree.");
  }
  if (p.leaf === OQA1_LEAVES - 1 && !isRotateCall(p.account, p.call)) {
    throw new Error(
      "Only one one-time key is left: it signs only a plain rotate() of the account to a new tree.",
    );
  }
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

/** A signed execute() kept until it lands. Hex values are lowercase. */
export interface PendingQuantumMessage {
  chainId: number;
  account: Address;
  root: Hex;
  leaf: number;
  target: Address;
  value: bigint;
  gas: bigint;
  data: Hex;
  digest: Hex;
  pqSig: Hex;
}

/** Where signed messages wait until they land, by pendingKey. */
export type QuantumPendingStore = QuantumStore<PendingQuantumMessage>;

/** The pending store key of the message for one chain, account, root and leaf. */
export function pendingKey(chainId: number, account: Address, root: Hex, leaf: number): string {
  return `oqa1-pending:${chainId}:${lower(account)}:${lower(root)}:${leaf}`;
}

/** A pending store in memory, for one session or for scripts. */
export function memoryPendingStore(): QuantumPendingStore {
  return memoryStore<PendingQuantumMessage>();
}

function isPendingMessage(value: unknown): value is PendingQuantumMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.chainId === "number" &&
    typeof m.leaf === "number" &&
    typeof m.value === "bigint" &&
    typeof m.gas === "bigint" &&
    ["account", "root", "target", "data", "digest", "pqSig"].every(
      (field) => typeof m[field] === "string",
    )
  );
}

/** A pending store in the browser's IndexedDB, kept across visits. */
export function indexedDbPendingStore(
  options: { name?: string; factory?: IDBFactory } = {},
): QuantumPendingStore {
  return indexedDbStore(options.name ?? "okean-quantum-pending", isPendingMessage, options.factory);
}

/** Thrown when a different message is already signed for the account's live leaf. */
export class PendingMessageError extends Error {
  override readonly name = "PendingMessageError";
  constructor(readonly pending: PendingQuantumMessage) {
    super(
      `A different message is already signed for leaf ${pending.leaf}. Send that one again with ` +
        "resendPending: signing a second message with one leaf would let it be forged.",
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
export async function readNextLeaf(client: PublicClient, account: Address): Promise<number> {
  const leaf = await client.readContract({
    address: account,
    abi: quantumAccountAbi,
    functionName: "nextLeaf",
  });
  return Number(leaf);
}

/** The account's live leaf, root and public seed, with the root and seed in lowercase. */
export async function readQuantumAccount(
  client: PublicClient,
  account: Address,
): Promise<{ nextLeaf: number; root: Hex; pubSeed: Hex }> {
  const read = { address: account, abi: quantumAccountAbi } as const;
  const [nextLeaf, root, pubSeed] = await Promise.all([
    readNextLeaf(client, account),
    client.readContract({ ...read, functionName: "root" }),
    client.readContract({ ...read, functionName: "pubSeed" }),
  ]);
  return { nextLeaf, root: lower(root), pubSeed: lower(pubSeed) };
}

/** Rotations searched when adopting an account: over four million one-time keys' worth. */
const MAX_ROTATIONS = 4096;

/**
 * The keys of `account` on the client's chain, derived from `master`: the account's public seed
 * must be what `master` derives for this chain at some rotation. Refuses any other account, such
 * as one made with keys from another chain or another master secret.
 */
export async function adoptQuantumAccount(
  client: PublicClient,
  p: { account: Address; master: Hex },
): Promise<DerivedQuantumKeys & { root: Hex; nextLeaf: number }> {
  const chainId = await client.getChainId();
  testnetOnly(chainId);
  const live = await readQuantumAccount(client, p.account);
  const first = quantumKeysFor(p.master, chainId, 0);
  for (let rotation = 0; rotation < MAX_ROTATIONS; rotation++) {
    const keys = rotation === 0 ? first : quantumKeysFor(p.master, chainId, rotation);
    if (lower(keys.pubSeed) === live.pubSeed) {
      return { ...keys, root: live.root, nextLeaf: live.nextLeaf };
    }
  }
  throw new Error(
    `This account's public seed is not one this secret derives for chain ${chainId}: it will not be used.`,
  );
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

/**
 * Creates an account on the wallet's chain for a tree derived from the master secret for that
 * chain at rotation 0.
 */
export async function createQuantumAccount(
  wallet: WalletClient,
  p: Parameters<typeof buildCreateQuantumAccount>[0] & {
    tree: { keys: DerivedQuantumKeys };
  },
): Promise<Hash> {
  const chainId = chainIdOf(wallet);
  if (p.tree.keys.chainId !== chainId || p.tree.keys.rotation !== 0) {
    throw new Error(
      `A new account on chain ${chainId} needs the tree derived for that chain at rotation 0.`,
    );
  }
  return send(wallet, buildCreateQuantumAccount(p));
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

function sendPending(wallet: WalletClient, message: PendingQuantumMessage): Promise<Hash> {
  return send(
    wallet,
    buildQuantumExecute({
      account: message.account,
      call: { target: message.target, value: message.value, data: message.data, gas: message.gas },
      pqSig: message.pqSig,
    }),
  );
}

/** The name of the lock the helpers hold for one account on one chain. */
export function quantumLockName(chainId: number, account: Address): string {
  return `oqa1-account:${chainId}:${lower(account)}`;
}

/**
 * Runs `run` holding the account's exclusive lock, so that no other tab or worker of this origin
 * reads, signs, stores or sends for the same account meanwhile. Where navigator.locks does not
 * exist it runs without one.
 */
async function withAccountLock<T>(
  chainId: number,
  account: Address,
  run: () => Promise<T>,
): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks as LockManager | undefined;
  if (typeof locks?.request !== "function") return run();
  return locks.request(quantumLockName(chainId, account), { mode: "exclusive" }, run) as Promise<T>;
}

/**
 * Signs `call` with the account's next one-time key, read from the chain, and sends execute()
 * from `wallet` (any account may send it: the signature is the authority).
 *
 * The whole of it (reading nextLeaf, signing, storing and sending) runs under one lock per chain
 * and account (navigator.locks), so tabs and workers of one origin take turns. Before signing it
 * looks in `pending` for a message at the live leaf. The same call is sent again exactly as
 * stored, never signed anew; a different call is refused with a PendingMessageError. A new message
 * is stored, with its signature, before it is sent. Refuses keys that are not the account's tree.
 */
export async function executeQuantum(
  wallet: WalletClient,
  client: PublicClient,
  p: { account: Address; tree: QuantumTree; call: QuantumCall; pending: QuantumPendingStore },
): Promise<Hash> {
  const chainId = chainIdOf(wallet);
  return withAccountLock(chainId, p.account, () => executeHeld(wallet, client, chainId, p));
}

/** executeQuantum's work, for a caller that already holds the account's lock. */
async function executeHeld(
  wallet: WalletClient,
  client: PublicClient,
  chainId: number,
  p: { account: Address; tree: QuantumTree; call: QuantumCall; pending: QuantumPendingStore },
): Promise<Hash> {
  const live = await readQuantumAccount(client, p.account);
  if (live.root !== lower(p.tree.root) || live.pubSeed !== lower(p.tree.keys.pubSeed)) {
    throw new Error("These keys are not the account's current tree.");
  }
  const key = pendingKey(chainId, p.account, live.root, live.nextLeaf);
  const stored = await p.pending.get(key);
  if (stored) {
    if (!sameCall(stored, p.call)) throw new PendingMessageError(stored);
    return sendPending(wallet, stored);
  }
  const { digest, pqSig } = signQuantumCall({ ...p, chainId, leaf: live.nextLeaf });
  const message: PendingQuantumMessage = {
    chainId,
    account: lower(p.account),
    root: live.root,
    leaf: live.nextLeaf,
    target: lower(p.call.target),
    value: p.call.value ?? 0n,
    gas: p.call.gas,
    data: lower(p.call.data ?? "0x"),
    digest,
    pqSig,
  };
  await p.pending.set(key, message);
  return sendPending(wallet, message);
}

/**
 * Sends again the stored message for the account's live leaf, if there is one; null when there is
 * none. Anyone may send it, and while its leaf is live it can always land. Holds the account's
 * lock like executeQuantum.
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
    return stored ? sendPending(wallet, stored) : null;
  });
}

/**
 * Moves the account to `next`, the tree `master` derives for the following rotation, through a
 * plain rotate() signed with the current tree. Holds the account's lock and goes through the
 * pending store like executeQuantum. Refuses a next tree that is not that derivation, or whose
 * root is zero or the current one.
 */
export async function rotateQuantumAccount(
  wallet: WalletClient,
  client: PublicClient,
  p: {
    account: Address;
    master: Hex;
    tree: QuantumTree;
    next: Pick<QuantumTree, "root" | "keys">;
    pending: QuantumPendingStore;
    gas?: bigint;
  },
): Promise<Hash> {
  const chainId = chainIdOf(wallet);
  return withAccountLock(chainId, p.account, async () => {
    const adopted = await adoptQuantumAccount(client, { account: p.account, master: p.master });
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
    return executeHeld(wallet, client, chainId, {
      account: p.account,
      tree: p.tree,
      pending: p.pending,
      call: { target: p.account, value: 0n, data, gas: p.gas ?? ROTATE_GAS },
    });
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
