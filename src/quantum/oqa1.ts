/**
 * The OQA1 post-quantum signature scheme of Okean quantum accounts: WOTS+ one-time keys (w = 16,
 * 67 chains) as the 1024 leaves of a Merkle tree of height 10, all hashing keccak256 over the
 * packed fields. A quantum account stores the tree's root and public seed; every transfer out of
 * it is signed with the next unused leaf.
 *
 * Every tree is derived from one master secret, per chain and rotation (quantumKeysFor), and its
 * secret chain starts depend on its public seed too, so no one-time key is ever shared between
 * trees. Pure TypeScript on viem's keccak256: it runs in the browser and in Node. The master
 * secret never leaves the device it was made on.
 */
import {
  bytesToHex,
  decodeAbiParameters,
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  type ByteArray,
  type Hex,
} from "viem";

/** Winternitz parameter: each chain has 16 positions, 15 steps. */
export const OQA1_W = 16;
/** Chains per one-time key: 64 for the digest's nibbles, 3 for the checksum. */
export const OQA1_CHAINS = 67;
/** Merkle tree height. */
export const OQA1_HEIGHT = 10;
/** One-time keys per tree. */
export const OQA1_LEAVES = 1 << OQA1_HEIGHT;

const STEPS = OQA1_W - 1;
const DIGEST_DIGITS = 64;

function tag(text: string): ByteArray {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length !== 6) throw new Error(`${text} is not a 6-byte tag`);
  return bytes;
}

const SK_TAG = tag("OQA1sk");
const CHAIN_SEED_TAG = tag("OQA1cs");
const PUB_SEED_TAG = tag("OQA1ps");
const F_TAG = tag("OQA1f_");
const PK_TAG = tag("OQA1pk");
const NODE_TAG = tag("OQA1nd");

/** A tree's two seeds. The secret seed signs; the public seed is stored in the account. */
export interface QuantumKeys {
  /** Secret: whoever holds it can move the account's funds. */
  seed: Hex;
  /** Public. */
  pubSeed: Hex;
}

/** A tree's seeds as derived from a master secret, for one chain and rotation. */
export interface DerivedQuantumKeys extends QuantumKeys {
  chainId: number;
  /** 0 at the account's creation, one more at each rotate(). */
  rotation: number;
}

/**
 * A new master secret: 32 bytes from the platform's secure random source, made on the user's
 * device and never sent anywhere. Every tree on every chain is derived from it.
 */
export function newQuantumMaster(): Hex {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * The seeds of the tree for `chainId` and `rotation`, from `master`:
 * seed = keccak256("OQA1cs", master, uint256 chainId) and
 * pubSeed = keccak256("OQA1ps", seed, uint32 rotation). So no tree is shared across chains or
 * rotations.
 */
export function quantumKeysFor(master: Hex, chainId: number, rotation: number): DerivedQuantumKeys {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new RangeError("The chain ID must be a positive whole number.");
  }
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > 0xffffffff) {
    throw new RangeError("The rotation must be a whole number from 0 to 2^32 - 1.");
  }
  const chainSeed = new Uint8Array(70);
  chainSeed.set(CHAIN_SEED_TAG, 0);
  chainSeed.set(bytes32(master, "The master secret"), 6);
  let id = BigInt(chainId);
  for (let i = 69; i >= 38; i--) {
    chainSeed[i] = Number(id & 0xffn);
    id >>= 8n;
  }
  const seed = hash(chainSeed);
  const pub = new Uint8Array(42);
  pub.set(PUB_SEED_TAG, 0);
  pub.set(seed, 6);
  writeUint32(pub, 38, rotation);
  return { seed: bytesToHex(seed), pubSeed: bytesToHex(hash(pub)), chainId, rotation };
}

function bytes32(value: Hex, what: string): ByteArray {
  const bytes = hexToBytes(value);
  if (bytes.length !== 32) throw new RangeError(`${what} must be 32 bytes.`);
  return bytes;
}

function leafIndex(leaf: number): number {
  if (!Number.isInteger(leaf) || leaf < 0 || leaf >= OQA1_LEAVES) {
    throw new RangeError(`The leaf must be a whole number from 0 to ${OQA1_LEAVES - 1}.`);
  }
  return leaf;
}

