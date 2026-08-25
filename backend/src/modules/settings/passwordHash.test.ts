import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './passwordHash.js';

describe('passwordHash', () => {
  it('hashes a password into a non-plaintext argon2 string', async () => {
    const hash = await hashPassword('correct-horse-battery-staple');

    expect(hash).not.toBe('correct-horse-battery-staple');
    expect(hash.startsWith('$argon2')).toBe(true);
  });

  it('verifies a matching password against its hash', async () => {
    const hash = await hashPassword('correct-horse-battery-staple');

    await expect(verifyPassword(hash, 'correct-horse-battery-staple')).resolves.toBe(true);
  });

  it('rejects a non-matching password', async () => {
    const hash = await hashPassword('correct-horse-battery-staple');

    await expect(verifyPassword(hash, 'wrong-password')).resolves.toBe(false);
  });

  it('produces different hashes for the same password (random salt)', async () => {
    const hashA = await hashPassword('same-password');
    const hashB = await hashPassword('same-password');

    expect(hashA).not.toBe(hashB);
  });

  it('returns false rather than throwing for a malformed hash', async () => {
    await expect(verifyPassword('not-an-argon2-hash', 'anything')).resolves.toBe(false);
  });
});
