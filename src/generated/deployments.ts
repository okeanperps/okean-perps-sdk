// Copied from the okean-perps repository by scripts/sync-contracts.mjs. Do not edit by hand:
// run `npm run sync` instead.

export const deployments = {
  4663: {
    "chainId": 4663,
    "deployBlock": 130727653,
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
  99801: {
    "chainId": 99801,
    "deployBlock": 34769282,
    "contracts": {
      "MarketFactory": "0xB9CEd4096Ff7a6703A49CF5e6Df1CF7dCb40D443",
      "MarketDeployer": "0xCb223d87109A9C91Ec148604071C1A6E67770690",
      "QuantumAccountFactory": "0x225d3f8670D52F201388929b318A924f5096C8D3"
    },
    "external": {
      "UniswapV3Factory": "0x99b44c12bDB596043c92d656022c36536D9bF085"
    },
    "testTools": {
      "marginToken": {
        "symbol": "tUSDC",
        "address": "0x30a07e65cebCF7aFCc9aFEB0Bdb20d89682aD7D7"
      },
      "TestTokenLauncher": "0x265533EcEC98c65a9eCE920F3Eb8297B0a2d321C",
      "RuneLauncher": "0xFd008579515548B1860D6aB1C6806D9E4b7c86E3"
    }
  },
  46630: {
    "chainId": 46630,
    "deployBlock": 162229704,
    "contracts": {
      "MarketFactory": "0xB9CEd4096Ff7a6703A49CF5e6Df1CF7dCb40D443",
      "MarketDeployer": "0xCb223d87109A9C91Ec148604071C1A6E67770690",
      "QuantumAccountFactory": "0x225d3f8670D52F201388929b318A924f5096C8D3"
    },
    "external": {
      "UniswapV3Factory": "0x99b44c12bDB596043c92d656022c36536D9bF085"
    },
    "testTools": {
      "marginToken": {
        "symbol": "tUSDG",
        "address": "0x30a07e65cebCF7aFCc9aFEB0Bdb20d89682aD7D7"
      },
      "TestTokenLauncher": "0x265533EcEC98c65a9eCE920F3Eb8297B0a2d321C",
      "RuneLauncher": "0xc2F290f60192AE71e7c5f8B44B695eBA813bab7a"
    }
  },
} as const;