function writeUint32(buffer: ByteArray, offset: number, value: number) {
  buffer[offset] = value >>> 24;
  buffer[offset + 1] = (value >>> 16) & 0xff;
  buffer[offset + 2] = (value >>> 8) & 0xff;
  buffer[offset + 3] = value & 0xff;
}

const hash = (bytes: ByteArray): ByteArray => keccak256(bytes, "bytes");

/**
 * The scheme's hashes for one public seed (and, to sign, one secret seed), each over a buffer
 * laid out as abi.encodePacked lays out its fields and reused from call to call.
 */
function hasher(pubSeed: ByteArray, seed?: ByteArray) {
  // "OQA1sk" | seed | pubSeed | uint32 leaf | uint8 i
  const skBuffer = new Uint8Array(75);
  skBuffer.set(SK_TAG, 0);
  if (seed) skBuffer.set(seed, 6);
  skBuffer.set(pubSeed, 38);
  // "OQA1f_" | pubSeed | uint32 leaf | uint8 i | uint8 j | x
  const fBuffer = new Uint8Array(76);
  fBuffer.set(F_TAG, 0);
  fBuffer.set(pubSeed, 6);
  // "OQA1pk" | pubSeed | uint32 leaf | e(0) | ... | e(66)
  const pkBuffer = new Uint8Array(42 + 32 * OQA1_CHAINS);
  pkBuffer.set(PK_TAG, 0);
  pkBuffer.set(pubSeed, 6);
  // "OQA1nd" | pubSeed | uint8 level | uint32 index | left | right
  const nodeBuffer = new Uint8Array(107);
  nodeBuffer.set(NODE_TAG, 0);
  nodeBuffer.set(pubSeed, 6);

  return {
    sk(leaf: number, i: number): ByteArray {
      writeUint32(skBuffer, 70, leaf);
      skBuffer[74] = i;
      return hash(skBuffer);
    },
    /** F applied for j = from .. from + steps - 1. */
    chain(x: ByteArray, leaf: number, i: number, from: number, steps: number): ByteArray {
      writeUint32(fBuffer, 38, leaf);
      fBuffer[42] = i;
      let value = x;
      for (let j = from; j < from + steps; j++) {
        fBuffer[43] = j;
        fBuffer.set(value, 44);
        value = hash(fBuffer);
      }
      return value;
    },
    leaf(leaf: number, ends: readonly ByteArray[]): ByteArray {
      writeUint32(pkBuffer, 38, leaf);
      ends.forEach((end, i) => pkBuffer.set(end, 42 + 32 * i));
      return hash(pkBuffer);
    },
    node(level: number, index: number, left: ByteArray, right: ByteArray): ByteArray {
      nodeBuffer[38] = level;
      writeUint32(nodeBuffer, 39, index);
      nodeBuffer.set(left, 43);
      nodeBuffer.set(right, 75);
      return hash(nodeBuffer);
    },
  };
}

/**
 * The 67 base-16 digits a digest is signed as: its 64 nibbles, most significant first, then the
 * checksum, the sum of (15 - digit) over those 64, as 3 digits, most significant first.
 */
export function oqa1Digits(digest: Hex): number[] {
  const bytes = bytes32(digest, "The digest");
  const digits: number[] = [];
  for (const byte of bytes) digits.push(byte >>> 4, byte & 0x0f);
  const checksum = digits.reduce((sum, d) => sum + (STEPS - d), 0);
  digits.push((checksum >>> 8) & 0x0f, (checksum >>> 4) & 0x0f, checksum & 0x0f);
  if (digits.length !== DIGEST_DIGITS + 3) throw new Error("unreachable digit count");
  return digits;
}

/** A built tree: the root, every node by level, and the keys that sign with it. */
export interface QuantumTree {
  keys: QuantumKeys;
  /** The tree's root, stored in the account. */
  root: Hex;
  /** levels[0] holds the 1024 leaves, levels[10] the root. */
  levels: readonly (readonly ByteArray[])[];
  /** Every leaf's 67 public chain ends, 32 bytes each, leaf by leaf. */
  ends: ByteArray;
}

/** Bytes of chain ends per leaf. */
export const OQA1_ENDS_PER_LEAF = 32 * OQA1_CHAINS;

