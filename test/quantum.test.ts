import {
  concat,
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  encodePacked,
  getAbiItem,
  getAddress,
  hexToBigInt,
  hexToBytes,
  keccak256,
  numberToHex,
  pad,
  parseTransaction,
  stringToHex,
  toEventSelector,
  zeroAddress,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "fake-indexeddb/auto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { elysiumTestnet, robinhood } from "../src/chains.js";
import {
  adoptQuantumAccount,
  buildCreateQuantumAccount,
  CALL_OVERHEAD,
  buildEveryday,
  checkSignable,
  createQuantumAccount,
  everyday,
  executeQuantum,
  indexedDbPendingStore,
  isRotateCall,
  isSignedMessage,
  maxSignableGas,
  memoryPendingStore,
  pendingKey,
  PendingMessageError,
  predictQuantumAccount,
  QuantumAccountDifferencesError,
  QuantumReservationLostError,
  QuantumSimulationError,
  quantumLockName,
  quantumAccountAbi,
  quantumAccountFactoryAbi,
  quantumDigest,
  readNextLeaf,
  readQuantumAccount,
  resendPending,
  ROTATE_GAS,
  rotateQuantumAccount,
  setDailyCapCall,
  setEverydayKeyCall,
  SETTINGS_GAS,
  signQuantumCall,
  type PendingQuantumMessage,
  type QuantumCall,
  type QuantumPendingStore,
} from "../src/quantum/account.js";
import { sameEntry, StoreKeyExistsError } from "../src/quantum/stores.js";
import {
  buildQuantumTree,
  decodePqSig,
  encodePqSig,
  newQuantumMaster,
  OQA1_LEAVES,
  oqa1AuthPath,
  oqa1Digits,
  oqa1RootFrom,
  oqa1Sign,
  oqa1Verify,
  quantumKeysFor,
  type QuantumTree,
} from "../src/quantum/oqa1.js";
import {
  forgetQuantumTree,
  indexedDbTreeCache,
  loadQuantumTree,
  memoryTreeCache,
  restoreQuantumTree,
  serializePublicTree,
  treeCacheKey,
  type QuantumTreeCache,
} from "../src/quantum/treeCache.js";
import vectors from "./fixtures/oqa1-vectors.json" with { type: "json" };
import { randomAddress } from "./fixtures.js";

/**
 * The spec's formulas (rev 2) written out plainly with viem's packing, apart from the SDK's
 * byte-level code, to check the vectors against something other than the code that made them.
 */
const reference = {
  seed: (master: Hex, chainId: number) =>
    keccak256(
      encodePacked(
        ["bytes6", "bytes32", "uint256"],
        [stringToHex("OQA1cs"), master, BigInt(chainId)],
      ),
    ),
  pubSeed: (seed: Hex, rotation: number) =>
    keccak256(
      encodePacked(["bytes6", "bytes32", "uint32"], [stringToHex("OQA1ps"), seed, rotation]),
    ),
  sk: (seed: Hex, pubSeed: Hex, leaf: number, i: number) =>
    keccak256(
      encodePacked(
        ["bytes6", "bytes32", "bytes32", "uint32", "uint8"],
        [stringToHex("OQA1sk"), seed, pubSeed, leaf, i],
      ),
    ),
  chain(pubSeed: Hex, x: Hex, leaf: number, i: number, from: number, steps: number): Hex {
    let value = x;
    for (let j = from; j < from + steps; j++) {
      value = keccak256(
        encodePacked(
          ["bytes6", "bytes32", "uint32", "uint8", "uint8", "bytes32"],
          [stringToHex("OQA1f_"), pubSeed, leaf, i, j, value],
        ),
      );
    }
    return value;
  },
  leaf: (pubSeed: Hex, leaf: number, ends: Hex[]) =>
    keccak256(
      encodePacked(
        ["bytes6", "bytes32", "uint32", ...ends.map(() => "bytes32" as const)],
        [stringToHex("OQA1pk"), pubSeed, leaf, ...ends],
      ),
    ),
  node: (pubSeed: Hex, level: number, index: number, left: Hex, right: Hex) =>
    keccak256(
      encodePacked(
        ["bytes6", "bytes32", "uint8", "uint32", "bytes32", "bytes32"],
        [stringToHex("OQA1nd"), pubSeed, level, index, left, right],
      ),
    ),
  digest: (v: (typeof vectors.vectors)[number]) =>
    keccak256(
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
          stringToHex("OQA1msg", { size: 32 }),
          BigInt(v.chainId),
          v.account as Address,
          v.root as Hex,
          BigInt(v.leaf),
          v.target as Address,
          BigInt(v.value),
          BigInt(v.gas),
          keccak256(v.data as Hex),
        ],
      ),
    ),
};

const CHAIN = elysiumTestnet.id;
const master = keccak256(stringToHex(vectors.masterLabel));
const seed = reference.seed(master, vectors.chainId);
const pubSeed = reference.pubSeed(seed, vectors.rotation);
const root = vectors.root as Hex;

let tree: QuantumTree;
let buildMs = 0;

beforeAll(() => {
  const started = performance.now();
  tree = buildQuantumTree(quantumKeysFor(master, CHAIN, 0));
  buildMs = performance.now() - started;
}, 300_000);

describe("OQA1 rev 2 test vectors", () => {
  it("derives the tree's seeds from the master secret as the spec writes it", () => {
    expect(vectors.revision).toBe(2);
    expect(vectors.chainId).toBe(CHAIN);
    const keys = quantumKeysFor(master, CHAIN, 0);
    expect(keys).toEqual({ seed, pubSeed, chainId: CHAIN, rotation: 0 });
  });

  it("builds the fixture's root from its seeds", () => {
    expect(tree.root).toBe(root);
    expect(tree.levels.map((level) => level.length)).toEqual([
      1024, 512, 256, 128, 64, 32, 16, 8, 4, 2, 1,
    ]);
    expect(buildMs).toBeGreaterThan(0);
  });

  it("covers leaves 0 and 1023, each with 67 chain values and 10 path nodes", () => {
    expect(vectors.vectors.map((v) => v.leaf)).toEqual([0, 682, 1023]);
    for (const v of vectors.vectors) {
      expect(v.sig).toHaveLength(67);
      expect(v.authPath).toHaveLength(10);
      expect(v.digits).toHaveLength(67);
      expect(v.root).toBe(root);
    }
  });

  for (const v of vectors.vectors) {
    describe(`leaf ${v.leaf}`, () => {
      it("has the digest the spec's encoding gives, binding the root and the gas", () => {
        expect(reference.digest(v)).toBe(v.digest);
        expect(
          quantumDigest({
            chainId: v.chainId,
            account: v.account as Address,
            root: v.root as Hex,
            leaf: v.leaf,
            call: {
              target: v.target as Address,
              value: BigInt(v.value),
              data: v.data as Hex,
              gas: BigInt(v.gas),
            },
          }),
        ).toBe(v.digest);
        expect(oqa1Digits(v.digest as Hex)).toEqual(v.digits);
      });

      it("has the chain values the secret seed and public seed give for the digits", () => {
        const sig = v.digits.map((d, i) =>
          reference.chain(pubSeed, reference.sk(seed, pubSeed, v.leaf, i), v.leaf, i, 0, d),
        );
        expect(sig).toEqual(v.sig);
      });

      it("leads, by the spec's verification, to the leaf and then the root", () => {
        const ends = v.sig.map((s, i) =>
          reference.chain(pubSeed, s as Hex, v.leaf, i, v.digits[i]!, 15 - v.digits[i]!),
        );
        let node = reference.leaf(pubSeed, v.leaf, ends);
        expect(node).toBe(v.leafHash);
        v.authPath.forEach((sibling, level) => {
          const index = v.leaf >>> level;
          node =
            index % 2 === 0
              ? reference.node(pubSeed, level + 1, index >>> 1, node, sibling as Hex)
              : reference.node(pubSeed, level + 1, index >>> 1, sibling as Hex, node);
        });
        expect(node).toBe(root);
      });

      it("is what the SDK signs, encodes and verifies", () => {
        const signature = oqa1Sign(tree, v.leaf, v.digest as Hex);
        expect(signature.sig).toEqual(v.sig);
        expect(signature.authPath).toEqual(oqa1AuthPath(tree, v.leaf));
        expect(signature.authPath).toEqual(v.authPath);
        expect(encodePqSig(signature)).toBe(v.pqSig);
        expect(decodePqSig(v.pqSig as Hex)).toEqual({
          leaf: v.leaf,
          sig: v.sig,
          authPath: v.authPath,
        });
        expect(oqa1Verify(pubSeed, root, v.digest as Hex, signature)).toBe(true);
      });
    });
  }

  it("signs leaf 1023 only for a plain rotate to the next derived tree", () => {
    const last = vectors.vectors[2]!;
    const next = quantumKeysFor(master, CHAIN, 1);
    expect(decodeFunctionData({ abi: quantumAccountAbi, data: last.data as Hex }).args?.[0]).toBe(
      next.pubSeed,
    );
    expect(
      isRotateCall(last.account as Address, {
        target: last.target as Address,
        value: BigInt(last.value),
        data: last.data as Hex,
        gas: BigInt(last.gas),
      }),
    ).toBe(true);
  });

  it("encodes pqSig as fixed arrays: 32 bytes for the leaf, then 67 and 10 words in place", () => {
    const pqSig = vectors.vectors[0]!.pqSig;
    expect((pqSig.length - 2) / 2).toBe(32 * (1 + 67 + 10));
  });
});

