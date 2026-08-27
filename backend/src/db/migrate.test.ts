import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';

describe('runMigrations', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates all expected tables against a fresh temp SQLite file', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath, { readonly: true });
    const rows = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    sqlite.close();

    // Exclude drizzle's own migrations-journal table; we only care about the
    // application schema tables here.
    const tableNames = rows
      .map((row) => row.name)
      .filter((name) => name !== '__drizzle_migrations')
      .sort();

    expect(tableNames).toEqual(
      [
        'app_config',
        'dashboard_widgets',
        'dashboards',
        'devices',
        'render_cache',
        'schedules',
        'settings',
        'widget_previews',
        'widgets',
      ].sort(),
    );
  });

  it('is idempotent: running migrations twice against the same file does not throw', () => {
    runMigrations(dbPath);
    expect(() => runMigrations(dbPath)).not.toThrow();
  });
});
