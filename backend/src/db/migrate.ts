import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDb, type DbClient } from './client.js';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Directory containing the generated SQL migration files + `meta/` journal,
 * produced by `drizzle-kit generate` (see `backend/drizzle.config.ts`).
 */
export const migrationsFolder = path.join(__dirname, '..', '..', 'drizzle');

/**
 * Applies all pending migrations against the database at `dbPath`. Safe to
 * call on every backend startup (Requirement 12.1): already-applied
 * migrations are skipped via drizzle's migrations journal table.
 */
export function runMigrations(dbPath: string): void {
  const { db, sqlite } = createDb(dbPath);
  migrate(db, { migrationsFolder });
  sqlite.close();
}

/**
 * Same as `runMigrations`, but keeps the DB connection open and returns it,
 * for callers (tests, startup path) that want to run queries against the
 * freshly migrated database without reopening it.
 */
export function migrateAndOpen(dbPath: string): { db: DbClient; sqlite: Database.Database } {
  const { db, sqlite } = createDb(dbPath);
  migrate(db, { migrationsFolder });
  return { db, sqlite };
}
