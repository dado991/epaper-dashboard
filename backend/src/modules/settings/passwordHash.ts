import * as argon2 from 'argon2';

/**
 * Hashes a plaintext password using argon2id (argon2's default and
 * recommended variant). The resulting string embeds the algorithm, version,
 * and parameters, so it is self-describing and safe to store directly in
 * `settings.adminPasswordHash`.
 */
export async function hashPassword(plaintext: string): Promise<string> {
  return argon2.hash(plaintext);
}

/**
 * Verifies a plaintext password against a previously generated argon2 hash.
 * Returns `false` (rather than throwing) for a malformed/foreign hash, so
 * callers can treat any non-match uniformly.
 */
export async function verifyPassword(hash: string, plaintext: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plaintext);
  } catch {
    return false;
  }
}