/** Builds the tree a leaf at a time, reporting how many leaves are done. */
function* treeSteps(keys: QuantumKeys): Generator<number, QuantumTree> {
  const pubSeed = bytes32(keys.pubSeed, "The public seed");
  const h = hasher(pubSeed, bytes32(keys.seed, "The secret seed"));
  const leaves: ByteArray[] = [];
  const allEnds = new Uint8Array(OQA1_LEAVES * OQA1_ENDS_PER_LEAF);
  const ends: ByteArray[] = new Array<ByteArray>(OQA1_CHAINS);
  for (let leaf = 0; leaf < OQA1_LEAVES; leaf++) {
    for (let i = 0; i < OQA1_CHAINS; i++) {
      const end = h.chain(h.sk(leaf, i), leaf, i, 0, STEPS);
      ends[i] = end;
      allEnds.set(end, leaf * OQA1_ENDS_PER_LEAF + 32 * i);
    }
    leaves.push(h.leaf(leaf, ends));
    yield leaf + 1;
  }
  const { levels, root } = treeAbove(h, leaves);
  return { keys: { ...keys }, root, levels, ends: allEnds };
}

/** The levels from `leaves` up to the root. */
function treeAbove(
  h: ReturnType<typeof hasher>,
  leaves: ByteArray[],
): { levels: ByteArray[][]; root: Hex } {
  const levels: ByteArray[][] = [leaves];
  for (let level = 1; level <= OQA1_HEIGHT; level++) {
    const below = levels[level - 1] as ByteArray[];
    const nodes: ByteArray[] = [];
    for (let index = 0; index < below.length / 2; index++) {
      nodes.push(
        h.node(level, index, below[2 * index] as ByteArray, below[2 * index + 1] as ByteArray),
      );
    }
    levels.push(nodes);
  }
  const top = levels[OQA1_HEIGHT]?.[0];
  if (!top) throw new Error("unreachable empty tree");
  return { levels, root: bytesToHex(top) };
}

/** The 67 public chain ends of `leaf`, from the keys: 67 x 16 hashes. */
export function oqa1ChainEnds(keys: QuantumKeys, leaf: number): ByteArray {
  leafIndex(leaf);
  const h = hasher(bytes32(keys.pubSeed, "The public seed"), bytes32(keys.seed, "The secret seed"));
  const ends = new Uint8Array(OQA1_ENDS_PER_LEAF);
  for (let i = 0; i < OQA1_CHAINS; i++) ends.set(h.chain(h.sk(leaf, i), leaf, i, 0, STEPS), 32 * i);
  return ends;
}

/**
 * The leaves and levels the chain ends `ends` give under `pubSeed`: about 2,000 hashes, to check
 * a stored public tree without the secret seed.
 */
export function oqa1TreeFromEnds(
  pubSeed: Hex,
  ends: ByteArray,
): { levels: ByteArray[][]; root: Hex } {
  if (ends.length !== OQA1_LEAVES * OQA1_ENDS_PER_LEAF) {
    throw new RangeError("A tree has 1024 leaves of 67 chain ends.");
  }
  const h = hasher(bytes32(pubSeed, "The public seed"));
  const leaves: ByteArray[] = [];
  const leafEnds: ByteArray[] = new Array<ByteArray>(OQA1_CHAINS);
  for (let leaf = 0; leaf < OQA1_LEAVES; leaf++) {
    const start = leaf * OQA1_ENDS_PER_LEAF;
    for (let i = 0; i < OQA1_CHAINS; i++) {
      leafEnds[i] = ends.subarray(start + 32 * i, start + 32 * (i + 1));
    }
    leaves.push(h.leaf(leaf, leafEnds));
  }
  return treeAbove(h, leaves);
}

/**
 * The whole tree for `keys`, about 1.1 million hashes: a few seconds, during which the thread is
 * busy. In a page, prefer buildQuantumTreeAsync or a worker.
 */
