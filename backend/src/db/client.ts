import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

export type DbClient = BetterSQLite3Database<typeof schema>;

/**
 * Opens (creating if necessary) the SQLite database file at `dbPath` and
 * returns a Drizzle client bound to it. `dbPath` is expected to come from
 * `loadConfig().dbPath` (env var `DB_PATH`), so the same helper works for the
 * dev/prod database and for tests pointed at a temp file.
 */
export function createDb(dbPath: string): { db: DbClient; sqlite: Database.Database } {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  return { db, sqlite };
}
