import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
    globalSetup: ['./globalSetup.ts'],
    // Building images + waiting for health checks is slow compared to unit tests.
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // These tests spin up the real docker-compose stack; run them one file at a
    // time to avoid two suites fighting over the same container names/ports.
    fileParallelism: false,
  },
});