describe("the one-time signature", () => {
  const digest = keccak256(stringToHex("a digest"));

  it("writes the checksum as three digits after the digest's 64", () => {
    const zero = oqa1Digits(`0x${"00".repeat(32)}`);
    expect(zero.slice(0, 64).every((d) => d === 0)).toBe(true);
    expect(zero.slice(64)).toEqual([3, 12, 0]); // 960
    const full = oqa1Digits(`0x${"ff".repeat(32)}`);
    expect(full.slice(64)).toEqual([0, 0, 0]);
    expect(oqa1Digits(`0x${"12".repeat(32)}`).slice(0, 2)).toEqual([1, 2]);
    expect(() => oqa1Digits("0x1234")).toThrow("32 bytes");
  });

  it("rejects a changed digest, chain value, path node or leaf number", () => {
    const signature = oqa1Sign(tree, 5, digest);
    expect(oqa1Verify(pubSeed, root, digest, signature)).toBe(true);
    expect(oqa1Verify(pubSeed, root, keccak256(digest), signature)).toBe(false);
    const sig = [...signature.sig];
    sig[66] = keccak256(sig[66]!);
    expect(oqa1Verify(pubSeed, root, digest, { ...signature, sig })).toBe(false);
    const authPath = [...signature.authPath];
    authPath[9] = keccak256(authPath[9]!);
    expect(oqa1Verify(pubSeed, root, digest, { ...signature, authPath })).toBe(false);
    expect(oqa1Verify(pubSeed, root, digest, { ...signature, leaf: 4 })).toBe(false);
    expect(oqa1RootFrom(pubSeed, digest, signature)).toBe(root);
  });

  it("signs with leaves 0 to 1023 only", () => {
    expect(() => oqa1Sign(tree, OQA1_LEAVES, digest)).toThrow("from 0 to 1023");
    expect(() => oqa1Sign(tree, -1, digest)).toThrow("from 0 to 1023");
    expect(() => oqa1Sign(tree, 1.5, digest)).toThrow("from 0 to 1023");
  });
});

describe("H3: one master secret, a separate tree per chain and rotation", () => {
  it("makes a new random master secret every time", () => {
    const a = newQuantumMaster();
    const b = newQuantumMaster();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("derives different seeds per chain and different public seeds per rotation", () => {
    const elysium = quantumKeysFor(master, 99801, 0);
    const robinhoodTest = quantumKeysFor(master, 46630, 0);
    const rotated = quantumKeysFor(master, 99801, 1);
    expect(robinhoodTest.seed).not.toBe(elysium.seed);
    expect(robinhoodTest.pubSeed).not.toBe(elysium.pubSeed);
    expect(rotated.seed).toBe(elysium.seed);
    expect(rotated.pubSeed).not.toBe(elysium.pubSeed);
    expect(rotated.pubSeed).toBe(reference.pubSeed(elysium.seed, 1));
    expect(robinhoodTest.seed).toBe(reference.seed(master, 46630));
    expect(() => quantumKeysFor(master, 0, 0)).toThrow("chain ID");
    expect(() => quantumKeysFor(master, 99801, -1)).toThrow("rotation");
  });

  it("starts each tree's secret chains from its public seed too", () => {
    const rotated = quantumKeysFor(master, CHAIN, 1);
    expect(reference.sk(seed, rotated.pubSeed, 0, 0)).not.toBe(reference.sk(seed, pubSeed, 0, 0));
  });

  it("adopts an account only when its public seed is this secret's for the chain", async () => {
    const account = predicted(pubSeed, root);
    const adopted = await adoptQuantumAccount(fakeClient({ nextLeaf: 9n, root, pubSeed }), {
      account,
      master,
      factory: FACTORY,
    });
    expect(adopted).toMatchObject({ chainId: CHAIN, rotation: 0, seed, pubSeed, nextLeaf: 9 });

    // The same account settings made on the other testnet: not this chain's tree.
    const twin = quantumKeysFor(master, 46630, 0);
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed: twin.pubSeed }), {
        account: predicted(twin.pubSeed, root),
        master,
        factory: FACTORY,
      }),
    ).rejects.toThrow("not one this secret derives for chain 99801");
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed }), {
        account,
        master: newQuantumMaster(),
        factory: FACTORY,
      }),
    ).rejects.toThrow("not one this secret derives");
  });

  it("creates an account only with the wallet chain's rotation-0 tree", async () => {
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const other = { keys: quantumKeysFor(master, 46630, 0), root };
    await expect(
      createQuantumAccount(wallet, fakeClient({ nextLeaf: 0n, root, pubSeed }), {
        factory: FACTORY,
        everydayKey: randomAddress(),
        tree: other,
        dailyCap: 1n,
      }),
    ).rejects.toThrow("derived for that chain at rotation 0");
    expect(sent).toHaveLength(0);
  });
});

describe("the public tree cache", () => {
  const SIZE = 6 + 1 + 32 + 32 + 1024 * 67 * 32 + 32 * 2047;

  function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
    outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
      for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
      return true;
    }
    return false;
  }

  /** A cache that records what is asked of it. */
  function recordingCache(start?: Uint8Array) {
    const inner = memoryTreeCache();
    const calls: string[] = [];
    const ready = start ? inner.set(treeCacheKey(pubSeed), start) : Promise.resolve();
    const cache: QuantumTreeCache = {
      async get(key) {
        await ready;
        calls.push("get");
        return inner.get(key);
      },
      set(key, value) {
        calls.push("set");
        return inner.set(key, value);
      },
      delete(key) {
        calls.push("delete");
        return inner.delete(key);
      },
    };
    return { cache, calls, inner };
  }

  it("stores the chain ends, leaves and nodes, never the secret seed", () => {
    const bytes = serializePublicTree(tree);
    expect(bytes.length).toBe(SIZE);
    expect(tree.ends.length).toBe(1024 * 67 * 32);
    expect(contains(bytes, hexToBytes(seed))).toBe(false);
    expect(contains(bytes, hexToBytes(pubSeed))).toBe(true);
    expect(contains(bytes, hexToBytes(root))).toBe(true);
  });

  it("restores a tree that signs exactly as the built one", () => {
    const restored = restoreQuantumTree({ seed, pubSeed }, serializePublicTree(tree));
    expect(restored.root).toBe(root);
    expect(restored.ends).toEqual(tree.ends);
    expect(restored.levels).toEqual(tree.levels);
    for (const v of vectors.vectors) {
      expect(oqa1Sign(restored, v.leaf, v.digest as Hex).sig).toEqual(v.sig);
      expect(oqa1AuthPath(restored, v.leaf)).toEqual(v.authPath);
    }
  });

  it("refuses a stored tree that is damaged or belongs to other keys", () => {
    const bytes = serializePublicTree(tree);
    const flip = (offset: number) => {
      const copy = bytes.slice();
      copy[offset] = (copy[offset] ?? 0) ^ 1;
      return copy;
    };
    const headerEnd = 6 + 1 + 64;
    const endsEnd = headerEnd + 1024 * 67 * 32;
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(0))).toThrow(
      "not a stored quantum tree",
    );
    expect(() => restoreQuantumTree({ seed, pubSeed }, bytes.slice(1))).toThrow(
      "not a stored quantum tree",
    );
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(6))).toThrow("another format");
    expect(() => restoreQuantumTree({ seed, pubSeed: keccak256(pubSeed) }, bytes)).toThrow(
      "belongs to other keys",
    );
    expect(() => restoreQuantumTree({ seed: keccak256(seed), pubSeed }, bytes)).toThrow(
      "not built from these keys",
    );
    // A chain end of leaf 0, which is always checked against the seed.
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(headerEnd + 5))).toThrow(
      "not built from these keys",
    );
    // A chain end of leaf 700: caught by the leaves rebuilt from the ends, if not by the seed.
    expect(() =>
      restoreQuantumTree({ seed, pubSeed }, flip(headerEnd + 700 * 67 * 32 + 9)),
    ).toThrow(/not built from these keys|do not lead to its root/);
    // The stored root, a leaf, and the node just under the root.
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(headerEnd - 1))).toThrow(
      "do not lead to its root",
    );
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(endsEnd + 32 * 3))).toThrow(
      "do not match its chain ends",
    );
    expect(() => restoreQuantumTree({ seed, pubSeed }, flip(bytes.length - 40))).toThrow(
      "do not match its chain ends",
    );
  });

  it("builds once with progress for a progress bar, then loads from the cache", async () => {
    const { cache, calls } = recordingCache();
    const progress: number[] = [];
    const built = await loadQuantumTree(
      { seed, pubSeed },
      { cache, onProgress: (done) => progress.push(done), leavesPerSlice: 128 },
    );
    expect(built.root).toBe(root);
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((k) => k / 8).concat([1]));
    expect(calls).toEqual(["get", "set"]);

    const again: number[] = [];
    const started = performance.now();
    const loaded = await loadQuantumTree(
      { seed, pubSeed },
      { cache, onProgress: (done) => again.push(done) },
    );
    expect(performance.now() - started).toBeLessThan(buildMs / 4);
    expect(again).toEqual([1]);
    expect(calls).toEqual(["get", "set", "get"]);
    expect(loaded.root).toBe(root);
    const v = vectors.vectors[1]!;
    expect(oqa1Sign(loaded, v.leaf, v.digest as Hex).sig).toEqual(v.sig);

    await forgetQuantumTree(cache, pubSeed);
    expect(calls.at(-1)).toBe("delete");
  }, 300_000);

  it("drops a damaged stored tree and builds it again", async () => {
    const damaged = serializePublicTree(tree);
    damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 1;
    const { cache, calls, inner } = recordingCache(damaged);
    const loaded = await loadQuantumTree({ seed, pubSeed }, { cache, leavesPerSlice: 1024 });
    expect(loaded.root).toBe(root);
    expect(calls).toEqual(["get", "delete", "set"]);
    expect(await inner.get(treeCacheKey(pubSeed))).toEqual(serializePublicTree(tree));
  }, 300_000);

  it("keeps trees in IndexedDB across caches on the same database", async () => {
    const name = `trees-${Math.random()}`;
    const first = indexedDbTreeCache({ name, factory: indexedDB });
    await first.set(treeCacheKey(pubSeed), serializePublicTree(tree));
    const second = indexedDbTreeCache({ name, factory: indexedDB });
    const progress: number[] = [];
    const loaded = await loadQuantumTree(
      { seed, pubSeed },
      { cache: second, onProgress: (done) => progress.push(done) },
    );
    expect(progress).toEqual([1]);
    expect(loaded.root).toBe(root);
    await forgetQuantumTree(second, pubSeed);
    expect(await first.get(treeCacheKey(pubSeed))).toBeUndefined();
    await expect(indexedDbTreeCache({ name }).get("missing")).resolves.toBeUndefined();
  });

  it("refuses to sign with a tree that does not match its keys", () => {
    const wrong = { ...tree, keys: { ...tree.keys, seed: keccak256(seed) } };
    expect(() =>
      signQuantumCall({
        limits: LIMITS,
        tree: wrong,
        chainId: CHAIN,
        account: randomAddress(),
        leaf: 2,
        call: { target: randomAddress(), gas: 50_000n },
      }),
    ).toThrow("does not match its keys");
  });
});

