import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDb, type DbClient } from './client.js';
import { backfillDashboardLayouts, resetMinFetchIntervals, seedBuiltinLayouts } from './seed.js';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Directory containing the generated SQL migration files + `meta/` journal,
 * produced by `drizzle-kit generate` (see `backend/drizzle.config.ts`).
 *
 * The schema is consolidated into a single baseline migration: a fresh install
 * applies one file that creates the current schema outright (no incremental
 * history, no data backfills). Schema changes still go through Drizzle
 * (`npm run db:generate`); new migrations append after the baseline.
 */
export const migrationsFolder = path.join(__dirname, '..', '..', 'drizzle');

/**
 * Applies pending migrations, then seeds application data that must exist on a
 * fresh install (the read-only built-in layouts).
 *
 * Reuses Drizzle's own migrator (journal + hashing) so it is idempotent and
 * safe to call on every backend startup: already-applied migrations are
 * skipped via drizzle's migrations-journal table, and `seedBuiltinLayouts` is
 * idempotent (keyed on `builtin_key`).
 */
function applyMigrationsWithSeed(db: DbClient, sqlite: Database.Database): void {
  migrate(db, { migrationsFolder });

  // Seed the read-only built-in layouts (Req 2.1–2.3). Idempotent: a re-run
  // inserts nothing because every `builtin_key` already exists.
  seedBuiltinLayouts(sqlite);
  backfillDashboardLayouts(sqlite);

  // Phase 2: apply the drop migration (and anything after it) now that every
  // dashboard carries a non-null layout_id (Req 9.3). No-op when there is no
  // drop migration or it is already applied.
  if (dropAndAfter.length > 0) {
    dialect.migrate(dropAndAfter, session, config);
  }

  // Render & Refresh Consistency (Req 3.5): one-time min-fetch-interval reset,
  // run against the fully-migrated `widgets` table. Guarded by an `app_config`
  // marker so it runs exactly once; a no-op on every subsequent startup.
  resetMinFetchIntervals(sqlite);
}

/**
 * Applies all pending migrations against the database at `dbPath`. Safe to
 * call on every backend startup (Requirement 12.1): already-applied
 * migrations are skipped via drizzle's migrations journal table.
 */
export function runMigrations(dbPath: string): void {
  const { db, sqlite } = createDb(dbPath);
  applyMigrationsWithSeed(db, sqlite);
  sqlite.close();
}

/**
 * Same as `runMigrations`, but keeps the DB connection open and returns it,
 * for callers (tests, startup path) that want to run queries against the
 * freshly migrated database without reopening it.
 */
export function migrateAndOpen(dbPath: string): { db: DbClient; sqlite: Database.Database } {
  const { db, sqlite } = createDb(dbPath);
  applyMigrationsWithSeed(db, sqlite);
  return { db, sqlite };
}
