import { defineConfig } from "vitest/config";

// Integration tests: the real contracts on a local anvil chain. Needs Foundry, and the contracts
// built in an okean-perps checkout, named by OKEAN_CONTRACTS_OUT (or OKEAN_PERPS_DIR).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/integration/**/*.int.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
