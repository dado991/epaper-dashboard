import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DbClient } from './client.js';
import * as schema from './schema.js';

const SESSION_SECRET_KEY = 'session_secret';

/**
 * Reads the session signing secret from the `app_config` table. If no secret
 * exists yet (first startup), generates a cryptographically random one,
 * persists it, and returns it. Subsequent startups return the same value so
 * existing sessions survive container restarts.
 */
export function getOrCreateSessionSecret(db: DbClient): string {
  const existing = db
    .select()
    .from(schema.appConfig)
    .where(eq(schema.appConfig.key, SESSION_SECRET_KEY))
    .get();

  if (existing) {
    return existing.value;
  }

  const secret = randomBytes(48).toString('base64');

  db.insert(schema.appConfig)
    .values({ key: SESSION_SECRET_KEY, value: secret })
    .onConflictDoNothing()
    .run();

  // Re-read in case of a race (two processes starting simultaneously).
  const inserted = db
    .select()
    .from(schema.appConfig)
    .where(eq(schema.appConfig.key, SESSION_SECRET_KEY))
    .get();

  return inserted!.value;
}
