# Okean Perps SDK

TypeScript SDK for [Okean Perps](https://github.com/okeanperps/okean-perps), permissionless
perpetual markets for tokens on Robinhood Chain and Elysium. Built on [viem](https://viem.sh).

- Chain definitions for Robinhood Chain (4663) and Elysium (99901), the mainnets and the default,
  and for their testnets: Elysium Testnet (99801) and Robinhood Chain Testnet (46630).
- Contract addresses and ABIs for every chain, copied from the okean-perps repository.
- Reads: markets, tiers, pools that can launch a market, positions, liquidation prices, funding
  and vault shares.
- Transactions: open, close, margin, vault deposit and withdrawal, pool registration and market
  launch, each sent from a viem `WalletClient`.
- Typed errors for every contract revert, and plain-language messages for them.
- On the testnets: the tUSDC or tUSDG faucet and the test-token launcher's address.
- The same order, vault and pool-depth maths as the Okean Perps app, so both give the same
  numbers.

Each chain is a separate deployment with its own contracts and accounts; nothing moves between
them.

## Install

```sh
npm install @okeanperps/sdk viem
```

viem is a peer dependency. The package ships ES modules and CommonJS, with type declarations.

## Units

- **Amounts** (margin, stakes, fees, vault deposits, payouts) are integers in the margin token's
  own units. The margin token is the dollar stablecoin each chain's market factory names; read it,
  with its decimals, with `readMarginToken`, and convert with viem's `parseUnits` and
  `formatUnits`.
- **Sizes** are whole tokens with 18 decimals: positive long, negative short.
- **Prices** are margin token per whole token, with 18 decimals.
- **Vault shares** carry the margin token's decimals.
- **Times** are Unix seconds, UTC.

## Reading markets

```ts
import { createPublicClient, formatUnits, http } from "viem";
import {
  factoryAddress,
  readMarginToken,
  readMarkets,
  readTierParams,
  robinhood,
} from "@okeanperps/sdk";

const client = createPublicClient({ chain: robinhood, transport: http() });
const factory = factoryAddress(robinhood.id);

const token = await readMarginToken(client, factory);
const tiers = await readTierParams(client, factory);
console.log(
  `Guarded: up to ${tiers.guarded.maxLeverage}x, stake ${formatUnits(tiers.guarded.minCreatorStake, token.decimals)} ${token.symbol}`,
);

for (const market of await readMarkets(client, factory, token)) {
  if (!market.ok) continue;
  console.log(
    market.symbol,
    market.tier,
    market.priceStatus,
    formatUnits(market.price, 18),
    formatUnits(market.longOpenInterest, token.decimals),
  );
}
```

The same code reads Elysium with `elysium` in place of `robinhood`:

```ts
import { createPublicClient, http } from "viem";
import { elysium, factoryAddress, readMarkets } from "@okeanperps/sdk";

const client = createPublicClient({ chain: elysium, transport: http() });
const markets = await readMarkets(client, factoryAddress(elysium.id));
```

Each chain's default RPC is set on its chain object; pass your own URL to `http(url)` to use
another.

## Positions, liquidation price and funding

```ts
import { readAccount, readFunding } from "@okeanperps/sdk";

const { positions, liquidity } = await readAccount(client, factory, account);
for (const p of positions) {
  // liquidationPrice is the market's own view: null without a position.
  console.log(p.market.symbol, p.size, p.entryPrice, p.margin, p.equity, p.liquidationPrice);
}

const funding = await readFunding(client, market, account);
// ratePerHour: share of price per hour, 1e18 = 100%, positive when longs pay.
// pending: what the account owes now, positive when it pays.
```

## Trading

Writes take a viem `WalletClient` with an account and a chain. They return the transaction hash;
a revert is thrown as an `OkeanContractError`.

```ts
import { createWalletClient, custom, parseUnits } from "viem";
import {
  approveMarginToken,
  depositMargin,
  expectedFill,
  limitPrice,
  openPosition,
  previewClose,
  closePosition,
  readMarketTerms,
} from "@okeanperps/sdk";

// A browser wallet on Robinhood Chain.
const [address] = await window.ethereum.request({ method: "eth_requestAccounts" });
const wallet = createWalletClient({
  account: address,
  chain: robinhood,
  transport: custom(window.ethereum),
});

await approveMarginToken(wallet, {
  token: token.address,
  spender: market,
  amount: parseUnits("250", token.decimals),
});
await depositMargin(wallet, { market, amount: parseUnits("250", token.decimals) });

// Buy 300 tokens, accepting at most 1% worse than the price the market would fill at now.
const terms = await readMarketTerms(client, factory, market);
const limit = limitPrice(true, expectedFill(true, terms.price, terms.reference), 100n);
await openPosition(wallet, {
  market,
  side: "long",
  size: parseUnits("300", 18),
  limitPrice: limit,
});

// Close it, at most 1% worse than the simulated close.
const close = await previewClose(client, market, address, parseUnits("300", 18));
await closePosition(wallet, { market, limitPrice: close.limitPrice });
```

On a server, give the wallet a local account, for example
`privateKeyToAccount(process.env.TRADER_KEY)` from `viem/accounts`, keeping the key out of your
code.

Wait for each transaction with `client.waitForTransactionReceipt({ hash })` before the next one
that depends on it.

`previewTrade` and `positionAfter` show what a trade would do before it is sent, as the market
books it:

```ts
import { positionAfter, previewTrade, liquidationPriceFor } from "@okeanperps/sdk";

const fill = await previewTrade(client, market, address, size, limit);
const after = positionAfter({ size: 0n, entryPrice: 0n, margin, pendingFunding: 0n }, size, {
  ...fill,
  fees: fill.tradingFee + fill.skewFee,
});
const liquidation = await liquidationPriceFor(
  client,
  market,
  after.size,
  after.entryPrice,
  after.margin,
);
```

## The vault

```ts
import {
  depositLiquidity,
  readVault,
  requestWithdrawal,
  sharesForDeposit,
  withdrawLiquidity,
  withdrawalPayout,
} from "@okeanperps/sdk";

const vault = await readVault(client, factory, market, address);
const amount = parseUnits("1000", token.decimals);
console.log("shares for the deposit:", sharesForDeposit(amount, vault.figures));
await depositLiquidity(wallet, { market, amount }); // approve the market for `amount` first

const { shares } = (await readVault(client, factory, market, address)).account;
await requestWithdrawal(wallet, { market, shares });
// After vault.figures.cooldown seconds, and before the request's window closes:
console.log("payout:", withdrawalPayout(shares, vault.figures).payout);
await withdrawLiquidity(wallet, { market });
```

## Launching a market

A market launches on a Uniswap v3 pool that pairs a token with the margin token. The factory
watches a pool from its registration; each tier opens once the pool is old and deep enough.
Tiers are preset in the factory: nobody types in risk numbers.

```ts
import {
  findLaunchablePools,
  findPools,
  launchMarket,
  readTierReadiness,
  registerPool,
} from "@okeanperps/sdk";

// Pools deep enough for the Guarded tier, with the depth the factory will measure, deepest first.
const { pools } = await findLaunchablePools(client, factory, tokenAddress);
const pool = pools[0].pool;

// Registering starts the factory's watch on the pool.
if (pools[0].stage.kind === "unregistered") await registerPool(wallet, { factory, pool });

// Once registered: per tier, when it opens for this pool and why the factory refuses now.
const found = (await findPools(client, factory, tokenAddress)).find((p) => p.address === pool);
const readiness = await readTierReadiness(client, factory, pool, found.registeredAt, tiers);

// Approve the factory for the stake, then launch.
const stake = tiers.guarded.minCreatorStake;
await approveMarginToken(wallet, { token: token.address, spender: factory, amount: stake });
await launchMarket(wallet, { factory, pool, tier: "guarded", stake });
```

## Testnets

The testnets run the same contracts with test tokens, for trying Okean Perps without real funds.
They are separate from the mainnets: `chains` lists only the mainnets, `testnets` the testnets,
and each testnet chain has `testnet: true`.

| Chain              | ID    | Gas  | Margin token |
| ------------------ | ----- | ---- | ------------ |
| `elysiumTestnet`   | 99801 | HYPE | tUSDC        |
| `robinhoodTestnet` | 46630 | ETH  | tUSDG        |

Every read and write above works on them unchanged. The margin token is a test dollar token with
6 decimals and a faucet: any account can claim 25,000 of it once a day.

```ts
import { createPublicClient, createWalletClient, custom, http } from "viem";
import {
  claimFromFaucet,
  elysiumTestnet,
  factoryAddress,
  readFaucet,
  testToolsFor,
} from "@okeanperps/sdk";

const client = createPublicClient({ chain: elysiumTestnet, transport: http() });
const factory = factoryAddress(elysiumTestnet.id); // reads and writes as on mainnet

// A browser wallet on Elysium testnet.
const [address] = await window.ethereum.request({ method: "eth_requestAccounts" });
const wallet = createWalletClient({
  account: address,
  chain: elysiumTestnet,
  transport: custom(window.ethereum),
});

const { marginToken } = testToolsFor(elysiumTestnet.id); // tUSDC here, tUSDG on Robinhood Chain
const faucet = await readFaucet(client, marginToken.address, address);
if (faucet.nextClaimAt === null) {
  await claimFromFaucet(wallet); // the margin token of the testnet the wallet is on
}
```

A claim inside the cooldown throws an `OkeanContractError` named `FaucetCooldown`, whose argument
is when the next claim opens. `TestTokenLauncher` creates a test token with a pool to launch a
market on; its ABI is `testTokenLauncherAbi`. `testToolsFor` throws on a mainnet.

## Runes

On the testnets, the rune launcher runs runes-style launches that end in a perp market. Anyone
etches a rune with fixed terms; anyone mints it at the mint price, in the margin token, until the
mint cap or the end of the mint window. A rune that mints out is sealed: its pool opens with the
raise, locked for good. Once the market factory's watch period is over, its Guarded perp market
opens, and the market's creator fees go to the etcher. A rune whose window ends short of the cap
fails, and every holder can refund.

```ts
import {
  approveMarginToken,
  elysiumTestnet,
  etchRune,
  isRuneName,
  mintRune,
  mintsAllowed,
  normalizeRuneName,
  readMintsOf,
  readRune,
  runeLauncherAddress,
  runeMintCost,
  testToolsFor,
} from "@okeanperps/sdk";

const launcher = runeLauncherAddress(elysiumTestnet.id); // throws until the testnet has one
const name = normalizeRuneName("okean.perps"); // "OKEAN•PERPS"
if (!isRuneName(name)) throw new Error("not a rune name");

const now = BigInt(Math.floor(Date.now() / 1000));
await etchRune(wallet, {
  launcher,
  name,
  symbol: "OKP",
  terms: {
    amountPerMint: 1_000n * 10n ** 18n,
    mintPrice: 5_000_000n, // 5 tUSDC
    mintCap: 10_000n,
    mintStart: now,
    mintEnd: now + 86_400n,
    premineBps: 500, // 5%, at most 10%
    maxMintsPerWallet: 20n, // 0 for no limit
  },
});

const rune = await readRune(client, launcher, 1n); // status: minting, mintedOut, sealed, open, failed
const left = mintsAllowed(rune, await readMintsOf(client, launcher, 1n, address));
const { marginToken } = testToolsFor(elysiumTestnet.id);
await approveMarginToken(wallet, {
  token: marginToken.address,
  spender: launcher,
  amount: runeMintCost(rune.terms, 2n),
});
await mintRune(wallet, { launcher, runeId: 1n, count: 2n });
```

| Helper                                          | What it does                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `etchRune`                                      | Etches a rune; the name, symbol and terms are checked first                 |
| `mintRune`                                      | Buys mints; approve the launcher for `runeMintCost` first                   |
| `refundRune`                                    | For a failed rune: burns the sender's tokens and pays their mint price back |
| `sealRune`                                      | For a minted-out rune: opens its pool. Anyone may                           |
| `openRuneMarket`                                | For a sealed rune past its watch period: opens its perp market. Anyone may  |
| `claimRuneCreatorFees`                          | Sends the rune market's creator fees to the etcher. The etcher only         |
| `readRune`, `readRuneStatus`                    | A rune, its terms and status; a sealed rune's `opensAt`                     |
| `readRuneCount`, `readRuneAt`, `listRunes`      | The runes etched; `listRunes` reads newest first, a page at a time          |
| `findRuneByName`, `readMintsOf`, `mintsAllowed` | A rune by its letters; a wallet's mints and what it can still mint          |

Each helper has a `build…` form (`buildEtchRune`, `buildMintRune` and so on) that returns the call
without sending it. The name rules are the launcher's own: `isRuneName` takes 1 to 26 letters A to
Z with single `•` between words, `runeNameKey` gives the letters two names must not share, and
`isRuneSymbol` takes 1 to 6 characters with no control characters. The launcher's reverts decode
as `OkeanContractError`s, such as `NameTaken`, `RaiseTooSmall` and `WrongStatus`.

## Quantum accounts

A quantum account is a smart-contract wallet that trades on Okean Perps. Funds leave it only
with a post-quantum, hash-based signature checked on-chain; an everyday key may only trade and
provide liquidity inside the Okean markets the account allows, within a daily cap. The daily cap
limits new deposits; money already in markets can still be lost through trades made with the
everyday key. Quantum accounts run on the testnets only for now. The account protects the funds
held in it; the chains themselves still use ordinary elliptic-curve keys.

The signature scheme, OQA1, signs with one-time keys (WOTS+, w = 16, 67 chains) that are the 1024
leaves of a Merkle tree; the account stores the tree's root and public seed and accepts each leaf
once, in order. Every tree comes from one master secret, made on the user's device and never sent
anywhere: `quantumKeysFor(master, chainId, rotation)` derives a separate tree for each chain and
each rotation, so no one-time key is ever shared. Whoever holds the master secret can move the
account's funds.

```ts
import {
  adoptQuantumAccount,
  createQuantumAccount,
  everyday,
  executeQuantum,
  indexedDbPendingStore,
  indexedDbTreeCache,
  loadQuantumTree,
  newQuantumMaster,
  quantumKeysFor,
  resendPending,
} from "@okeanperps/sdk";
import { encodeFunctionData, erc20Abi } from "viem";

// One master secret for every chain; keep it secret and backed up.
const master = newQuantumMaster();

// The tree for this chain: about 1.1 million hashes the first time, with progress from 0 to 1 for
// a progress bar; from the browser's cache afterwards.
const cache = indexedDbTreeCache();
const keys = quantumKeysFor(master, wallet.chain.id, 0);
const tree = await loadQuantumTree(keys, { cache, onProgress: (done) => showProgress(done) });

// One account per tree: the factory's address for it. If someone created it first with another
// everyday key or cap, this throws a QuantumAccountDifferencesError (see below).
const { account } = await createQuantumAccount(wallet, client, {
  factory,
  everydayKey,
  tree,
  dailyCap: 1_000_000_000n,
});

// Later, or on another device: the account's current keys, refused unless they are this
// secret's for this chain and the account is the one the factory makes for its first tree.
const adopted = await adoptQuantumAccount(client, { account, master, factory });
const current = await loadQuantumTree(adopted, { cache });

// Anything, including moving funds out: signed with the account's next leaf, read from the chain.
// `gas` is the inner call's gas, which the account guarantees and signs: at most the account's
// MAX_CALL_GAS and half the block gas limit, less the account's 40,000 overhead.
const pending = indexedDbPendingStore();
await executeQuantum(wallet, client, {
  account,
  tree: current,
  pending,
  call: {
    target: marginToken,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }),
    gas: 100_000n,
  },
});

// A message that has not landed yet: send exactly it again. Anyone may send it.
await resendPending(wallet, client, { account, pending });

// Inside allowed Okean markets, from the everyday key's wallet.
await everyday(everydayWallet, { account, target: market, data: depositMarginCall });
```

A one-time key that signs two different messages can be forged, so `executeQuantum` and
`rotateQuantumAccount` take a required pending store, and no signature leaves the process before
it is stored. They read the account's `nextLeaf`, root and public seed at one block, then:

1. Reserve the leaf for the call (target, value, gas and data) with `add`, insert-if-absent,
   under a new random `owner` id. If the leaf already holds a signed message for the same call,
   it is sent again exactly as stored; another writer's reservation for the same call that was
   never signed is finished (the signature is the same); a different call is refused with a
   `PendingMessageError`.
2. Run every check before anything is signed, at the same block: the gas within the bounds above
   and, at the last leaf, the rotate rules below, including the account's `hadRoot` and
   `hadPubSeed`. Unless `simulate: false` is given, the inner call is also run alone with
   `eth_call` from the account (its target, value, data and gas), never `execute` with a
   signature; if it would fail, a `QuantumSimulationError` is thrown. A failed check drops the
   reservation only if it is this writer's own and still unsigned; another writer's reservation
   is left for it to finish. No signature exists, and the key stays unused.
3. Sign, then write the signed message with `replace`, only if the leaf still holds exactly the
   reservation it was signed for, and send it. If anything else is there now, the signature is
   discarded and a `QuantumReservationLostError` is thrown without sending; its `current` is what
   the leaf holds, and a signed message there is sent with `resendPending`.

A stored message passed these checks, so while its leaf is live it can land, and there is never a
reason to sign another. `resendPending` sends a stored message again; a leaf that is reserved but
was never signed is finished by calling `executeQuantum` with the same call.

Pending stores reserve with `add`, which fails with a `StoreKeyExistsError` instead of replacing
what a leaf holds. Every later write is `replace(key, expected, value)`, a compare-and-set: it
writes `value` (or removes the entry when `value` is undefined) only if the key still holds an
entry equal to `expected` field by field (`sameEntry`), and resolves whether it did. So the one
signature per leaf rests on the store, not on the locks. `indexedDbPendingStore` keeps messages
across visits, with `add` and with `replace` in one IndexedDB `readwrite` transaction, and
`memoryPendingStore` keeps them in one process. A custom store needs `get`, `add`, `replace` and
`delete`, and must make `add` and `replace` atomic: no other write between the read and the
write. Processes that share an account must share one pending store.

`executeQuantum`, `rotateQuantumAccount` and `resendPending` each hold the account's lock from
reading it through signing and storing to sending: always an in-process lock per chain and
account, so calls in one script or page take turns, and also `navigator.locks` (named by
`quantumLockName(chainId, account)`) where it exists, so the tabs and workers of one site take
turns too. The locks and the pending store cover one device: sign from one browser or device at a
time.

The last leaf, 1023, signs only a plain `rotate()` (the account itself, no value, nothing but the
call) with at least `ROTATE_GAS` (100,000) to a non-zero root and a public seed the account has
never had, as the account checks it; `signQuantumCall` needs the account's `hadRoot` and
`hadPubSeed` for them (`readRotateHistory`) to sign it. `rotateQuantumAccount` moves the account
to the tree the master secret derives for the next rotation, and refuses any other, a zero root,
or a root or public seed the account has had. Rotate well before the last key. An account keeps the address of its first tree, so adopting a rotated account reads
that tree's root from the factory's `AccountCreated` log; give `fromBlock` (the factory's deploy
block) where the RPC limits how far back logs are searched. Roots and public seeds are compared
and stored in lowercase.

Anyone can create the account of a tree once its root and public seed are public, with an everyday
key and daily cap of their choosing. `createQuantumAccount` compares the account's everyday key and
daily cap with those asked for and throws a `QuantumAccountDifferencesError` (its `created` holds
the account and the `differences`) on any difference, unless it is called with
`acceptDifferences: true`. On such an account, sign `setEverydayKeyCall(account, key)` and
`setDailyCapCall(account, cap)` with `executeQuantum` before any `allowMarket`, so a stranger's
everyday key never reaches a market. Do not show an account's predicted address as a deposit
address before the account exists.

Building a tree takes about 17 to 20 seconds in Node on a current laptop processor; the time is
all keccak256. `loadQuantumTree` builds it once per tree, in slices that give the page's thread
back, and keeps its public part in the cache: every chain end, leaf and node (about 2.3 MB), never
a secret. Later loads read it back and check it in well under a second: the leaves and nodes must
follow from the stored chain ends up to the stored root, and the secret seed must give the chain
ends of leaf 0 and of one leaf picked at random. A stored tree that fails is dropped and built
again. Signing then hashes only the signed leaf's chains, and every signature is checked against
the root before it is sent: about 20 ms in all.

`indexedDbTreeCache` keeps trees in the browser across visits; `memoryTreeCache` keeps them for
one session or a script. Trees are kept by their public seed, one per chain and rotation;
`forgetQuantumTree` drops an old one after a rotation. `buildQuantumTree` and
`buildQuantumTreeAsync` build without a cache, for a worker for example.

The lower-level pieces are exported too: `quantumDigest` (what execute() signs: chain, account,
root, leaf, target, value, gas and data), `oqa1Sign`, `oqa1Verify`, `oqa1AuthPath`, `encodePqSig`
and `decodePqSig`. The test vectors in `test/fixtures/oqa1-vectors.json` (a fixed master secret
given as its label, the derivation, the root, three leaves with their digests, signatures,
authentication paths and encoded pqSig) are the reference both the SDK and the account contract
check; `npm run vectors` writes them again.

## Errors

```ts
import { describeError, isOkeanError } from "@okeanperps/sdk";

try {
  await openPosition(wallet, { market, side: "long", size, limitPrice: limit });
} catch (error) {
  if (isOkeanError(error, "InsufficientMargin")) {
    const [needed, held] = error.args; // typed from the contract's ABI
  }
  console.log(describeError(error, token)); // plain words, amounts in the margin token's units
}
```

`toOkeanError` turns any viem error carrying a revert into an `OkeanContractError`, and returns
null for anything else.

## Transactions without the helpers

Every write has a `build…` twin that returns the contract call, for viem's `simulateContract`,
`writeContract` or `encodeFunctionData`, or for a wallet library of your choice:

```ts
import { buildOpenPosition } from "@okeanperps/sdk";

const call = buildOpenPosition({ market, side: "short", size, limitPrice: limit });
const { request } = await client.simulateContract({ ...call, account: address });
```

## Contracts and addresses

`deployments`, `deploymentFor(chainId)` and `factoryAddress(chainId)` hold each chain's addresses;
a testnet's deployment also has `testTools`, which `testToolsFor(chainId)` returns. On the chains
that have one (the testnets for now), `quantumFactoryAddress(chainId)` is the quantum account
factory, the `factory` the quantum account functions take. The ABIs are
exported as `marketFactoryAbi`, `perpMarketAbi`, `poolTwapAdapterAbi` and the Uniswap v3
interfaces the factory reads; `marketAbi` and `factoryAbi` add the margin token's errors. On the
testnets, `faucetTokenAbi` is the test dollar token's and `testTokenLauncherAbi` the launcher's;
`runeLauncherAbi` is the rune launcher's (`runeAbi` adds the margin token's errors), and
`runeLauncherAddress(chainId)` its address once the testnet's deployment lists it.

The okean-perps repository is the only source of these. `scripts/sync-contracts.mjs` copies them
into `src/generated/`, and CI fails when the copies differ from that repository's `main`:

```sh
# In an okean-perps checkout: (cd contracts && forge build)
npm run sync -- --source ../okean-perps
npm run sync:check -- --source ../okean-perps
```

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

Integration tests run the real contracts on a local [anvil](https://getfoundry.sh) chain. They
need Foundry and an okean-perps checkout with its contracts built:

```sh
OKEAN_PERPS_DIR=../okean-perps npm run test:int
```

## Releasing

1. Bump `version` in `package.json` on `dev`.
2. Release `dev` to `main`.
3. Publish a GitHub release whose tag is `v` and that version (`v0.2.0` for `0.2.0`), on a
   commit on `main`. The `publish.yml` workflow checks the tag and the commit, runs the
   contracts sync check, lint, typecheck, tests and build, and stages the version on npm with
   trusted publishing: no npm token, with provenance.
4. Approve the staged version on npmjs.com (Staged Packages, with 2FA). Until then it is not
   installable.

## License

[MIT](LICENSE)
