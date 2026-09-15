import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationsFolder, runMigrations } from './migrate.js';

/**
 * Applies a single generated Drizzle migration file's SQL against `sqlite`,
 * splitting on drizzle's `--> statement-breakpoint` separator. Used to bring a
 * DB to a specific pre-migration state so we can seed a row before a later
 * migration runs (drizzle's migrator only supports "apply all pending").
 */
function applyMigrationSql(sqlite: Database.Database, migrationTag: string): void {
  const sqlPath = path.join(migrationsFolder, `${migrationTag}.sql`);
  const raw = readFileSync(sqlPath, 'utf8');
  for (const stmt of raw.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed.length > 0) {
      sqlite.exec(trimmed);
    }
  }
}

/** Migration tags applied before 0006 adds the language/locale columns. */
const MIGRATIONS_BEFORE_0006 = [
  '0000_calm_big_bertha',
  '0001_new_mole_man',
  '0002_neat_pestilence',
  '0003_sticky_forge',
  '0004_ordinary_captain_britain',
  '0005_rename_api_key_to_device_token',
];

/** Migration tags applied before 0008 adds the settings.theme column. */
const MIGRATIONS_BEFORE_0008 = [
  ...MIGRATIONS_BEFORE_0006,
  '0006_plain_dakota_north',
  '0007_broken_crusher_hogan',
];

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
        'events',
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

// _Requirements: 2.1, 2.2, 2.3_ — migration 0006 backfills existing rows.
describe('migration 0006: language/locale backfill on an existing settings row', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-0006-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('backfills language/locale to en on a row seeded before 0006 while retaining timezone/unitSystem', () => {
    // 1. Bring the DB to the pre-0006 state (settings has no language/locale yet).
    const sqlite = new Database(dbPath);
    for (const tag of MIGRATIONS_BEFORE_0006) {
      applyMigrationSql(sqlite, tag);
    }

    // Sanity: the pre-0006 settings table must NOT have language/locale columns.
    const preColumns = (
      sqlite.prepare(`PRAGMA table_info('settings')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preColumns).not.toContain('language');
    expect(preColumns).not.toContain('locale');

    // 2. Seed the existing single settings row using only pre-0006 columns.
    sqlite
      .prepare(
        `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system)
         VALUES (1, ?, ?, ?, ?)`,
      )
      .run('admin', 'hashed-password', 'Europe/Rome', 'imperial');

    // 3. Apply migration 0006 (the columns-adding migration under test).
    applyMigrationSql(sqlite, '0006_plain_dakota_north');

    // 4. Assert the seeded row got the new columns defaulted to 'en', with the
    //    pre-existing timezone/unit_system retained unchanged.
    const row = sqlite.prepare(`SELECT * FROM settings WHERE id = 1`).get() as {
      id: number;
      admin_username: string;
      admin_password_hash: string;
      timezone: string;
      unit_system: string;
      language: string;
      locale: string;
    };
    sqlite.close();

    expect(row.language).toBe('en');
    expect(row.locale).toBe('en');
    // Retained (Req 2.3): untouched by the ADD COLUMN backfill.
    expect(row.timezone).toBe('Europe/Rome');
    expect(row.unit_system).toBe('imperial');
    expect(row.admin_username).toBe('admin');
    expect(row.admin_password_hash).toBe('hashed-password');
  });

  it('defaults language/locale to en for a settings row inserted after all migrations without those fields', () => {
    // End-state equivalent check: after the full migration set, inserting a
    // settings row without language/locale still yields 'en' defaults.
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    sqlite
      .prepare(
        `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system)
         VALUES (1, ?, ?, ?, ?)`,
      )
      .run('admin', 'hashed-password', 'UTC', 'metric');

    const row = sqlite.prepare(`SELECT language, locale FROM settings WHERE id = 1`).get() as {
      language: string;
      locale: string;
    };
    sqlite.close();

    expect(row.language).toBe('en');
    expect(row.locale).toBe('en');
  });
});

// _Requirements: 10.1, 10.2, 9.4_ — migration 0008 adds the theme column and
// applies cleanly, backfilling existing rows to the 'light' default.
describe('migration 0008: theme column backfill on an existing settings row', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-0008-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies cleanly and backfills theme to light on a row seeded before 0008 while retaining other fields', () => {
    // 1. Bring the DB to the pre-0008 state (settings has no theme column yet).
    const sqlite = new Database(dbPath);
    for (const tag of MIGRATIONS_BEFORE_0008) {
      applyMigrationSql(sqlite, tag);
    }

    // Sanity: the pre-0008 settings table must NOT have a theme column.
    const preColumns = (
      sqlite.prepare(`PRAGMA table_info('settings')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preColumns).not.toContain('theme');

    // 2. Seed the existing single settings row using only pre-0008 columns.
    sqlite
      .prepare(
        `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system, language, locale)
         VALUES (1, ?, ?, ?, ?, ?, ?)`,
      )
      .run('admin', 'hashed-password', 'Europe/Rome', 'imperial', 'it', 'it');

    // 3. Apply migration 0008 (the theme-column migration under test).
    expect(() => applyMigrationSql(sqlite, '0008_keen_madame_masque')).not.toThrow();

    // 4. Assert the seeded row got the theme column defaulted to 'light', with
    //    the pre-existing fields retained unchanged.
    const row = sqlite.prepare(`SELECT * FROM settings WHERE id = 1`).get() as {
      id: number;
      admin_username: string;
      admin_password_hash: string;
      timezone: string;
      unit_system: string;
      language: string;
      locale: string;
      theme: string;
    };
    sqlite.close();

    expect(row.theme).toBe('light');
    // Retained: untouched by the ADD COLUMN backfill.
    expect(row.timezone).toBe('Europe/Rome');
    expect(row.unit_system).toBe('imperial');
    expect(row.language).toBe('it');
    expect(row.locale).toBe('it');
    expect(row.admin_username).toBe('admin');
    expect(row.admin_password_hash).toBe('hashed-password');
  });

  it('defaults theme to light for a settings row inserted after all migrations without it', () => {
    // End-state equivalent check: after the full migration set, inserting a
    // settings row without theme still yields the 'light' default.
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    sqlite
      .prepare(
        `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system)
         VALUES (1, ?, ?, ?, ?)`,
      )
      .run('admin', 'hashed-password', 'UTC', 'metric');

    const row = sqlite.prepare(`SELECT theme FROM settings WHERE id = 1`).get() as {
      theme: string;
    };
    sqlite.close();

    expect(row.theme).toBe('light');
  });
});
