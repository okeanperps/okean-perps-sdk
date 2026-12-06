/**
 * Local chain for integration tests, as the Okean Perps app's own: starts anvil, funds random keys
 * made at runtime, and deploys contracts from the Foundry build output of an okean-perps checkout.
 * There is no DEX on anvil, so the pool and DEX factory are the contracts' own test mocks;
 * everything else is the real contract.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/** The Foundry build output: OKEAN_CONTRACTS_OUT, or contracts/out in OKEAN_PERPS_DIR. */
function contractsOut(): string {
  const out =
    process.env.OKEAN_CONTRACTS_OUT ??
    (process.env.OKEAN_PERPS_DIR ? join(process.env.OKEAN_PERPS_DIR, "contracts", "out") : null);
  if (!out) {
    throw new Error(
      "Set OKEAN_CONTRACTS_OUT to the contracts' Foundry build output, or OKEAN_PERPS_DIR to an " +
        "okean-perps checkout whose contracts are built.",
    );
  }
  return resolve(out);
}

type LinkReferences = Record<string, Record<string, { start: number; length: number }[]>>;

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
  linkReferences: LinkReferences;
}

/** ABI, creation code and library link slots from the Foundry build output. */
export function artifact(file: string, name = file): Artifact {
  const json = JSON.parse(
    readFileSync(join(contractsOut(), `${file}.sol`, `${name}.json`), "utf8"),
  );
  return {
    abi: json.abi as Abi,
    bytecode: json.bytecode.object as Hex,
    linkReferences: (json.bytecode.linkReferences ?? {}) as LinkReferences,
  };
}

/** Writes deployed library addresses into every link slot; fails on a library left unlinked. */
export function link(a: Artifact, libraries: Record<string, Address>): Artifact {
  let code = a.bytecode.slice(2);
  for (const libs of Object.values(a.linkReferences)) {
    for (const [name, slots] of Object.entries(libs)) {
      const address = libraries[name];
      if (address === undefined) throw new Error(`library ${name} not deployed`);
      for (const { start, length } of slots) {
        code =
          code.slice(0, start * 2) +
          address.slice(2).toLowerCase() +
          code.slice((start + length) * 2);
      }
    }
  }
  return { ...a, bytecode: `0x${code}`, linkReferences: {} };
}

/** One funded account with a random key made at runtime. */
export interface Signer {
  account: ReturnType<typeof privateKeyToAccount>;
  /** A viem wallet client for the account, as an SDK user would make one. */
  wallet: WalletClient;
  /** Deploys `file`'s contract, writing `libraries` into its link slots. */
  deploy(
    file: string,
    args?: readonly unknown[],
    libraries?: Record<string, Address>,
  ): Promise<Address>;
  write(address: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<void>;
}

/** The chain, used through the account that deploys; newSigner() adds more accounts. */
export interface LocalChain extends Signer {
  publicClient: PublicClient;
  newSigner(): Promise<Signer>;
  read<T>(address: Address, abi: Abi, functionName: string, args?: readonly unknown[]): Promise<T>;
  /** Waits for `hash` and fails when it reverted. */
  confirm(hash: Hex): Promise<void>;
  increaseTime(seconds: number): Promise<void>;
  stop(): void;
}

async function waitUntilUp(url: string, child: ChildProcess) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error("anvil exited before it started");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("anvil did not start");
}

export async function startChain(): Promise<LocalChain> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  try {
    await waitUntilUp(url, child);
  } catch (error) {
    child.kill();
    throw error;
  }

  const chain = defineChain({
    id: 31337,
    name: "Local test chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const transport = http(url);
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const test = createTestClient({ chain, transport, mode: "anvil" });

  async function confirm(hash: Hex) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return receipt;
  }

  async function newSigner(): Promise<Signer> {
    const account = privateKeyToAccount(generatePrivateKey());
    const wallet = createWalletClient({ chain, transport, account });
    await test.setBalance({ address: account.address, value: 10n ** 21n });
    return {
      account,
      wallet,
      async deploy(file, args = [], libraries = {}) {
        const { abi, bytecode } = link(artifact(file), libraries);
        const receipt = await confirm(await wallet.deployContract({ abi, bytecode, args }));
        return getAddress(receipt.contractAddress!);
      },
      async write(address, abi, functionName, args = []) {
        const { request } = await publicClient.simulateContract({
          address,
          abi,
          functionName,
          args,
          account,
        });
        await confirm(await wallet.writeContract(request));
      },
    };
  }

  const deployer = await newSigner();
  return {
    ...deployer,
    publicClient,
    newSigner,
    async read<T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) {
      return (await publicClient.readContract({ address, abi, functionName, args })) as T;
    },
    async confirm(hash) {
      await confirm(hash);
    },
    async increaseTime(seconds) {
      await test.increaseTime({ seconds });
      await test.mine({ blocks: 1 });
    },
    stop() {
      child.kill();
    },
  };
}