/** A wallet on `chain` whose node records the raw transactions it is sent, or refuses them. */
function fakeWallet(chain: Chain, options: { refuseSend?: boolean } = {}) {
  const sent: Hex[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case "eth_chainId":
        return `0x${chain.id.toString(16)}`;
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getBlockByNumber":
        return { baseFeePerGas: "0x1", number: "0x1", timestamp: "0x1" };
      case "eth_maxPriorityFeePerGas":
      case "eth_gasPrice":
        return "0x1";
      case "eth_estimateGas":
        return "0x5208";
      case "eth_sendRawTransaction": {
        if (options.refuseSend) throw new Error("the node is unreachable");
        const raw = (params as [Hex])[0];
        sent.push(raw);
        return keccak256(raw);
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const wallet = createWalletClient({
    account: privateKeyToAccount(generatePrivateKey()),
    chain,
    transport: custom({ request }),
  });
  return { wallet, sent };
}

/** The signing bounds of the fake chain unless a test sets others. */
const LIMITS = { maxCallGas: 10_000_000n, blockGasLimit: 30_000_000n };
const FACTORY = randomAddress();

/** The address the fake factory gives the tree (`pubSeed`, `root`). */
function predicted(pubSeed: Hex, root: Hex): Address {
  return getAddress(
    `0x${keccak256(concat([pubSeed.toLowerCase() as Hex, root.toLowerCase() as Hex])).slice(26)}`,
  );
}

interface AccountView {
  nextLeaf: bigint;
  root: Hex;
  pubSeed: Hex;
}

/** What the fake chain holds; tests may change it as they go. */
interface FakeChainState extends AccountView {
  everydayKey?: Address;
  dailyCap?: bigint;
  maxCallGas?: bigint;
  gasLimit?: bigint;
  /** The latest block, or one block per eth_blockNumber when a list. */
  blocks?: bigint[];
  /** The account as it was at a block, when it differs from the latest. */
  at?: (block: bigint) => AccountView | undefined;
  /** What any call that is not a view reverts with when run by eth_call; it succeeds otherwise. */
  innerRevert?: { errorName: string; args?: readonly unknown[] };
  /** Roots and public seeds the account has had, for hadRoot and hadPubSeed. */
  hadRoots?: Hex[];
  hadPubSeeds?: Hex[];
  /** The factory's AccountCreated records. */
  created?: { account: Address; everydayKey: Address; pubSeed: Hex; root: Hex; dailyCap: bigint }[];
  /** Runs while an inner call is simulated, before it answers: other writers act here. */
  onInnerCall?: () => Promise<void>;
  /** Each eth_call waits this long, and is logged, so overlapping work would show. */
  delayMs?: number;
  log?: string[];
}

const BLOCK = 100n;
const quantumAbis = [...quantumAccountAbi, ...quantumAccountFactoryAbi];

/**
 * A real viem client on a fake node: eth_call is answered by decoding the call against the
 * account's and factory's ABIs, at the block it asks for; `calls` records each call and its block.
 */
function fakeChain(state: FakeChainState, chainId: number = CHAIN) {
  const calls: {
    functionName: string;
    block: string;
    from?: Address | undefined;
    to?: Address | undefined;
    value?: bigint | undefined;
    gas?: bigint | undefined;
  }[] = [];
  let blockReads = 0;
  const latest = () => {
    const list = state.blocks ?? [BLOCK];
    return list[Math.min(blockReads, list.length - 1)]!;
  };
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case "eth_chainId":
        return numberToHex(chainId);
      case "eth_blockNumber": {
        const block = latest();
        blockReads++;
        return numberToHex(block);
      }
      case "eth_getBlockByNumber": {
        const [number] = params as [Hex];
        return {
          number,
          hash: keccak256(number),
          parentHash: keccak256("0x00"),
          timestamp: "0x1",
          gasLimit: numberToHex(state.gasLimit ?? LIMITS.blockGasLimit),
          gasUsed: "0x0",
          baseFeePerGas: "0x1",
          transactions: [],
        };
      }
      case "eth_call": {
        const [tx, tag] = params as [
          { data?: Hex; from?: Address; to?: Address; value?: Hex; gas?: Hex },
          Hex,
        ];
        let functionName = "call";
        let args: readonly unknown[] | undefined;
        try {
          ({ functionName, args } = decodeFunctionData({
            abi: quantumAbis,
            data: tx.data ?? "0x",
          }));
        } catch {
          // Not one of the account's or factory's functions: an inner call.
        }
        calls.push({
          functionName,
          block: tag,
          from: tx.from,
          to: tx.to,
          value: tx.value === undefined ? undefined : hexToBigInt(tx.value),
          gas: tx.gas === undefined ? undefined : hexToBigInt(tx.gas),
        });
        if (state.delayMs) {
          state.log?.push(`read ${functionName}`);
          await new Promise((done) => setTimeout(done, state.delayMs));
        }
        const view = (tag.startsWith("0x") ? state.at?.(hexToBigInt(tag)) : undefined) ?? state;
        const results: Record<string, unknown> = {
          nextLeaf: view.nextLeaf,
          root: view.root,
          pubSeed: view.pubSeed,
          everydayKey: state.everydayKey ?? zeroAddress,
          dailyCap: state.dailyCap ?? 0n,
          MAX_CALL_GAS: state.maxCallGas ?? LIMITS.maxCallGas,
          hadRoot: (state.hadRoots ?? []).some(
            (r) => r.toLowerCase() === (args?.[0] as Hex | undefined)?.toLowerCase(),
          ),
          hadPubSeed: (state.hadPubSeeds ?? []).some(
            (r) => r.toLowerCase() === (args?.[0] as Hex | undefined)?.toLowerCase(),
          ),
        };
        if (functionName === "predictAddress") {
          const [seedArg, rootArg] = args as [Hex, Hex];
          return encodeFunctionResult({
            abi: quantumAbis,
            functionName,
            result: predicted(seedArg, rootArg),
          });
        }
        if (!(functionName in results)) {
          await state.onInnerCall?.();
          if (state.innerRevert) {
            throw Object.assign(new Error("execution reverted"), {
              code: 3,
              data: encodeErrorResult({
                abi: quantumAccountAbi,
                errorName: state.innerRevert.errorName,
                args: state.innerRevert.args ?? [],
              } as never),
            });
          }
          return "0x";
        }
        return encodeFunctionResult({
          abi: quantumAbis,
          functionName,
          result: results[functionName],
        } as never);
      }
      case "eth_getLogs": {
        const [filter] = params as [{ topics?: (Hex | null)[] }];
        const wanted = filter.topics?.[1]?.toLowerCase();
        const event = getAbiItem({ abi: quantumAccountFactoryAbi, name: "AccountCreated" });
        return (state.created ?? [])
          .filter((c) => !wanted || pad(c.account).toLowerCase() === wanted)
          .map((c, i) => ({
            address: FACTORY,
            topics: [toEventSelector(event), pad(c.account), pad(c.everydayKey)],
            data: encodeAbiParameters(
              [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
              [c.pubSeed, c.root, c.dailyCap],
            ),
            blockNumber: numberToHex(BLOCK - 50n),
            blockHash: keccak256("0x01"),
            transactionHash: keccak256(numberToHex(i)),
            transactionIndex: "0x0",
            logIndex: numberToHex(i),
            removed: false,
          }));
      }
      case "eth_getTransactionReceipt": {
        const [hash] = params as [Hex];
        return {
          transactionHash: hash,
          blockNumber: numberToHex(BLOCK + 1n),
          blockHash: keccak256("0x02"),
          status: "0x1",
          logs: [],
          from: zeroAddress,
          to: FACTORY,
          gasUsed: "0x1",
          cumulativeGasUsed: "0x1",
          effectiveGasPrice: "0x1",
          type: "0x2",
          transactionIndex: "0x0",
          contractAddress: null,
          logsBloom: `0x${"00".repeat(256)}`,
        };
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const chain = chainId === robinhood.id ? robinhood : elysiumTestnet;
  const client = createPublicClient({
    chain,
    transport: custom({ request }),
    pollingInterval: 1,
  }) as PublicClient;
  return { client, calls };
}

/** A client on `chainId` that answers the account's views from `state`, which tests may change. */
function fakeClient(state: FakeChainState, chainId: number = CHAIN): PublicClient {
  return fakeChain(state, chainId).client;
}

/** The execute() calls in `sent`, decoded. */
function executes(sent: Hex[]) {
  return sent.map((raw) => {
    const tx = parseTransaction(raw);
    const decoded = decodeFunctionData({ abi: quantumAccountAbi, data: tx.data! });
    const [target, value, data, gas, pqSig] = decoded.args as [Address, bigint, Hex, bigint, Hex];
    return { to: tx.to, functionName: decoded.functionName, target, value, data, gas, pqSig };
  });
}

describe("signing account calls", () => {
  const account = randomAddress();
  const plainRotate = (target: Address = account): QuantumCall => ({
    target,
    value: 0n,
    gas: ROTATE_GAS,
    data: encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "rotate",
      args: [keccak256("0x01"), keccak256("0x02")],
    }),
  });

  it("binds the chain, the account, the root, the leaf, the gas and the call", () => {
    const call = { target: randomAddress(), value: 1n, data: "0x1234" as Hex, gas: 60_000n };
    const at = { chainId: CHAIN, account, root, leaf: 3, call };
    const base = quantumDigest(at);
    expect(quantumDigest({ ...at, chainId: 46630 })).not.toBe(base);
    expect(quantumDigest({ ...at, account: randomAddress() })).not.toBe(base);
    expect(quantumDigest({ ...at, root: keccak256(root) })).not.toBe(base);
    expect(quantumDigest({ ...at, leaf: 4 })).not.toBe(base);
    expect(quantumDigest({ ...at, call: { ...call, value: 2n } })).not.toBe(base);
    expect(quantumDigest({ ...at, call: { ...call, gas: 60_001n } })).not.toBe(base);
    expect(quantumDigest({ ...at, call: { target: call.target, gas: 1n } })).toBe(
      quantumDigest({ ...at, call: { target: call.target, value: 0n, data: "0x", gas: 1n } }),
    );
    expect(() =>
      signQuantumCall({
        limits: LIMITS,
        tree,
        chainId: CHAIN,
        account,
        leaf: 3,
        call: { ...call, gas: 0n },
      }),
    ).toThrow("gas must be above zero");
  });

  describe("M5: the last leaf signs only a plain rotate, as the account checks it", () => {
    it("recognises exactly the account's own rotate with no value and no extra data", () => {
      const rotate = plainRotate();
      expect(isRotateCall(account, rotate)).toBe(true);
      expect(isRotateCall(account, { ...rotate, target: account.toUpperCase() as Address })).toBe(
        true,
      );
      expect(isRotateCall(account, { ...rotate, value: 1n })).toBe(false);
      expect(isRotateCall(account, { ...rotate, data: `${rotate.data!}00` })).toBe(false);
      expect(isRotateCall(account, { ...rotate, data: rotate.data!.slice(0, -2) as Hex })).toBe(
        false,
      );
      expect(isRotateCall(account, plainRotate(randomAddress()))).toBe(false);
      expect(isRotateCall(account, { target: account, gas: 1n, data: "0x12345678" })).toBe(false);
    });

    it("refuses at leaf 1023 anything the account would refuse, before signing", () => {
      const rotate = plainRotate();
      for (const call of [
        { ...rotate, value: 1n },
        { ...rotate, data: `${rotate.data!}00` as Hex },
        { target: randomAddress(), value: 1n, gas: 21_000n },
      ]) {
        expect(() =>
          signQuantumCall({ limits: LIMITS, tree, chainId: CHAIN, account, leaf: 1023, call }),
        ).toThrow("signs only a plain rotate()");
      }
      const signed = signQuantumCall({
        limits: LIMITS,
        tree,
        chainId: CHAIN,
        account,
        leaf: 1023,
        call: rotate,
        rotateHistory: { hadRoot: false, hadPubSeed: false },
      });
      expect(oqa1Verify(pubSeed, root, signed.digest, signed.signature)).toBe(true);
      expect(() =>
        signQuantumCall({
          limits: LIMITS,
          tree,
          chainId: CHAIN,
          account,
          leaf: 1024,
          call: rotate,
        }),
      ).toThrow("used every one-time key");
    });
  });
});

describe("H2: execute and rotate go through the pending store", () => {
  const recipient = randomAddress();
  const call = (amount: bigint): QuantumCall => ({
    target: recipient,
    value: amount,
    data: "0xabcd",
    gas: 80_000n,
  });

  it("stores the message and its signature before sending, and sends it", async () => {
    const account = randomAddress();
    const pending = memoryPendingStore();
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const client = fakeClient({ nextLeaf: 41n, root, pubSeed });
    await executeQuantum(wallet, client, { account, tree, call: call(3n), pending });

    const [tx] = executes(sent);
    expect(tx?.functionName).toBe("execute");
    expect(tx?.to?.toLowerCase()).toBe(account.toLowerCase());
    expect([tx?.value, tx?.data, tx?.gas]).toEqual([3n, "0xabcd", 80_000n]);
    const signature = decodePqSig(tx!.pqSig);
    expect(signature.leaf).toBe(41);
    const digest = quantumDigest({ chainId: CHAIN, account, root, leaf: 41, call: call(3n) });
    expect(oqa1Verify(pubSeed, root, digest, signature)).toBe(true);

    const stored = await pending.get(pendingKey(CHAIN, account, root, 41));
    expect(stored).toMatchObject({ leaf: 41, digest, pqSig: tx!.pqSig, value: 3n, gas: 80_000n });
  });

  it("keeps the stored message when sending fails, and sends exactly it again", async () => {
    const account = randomAddress();
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 7n, root, pubSeed });
    const down = fakeWallet(elysiumTestnet, { refuseSend: true });
    await expect(
      executeQuantum(down.wallet, client, { account, tree, call: call(5n), pending }),
    ).rejects.toThrow();
    const stored = await pending.get(pendingKey(CHAIN, account, root, 7));
    expect(stored?.pqSig).toBeDefined();

    // The same call again: the stored bytes, not a new signature.
    const up = fakeWallet(elysiumTestnet);
    await executeQuantum(up.wallet, client, { account, tree, call: call(5n), pending });
    expect(executes(up.sent)[0]?.pqSig).toBe(stored?.pqSig);

    // resendPending sends it too, without being given the call.
    const other = fakeWallet(elysiumTestnet);
    await resendPending(other.wallet, client, { account, pending });
    expect(executes(other.sent)[0]?.pqSig).toBe(stored?.pqSig);
  });

  it("refuses a different call while a message waits at the live leaf, and signs nothing", async () => {
    const account = randomAddress();
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 12n, root, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, { account, tree, call: call(1n), pending });
    for (const different of [
      call(2n),
      { ...call(1n), gas: 80_001n },
      { ...call(1n), data: "0xabce" as Hex },
    ]) {
      const error = await executeQuantum(wallet, client, {
        account,
        tree,
        call: different,
        pending,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PendingMessageError);
      expect((error as PendingMessageError).pending.leaf).toBe(12);
    }
    expect(sent).toHaveLength(1);
  });

  it("signs a new message once the stored one's leaf has landed", async () => {
    const account = randomAddress();
    const pending = memoryPendingStore();
    const state = { nextLeaf: 20n, root, pubSeed };
    const client = fakeClient(state);
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, { account, tree, call: call(1n), pending });
    state.nextLeaf = 21n;
    expect(await resendPending(wallet, client, { account, pending })).toBeNull();
    await executeQuantum(wallet, client, { account, tree, call: call(2n), pending });
    expect(executes(sent).map((tx) => decodePqSig(tx.pqSig).leaf)).toEqual([20, 21]);
  });

  it("rotates through the store to the next derived tree only", async () => {
    const account = predicted(pubSeed, root);
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 1023n, root, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const nextKeys = quantumKeysFor(master, CHAIN, 1);
    const nextRoot = keccak256(stringToHex("a next root"));

    for (const [next, message] of [
      [{ keys: quantumKeysFor(master, CHAIN, 2), root: nextRoot }, "rotation 1"],
      [{ keys: quantumKeysFor(master, 46630, 1), root: nextRoot }, "rotation 1"],
      [{ keys: nextKeys, root: `0x${"00".repeat(32)}` as Hex }, "new and not zero"],
      [{ keys: nextKeys, root }, "new and not zero"],
    ] as const) {
      await expect(
        rotateQuantumAccount(wallet, client, {
          account,
          master,
          factory: FACTORY,
          tree,
          next,
          pending,
        }),
      ).rejects.toThrow(message);
    }
    expect(sent).toHaveLength(0);

    await rotateQuantumAccount(wallet, client, {
      account,
      master,
      factory: FACTORY,
      tree,
      next: { keys: nextKeys, root: nextRoot },
      pending,
    });
    const [tx] = executes(sent);
    expect([tx?.target.toLowerCase(), tx?.value, tx?.gas]).toEqual([
      account.toLowerCase(),
      0n,
      ROTATE_GAS,
    ]);
    expect(decodeFunctionData({ abi: quantumAccountAbi, data: tx!.data }).args).toEqual([
      nextKeys.pubSeed,
      nextRoot,
    ]);
    expect(decodePqSig(tx!.pqSig).leaf).toBe(1023);
    expect(await pending.get(pendingKey(CHAIN, account, root, 1023))).toBeDefined();

    // Asking again resends the stored rotate, never a second last-leaf signature.
    await rotateQuantumAccount(wallet, client, {
      account,
      master,
      factory: FACTORY,
      tree,
      next: { keys: nextKeys, root: nextRoot },
      pending,
    });
    expect(executes(sent)[1]?.pqSig).toBe(tx?.pqSig);
  });

  it("keeps pending messages in IndexedDB, bigints included", async () => {
    const name = `pending-${Math.random()}`;
    const account = randomAddress();
    const client = fakeClient({ nextLeaf: 3n, root, pubSeed });
    const { wallet } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, {
      account,
      tree,
      call: call(9n),
      pending: indexedDbPendingStore({ name, factory: indexedDB }),
    });
    const reopened = indexedDbPendingStore({ name, factory: indexedDB });
    expect(await reopened.get(pendingKey(CHAIN, account, root, 3))).toMatchObject({
      leaf: 3,
      value: 9n,
      gas: 80_000n,
    });
  });
});

