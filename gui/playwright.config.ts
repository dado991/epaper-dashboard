import { defineConfig } from '@playwright/test';
import { BASE_URL } from './e2e/stack';

/**
 * E2E suite against an isolated agent compose stack (see e2e/stack.ts): the
 * backend container serves the built GUI and API on one port, with the real
 * render service behind it. Specs share one stack and run serially in file
 * order — setup-and-devices first, since it expects the setup wizard.
 */
export default defineConfig({
  globalSetup: './e2e/global-setup.ts',
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
  },
});
