import { describe, expect, it } from 'vitest';
import { DecryptionError, decryptPayload, encryptPayload, isEncryptionParams } from './crypto.js';

const plaintext = new TextEncoder().encode('the quick brown fox — 🦊 — jumps');

describe('encryptPayload / decryptPayload', () => {
  it('round-trips a payload with the correct passphrase', () => {
    const { ciphertext, params } = encryptPayload(plaintext, 'correct horse battery');
    const recovered = decryptPayload(ciphertext, params, 'correct horse battery');
    expect(Buffer.from(recovered)).toEqual(Buffer.from(plaintext));
  });

  it('records well-formed, forward-compatible params', () => {
    const { params } = encryptPayload(plaintext, 'pw');
    expect(params.kdf).toBe('scrypt');
    expect(params.cipher).toBe('aes-256-gcm');
    expect(isEncryptionParams(params)).toBe(true);
    // Salt + IV are base64 and present.
    expect(Buffer.from(params.salt, 'base64').length).toBe(16);
    expect(Buffer.from(params.iv, 'base64').length).toBe(12);
  });

  it('uses a fresh salt + IV each call (same input → different ciphertext)', () => {
    const a = encryptPayload(plaintext, 'pw');
    const b = encryptPayload(plaintext, 'pw');
    expect(a.params.salt).not.toBe(b.params.salt);
    expect(a.params.iv).not.toBe(b.params.iv);
    expect(Buffer.from(a.ciphertext)).not.toEqual(Buffer.from(b.ciphertext));
  });

  it('fails to encrypt with an empty passphrase', () => {
    expect(() => encryptPayload(plaintext, '')).toThrow(/non-empty passphrase/i);
  });

  it('throws DecryptionError on a wrong passphrase', () => {
    const { ciphertext, params } = encryptPayload(plaintext, 'right');
    expect(() => decryptPayload(ciphertext, params, 'wrong')).toThrow(DecryptionError);
  });

  it('throws DecryptionError on tampered ciphertext', () => {
    const { ciphertext, params } = encryptPayload(plaintext, 'pw');
    const tampered = new Uint8Array(ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    expect(() => decryptPayload(tampered, params, 'pw')).toThrow(DecryptionError);
  });

  it('throws DecryptionError on an empty passphrase at decrypt time', () => {
    const { ciphertext, params } = encryptPayload(plaintext, 'pw');
    expect(() => decryptPayload(ciphertext, params, '')).toThrow(DecryptionError);
  });

  it('isEncryptionParams rejects malformed shapes', () => {
    expect(isEncryptionParams(null)).toBe(false);
    expect(isEncryptionParams({})).toBe(false);
    expect(isEncryptionParams({ kdf: 'scrypt', cipher: 'aes-256-gcm' })).toBe(false);
    expect(
      isEncryptionParams({
        kdf: 'bcrypt',
        cipher: 'aes-256-gcm',
        scrypt: { N: 1, r: 1, p: 1 },
        salt: 'x',
        iv: 'y',
        authTag: 'z',
      }),
    ).toBe(false);
  });
});
