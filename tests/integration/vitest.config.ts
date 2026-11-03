import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
    globalSetup: ['./globalSetup.ts'],
    // Building images + waiting for health checks is slow compared to unit tests.
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // All files share one isolated agent stack (see composeHarness.ts) and its
    // single admin account/DB; run them one at a time so they don't interleave.
    fileParallelism: false,
  },
});
