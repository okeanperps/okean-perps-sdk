/**
 * Writes the OQA1 test vectors to test/fixtures/oqa1-vectors.json from the built package, for the
 * SDK's tests and the quantum account's contract tests to check the same values.
 *
 *   npm run build && node scripts/quantum-vectors.mjs
 *
 * OQA1 rev 2. The master secret is given as the fixed label it is derived from, keccak256 of the
 * label's UTF-8 bytes; the tree's seeds follow from it by the spec's derivation for Elysium testnet
 * at rotation 0. They are public test values: no account may ever use them.
 */
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, encodeFunctionData, erc20Abi, getAddress, keccak256, stringToHex } from "viem";
import {
  buildQuantumTree,
  oqa1Digits,
  OQA1_CHAINS,
  OQA1_HEIGHT,
  OQA1_LEAVES,
  OQA1_W,
  quantumAccountAbi,
  quantumKeysFor,
  ROTATE_GAS,
  signQuantumCall,
} from "../dist/esm/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const label = (text) => keccak256(stringToHex(text));
const addressOf = (text) => getAddress(`0x${label(text).slice(26)}`);

const MASTER_LABEL = "OQA1 test vector master";
const CHAIN_ID = 99801;
const keys = quantumKeysFor(label(MASTER_LABEL), CHAIN_ID, 0);
const tree = buildQuantumTree(keys);
const account = addressOf("OQA1 test vector account");

const marginToken = addressOf("OQA1 test vector margin token");
const recipient = addressOf("OQA1 test vector recipient");
const transfer = encodeFunctionData({
  abi: erc20Abi,
  functionName: "transfer",
  args: [recipient, 25_000n * 10n ** 6n],
});
const rotate = encodeFunctionData({
  abi: quantumAccountAbi,
  functionName: "rotate",
  args: [
    quantumKeysFor(label(MASTER_LABEL), CHAIN_ID, 1).pubSeed,
    label("OQA1 test vector next root"),
  ],
});

/** Leaf 0 (left at every level), 682 (0b1010101010: both sides), 1023 (right at every level). */
const cases = [
  { leaf: 0, call: { target: recipient, value: 10n ** 18n, data: "0x", gas: 50_000n } },
  { leaf: 682, call: { target: marginToken, value: 0n, data: transfer, gas: 120_000n } },
  { leaf: 1023, call: { target: account, value: 0n, data: rotate, gas: ROTATE_GAS } },
];

const vectors = cases.map(({ leaf, call }) => {
  const { digest, signature, pqSig } = signQuantumCall({
    tree,
    chainId: CHAIN_ID,
    account,
    leaf,
    call,
  });
  return {
    leaf,
    chainId: CHAIN_ID,
    account,
    root: tree.root,
    target: call.target,
    value: call.value.toString(),
    gas: call.gas.toString(),
    data: call.data,
    digest,
    digits: oqa1Digits(digest),
    leafHash: bytesToHex(tree.levels[0][leaf]),
    sig: signature.sig,
    authPath: signature.authPath,
    pqSig,
  };
});

const fixture = {
  scheme: "OQA1",
  revision: 2,
  description:
    "Public test vectors for Okean quantum accounts: never use these seeds for a real account.",
  params: { w: OQA1_W, chains: OQA1_CHAINS, height: OQA1_HEIGHT, leaves: OQA1_LEAVES },
  masterLabel: MASTER_LABEL,
  derivation: [
    "master = keccak256(bytes(masterLabel))",
    "seed = keccak256(abi.encodePacked(bytes6('OQA1cs'), master, uint256(chainId)))",
    "pubSeed = keccak256(abi.encodePacked(bytes6('OQA1ps'), seed, uint32(rotation)))",
    "sk(leaf, i) = keccak256(abi.encodePacked(bytes6('OQA1sk'), seed, pubSeed, uint32(leaf), uint8(i)))",
  ],
  chainId: CHAIN_ID,
  rotation: 0,
  root: tree.root,
  authPathOrder: "authPath[k] is the sibling at level k: authPath[0] is the leaf's own sibling",
  vectors,
};

const path = join(root, "test", "fixtures", "oqa1-vectors.json");
writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`quantum-vectors: wrote test/fixtures/oqa1-vectors.json, root ${tree.root}\n`);
