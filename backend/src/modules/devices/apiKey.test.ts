import { describe, expect, it } from 'vitest';
import { compareApiKeyHash, generateApiKey, hashApiKey } from './apiKey.js';

describe('API key utilities', () => {
  describe('generateApiKey', () => {
    it('produces a 64-char hex string (32 bytes)', () => {
      const key = generateApiKey();
      expect(key).toHaveLength(64);
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    });

    it('produces unique keys on each call', () => {
      const keys = new Set(Array.from({ length: 20 }, () => generateApiKey()));
      expect(keys.size).toBe(20);
    });
  });

  describe('hashApiKey', () => {
    it('returns a 64-char hex string (SHA-256 digest)', () => {
      const hash = hashApiKey('test-key');
      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is deterministic for the same input', () => {
      const key = generateApiKey();
      expect(hashApiKey(key)).toBe(hashApiKey(key));
    });

    it('produces different hashes for different inputs', () => {
      const key1 = generateApiKey();
      const key2 = generateApiKey();
      expect(hashApiKey(key1)).not.toBe(hashApiKey(key2));
    });
  });

  describe('compareApiKeyHash (constant-time)', () => {
    it('returns true for matching hashes', () => {
      const key = generateApiKey();
      const hash = hashApiKey(key);
      const candidateHash = hashApiKey(key);
      expect(compareApiKeyHash(candidateHash, hash)).toBe(true);
    });

    it('returns false for non-matching hashes', () => {
      const hash1 = hashApiKey(generateApiKey());
      const hash2 = hashApiKey(generateApiKey());
      expect(compareApiKeyHash(hash1, hash2)).toBe(false);
    });

    it('returns false for malformed candidate (too short)', () => {
      const stored = hashApiKey(generateApiKey());
      expect(compareApiKeyHash('abcd', stored)).toBe(false);
    });

    it('returns false for malformed stored hash (too short)', () => {
      const candidate = hashApiKey(generateApiKey());
      expect(compareApiKeyHash(candidate, 'abcd')).toBe(false);
    });

    it('returns false for empty strings', () => {
      expect(compareApiKeyHash('', '')).toBe(false);
    });

    it('end-to-end: hash-then-compare simulates real lookup', () => {
      const plaintext = generateApiKey();
      const storedHash = hashApiKey(plaintext);

      // Simulate a device presenting its key at the image endpoint
      const requestHash = hashApiKey(plaintext);
      expect(compareApiKeyHash(requestHash, storedHash)).toBe(true);

      // A different key should not match
      const otherKey = generateApiKey();
      const otherHash = hashApiKey(otherKey);
      expect(compareApiKeyHash(otherHash, storedHash)).toBe(false);
    });
  });
});