export function buildQuantumTree(keys: QuantumKeys): QuantumTree {
  const steps = treeSteps(keys);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * The same tree, built in slices that give the page's thread back in between, with progress
 * from 0 to 1 after each slice.
 */
export async function buildQuantumTreeAsync(
  keys: QuantumKeys,
  options: { onProgress?: (done: number) => void; leavesPerSlice?: number } = {},
): Promise<QuantumTree> {
  const slice = Math.max(1, options.leavesPerSlice ?? 16);
  const steps = treeSteps(keys);
  for (;;) {
    const step = steps.next();
    if (step.done) {
      options.onProgress?.(1);
      return step.value;
    }
    if (step.value % slice === 0) {
      options.onProgress?.(step.value / OQA1_LEAVES);
      await new Promise((resume) => setTimeout(resume, 0));
    }
  }
}

/** The 10 siblings from `leaf` up to the root: authPath[0] is the leaf's own sibling. */
export function oqa1AuthPath(tree: QuantumTree, leaf: number): Hex[] {
  leafIndex(leaf);
  const path: Hex[] = [];
  for (let level = 0; level < OQA1_HEIGHT; level++) {
    const sibling = tree.levels[level]?.[(leaf >>> level) ^ 1];
    if (!sibling) throw new Error("The tree is incomplete.");
    path.push(bytesToHex(sibling));
  }
  return path;
}

/** A one-time signature with the path that ties its leaf to the root. */
export interface QuantumSignature {
  leaf: number;
  /** 67 chain values. */
  sig: Hex[];
  /** 10 siblings, leaf level first. */
  authPath: Hex[];
}

/**
 * Signs `digest` with one-time key `leaf`. Each leaf may sign once only: the account accepts only
 * its nextLeaf, read from the chain, and signing two digests with one leaf gives its key away.
 */
export function oqa1Sign(tree: QuantumTree, leaf: number, digest: Hex): QuantumSignature {
  leafIndex(leaf);
  const h = hasher(
    bytes32(tree.keys.pubSeed, "The public seed"),
    bytes32(tree.keys.seed, "The secret seed"),
  );
  const sig = oqa1Digits(digest).map((d, i) => bytesToHex(h.chain(h.sk(leaf, i), leaf, i, 0, d)));
  return { leaf, sig, authPath: oqa1AuthPath(tree, leaf) };
}

/**
 * The root `signature` leads to for `digest` under `pubSeed`, as the account computes it: each
 * chain finished from the signed position, the leaf rebuilt, the path climbed.
 */
export function oqa1RootFrom(pubSeed: Hex, digest: Hex, signature: QuantumSignature): Hex {
  const { leaf, sig, authPath } = signature;
  leafIndex(leaf);
  if (sig.length !== OQA1_CHAINS || authPath.length !== OQA1_HEIGHT) {
    throw new RangeError("A signature has 67 chain values and 10 path nodes.");
  }
  const h = hasher(bytes32(pubSeed, "The public seed"));
  const ends = oqa1Digits(digest).map((d, i) =>
    h.chain(bytes32(sig[i] as Hex, "A chain value"), leaf, i, d, STEPS - d),
  );
  let node = h.leaf(leaf, ends);
  authPath.forEach((siblingHex, level) => {
    const sibling = bytes32(siblingHex, "A path node");
    const index = leaf >>> level;
    node =
      (index & 1) === 0
        ? h.node(level + 1, index >>> 1, node, sibling)
        : h.node(level + 1, index >>> 1, sibling, node);
  });
  return bytesToHex(node);
}

/** Whether `signature` signs `digest` under the account's `pubSeed` and `root`. */
export function oqa1Verify(
  pubSeed: Hex,
  root: Hex,
  digest: Hex,
  signature: QuantumSignature,
): boolean {
  return oqa1RootFrom(pubSeed, digest, signature).toLowerCase() === root.toLowerCase();
}

const PQ_SIG_PARAMS = [
  { type: "uint32" },
  { type: "bytes32[67]" },
  { type: "bytes32[10]" },
] as const;

/** pqSig = abi.encode(uint32 leaf, bytes32[67] sig, bytes32[10] authPath). */
export function encodePqSig(signature: QuantumSignature): Hex {
  const { leaf, sig, authPath } = signature;
  if (sig.length !== OQA1_CHAINS || authPath.length !== OQA1_HEIGHT) {
    throw new RangeError("A signature has 67 chain values and 10 path nodes.");
  }
  return encodeAbiParameters(PQ_SIG_PARAMS as never, [leafIndex(leaf), sig, authPath] as never);
}

/** The leaf, chain values and path a pqSig carries. */
export function decodePqSig(pqSig: Hex): QuantumSignature {
  const [leaf, sig, authPath] = decodeAbiParameters(PQ_SIG_PARAMS, pqSig);
  return { leaf, sig: [...sig], authPath: [...authPath] };
}