describe("L3: roots are compared and stored in lowercase", () => {
  it("finds the stored message however the chain or the caller spells the root", async () => {
    const account = randomAddress();
    const pending = memoryPendingStore();
    const upper = `0x${root.slice(2).toUpperCase()}` as Hex;
    expect(pendingKey(CHAIN, account, upper, 4)).toBe(pendingKey(CHAIN, account, root, 4));

    const client = fakeClient({ nextLeaf: 4n, root: upper, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const call = { target: randomAddress(), value: 1n, gas: 50_000n };
    const upperTree = { ...tree, root: upper };
    await executeQuantum(wallet, client, { account, tree: upperTree, call, pending });
    const stored = await pending.get(pendingKey(CHAIN, account, root, 4));
    expect(stored?.root).toBe(root);
    expect(stored?.digest).toBe(quantumDigest({ chainId: CHAIN, account, root, leaf: 4, call }));

    // A different call is still refused when the chain answers in lowercase.
    const lowerClient = fakeClient({ nextLeaf: 4n, root, pubSeed });
    await expect(
      executeQuantum(wallet, lowerClient, { account, tree, call: { ...call, value: 2n }, pending }),
    ).rejects.toBeInstanceOf(PendingMessageError);
    expect(sent).toHaveLength(1);
  });
});

describe("account helpers", () => {
  const account = randomAddress();

  it("reads the next leaf as a number", async () => {
    expect(await readNextLeaf(fakeClient({ nextLeaf: 7n, root, pubSeed }), account)).toBe(7);
  });

  it("refuses keys that are not the account's tree, and sends nothing", async () => {
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const client = fakeClient({ nextLeaf: 0n, root: keccak256(root), pubSeed });
    await expect(
      executeQuantum(wallet, client, {
        account,
        tree,
        call: { target: randomAddress(), gas: 1n },
        pending: memoryPendingStore(),
      }),
    ).rejects.toThrow("not the account's current tree");
    expect(sent).toHaveLength(0);
  });

  it("runs on the testnets only for now", async () => {
    const { wallet, sent } = fakeWallet(robinhood);
    const client = fakeClient({ nextLeaf: 0n, root, pubSeed }, robinhood.id);
    await expect(
      executeQuantum(wallet, client, {
        account,
        tree,
        call: { target: randomAddress(), gas: 1n },
        pending: memoryPendingStore(),
      }),
    ).rejects.toThrow("testnets only");
    await expect(
      everyday(wallet, { account, target: randomAddress(), data: "0x" }),
    ).rejects.toThrow("testnets only");
    await expect(
      adoptQuantumAccount(client, { account, master, factory: FACTORY }),
    ).rejects.toThrow("testnets only");
    expect(sent).toHaveLength(0);
  });

  it("creates an account with the tree's public seed and root", async () => {
    const factory = randomAddress();
    const everydayKey = randomAddress();
    expect(buildCreateQuantumAccount({ factory, everydayKey, tree, dailyCap: 500n })).toMatchObject(
      { address: factory, functionName: "createAccount", args: [everydayKey, pubSeed, root, 500n] },
    );
    expect(() => buildCreateQuantumAccount({ factory, everydayKey, tree, dailyCap: -1n })).toThrow(
      RangeError,
    );
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const client = fakeClient({ nextLeaf: 0n, root, pubSeed, everydayKey, dailyCap: 500n });
    const created = await createQuantumAccount(wallet, client, {
      factory,
      everydayKey,
      tree: { keys: quantumKeysFor(master, CHAIN, 0), root },
      dailyCap: 500n,
    });
    expect(created).toMatchObject({
      account: predicted(pubSeed, root),
      everydayKey,
      dailyCap: 500n,
      differences: [],
    });
    const tx = parseTransaction(sent[0]!);
    expect(decodeFunctionData({ abi: quantumAccountFactoryAbi, data: tx.data! }).args).toEqual([
      everydayKey,
      pubSeed,
      root,
      500n,
    ]);
  });

  it("sends everyday() from the everyday key", async () => {
    const target = randomAddress();
    expect(buildEveryday({ account, target, data: "0x12" })).toMatchObject({
      address: account,
      functionName: "everyday",
      args: [target, "0x12"],
    });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await everyday(wallet, { account, target, data: "0x12" });
    const tx = parseTransaction(sent[0]!);
    expect(tx.to?.toLowerCase()).toBe(account.toLowerCase());
    expect(decodeFunctionData({ abi: quantumAccountAbi, data: tx.data! }).args).toEqual([
      target,
      "0x12",
    ]);
  });
});

/**
 * A lock manager that, like navigator.locks, runs one holder of a name at a time and is not
 * re-entrant: a nested request for a held name waits for ever.
 */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const requested: string[] = [];
  const locks = {
    request(name: string, _options: unknown, callback: () => Promise<unknown>) {
      requested.push(name);
      const run = (tails.get(name) ?? Promise.resolve()).then(() => callback());
      tails.set(
        name,
        run.catch(() => undefined),
      );
      return run;
    },
  };
  return { locks, requested };
}

/** A client whose reads take a moment and are logged, so overlapping work would show. */
function slowClient(state: AccountView, log: string[]) {
  return fakeClient({ ...state, delayMs: 5, log });
}

/** Whether `log` shows every read of `account`'s state before the first send. */
function readsBeforeSend(log: string[]): string[] {
  return log.slice(0, log.indexOf("send")).filter((entry) => /nextLeaf|root|pubSeed/.test(entry));
}

describe("one lock per chain and account around read, sign, store and send", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = (amount: bigint): QuantumCall => ({
    target: randomAddress(),
    value: amount,
    gas: 50_000n,
  });

  it("lets two tabs' calls for one account run one after the other, never both signing", async () => {
    const { locks, requested } = fakeLocks();
    vi.stubGlobal("navigator", { locks });
    const account = randomAddress();
    const pending = memoryPendingStore();
    const log: string[] = [];
    const client = slowClient({ nextLeaf: 30n, root, pubSeed }, log);
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const logged = {
      ...wallet,
      writeContract: async (args: Parameters<typeof wallet.writeContract>[0]) => {
        log.push("send");
        return wallet.writeContract(args);
      },
    } as typeof wallet;

    const results = await Promise.allSettled([
      executeQuantum(logged, client, { account, tree, call: call(1n), pending }),
      executeQuantum(logged, client, { account, tree, call: call(2n), pending }),
    ]);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]?.status).toBe("rejected");
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(PendingMessageError);
    expect(sent).toHaveLength(1);
    // The second call read nothing of the account until the first had sent.
    expect(log.filter((entry) => entry === "send")).toHaveLength(1);
    expect(readsBeforeSend(log)).toEqual(["read nextLeaf", "read root", "read pubSeed"]);
    expect(requested).toEqual([quantumLockName(CHAIN, account), quantumLockName(CHAIN, account)]);
  });

  it("names the lock by chain and account, so other accounts do not wait", () => {
    const account = randomAddress();
    expect(quantumLockName(CHAIN, account)).toBe(`oqa1-account:${CHAIN}:${account.toLowerCase()}`);
    expect(quantumLockName(CHAIN, account.toUpperCase() as Address)).toBe(
      quantumLockName(CHAIN, account),
    );
    expect(quantumLockName(46630, account)).not.toBe(quantumLockName(CHAIN, account));
    expect(quantumLockName(CHAIN, randomAddress())).not.toBe(quantumLockName(CHAIN, account));
  });

  it("holds the lock once for a rotate and for a resend, without waiting on itself", async () => {
    const { locks, requested } = fakeLocks();
    vi.stubGlobal("navigator", { locks });
    const account = predicted(pubSeed, root);
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 1023n, root, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const next = { keys: quantumKeysFor(master, CHAIN, 1), root: keccak256(stringToHex("next")) };
    await rotateQuantumAccount(wallet, client, {
      account,
      master,
      factory: FACTORY,
      tree,
      next,
      pending,
    });
    await resendPending(wallet, client, { account, pending });
    expect(sent).toHaveLength(2);
    expect(executes(sent)[1]?.pqSig).toBe(executes(sent)[0]?.pqSig);
    expect(requested).toEqual([quantumLockName(CHAIN, account), quantumLockName(CHAIN, account)]);
  });

  it("runs without a lock where navigator.locks does not exist", async () => {
    vi.stubGlobal("navigator", {});
    const account = randomAddress();
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 2n, root, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, { account, tree, call: call(1n), pending });
    vi.stubGlobal("navigator", undefined);
    await resendPending(wallet, client, { account, pending });
    expect(sent).toHaveLength(2);
  });
});

