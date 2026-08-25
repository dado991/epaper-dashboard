import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { hashPassword, verifyPassword } from './passwordHash.js';

export type UnitSystem = 'metric' | 'imperial';

export interface SetupInput {
  username: string;
  password: string;
  timezone: string;
  unitSystem: UnitSystem;
}

export class SetupAlreadyCompleteError extends Error {
  constructor() {
    super('Setup has already been completed.');
    this.name = 'SetupAlreadyCompleteError';
  }
}

/**
 * Returns whether the single `settings` row already exists, i.e. whether the
 * first-run setup wizard has already been completed (Requirement 9.1, 9.2).
 */
export async function isSetupComplete(db: DbClient): Promise<boolean> {
  const existing = await db.query.settings.findFirst();
  return existing !== undefined;
}

/**
 * Runs the first-run setup: hashes the password and inserts the single
 * `settings` row. Throws `SetupAlreadyCompleteError` (mapped to HTTP 409 by
 * the route handler) if a `settings` row already exists, without mutating
 * anything (Requirement 9.2, correctness property 4).
 */
export async function completeSetup(
  db: DbClient,
  input: SetupInput,
): Promise<{ id: number; username: string }> {
  if (await isSetupComplete(db)) {
    throw new SetupAlreadyCompleteError();
  }

  const passwordHash = await hashPassword(input.password);

  try {
    const [inserted] = await db
      .insert(schema.settings)
      .values({
        id: 1,
        adminUsername: input.username,
        adminPasswordHash: passwordHash,
        timezone: input.timezone,
        unitSystem: input.unitSystem,
      })
      .returning();
    if (!inserted) {
      throw new SetupAlreadyCompleteError();
    }
    return { id: inserted.id, username: inserted.adminUsername };
  } catch (error) {
    // A concurrent request may have inserted the row between the
    // `isSetupComplete` check and this insert; the DB's primary key / CHECK
    // constraint (settings.id = 1) rejects the second insert. Surface that
    // as the same 409 condition rather than a generic 500.
    if (await isSetupComplete(db)) {
      throw new SetupAlreadyCompleteError();
    }
    throw error;
  }
}

/**
 * Verifies a username/password pair against the stored `settings` row.
 * Returns `true` only when a settings row exists, the username matches, and
 * the password verifies against the stored argon2 hash.
 */
export async function verifyCredentials(
  db: DbClient,
  username: string,
  password: string,
): Promise<boolean> {
  const row = await db.query.settings.findFirst({
    where: eq(schema.settings.adminUsername, username),
  });
  if (!row) {
    // Still run a hash verification against a dummy value so the response
    // timing doesn't reveal whether the username matched (defense in depth;
    // not a hard requirement, but cheap to do).
    await verifyPassword(
      '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      password,
    );
    return false;
  }
  return verifyPassword(row.adminPasswordHash, password);
}
