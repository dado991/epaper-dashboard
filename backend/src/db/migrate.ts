import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { createDb, type DbClient } from './client.js';
import { backfillDashboardLayouts, seedBuiltinLayouts } from './seed.js';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Directory containing the generated SQL migration files + `meta/` journal,
 * produced by `drizzle-kit generate` (see `backend/drizzle.config.ts`).
 */
export const migrationsFolder = path.join(__dirname, '..', '..', 'drizzle');

/**
 * A migration whose SQL drops the former `dashboards.layout_template` column.
 * Flexible Layouts seeds built-in layouts and backfills `dashboards.layout_id`
 * from that column, so the backfill MUST run while the column still exists —
 * i.e. before this migration is applied (Req 9.2, 9.3).
 */
function dropsLayoutTemplate(migrationSql: string[]): boolean {
  return migrationSql.some((stmt) => /DROP COLUMN\s+`?layout_template`?/i.test(stmt));
}

/**
 * Applies pending migrations and runs the Flexible Layouts seed + backfill in
 * the correct order (design.md "Migration & Backfill strategy", runner
 * ordering):
 *
 *   1. Apply every pending schema migration UP TO (but excluding) the one that
 *      drops `dashboards.layout_template` — this creates `layouts` and adds the
 *      nullable `dashboards.layout_id`.
 *   2. `seedBuiltinLayouts` — idempotent; seeds the seven read-only built-ins.
 *   3. `backfillDashboardLayouts` — maps each dashboard's former
 *      `layout_template` to a built-in `layout_id` while the column still
 *      exists; aborts (rolls back) on an unmapped dashboard (Req 9.5, 13.2).
 *   4. Apply the remaining migration(s), including the `layout_template` drop,
 *      now that every dashboard has a non-null `layout_id` (Req 9.3).
 *
 * Reuses Drizzle's own migrator (journal + hashing) so each phase is idempotent
 * and the whole runner stays safe to call on every backend startup. Already-
 * applied migrations are skipped via drizzle's migrations-journal table.
 */
function applyMigrationsWithSeedAndBackfill(db: DbClient, sqlite: Database.Database): void {
  // `migrate()` is `db.dialect.migrate(readMigrationFiles(config), db.session,
  // config)`; we drive that directly so we can apply the migrations in two
  // phases around the seed/backfill, reusing drizzle's journal for idempotence.
  const config = { migrationsFolder };
  const allMigrations = readMigrationFiles(config);

  // Split the ordered migration list at the `layout_template` drop. The drop
  // migration lands last in generation order; everything before it creates
  // `layouts` + adds the nullable `dashboards.layout_id`. Already-applied
  // migrations in either slice are skipped by drizzle's journal.
  const dropIndex = allMigrations.findIndex((m) => dropsLayoutTemplate(m.sql));
  const beforeDrop = dropIndex === -1 ? allMigrations : allMigrations.slice(0, dropIndex);
  const dropAndAfter = dropIndex === -1 ? [] : allMigrations.slice(dropIndex);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dialect = (db as any).dialect;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const session = (db as any).session;

  // Phase 1: apply everything up to (excluding) the drop.
  dialect.migrate(beforeDrop, session, config);

  // Flexible Layouts (Req 2.1–2.3, 9.2/9.4, 13.1/13.2): seed the seven
  // read-only built-in layouts, then backfill each dashboard's layout_id from
  // its former layout_template — both while the column still exists. Both are
  // idempotent/no-op-safe; backfill aborts (rolls back) on an unmapped
  // dashboard.
  seedBuiltinLayouts(sqlite);
  backfillDashboardLayouts(sqlite);

  // Phase 2: apply the drop migration (and anything after it) now that every
  // dashboard carries a non-null layout_id (Req 9.3). No-op when there is no
  // drop migration or it is already applied.
  if (dropAndAfter.length > 0) {
    dialect.migrate(dropAndAfter, session, config);
  }
}

/**
 * Applies all pending migrations against the database at `dbPath`. Safe to
 * call on every backend startup (Requirement 12.1): already-applied
 * migrations are skipped via drizzle's migrations journal table.
 */
export function runMigrations(dbPath: string): void {
  const { db, sqlite } = createDb(dbPath);
  applyMigrationsWithSeedAndBackfill(db, sqlite);
  sqlite.close();
}

/**
 * Same as `runMigrations`, but keeps the DB connection open and returns it,
 * for callers (tests, startup path) that want to run queries against the
 * freshly migrated database without reopening it.
 */
export function migrateAndOpen(dbPath: string): { db: DbClient; sqlite: Database.Database } {
  const { db, sqlite } = createDb(dbPath);
  applyMigrationsWithSeedAndBackfill(db, sqlite);
  return { db, sqlite };
}
