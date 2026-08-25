import { composeDown, composeUp, waitForHealthy } from './composeHarness.js';

/**
 * Vitest global setup: builds and starts the full docker-compose stack once for
 * the whole integration suite, waits for both services to report healthy, and
 * tears the stack down (including volumes) after all test files finish.
 */
export default async function setup(): Promise<() => Promise<void>> {
  await composeUp();
  await waitForHealthy('backend');
  await waitForHealthy('render');

  return async () => {
    await composeDown();
  };
}
