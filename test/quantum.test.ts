import {
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  hexToBytes,
  keccak256,
  parseTransaction,
  stringToHex,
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
  buildEveryday,
  createQuantumAccount,
  everyday,
  executeQuantum,
  indexedDbPendingStore,
  isRotateCall,
  memoryPendingStore,
  pendingKey,
  PendingMessageError,
  quantumLockName,
  quantumAccountAbi,
  quantumAccountFactoryAbi,
  quantumDigest,
  readNextLeaf,
  resendPending,
  ROTATE_GAS,
  rotateQuantumAccount,
  signQuantumCall,
  type QuantumCall,
} from "../src/quantum/account.js";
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
    const account = randomAddress();
    const adopted = await adoptQuantumAccount(fakeClient({ nextLeaf: 9n, root, pubSeed }, CHAIN), {
      account,
      master,
    });
    expect(adopted).toMatchObject({ chainId: CHAIN, rotation: 0, seed, pubSeed, nextLeaf: 9 });

    const third = quantumKeysFor(master, CHAIN, 3);
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed: third.pubSeed }, CHAIN), {
        account,
        master,
      }),
    ).resolves.toMatchObject({ rotation: 3 });

    // The same account settings made on the other testnet: not this chain's tree.
    const twin = quantumKeysFor(master, 46630, 0);
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed: twin.pubSeed }, CHAIN), {
        account,
        master,
      }),
    ).rejects.toThrow("not one this secret derives for chain 99801");
    await expect(
      adoptQuantumAccount(fakeClient({ nextLeaf: 0n, root, pubSeed }, CHAIN), {
        account,
        master: newQuantumMaster(),
      }),
    ).rejects.toThrow("not one this secret derives");
  });

  it("creates an account only with the wallet chain's rotation-0 tree", async () => {
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const factory = randomAddress();
    const everydayKey = randomAddress();
    const other = { keys: quantumKeysFor(master, 46630, 0), root };
    await expect(
      createQuantumAccount(wallet, { factory, everydayKey, tree: other, dailyCap: 1n }),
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

/** A client on `chainId` that answers the account's views from `state`, which tests may change. */
function fakeClient(
  state: { nextLeaf: bigint; root: Hex; pubSeed: Hex },
  chainId: number = CHAIN,
): PublicClient {
  return {
    getChainId: async () => chainId,
    readContract: async ({ functionName }: { functionName: keyof typeof state }) =>
      state[functionName],
  } as unknown as PublicClient;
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
      signQuantumCall({ tree, chainId: CHAIN, account, leaf: 3, call: { ...call, gas: 0n } }),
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
        expect(() => signQuantumCall({ tree, chainId: CHAIN, account, leaf: 1023, call })).toThrow(
          "signs only a plain rotate()",
        );
      }
      const signed = signQuantumCall({ tree, chainId: CHAIN, account, leaf: 1023, call: rotate });
      expect(oqa1Verify(pubSeed, root, signed.digest, signed.signature)).toBe(true);
      expect(() =>
        signQuantumCall({ tree, chainId: CHAIN, account, leaf: 1024, call: rotate }),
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
    const account = randomAddress();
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
        rotateQuantumAccount(wallet, client, { account, master, tree, next, pending }),
      ).rejects.toThrow(message);
    }
    expect(sent).toHaveLength(0);

    await rotateQuantumAccount(wallet, client, {
      account,
      master,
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
    await expect(adoptQuantumAccount(client, { account, master })).rejects.toThrow("testnets only");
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
    await createQuantumAccount(wallet, {
      factory,
      everydayKey,
      tree: { keys: quantumKeysFor(master, CHAIN, 0), root },
      dailyCap: 500n,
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
function slowClient(state: { nextLeaf: bigint; root: Hex; pubSeed: Hex }, log: string[]) {
  return {
    getChainId: async () => CHAIN,
    readContract: async ({ functionName }: { functionName: keyof typeof state }) => {
      log.push(`read ${functionName}`);
      await new Promise((done) => setTimeout(done, 5));
      return state[functionName];
    },
  } as unknown as PublicClient;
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
    // The second call read nothing until the first had sent.
    expect(log.indexOf("send")).toBe(3);
    expect(log.slice(4).every((entry) => entry.startsWith("read"))).toBe(true);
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
    const account = randomAddress();
    const pending = memoryPendingStore();
    const client = fakeClient({ nextLeaf: 1023n, root, pubSeed });
    const { wallet, sent } = fakeWallet(elysiumTestnet);
    const next = { keys: quantumKeysFor(master, CHAIN, 1), root: keccak256(stringToHex("next")) };
    await rotateQuantumAccount(wallet, client, { account, master, tree, next, pending });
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
