import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

/**
 * Generates a cryptographically random API key (32 bytes, hex-encoded = 64 chars).
 * The plaintext is returned exactly once to the administrator and never stored.
 */
export function generateApiKey(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Hashes an API key using SHA-256. The resulting hex digest is what gets
 * persisted in `devices.apiKeyHash`. SHA-256 is appropriate here (vs argon2
 * for passwords) because API keys are high-entropy random tokens — brute
 * force is infeasible regardless of hash speed.
 */
export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/**
 * Constant-time comparison of two API key hashes. Prevents timing-based
 * side-channel attacks that could reveal partial key information
 * (Requirement 1.4, correctness property 2).
 *
 * Both inputs must be hex-encoded SHA-256 digests (64 chars). If either is
 * malformed (wrong length), returns false without leaking which one failed.
 */
export function compareApiKeyHash(candidateHash: string, storedHash: string): boolean {
  // Both should be 64-char hex strings (SHA-256 output). If lengths differ,
  // timingSafeEqual throws; handle gracefully.
  const candidateBuffer = Buffer.from(candidateHash, 'hex');
  const storedBuffer = Buffer.from(storedHash, 'hex');

  if (candidateBuffer.length !== 32 || storedBuffer.length !== 32) {
    return false;
  }

  return timingSafeEqual(candidateBuffer, storedBuffer);
}