describe("N1: one tree, one account", () => {
  it("asks the factory for the tree's address", async () => {
    const { client, calls } = fakeChain({ nextLeaf: 0n, root, pubSeed });
    expect(await predictQuantumAccount(client, { factory: FACTORY, pubSeed, root })).toBe(
      predicted(pubSeed, root),
    );
    expect(calls.map((c) => c.functionName)).toEqual(["predictAddress"]);
  });

  it("refuses a second account guarded by the same tree", async () => {
    const twin = randomAddress();
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed }), {
        account: twin,
        master,
        factory: FACTORY,
      }),
    ).rejects.toThrow("not the one the factory makes");
  });

  it("adopts a rotated account by the tree it was created with, from the factory's record", async () => {
    const first = quantumKeysFor(master, CHAIN, 0);
    const third = quantumKeysFor(master, CHAIN, 3);
    const firstRoot = keccak256(stringToHex("the first tree's root"));
    const account = predicted(first.pubSeed, firstRoot);
    const live = { nextLeaf: 4n, root, pubSeed: third.pubSeed };
    const record = {
      account,
      everydayKey: randomAddress(),
      pubSeed: first.pubSeed,
      root: firstRoot,
      dailyCap: 1n,
    };
    await expect(
      adoptQuantumAccount(fakeClient({ ...live, created: [record] }), {
        account,
        master,
        factory: FACTORY,
      }),
    ).resolves.toMatchObject({ rotation: 3, pubSeed: third.pubSeed, root, nextLeaf: 4 });
    await expect(
      adoptQuantumAccount(fakeClient(live), { account, master, factory: FACTORY }),
    ).rejects.toThrow("no record of creating this account");
    const other = { ...record, root: keccak256(firstRoot) };
    await expect(
      adoptQuantumAccount(fakeClient({ ...live, created: [other] }), {
        account,
        master,
        factory: FACTORY,
      }),
    ).rejects.toThrow("not the one the factory makes");
  });

  it("reports an everyday key or cap that differs from the request after creation", async () => {
    const everydayKey = randomAddress();
    const someoneElse = randomAddress();
    const { wallet } = fakeWallet(elysiumTestnet);
    const created = await createQuantumAccount(
      wallet,
      fakeClient({ nextLeaf: 0n, root, pubSeed, everydayKey: someoneElse, dailyCap: 7n }),
      {
        factory: FACTORY,
        everydayKey,
        tree: { keys: quantumKeysFor(master, CHAIN, 0), root },
        dailyCap: 500n,
        acceptDifferences: true,
      },
    );
    expect(created.account).toBe(predicted(pubSeed, root));
    expect(created.differences).toEqual([
      { field: "everydayKey", asked: everydayKey, actual: someoneElse },
      { field: "dailyCap", asked: "500", actual: "7" },
    ]);
  });
});

