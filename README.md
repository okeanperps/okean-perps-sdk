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
a testnet's deployment also has `testTools`, which `testToolsFor(chainId)` returns. The ABIs are
exported as `marketFactoryAbi`, `perpMarketAbi`, `poolTwapAdapterAbi` and the Uniswap v3
interfaces the factory reads; `marketAbi` and `factoryAbi` add the margin token's errors. On the
testnets, `faucetTokenAbi` is the test dollar token's and `testTokenLauncherAbi` the launcher's.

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

## License

[MIT](LICENSE)
