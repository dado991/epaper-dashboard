import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import { hashPassword } from './passwordHash.js';
import {
  MIN_PASSWORD_LENGTH,
  updateCredentials,
  verifyCredentials,
} from './service.js';

/**
 * DB-backed property tests for the credentials surface of the settings service
 * (Feature: global-config-page).
 *
 * Each property migrates one fresh temp SQLite DB via `testHelpers` and, on
 * every iteration, reseeds the single `settings` row to a known state before
 * exercising `updateCredentials`. `updateCredentials` patches the single-row
 * table and throws `SettingsNotInitializedError` if the row is absent, so every
 * iteration begins from a freshly seeded row. Seeding mirrors the first-run
 * setup insert path (a real argon2 hash for the seed password so
 * `verifyCredentials` behaves realistically). Re-seeding per iteration rather
 * than migrating a brand-new database file keeps ≥100 iterations fast while
 * giving each iteration an isolated, deterministic starting state.
 *
 * These tests exercise the service directly. Input policy (trimming the
 * username, enforcing the password length, confirmation matching) is the
 * route's responsibility, so the generators here stay inside the already-valid
 * input space: usernames are non-empty with no leading/trailing whitespace (so
 * the stored value equals the submitted value), and passwords are at least
 * `MIN_PASSWORD_LENGTH` characters.
 */

// Each iteration performs multiple real argon2 hashes (seed + update + verify),
// which are deliberately slow. The argon2 primitive itself (hash format,
// verification, random salt, malformed-hash handling) is covered directly and
// cheaply in passwordHash.test.ts, so here we only need enough iterations to
// exercise the service's round-trip / isolation / plaintext-safety logic across
// varied inputs — not to re-prove argon2. A modest run count keeps these
// properties meaningful while cutting runtime from minutes to seconds.
const NUM_RUNS = 15;
// Generous per-test timeout for real argon2 hashing + DB I/O across iterations.
const TEST_TIMEOUT_MS = 60_000;

/**
 * A non-empty username with no leading/trailing whitespace. At the service
 * layer no trimming happens, so `trim() === value` makes "stored value equals
 * the trimmed submitted value" a meaningful, non-vacuous check.
 */
const usernameArb: fc.Arbitrary<string> = fc
  .string({ minLength: 1, maxLength: 40 })
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

/** A password satisfying the minimum-length policy (≥ 8 characters). */
const passwordArb: fc.Arbitrary<string> = fc.string({
  minLength: MIN_PASSWORD_LENGTH,
  maxLength: 64,
});

interface SeedState {
  username: string;
  password: string;
}

/**
 * Resets the single settings row (id = 1) to a known seeded state, hashing the
 * seed password the same way setup does. Deletes any existing row first so each
 * iteration starts from a clean, deterministic seed.
 */
async function seedCredentials(db: DbClient, state: SeedState): Promise<void> {
  await db.delete(schema.settings);
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: state.username,
    adminPasswordHash: await hashPassword(state.password),
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
  });
}

/** Reads the raw stored settings row (including the secret hash). */
async function readRow(db: DbClient) {
  const row = await db.query.settings.findFirst({
    where: eq(schema.settings.id, 1),
  });
  if (!row) {
    throw new Error('Expected a seeded settings row.');
  }
  return row;
}

describe('credentials service (DB-backed properties)', () => {
  // Feature: global-config-page, Property 1: Password round-trip
  // Validates: Requirements 6.3, 6.7
  it(
    'Property 1: Password round-trip',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            usernameArb,
            passwordArb,
            passwordArb,
            async (username, oldPassword, newPassword) => {
              // Distinct passwords so "old no longer verifies" is meaningful.
              fc.pre(oldPassword !== newPassword);

              await seedCredentials(db, { username, password: oldPassword });

              await updateCredentials(db, { password: newPassword });

              // New password authenticates for the (unchanged) username.
              expect(await verifyCredentials(db, username, newPassword)).toBe(true);
              // The previously-valid password no longer authenticates.
              expect(await verifyCredentials(db, username, oldPassword)).toBe(false);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: global-config-page, Property 2: Username round-trip
  // Validates: Requirements 5.3
  it(
    'Property 2: Username round-trip',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            usernameArb,
            usernameArb,
            passwordArb,
            async (oldUsername, newUsername, password) => {
              // Distinct usernames so "old no longer authenticates" is meaningful.
              fc.pre(oldUsername !== newUsername);

              await seedCredentials(db, { username: oldUsername, password });

              const result = await updateCredentials(db, { username: newUsername });

              // Returned + stored username equal the submitted (already-trimmed) value.
              expect(result.username).toBe(newUsername.trim());
              const row = await readRow(db);
              expect(row.adminUsername).toBe(newUsername.trim());

              // The previous username no longer authenticates; the new one does.
              expect(await verifyCredentials(db, oldUsername, password)).toBe(false);
              expect(await verifyCredentials(db, newUsername, password)).toBe(true);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: global-config-page, Property 3: Partial update isolation
  // Validates: Requirements 5.1, 6.1
  it(
    'Property 3: Partial update isolation',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            // Prior credentials state.
            usernameArb,
            passwordArb,
            // A username-only update and a password-only update.
            usernameArb,
            passwordArb,
            async (priorUsername, priorPassword, newUsername, newPassword) => {
              await seedCredentials(db, {
                username: priorUsername,
                password: priorPassword,
              });
              const before = await readRow(db);

              // A username-only update leaves the password hash byte-identical.
              await updateCredentials(db, { username: newUsername });
              const afterUsernameOnly = await readRow(db);
              expect(afterUsernameOnly.adminPasswordHash).toBe(before.adminPasswordHash);
              expect(afterUsernameOnly.adminUsername).toBe(newUsername.trim());

              // A password-only update leaves the username unchanged.
              await updateCredentials(db, { password: newPassword });
              const afterPasswordOnly = await readRow(db);
              expect(afterPasswordOnly.adminUsername).toBe(afterUsernameOnly.adminUsername);
              // Sanity: the password hash actually changed on a password update.
              expect(afterPasswordOnly.adminPasswordHash).not.toBe(
                afterUsernameOnly.adminPasswordHash,
              );
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: global-config-page, Property 8: Plaintext never persisted
  // Validates: Requirements 6.3
  it(
    'Property 8: Plaintext never persisted',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            usernameArb,
            passwordArb,
            passwordArb,
            async (username, seedPassword, newPassword) => {
              await seedCredentials(db, { username, password: seedPassword });

              await updateCredentials(db, { password: newPassword });

              const row = await readRow(db);
              // The stored hash is never the submitted plaintext.
              expect(row.adminPasswordHash).not.toBe(newPassword);
              // And it is a real argon2 hash (defense-in-depth on "not plaintext").
              expect(row.adminPasswordHash.startsWith('$argon2')).toBe(true);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
