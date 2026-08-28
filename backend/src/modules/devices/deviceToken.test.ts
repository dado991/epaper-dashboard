import { describe, expect, it } from 'vitest';
import { compareDeviceTokenHash, generateDeviceToken, hashDeviceToken } from './deviceToken.js';

describe('Device token utilities', () => {
  describe('generateDeviceToken', () => {
    it('produces a 64-char hex string (32 bytes)', () => {
      const token = generateDeviceToken();
      expect(token).toHaveLength(64);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('produces unique tokens on each call', () => {
      const tokens = new Set(Array.from({ length: 20 }, () => generateDeviceToken()));
      expect(tokens.size).toBe(20);
    });
  });

  describe('hashDeviceToken', () => {
    it('returns a 64-char hex string (SHA-256 digest)', () => {
      const hash = hashDeviceToken('test-token');
      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is deterministic for the same input', () => {
      const token = generateDeviceToken();
      expect(hashDeviceToken(token)).toBe(hashDeviceToken(token));
    });

    it('produces different hashes for different inputs', () => {
      const token1 = generateDeviceToken();
      const token2 = generateDeviceToken();
      expect(hashDeviceToken(token1)).not.toBe(hashDeviceToken(token2));
    });
  });

  describe('compareDeviceTokenHash (constant-time)', () => {
    it('returns true for matching hashes', () => {
      const token = generateDeviceToken();
      const hash = hashDeviceToken(token);
      const candidateHash = hashDeviceToken(token);
      expect(compareDeviceTokenHash(candidateHash, hash)).toBe(true);
    });

    it('returns false for non-matching hashes', () => {
      const hash1 = hashDeviceToken(generateDeviceToken());
      const hash2 = hashDeviceToken(generateDeviceToken());
      expect(compareDeviceTokenHash(hash1, hash2)).toBe(false);
    });

    it('returns false for malformed candidate (too short)', () => {
      const stored = hashDeviceToken(generateDeviceToken());
      expect(compareDeviceTokenHash('abcd', stored)).toBe(false);
    });

    it('returns false for malformed stored hash (too short)', () => {
      const candidate = hashDeviceToken(generateDeviceToken());
      expect(compareDeviceTokenHash(candidate, 'abcd')).toBe(false);
    });

    it('returns false for empty strings', () => {
      expect(compareDeviceTokenHash('', '')).toBe(false);
    });

    it('end-to-end: hash-then-compare simulates real lookup', () => {
      const plaintext = generateDeviceToken();
      const storedHash = hashDeviceToken(plaintext);

      // Simulate a device presenting its token at the image endpoint
      const requestHash = hashDeviceToken(plaintext);
      expect(compareDeviceTokenHash(requestHash, storedHash)).toBe(true);

      // A different token should not match
      const otherToken = generateDeviceToken();
      const otherHash = hashDeviceToken(otherToken);
      expect(compareDeviceTokenHash(otherHash, storedHash)).toBe(false);
    });
  });
});
