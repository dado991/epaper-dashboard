/**
 * Passphrase-based payload encryption for the `encrypt` backup mode.
 *
 * The `encrypt` {@link import('./secrets.js').SecretMode} keeps every secret in
 * the backup but makes the archive useless without a passphrase. Rather than
 * encrypting each JSON file individually, the exporter serializes the whole
 * logical payload (the `data/*.json` files + the widget-image assets) into one
 * inner "payload blob", encrypts that blob here, and stores the ciphertext as a
 * single archive entry. The manifest records the {@link EncryptionParams} (KDF
 * + cipher parameters, but never the passphrase or key) so a restore can derive
 * the same key and decrypt.
 *
 * Scheme (Node's built-in `crypto`, no extra dependency):
 *   - KDF: scrypt(passphrase, salt, 32) → a 256-bit key. Salt is 16 random
 *     bytes, unique per backup.
 *   - Cipher: AES-256-GCM with a 12-byte random IV. GCM authenticates the
 *     ciphertext, so a wrong passphrase or any tampering fails decryption
 *     cleanly (the auth-tag check throws) instead of yielding garbage.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** The only supported KDF identifier (recorded in the manifest for forward-compat). */
export const KDF_ID = 'scrypt' as const;

/** The only supported cipher identifier. */
export const CIPHER_ID = 'aes-256-gcm' as const;

/** scrypt cost parameters. Defaults match Node's own defaults; recorded so a
 * future tuning does not break old backups. */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

const KEY_LENGTH = 32; // AES-256
const SALT_LENGTH = 16;
const IV_LENGTH = 12; // GCM standard nonce size
const AUTH_TAG_LENGTH = 16;

/**
 * The encryption parameters recorded in the manifest for an `encrypt`-mode
 * backup. Everything needed to re-derive the key and decrypt EXCEPT the
 * passphrase (which only the operator holds). All byte values are base64.
 */
export interface EncryptionParams {
  kdf: typeof KDF_ID;
  cipher: typeof CIPHER_ID;
  /** scrypt cost parameters, recorded so old backups stay decryptable. */
  scrypt: { N: number; r: number; p: number };
  /** base64 KDF salt (unique per backup). */
  salt: string;
  /** base64 cipher IV / nonce. */
  iv: string;
  /** base64 GCM authentication tag. */
  authTag: string;
}

/** The result of {@link encryptPayload}: ciphertext bytes + the manifest params. */
export interface EncryptResult {
  ciphertext: Uint8Array;
  params: EncryptionParams;
}

/** Derives the 256-bit key from a passphrase + salt via scrypt. */
function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    // scrypt needs a higher maxmem than the default to allow these cost params.
    maxmem: 128 * SCRYPT_N * SCRYPT_R * 2,
  });
}

/**
 * Encrypts `plaintext` with a passphrase using scrypt + AES-256-GCM. Generates
 * a fresh random salt and IV per call, so encrypting the same payload twice
 * yields different ciphertext. Returns the ciphertext plus the
 * {@link EncryptionParams} to record in the manifest.
 *
 * @throws when `passphrase` is empty — an empty passphrase offers no protection
 *         and almost always indicates a caller bug.
 */
export function encryptPayload(plaintext: Uint8Array, passphrase: string): EncryptResult {
  if (passphrase.length === 0) {
    throw new Error('A non-empty passphrase is required to encrypt a backup.');
  }
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const key = deriveKey(passphrase, salt);

  const cipher = createCipheriv(CIPHER_ID, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: new Uint8Array(ciphertext),
    params: {
      kdf: KDF_ID,
      cipher: CIPHER_ID,
      scrypt: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    },
  };
}

/** Narrowing guard for the manifest `encryption` block. */
export function isEncryptionParams(value: unknown): value is EncryptionParams {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  if (p.kdf !== KDF_ID || p.cipher !== CIPHER_ID) return false;
  if (typeof p.salt !== 'string' || typeof p.iv !== 'string' || typeof p.authTag !== 'string') {
    return false;
  }
  const s = p.scrypt as Record<string, unknown> | undefined;
  if (!s || typeof s.N !== 'number' || typeof s.r !== 'number' || typeof s.p !== 'number') {
    return false;
  }
  return true;
}

/**
 * Error thrown when decryption fails — a wrong passphrase, tampered ciphertext,
 * or malformed parameters. Carries a stable, secret-free message so the restore
 * engine can surface "wrong passphrase" to the operator without leaking data.
 */
export class DecryptionError extends Error {
  constructor(message = 'Could not decrypt the backup — wrong passphrase or corrupted archive.') {
    super(message);
    this.name = 'DecryptionError';
  }
}

/**
 * Decrypts a ciphertext produced by {@link encryptPayload} using the recorded
 * {@link EncryptionParams} and the operator's passphrase. The GCM auth-tag
 * check makes a wrong passphrase or any tampering fail with a
 * {@link DecryptionError} rather than returning corrupt bytes.
 */
export function decryptPayload(
  ciphertext: Uint8Array,
  params: EncryptionParams,
  passphrase: string,
): Uint8Array {
  if (passphrase.length === 0) {
    throw new DecryptionError('A passphrase is required to decrypt this backup.');
  }
  let salt: Buffer;
  let iv: Buffer;
  let authTag: Buffer;
  try {
    salt = Buffer.from(params.salt, 'base64');
    iv = Buffer.from(params.iv, 'base64');
    authTag = Buffer.from(params.authTag, 'base64');
  } catch {
    throw new DecryptionError();
  }

  try {
    const key = scryptSync(passphrase, salt, KEY_LENGTH, {
      N: params.scrypt.N,
      r: params.scrypt.r,
      p: params.scrypt.p,
      maxmem: 128 * params.scrypt.N * params.scrypt.r * 2,
    });
    const decipher = createDecipheriv(CIPHER_ID, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return new Uint8Array(plaintext);
  } catch {
    // Any failure here (bad tag, bad key length, bad params) is a decryption
    // failure from the operator's point of view.
    throw new DecryptionError();
  }
}
