/**
 * Copies the contract ABIs and deployment addresses from the okean-perps repository, which stays
 * their only source, into src/generated/. With --check it writes nothing and fails when the copies
 * here differ from what the source holds now.
 *
 *   node scripts/sync-contracts.mjs --source <okean-perps checkout> [--contracts-out <dir>] [--check]
 *
 * The ABIs come from the Foundry build output (`forge build` in the checkout's contracts/ first);
 * --contracts-out points elsewhere when that output was written to another folder. OKEAN_PERPS_DIR
 * and OKEAN_CONTRACTS_OUT stand in for the two flags.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAddress, isAddress } from "viem";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generated = join(root, "src", "generated");

/** The mainnets this SDK serves, by chain id. */
const MAINNET_IDS = [4663, 99901];

/**
 * The testnets this SDK serves: each one's test dollar token (its margin token, with a faucet) as
 * its deployments file names it, and the token's symbol.
 */
const TESTNETS = [
  { chainId: 99801, token: "TestUSDC", symbol: "tUSDC" },
  { chainId: 46630, token: "TestUSDG", symbol: "tUSDG" },
];

const CHAIN_IDS = [...MAINNET_IDS, ...TESTNETS.map((t) => t.chainId)];

/** Each exported ABI: its name here, the Foundry artifact, and which items to keep. */
const ABIS = [
  { name: "marketFactoryAbi", artifact: "MarketFactory" },
  { name: "perpMarketAbi", artifact: "PerpMarket" },
  { name: "poolTwapAdapterAbi", artifact: "PoolTwapAdapter" },
  { name: "uniswapV3FactoryAbi", artifact: "IUniswapV3Factory" },
  { name: "uniswapV3PoolLaunchAbi", artifact: "IUniswapV3PoolLaunch" },
  { name: "uniswapV3PoolTicksAbi", artifact: "IUniswapV3PoolTicks" },
  {
    // The standard token errors a margin-token transfer can revert with, from the test stablecoin
    // that implements them; its own faucet error is left out.
    name: "erc20ErrorsAbi",
    artifact: "TestUSDC",
    keep: (item) => item.type === "error" && item.name.startsWith("ERC20"),
  },
  // Testnets only: the test dollar token with its faucet (tUSDG is the same contract under
  // another name), and the test-token launcher.
  { name: "faucetTokenAbi", artifact: "TestUSDC" },
  { name: "testTokenLauncherAbi", artifact: "TestTokenLauncher" },
  // Testnets only: the rune launcher, for runes-style launches that end in a perp market.
  { name: "runeLauncherAbi", artifact: "RuneLauncher" },
];

const HEADER =
  "// Copied from the okean-perps repository by scripts/sync-contracts.mjs. Do not edit by hand:\n" +
  "// run `npm run sync` instead.\n";

function fail(message) {
  process.stderr.write(`sync-contracts: ${message}\n`);
  process.exit(1);
}

function readJson(path) {
  if (!existsSync(path)) fail(`${path} not found`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function abisFile(outDir) {
  const parts = ABIS.map(({ name, artifact, keep }) => {
    const json = readJson(join(outDir, `${artifact}.sol`, `${artifact}.json`));
    if (!Array.isArray(json.abi)) fail(`${artifact} has no ABI`);
    const abi = keep ? json.abi.filter(keep) : json.abi;
    return `export const ${name} = ${JSON.stringify(abi, null, 2)} as const;\n`;
  });
  return `${HEADER}\n${parts.join("\n")}`;
}

function address(value, where) {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    fail(`${where} is not an address`);
  }
  return getAddress(value);
}

/** One chain's deployments file, checked and reduced to what the SDK serves. */
function deployment(sourceDir, chainId) {
  const file = readJson(join(sourceDir, "deployments", `${chainId}.json`));
  if (file.chainId !== chainId) fail(`deployments/${chainId}.json is for chain ${file.chainId}`);
  if (!Number.isInteger(file.deployBlock) || file.deployBlock < 0) {
    fail(`deployments/${chainId}.json has no deploy block`);
  }
  const where = `deployments/${chainId}.json`;
  const testnet = TESTNETS.find((t) => t.chainId === chainId);
  const testTools = testnet && {
    testTools: {
      marginToken: {
        symbol: testnet.symbol,
        address: address(file.contracts?.[testnet.token], `${where} contracts.${testnet.token}`),
      },
      TestTokenLauncher: address(
        file.contracts?.TestTokenLauncher,
        `${where} contracts.TestTokenLauncher`,
      ),
      // The rune launcher, once the testnet's file lists one.
      ...(file.contracts?.RuneLauncher !== undefined && {
        RuneLauncher: address(file.contracts.RuneLauncher, `${where} contracts.RuneLauncher`),
      }),
    },
  };
  // The quantum account factory, on the chains whose file lists one.
  const quantum = file.contracts?.QuantumAccountFactory !== undefined && {
    QuantumAccountFactory: address(
      file.contracts.QuantumAccountFactory,
      `${where} contracts.QuantumAccountFactory`,
    ),
  };
  return {
    chainId,
    deployBlock: file.deployBlock,
    contracts: {
      MarketFactory: address(file.contracts?.MarketFactory, `${where} contracts.MarketFactory`),
      MarketDeployer: address(file.contracts?.MarketDeployer, `${where} contracts.MarketDeployer`),
      ...quantum,
    },
    external: {
      UniswapV3Factory: address(
        file.external?.UniswapV3Factory,
        `${where} external.UniswapV3Factory`,
      ),
    },
    ...testTools,
  };
}

function deploymentsFile(sourceDir) {
  const entries = CHAIN_IDS.map(
    (id) =>
      `  ${id}: ${JSON.stringify(deployment(sourceDir, id), null, 2).replace(/\n/g, "\n  ")},`,
  );
  return `${HEADER}\nexport const deployments = {\n${entries.join("\n")}\n} as const;\n`;
}

const { values } = parseArgs({
  options: {
    source: { type: "string" },
    "contracts-out": { type: "string" },
    check: { type: "boolean", default: false },
  },
});
const source = values.source ?? process.env.OKEAN_PERPS_DIR;
if (!source) fail("give the okean-perps checkout with --source or OKEAN_PERPS_DIR");
const sourceDir = resolve(source);
const outDir = resolve(
  values["contracts-out"] ?? process.env.OKEAN_CONTRACTS_OUT ?? join(sourceDir, "contracts", "out"),
);

const files = {
  "abis.ts": abisFile(outDir),
  "deployments.ts": deploymentsFile(sourceDir),
};

if (values.check) {
  const stale = Object.entries(files).filter(([name, text]) => {
    const path = join(generated, name);
    return !existsSync(path) || readFileSync(path, "utf8") !== text;
  });
  if (stale.length > 0) {
    fail(
      `src/generated/${stale.map(([name]) => name).join(", src/generated/")} differ from the ` +
        "okean-perps repository. Run `npm run sync` and commit the result.",
    );
  }
  process.stdout.write("sync-contracts: ABIs and deployments match the okean-perps repository.\n");
} else {
  mkdirSync(generated, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(generated, name), text);
  process.stdout.write(`sync-contracts: wrote src/generated/${Object.keys(files).join(", ")}.\n`);
}