describe("N2: only messages that can land are stored", () => {
  const account = predicted(pubSeed, root);
  const rotateTo = (newPubSeed: Hex, newRoot: Hex, gas = ROTATE_GAS): QuantumCall => ({
    target: account,
    value: 0n,
    gas,
    data: encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "rotate",
      args: [newPubSeed, newRoot],
    }),
  });
  const nextPubSeed = quantumKeysFor(master, CHAIN, 1).pubSeed;
  const nextRoot = keccak256(stringToHex("a next root"));

  it("bounds the gas by MAX_CALL_GAS and half the block gas limit less the overhead", () => {
    expect(maxSignableGas({ maxCallGas: 10_000_000n, blockGasLimit: 30_000_000n })).toBe(
      10_000_000n,
    );
    expect(maxSignableGas({ maxCallGas: 10_000_000n, blockGasLimit: 15_000_000n })).toBe(
      7_500_000n - CALL_OVERHEAD,
    );
    const limits = { maxCallGas: 10_000_000n, blockGasLimit: 15_000_000n };
    const call = { target: randomAddress(), gas: 7_460_000n };
    expect(() =>
      signQuantumCall({ tree, chainId: CHAIN, account, leaf: 3, call, limits }),
    ).not.toThrow();
    expect(() =>
      signQuantumCall({
        tree,
        chainId: CHAIN,
        account,
        leaf: 3,
        call: { ...call, gas: 7_460_001n },
        limits,
      }),
    ).toThrow("at most 7460000");
  });

  it("at the last leaf, requires ROTATE_GAS and a rotate the account would take", () => {
    const sign = (call: QuantumCall) => () =>
      signQuantumCall({
        tree,
        chainId: CHAIN,
        account,
        leaf: 1023,
        call,
        limits: LIMITS,
        rotateHistory: { hadRoot: false, hadPubSeed: false },
      });
    expect(sign(rotateTo(nextPubSeed, nextRoot, ROTATE_GAS - 1n))).toThrow("at least 100000 gas");
    expect(sign(rotateTo(nextPubSeed, `0x${"00".repeat(32)}`))).toThrow("new, non-zero root");
    expect(sign(rotateTo(nextPubSeed, root))).toThrow("new, non-zero root");
    expect(sign(rotateTo(pubSeed, nextRoot))).toThrow("new, non-zero root");
    expect(sign(rotateTo(nextPubSeed, nextRoot))).not.toThrow();
  });

  it("refuses gas above the chain's bound before signing", async () => {
    const pending = memoryPendingStore();
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const { client, calls } = fakeChain({ nextLeaf: 5n, root, pubSeed, gasLimit: 1_000_000n });
    await expect(
      executeQuantum(wallet, client, {
        account,
        tree,
        call: { target: randomAddress(), gas: 460_001n },
        pending,
      }),
    ).rejects.toThrow("at most 460000");
    expect(calls.some((c) => c.functionName === "execute" || c.functionName === "call")).toBe(
      false,
    );
    expect(await pending.get(pendingKey(CHAIN, account, root, 5))).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it("rotates with at least ROTATE_GAS", async () => {
    const { wallet } = fakeWallet(elysiumTestnet);
    await expect(
      rotateQuantumAccount(wallet, fakeClient({ nextLeaf: 1023n, root, pubSeed }), {
        account,
        master,
        factory: FACTORY,
        tree,
        next: { keys: quantumKeysFor(master, CHAIN, 1), root: nextRoot },
        pending: memoryPendingStore(),
        gas: ROTATE_GAS - 1n,
      }),
    ).rejects.toThrow("at least 100000 gas");
  });
});

