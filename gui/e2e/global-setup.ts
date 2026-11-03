import { EXTERNAL_STACK, startStack, stopStack } from './stack';

/**
 * Global setup for the Playwright e2e suite: starts a fresh, isolated agent
 * stack (empty data folder → the first spec sees the setup wizard) and returns
 * the teardown that stops it again.
 */
export default function globalSetup(): (() => void) | undefined {
  if (EXTERNAL_STACK) return undefined;
  startStack();
  return () => stopStack();
}
