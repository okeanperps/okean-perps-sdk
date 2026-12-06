// Copied from the okean-perps repository by scripts/sync-contracts.mjs. Do not edit by hand:
// run `npm run sync` instead.

export const deployments = {
  4663: {
    "chainId": 4663,
    "deployBlock": 26564639,
    "contracts": {
      "MarketFactory": "0x1a8149d35BffF444563951364D1DF6BE738BB1F0",
      "MarketDeployer": "0x306B000AF51AbF3F229b9669C9B691340b63ef2A"
    },
    "external": {
      "UniswapV3Factory": "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA"
    }
  },
  99901: {
    "chainId": 99901,
    "deployBlock": 17174207,
    "contracts": {
      "MarketFactory": "0x16FC5043D8f76D561ff221398f94639a7df81Fbf",
      "MarketDeployer": "0x5E9aEf138E6b94502550458Dc3522C23e0cA862F"
    },
    "external": {
      "UniswapV3Factory": "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f"
    }
  },
} as const;
