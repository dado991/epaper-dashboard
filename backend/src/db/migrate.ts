import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDb, type DbClient } from './client.js';
import { normalizeDeviceImageFormats, normalizeWidgetConfigs, seedBuiltinLayouts } from './seed.js';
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
 *
 * Pre-release (see the breaking-changes steering): there is no commitment to
 * keep an existing local DB working across a schema change. The clean-break
 * workflow is to edit `schema.ts`, regenerate the single baseline, and start
 * from a fresh `/data` volume — so the migrate runner stays a thin wrapper over
 * Drizzle's migrator with no cross-baseline reconciliation.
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

  // Seed the read-only built-in layouts (Req 2.1-2.3). Idempotent: a re-run
  // inserts nothing because every `builtin_key` already exists.
  seedBuiltinLayouts(sqlite);

  // Strip the obsolete per-widget conversion keys (`conversionMode`,
  // `thresholdValue`) from every stored widget config (Req 9.2). Idempotent:
  // removing an absent key is a no-op, so this is safe on every startup and
  // also cleans configs that arrive via a restored backup archive.
  normalizeWidgetConfigs(sqlite);
  // Map removed device image formats ('bmp', 'raw') onto the current standard
  // set. Idempotent.
  normalizeDeviceImageFormats(sqlite);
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
