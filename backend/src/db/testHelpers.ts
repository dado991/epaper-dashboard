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

  // Schema additions not yet covered by a Drizzle migration file
  // (pre-release dev data; the real DB is drop-and-recreated).
  sqlite.exec(`
    ALTER TABLE dashboards ADD COLUMN refresh_interval_seconds INTEGER NOT NULL DEFAULT 10800;
  `);

  return {
    db,
    sqlite,
    cleanup: () => {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
