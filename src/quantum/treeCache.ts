/**
 * Keeps an account's public tree (its chain ends, leaves and nodes) between sessions, so the
 * 1.1-million-hash build runs once per tree and signing afterwards hashes only the signed leaf's
 * chains. The stored tree holds nothing secret: the secret seed is never written, and is given
 * again each time the tree is loaded.
 *
 * Each account has its own tree, named by its public seed, and a rotation makes a new one; so the
 * cache holds one entry per account and rotation.
 */
import { bytesToHex, hexToBytes, type ByteArray, type Hex } from "viem";
import {
  buildQuantumTreeAsync,
  OQA1_ENDS_PER_LEAF,
  OQA1_HEIGHT,
  OQA1_LEAVES,
  oqa1ChainEnds,
  oqa1TreeFromEnds,
  type QuantumKeys,
  type QuantumTree,
} from "./oqa1.js";
import { indexedDbStore, memoryStore, type QuantumStore } from "./stores.js";

/** Where public trees are kept, by key. Values are the bytes serializePublicTree gives. */
export type QuantumTreeCache = QuantumStore<ByteArray>;

const MAGIC = new TextEncoder().encode("OQA1pt");
const VERSION = 1;
const HEADER = MAGIC.length + 1 + 32 + 32;
const ENDS_BYTES = OQA1_LEAVES * OQA1_ENDS_PER_LEAF;
/** Leaves and every node above them: 1024 + 512 + ... + 1. */
const NODE_BYTES = 32 * (2 * OQA1_LEAVES - 1);
const SIZE = HEADER + ENDS_BYTES + NODE_BYTES;

/** The cache key of the tree whose public seed is `pubSeed`. */
export function treeCacheKey(pubSeed: Hex): string {
  return `oqa1-tree:${pubSeed.toLowerCase()}`;
}

/**
 * `tree`'s public part as bytes: a header (tag, version, public seed, root), every chain end, then
 * the leaves and each level of nodes up to the root. Never the secret seed.
 */
export function serializePublicTree(tree: QuantumTree): ByteArray {
  const bytes = new Uint8Array(SIZE);
  bytes.set(MAGIC, 0);
  bytes[MAGIC.length] = VERSION;
  bytes.set(hexToBytes(tree.keys.pubSeed), MAGIC.length + 1);
  bytes.set(hexToBytes(tree.root), MAGIC.length + 33);
  bytes.set(tree.ends, HEADER);
  let offset = HEADER + ENDS_BYTES;
  for (const level of tree.levels) {
    for (const node of level) {
      bytes.set(node, offset);
      offset += 32;
    }
  }
  if (offset !== SIZE) throw new Error("The tree is incomplete.");
  return bytes;
}

function same(a: ByteArray, b: ByteArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The tree stored as `bytes`, for `keys`. Checks it before use: the stored leaves and nodes must
 * be what the stored chain ends give, up to the stored root, and the secret seed must give the
 * chain ends of leaf 0 and of one leaf picked at random. Throws when anything differs.
 */
export function restoreQuantumTree(keys: QuantumKeys, bytes: ByteArray): QuantumTree {
  if (bytes.length !== SIZE || !same(bytes.subarray(0, MAGIC.length), MAGIC)) {
    throw new Error("This is not a stored quantum tree.");
  }
  if (bytes[MAGIC.length] !== VERSION) throw new Error("This stored tree has another format.");
  const pubSeed = bytesToHex(bytes.subarray(MAGIC.length + 1, MAGIC.length + 33));
  if (pubSeed.toLowerCase() !== keys.pubSeed.toLowerCase()) {
    throw new Error("This stored tree belongs to other keys.");
  }
  const root = bytesToHex(bytes.subarray(MAGIC.length + 33, HEADER));
  const ends = bytes.slice(HEADER, HEADER + ENDS_BYTES);

  for (const leaf of [0, 1 + Math.floor(Math.random() * (OQA1_LEAVES - 1))]) {
    const stored = ends.subarray(leaf * OQA1_ENDS_PER_LEAF, (leaf + 1) * OQA1_ENDS_PER_LEAF);
    if (!same(oqa1ChainEnds(keys, leaf), stored)) {
      throw new Error("This stored tree was not built from these keys.");
    }
  }

  const rebuilt = oqa1TreeFromEnds(keys.pubSeed, ends);
  if (rebuilt.root.toLowerCase() !== root.toLowerCase()) {
    throw new Error("This stored tree's nodes do not lead to its root.");
  }
  let offset = HEADER + ENDS_BYTES;
  for (const level of rebuilt.levels) {
    for (const node of level) {
      if (!same(node, bytes.subarray(offset, offset + 32))) {
        throw new Error("This stored tree's nodes do not match its chain ends.");
      }
      offset += 32;
    }
  }
  if (rebuilt.levels.length !== OQA1_HEIGHT + 1) throw new Error("unreachable tree height");
  return { keys: { ...keys }, root, levels: rebuilt.levels, ends };
}

/**
 * The tree for `keys`: from `cache` when it holds a sound copy, otherwise built (reporting
 * progress from 0 to 1, for a progress bar) and stored. A stored copy that fails its checks is
 * dropped and the tree built again. From the cache it takes well under a second.
 */
export async function loadQuantumTree(
  keys: QuantumKeys,
  options: {
    cache: QuantumTreeCache;
    onProgress?: (done: number) => void;
    leavesPerSlice?: number;
  },
): Promise<QuantumTree> {
  const { cache, onProgress } = options;
  const key = treeCacheKey(keys.pubSeed);
  const stored = await cache.get(key);
  if (stored) {
    try {
      const tree = restoreQuantumTree(keys, stored);
      onProgress?.(1);
      return tree;
    } catch {
      await cache.delete(key);
    }
  }
  const tree = await buildQuantumTreeAsync(keys, {
    ...(onProgress ? { onProgress } : {}),
    ...(options.leavesPerSlice ? { leavesPerSlice: options.leavesPerSlice } : {}),
  });
  await cache.set(key, serializePublicTree(tree));
  return tree;
}

/** Drops the stored tree of `pubSeed`, such as the old tree once an account has rotated. */
export function forgetQuantumTree(cache: QuantumTreeCache, pubSeed: Hex): Promise<void> {
  return cache.delete(treeCacheKey(pubSeed));
}

/** A cache in memory, for one session or for scripts. */
export function memoryTreeCache(): QuantumTreeCache {
  return memoryStore<ByteArray>();
}

/**
 * A cache in the browser's IndexedDB, kept across visits: about 2.3 MB per tree. `factory`
 * defaults to the page's indexedDB.
 */
export function indexedDbTreeCache(
  options: { name?: string; factory?: IDBFactory } = {},
): QuantumTreeCache {
  return indexedDbStore(
    options.name ?? "okean-quantum-trees",
    (value): value is ByteArray => value instanceof Uint8Array,
    options.factory,
  );
}