describe("N3: an in-process lock always, and pending writes that never overwrite", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("makes calls in one process take turns where navigator.locks does not exist", async () => {
    vi.stubGlobal("navigator", {});
    const account = randomAddress();
    const pending = memoryPendingStore();
    const log: string[] = [];
    const client = slowClient({ nextLeaf: 30n, root, pubSeed }, log);
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const logged = {
      ...wallet,
      writeContract: async (args: Parameters<typeof wallet.writeContract>[0]) => {
        log.push("send");
        return wallet.writeContract(args);
      },
    } as typeof wallet;
    const call = (value: bigint) => ({ target: account, value, gas: 50_000n });
    const results = await Promise.allSettled([
      executeQuantum(logged, client, { account, tree, call: call(1n), pending }),
      executeQuantum(logged, client, { account, tree, call: call(2n), pending }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(PendingMessageError);
    expect(sent).toHaveLength(1);
    expect(readsBeforeSend(log)).toEqual(["read nextLeaf", "read root", "read pubSeed"]);
  });

  it("refuses to add a second message under one key, in memory and in IndexedDB", async () => {
    const message = {
      chainId: CHAIN,
      account: randomAddress(),
      root,
      leaf: 1,
      target: randomAddress(),
      value: 1n,
      gas: 1n,
      data: "0x" as Hex,
      digest: keccak256("0x01"),
      pqSig: "0x01" as Hex,
    };
    for (const store of [
      memoryPendingStore(),
      indexedDbPendingStore({ name: `pending-${Math.random()}`, factory: indexedDB }),
    ]) {
      await store.add("k", message);
      await expect(store.add("k", { ...message, value: 2n })).rejects.toBeInstanceOf(
        StoreKeyExistsError,
      );
      expect((await store.get("k"))?.value).toBe(1n);
    }
  });

  it("sends the message another process stored first, or refuses a different one", async () => {
    const account = randomAddress();
    const client = fakeClient({ nextLeaf: 8n, root, pubSeed });
    const key = pendingKey(CHAIN, account, root, 8);
    const call = { target: account, value: 1n, gas: 50_000n };
    const theirs = {
      chainId: CHAIN,
      account: account.toLowerCase() as Address,
      root,
      leaf: 8,
      target: account.toLowerCase() as Address,
      value: 1n,
      gas: 50_000n,
      data: "0x" as Hex,
      digest: keccak256("0x02"),
      pqSig: encodePqSig(oqa1Sign(tree, 8, keccak256("0x02"))),
    };
    /** A store another process writes to between this one's read and its write. */
    const racing = (other: typeof theirs): QuantumPendingStore => {
      const inner = memoryPendingStore();
      let reads = 0;
      return {
        get: (k) => (reads++ === 0 ? Promise.resolve(undefined) : inner.get(k)),
        add: async (k, v) => {
          await inner.add(key, other);
          return inner.add(k, v);
        },
        replace: (k, expected, v) => inner.replace(k, expected, v),
        delete: (k) => inner.delete(k),
      };
    };

    const same = fakeWallet(elysiumTestnet);
    await executeQuantum(same.wallet, client, { account, tree, call, pending: racing(theirs) });
    expect(executes(same.sent)[0]?.pqSig).toBe(theirs.pqSig);

    const different = fakeWallet(elysiumTestnet);
    await expect(
      executeQuantum(different.wallet, client, {
        account,
        tree,
        call,
        pending: racing({ ...theirs, value: 9n }),
      }),
    ).rejects.toBeInstanceOf(PendingMessageError);
    expect(different.sent).toHaveLength(0);
  });
});

describe("N4: the account is read at one pinned block", () => {
  it("reads nextLeaf, root and pubSeed, the limits and the inner call at one block", async () => {
    const account = randomAddress();
    const newer = quantumKeysFor(master, CHAIN, 1);
    // The chain moves on between reads: at block 101 the account has rotated.
    const state: FakeChainState = {
      nextLeaf: 0n,
      root: keccak256(root),
      pubSeed: newer.pubSeed,
      blocks: [100n, 101n],
      at: (block) => (block === 100n ? { nextLeaf: 12n, root, pubSeed } : undefined),
    };
    const { client, calls } = fakeChain(state);
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, {
      account,
      tree,
      call: { target: randomAddress(), gas: 50_000n },
      pending: memoryPendingStore(),
    });
    expect(new Set(calls.map((c) => c.block))).toEqual(new Set([numberToHex(100n)]));
    expect(calls.map((c) => c.functionName)).toEqual([
      "nextLeaf",
      "root",
      "pubSeed",
      "MAX_CALL_GAS",
      "call",
    ]);
    expect(decodePqSig(executes(sent)[0]!.pqSig).leaf).toBe(12);

    const live = await readQuantumAccount(client, account, 100n);
    expect(live).toEqual({ nextLeaf: 12, root, pubSeed, blockNumber: 100n });
  });
});

/** A pending store that logs each write, and whether the value written was signed. */
function loggingStore(log: string[], inner = memoryPendingStore()): QuantumPendingStore {
  const state = (v: PendingQuantumMessage) => (isSignedMessage(v) ? "signed" : "reserved");
  return {
    get: (k) => inner.get(k),
    add: async (k, v) => {
      log.push(`add ${state(v)}`);
      return inner.add(k, v);
    },
    replace: async (k, expected, v) => {
      const done = await inner.replace(k, expected, v);
      log.push(`replace ${v ? state(v) : "drop"}${done ? "" : " refused"}`);
      return done;
    },
    delete: async (k) => {
      log.push("delete");
      return inner.delete(k);
    },
  };
}

describe("N8: the leaf is reserved, every check runs, then it is signed, stored and sent", () => {
  const account = predicted(pubSeed, root);
  const transfer = { target: randomAddress(), value: 4n, data: "0x00ab" as Hex, gas: 70_000n };

  it("reserves the call before any check, then signs, stores under it and sends", async () => {
    const log: string[] = [];
    const pending = loggingStore(log);
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const logged = {
      ...wallet,
      writeContract: async (args: Parameters<typeof wallet.writeContract>[0]) => {
        log.push("send");
        return wallet.writeContract(args);
      },
    } as typeof wallet;
    const { client, calls } = fakeChain({ nextLeaf: 9n, root, pubSeed });
    await executeQuantum(logged, client, { account, tree, call: transfer, pending });
    expect(log).toEqual(["add reserved", "replace signed", "send"]);
    const stored = await pending.get(pendingKey(CHAIN, account, root, 9));
    expect(stored && isSignedMessage(stored)).toBe(true);
    expect(stored?.pqSig).toBe(executes(sent)[0]!.pqSig);
    expect(calls.some((c) => c.functionName === "execute")).toBe(false);
  });

  it("runs only the inner call from the account, never execute with a signature", async () => {
    const { client, calls } = fakeChain({ nextLeaf: 9n, root, pubSeed });
    const { wallet } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, {
      account,
      tree,
      call: transfer,
      pending: memoryPendingStore(),
    });
    const inner = calls.filter((c) => c.functionName === "call");
    expect(inner).toHaveLength(1);
    expect(inner[0]!.from?.toLowerCase()).toBe(account.toLowerCase());
    expect(inner[0]!.to?.toLowerCase()).toBe(transfer.target.toLowerCase());
    expect(inner[0]!.value).toBe(4n);
    // The call's own gas, with the transaction's intrinsic cost on top: one zero byte, one other.
    expect(inner[0]!.gas).toBe(70_000n + 21_000n + 4n + 16n);
    expect(calls.some((c) => c.functionName === "execute")).toBe(false);
  });

  it("drops the reservation when a check fails, before any signature exists", async () => {
    for (const state of [
      { innerRevert: { errorName: "InvalidRotate" } },
      { gasLimit: 100_000n },
      { maxCallGas: 50_000n },
    ] as Partial<FakeChainState>[]) {
      const log: string[] = [];
      const pending = loggingStore(log);
      const { wallet, sent } = fakeWallet(elysiumTestnet);
      const error = await executeQuantum(
        wallet,
        fakeClient({ nextLeaf: 9n, root, pubSeed, ...state }),
        {
          account,
          tree,
          call: transfer,
          pending,
        },
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      if (state.innerRevert) {
        expect(error).toBeInstanceOf(QuantumSimulationError);
        expect((error as QuantumSimulationError).errorName).toBe("InvalidRotate");
      }
      expect(log).toEqual(["add reserved", "replace drop"]);
      expect(await pending.get(pendingKey(CHAIN, account, root, 9))).toBeUndefined();
      expect(sent).toHaveLength(0);
    }
  });

  it("skips the inner call when asked, and still checks the gas", async () => {
    const { client, calls } = fakeChain({
      nextLeaf: 9n,
      root,
      pubSeed,
      innerRevert: { errorName: "InvalidRotate" },
    });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, {
      account,
      tree,
      call: transfer,
      pending: memoryPendingStore(),
      simulate: false,
    });
    expect(calls.some((c) => c.functionName === "call")).toBe(false);
    expect(sent).toHaveLength(1);
    await expect(
      executeQuantum(wallet, client, {
        account,
        tree,
        call: { ...transfer, gas: 10_000_001n },
        pending: memoryPendingStore(),
        simulate: false,
      }),
    ).rejects.toThrow("at most 10000000");
  });

  it("finishes a reservation left unsigned for the same call, and refuses a different one", async () => {
    const pending = memoryPendingStore();
    const key = pendingKey(CHAIN, account, root, 9);
    const reservation: PendingQuantumMessage = {
      chainId: CHAIN,
      account: account.toLowerCase() as Address,
      root,
      leaf: 9,
      target: transfer.target.toLowerCase() as Address,
      value: transfer.value,
      gas: transfer.gas,
      data: transfer.data,
    };
    await pending.add(key, reservation);
    const client = fakeClient({ nextLeaf: 9n, root, pubSeed });

    const other = fakeWallet(elysiumTestnet);
    const refused = await executeQuantum(other.wallet, client, {
      account,
      tree,
      call: { ...transfer, value: 5n },
      pending,
    }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PendingMessageError);
    expect((refused as Error).message).toContain("reserved for a different call");
    expect(other.sent).toHaveLength(0);
    await expect(resendPending(other.wallet, client, { account, pending })).rejects.toThrow(
      "not yet signed",
    );

    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await executeQuantum(wallet, client, { account, tree, call: transfer, pending });
    expect(sent).toHaveLength(1);
    expect((await pending.get(key))?.pqSig).toBe(executes(sent)[0]!.pqSig);
  });

  it("keeps reservations, without a signature, in IndexedDB", async () => {
    const store = indexedDbPendingStore({ name: `pending-${Math.random()}`, factory: indexedDB });
    const reservation: PendingQuantumMessage = {
      chainId: CHAIN,
      account,
      root,
      leaf: 2,
      target: account,
      value: 0n,
      gas: 1n,
      data: "0x",
    };
    await store.add("k", reservation);
    expect(await store.get("k")).toEqual(reservation);
    const signed = { ...reservation, digest: keccak256("0x01"), pqSig: "0x01" as Hex };
    expect(await store.replace("k", reservation, signed)).toBe(true);
    expect(isSignedMessage((await store.get("k"))!)).toBe(true);
  });
});

describe("N9: last-leaf checks include the account's earlier trees", () => {
  const account = predicted(pubSeed, root);
  const next = quantumKeysFor(master, CHAIN, 1);
  const nextRoot = keccak256(stringToHex("another next root"));
  const rotateTo = (newPubSeed: Hex, newRoot: Hex): QuantumCall => ({
    target: account,
    value: 0n,
    gas: ROTATE_GAS,
    data: encodeFunctionData({
      abi: quantumAccountAbi,
      functionName: "rotate",
      args: [newPubSeed, newRoot],
    }),
  });

  it("will not sign the last leaf without the account's hadRoot and hadPubSeed", () => {
    const at = { tree, chainId: CHAIN, account, leaf: 1023, limits: LIMITS };
    const call = rotateTo(next.pubSeed, nextRoot);
    expect(() => signQuantumCall({ ...at, call })).toThrow("needs the account's hadRoot");
    for (const rotateHistory of [
      { hadRoot: true, hadPubSeed: false },
      { hadRoot: false, hadPubSeed: true },
    ]) {
      expect(() => checkSignable({ ...at, call, rotateHistory })).toThrow("had that tree before");
    }
    expect(() =>
      signQuantumCall({ ...at, call, rotateHistory: { hadRoot: false, hadPubSeed: false } }),
    ).not.toThrow();
  });

  it("refuses a rotate to an earlier tree before signing, read at the pinned block", async () => {
    for (const state of [{ hadRoots: [nextRoot] }, { hadPubSeeds: [next.pubSeed] }]) {
      const log: string[] = [];
      const pending = loggingStore(log);
      const { wallet, sent } = fakeWallet(elysiumTestnet);
      const { client, calls } = fakeChain({ nextLeaf: 1023n, root, pubSeed, ...state });
      await expect(
        executeQuantum(wallet, client, {
          account,
          tree,
          call: rotateTo(next.pubSeed, nextRoot),
          pending,
        }),
      ).rejects.toThrow("had that tree before");
      expect(log).toEqual(["add reserved", "replace drop"]);
      expect(sent).toHaveLength(0);
      const history = calls.filter((c) => c.functionName.startsWith("had"));
      expect(history.map((c) => c.functionName).sort()).toEqual(["hadPubSeed", "hadRoot"]);
      expect(new Set(calls.map((c) => c.block))).toEqual(new Set([numberToHex(BLOCK)]));
    }
  });

  it("rotates the account through these checks to a tree it never had", async () => {
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const client = fakeClient({ nextLeaf: 1023n, root, pubSeed, hadRoots: [root] });
    await rotateQuantumAccount(wallet, client, {
      account,
      master,
      factory: FACTORY,
      tree,
      next: { keys: next, root: nextRoot },
      pending: memoryPendingStore(),
    });
    expect(decodePqSig(executes(sent)[0]!.pqSig).leaf).toBe(1023);
    await expect(
      rotateQuantumAccount(
        wallet,
        fakeClient({ nextLeaf: 1023n, root, pubSeed, hadRoots: [nextRoot] }),
        {
          account,
          master,
          factory: FACTORY,
          tree,
          next: { keys: next, root: nextRoot },
          pending: memoryPendingStore(),
        },
      ),
    ).rejects.toThrow("had that tree before");
  });
});

