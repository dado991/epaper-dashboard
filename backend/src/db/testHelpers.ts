import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { migrateAndOpen } from './migrate.js';
import type { DbClient } from './client.js';

/**
 * Creates a freshly migrated SQLite database in a temp directory for tests.
 * Callers must invoke the returned `cleanup()` in an `afterEach`/`finally` to
 * remove the temp file/directory.
 */
export function createTestDb(): { db: DbClient; sqlite: Database.Database; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-db-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const { db, sqlite } = migrateAndOpen(dbPath);

  return {
    db,
    sqlite,
    cleanup: () => {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Ids of `dashboard_previews` rows whose revision stamp differs from the current
 * dashboard revision (i.e. stale thumbnails), sorted ascending.
 */
export function stalePreviewIds(sqlite: Database.Database): number[] {
  return (
    sqlite
      .prepare(
        `SELECT p.dashboard_id AS id FROM dashboard_previews p
         JOIN dashboards d ON d.id = p.dashboard_id
         WHERE p.dashboard_rev != d.revision
         ORDER BY p.dashboard_id`,
      )
      .all() as { id: number }[]
  ).map((r) => r.id);
}

/** Stamps every `dashboard_previews` row with the current dashboard revision (all fresh). */
export function markPreviewsFresh(sqlite: Database.Database): void {
  sqlite
    .prepare(
      `UPDATE dashboard_previews SET
         dashboard_rev = (SELECT revision FROM dashboards d WHERE d.id = dashboard_previews.dashboard_id)`,
    )
    .run();
}
