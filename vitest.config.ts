import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Scenario tests advance hundreds of simulated seconds of micro-simulation;
    // the default 5 s per test is for unit tests, not for integration runs.
    testTimeout: 180_000,
    hookTimeout: 30_000,
    reporters: ['default'],
  },
});