describe("N10: an account someone else created first", () => {
  const everydayKey = randomAddress();
  const create = (client: PublicClient, acceptDifferences?: boolean) =>
    createQuantumAccount(fakeWallet(elysiumTestnet).wallet, client, {
      factory: FACTORY,
      everydayKey,
      tree: { keys: quantumKeysFor(master, CHAIN, 0), root },
      dailyCap: 500n,
      ...(acceptDifferences === undefined ? {} : { acceptDifferences }),
    });

  it("throws on any difference unless the caller accepts them", async () => {
    const client = fakeClient({ nextLeaf: 0n, root, pubSeed, everydayKey, dailyCap: 9n });
    const error = await create(client).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuantumAccountDifferencesError);
    const created = (error as QuantumAccountDifferencesError).created;
    expect(created.account).toBe(predicted(pubSeed, root));
    expect(created.differences).toEqual([{ field: "dailyCap", asked: "500", actual: "9" }]);
    await expect(create(client, false)).rejects.toBeInstanceOf(QuantumAccountDifferencesError);
    expect((await create(client, true)).differences).toHaveLength(1);
    const same = fakeClient({ nextLeaf: 0n, root, pubSeed, everydayKey, dailyCap: 500n });
    expect((await create(same)).differences).toEqual([]);
  });

  it("builds the settings calls to sign before any allowMarket", () => {
    const account = predicted(pubSeed, root);
    const key = setEverydayKeyCall(account, everydayKey);
    expect(key).toMatchObject({ target: account, value: 0n, gas: SETTINGS_GAS });
    expect(decodeFunctionData({ abi: quantumAccountAbi, data: key.data! })).toEqual({
      functionName: "setEverydayKey",
      args: [everydayKey],
    });
    const cap = setDailyCapCall(account, 500n);
    expect(decodeFunctionData({ abi: quantumAccountAbi, data: cap.data! })).toEqual({
      functionName: "setDailyCap",
      args: [500n],
    });
    expect(() => setDailyCapCall(account, -1n)).toThrow(RangeError);
  });
});

describe("N11: the store, not the lock, keeps one signature per leaf", () => {
  const account = predicted(pubSeed, root);
  const callX: QuantumCall = { target: randomAddress(), value: 1n, gas: 60_000n };
  const callY: QuantumCall = { target: randomAddress(), value: 2n, gas: 60_000n };
  const key = pendingKey(CHAIN, account, root, 7);
  const entry = (call: QuantumCall, owner: string): PendingQuantumMessage => ({
    chainId: CHAIN,
    account: account.toLowerCase() as Address,
    root,
    leaf: 7,
    target: call.target.toLowerCase() as Address,
    value: call.value ?? 0n,
    gas: call.gas,
    data: "0x",
    owner,
  });
  /** Y as a third writer signs and stores it. */
  const signedY = () => {
    const digest = quantumDigest({ chainId: CHAIN, account, root, leaf: 7, call: callY });
    return {
      ...entry(callY, "p3"),
      digest,
      pqSig: encodePqSig(oqa1Sign(tree, 7, digest)),
    };
  };

  it("replaces only an entry equal to the expected one, atomically, in memory and IndexedDB", async () => {
    const a = entry(callX, "p1");
    for (const store of [
      memoryPendingStore(),
      indexedDbPendingStore({ name: `pending-${Math.random()}`, factory: indexedDB }),
    ]) {
      expect(await store.replace("k", a, a)).toBe(false);
      await store.add("k", a);
      expect(await store.replace("k", { ...a, owner: "p2" }, undefined)).toBe(false);
      expect(await store.replace("k", { ...a, value: 9n }, undefined)).toBe(false);
      expect(await store.get("k")).toEqual(a);
      const b = { ...a, digest: keccak256("0x01"), pqSig: "0x01" as Hex };
      expect(await store.replace("k", a, b)).toBe(true);
      expect(await store.replace("k", a, undefined)).toBe(false);
      expect(await store.get("k")).toEqual(b);
      expect(await store.replace("k", b, undefined)).toBe(true);
      expect(await store.get("k")).toBeUndefined();
    }
    expect(sameEntry({ a: 1n, b: undefined }, { a: 1n })).toBe(true);
    expect(sameEntry({ a: 1n }, { a: 1 })).toBe(false);
  });

  it("gives each reservation a new random owner", async () => {
    const owners = new Set<string | undefined>();
    for (let leaf = 0; leaf < 3; leaf++) {
      const pending = memoryPendingStore();
      const { wallet } = fakeWallet(elysiumTestnet);
      await executeQuantum(wallet, fakeClient({ nextLeaf: BigInt(leaf), root, pubSeed }), {
        account,
        tree,
        call: callX,
        pending,
      });
      owners.add((await pending.get(pendingKey(CHAIN, account, root, leaf)))?.owner);
    }
    expect(owners.size).toBe(3);
    expect([...owners].every((o) => /^0x[0-9a-f]{32}$/.test(o ?? ""))).toBe(true);
  });

  it("three writers: the one that finished another's reservation sends nothing once it changed", async () => {
    // P1 reserved X. P2 finds it and signs X too. While P2 checks, P1's own check fails and it
    // drops its reservation; P3 then reserves, signs and stores Y.
    const pending = memoryPendingStore();
    const p1 = entry(callX, "p1");
    await pending.add(key, p1);
    const y = signedY();
    const client = fakeClient({
      nextLeaf: 7n,
      root,
      pubSeed,
      onInnerCall: async () => {
        expect(await pending.replace(key, p1, undefined)).toBe(true);
        await pending.add(key, y);
      },
    });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const error = await executeQuantum(wallet, client, {
      account,
      tree,
      call: callX,
      pending,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuantumReservationLostError);
    expect((error as QuantumReservationLostError).current).toEqual(y);
    expect(sent).toHaveLength(0);
    // Y, the only signature out for the leaf, is still the leaf's message.
    expect(await pending.get(key)).toEqual(y);
  });

  it("a writer finishing another's reservation never drops it when its own check fails", async () => {
    const log: string[] = [];
    const pending = loggingStore(log);
    const p1 = entry(callX, "p1");
    await pending.add(key, p1);
    log.length = 0;
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await expect(
      executeQuantum(
        wallet,
        fakeClient({ nextLeaf: 7n, root, pubSeed, innerRevert: { errorName: "InvalidRotate" } }),
        { account, tree, call: callX, pending },
      ),
    ).rejects.toBeInstanceOf(QuantumSimulationError);
    expect(log).toEqual([]);
    expect(await pending.get(key)).toEqual(p1);
    expect(sent).toHaveLength(0);
  });

  it("drops its own reservation only while it is still its own and unsigned", async () => {
    // P1 reserves X; while it checks, P2 finishes P1's reservation with the identical signature.
    // P1's check then fails: its conditional drop is refused and the signed X stays.
    const log: string[] = [];
    const pending = loggingStore(log);
    let finished: PendingQuantumMessage | undefined;
    const client = fakeClient({
      nextLeaf: 7n,
      root,
      pubSeed,
      innerRevert: { errorName: "InvalidRotate" },
      onInnerCall: async () => {
        // Once: the client retries a reverted eth_call.
        if (finished) return;
        const reserved = (await pending.get(key))!;
        const digest = quantumDigest({ chainId: CHAIN, account, root, leaf: 7, call: callX });
        finished = { ...reserved, digest, pqSig: encodePqSig(oqa1Sign(tree, 7, digest)) };
        expect(await pending.replace(key, reserved, finished)).toBe(true);
      },
    });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    await expect(
      executeQuantum(wallet, client, { account, tree, call: callX, pending }),
    ).rejects.toBeInstanceOf(QuantumSimulationError);
    expect(log).toEqual(["add reserved", "replace signed", "replace drop refused"]);
    expect(await pending.get(key)).toEqual(finished);
    expect(sent).toHaveLength(0);
  });

  it("refuses to send when its reservation was finished by another writer meanwhile", async () => {
    const pending = memoryPendingStore();
    let finished: PendingQuantumMessage | undefined;
    const client = fakeClient({
      nextLeaf: 7n,
      root,
      pubSeed,
      onInnerCall: async () => {
        const reserved = (await pending.get(key))!;
        const digest = quantumDigest({ chainId: CHAIN, account, root, leaf: 7, call: callX });
        finished = { ...reserved, digest, pqSig: encodePqSig(oqa1Sign(tree, 7, digest)) };
        await pending.replace(key, reserved, finished);
      },
    });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const error = await executeQuantum(wallet, client, {
      account,
      tree,
      call: callX,
      pending,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuantumReservationLostError);
    expect((error as Error).message).toContain("resendPending");
    expect(sent).toHaveLength(0);
    // The stored message is the one to send.
    await resendPending(wallet, client, { account, pending });
    expect(executes(sent)[0]!.pqSig).toBe(finished!.pqSig);
  });
});
