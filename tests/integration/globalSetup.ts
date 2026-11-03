import { composeDown, composeUp } from './composeHarness.js';

/**
 * Vitest global setup: builds and starts the isolated integration stack
 * (docker-compose.agent.yml under its own project, ports and data folder) once
 * for the whole suite — `up --wait` returns when both services are healthy —
 * and tears it down after all test files finish.
 */
export default async function setup(): Promise<() => Promise<void>> {
  await composeUp();
  return async () => {
    await composeDown();
  };
}
