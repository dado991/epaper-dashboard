import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateAndOpen, migrationsFolder, runMigrations } from './migrate.js';
import { LAYOUT_TEMPLATE_KEYS } from '../modules/dashboards/layoutTemplates.js';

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

/**
 * Applies a single migration file the way drizzle's better-sqlite3 migrator
 * does in production: as one unit INSIDE A TRANSACTION. This is the critical
 * detail that `applyMigrationSql` (statement-by-statement, auto-commit) does
 * NOT reproduce — SQLite's `PRAGMA foreign_keys` is a NO-OP while a transaction
 * is open, so any `PRAGMA foreign_keys=OFF ... ON` toggle inside the file is
 * silently ignored and FK enforcement stays at the connection's setting
 * (production opens with `foreign_keys = ON`, see db/client.ts). Use this to
 * reproduce the production migration path for FK-sensitive table rebuilds.
 */
function applyMigrationInTransaction(sqlite: Database.Database, migrationTag: string): void {
  const sqlPath = path.join(migrationsFolder, `${migrationTag}.sql`);
  const raw = readFileSync(sqlPath, 'utf8');
  const statements = raw
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const runAll = sqlite.transaction(() => {
    for (const stmt of statements) {
      sqlite.exec(stmt);
    }
  });
  runAll();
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

/** Migration tags applied before 0009 adds the device-profile columns. */
const MIGRATIONS_BEFORE_0009 = [...MIGRATIONS_BEFORE_0008, '0008_keen_madame_masque'];

/** Migration tags applied before 0010 adds device_pages + schedule re-parenting. */
const MIGRATIONS_BEFORE_0010 = [...MIGRATIONS_BEFORE_0009, '0009_bent_captain_cross'];

/** Migration tags applied before 0011 adds the render-cadence columns. */
const MIGRATIONS_BEFORE_0011 = [...MIGRATIONS_BEFORE_0010, '0010_device_pages_and_schedule_pageid'];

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
        'device_pages',
        'devices',
        'events',
        'layouts',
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

// Migration 0009 adds the Device_Profile columns (color_model,
// conversion_algorithm, conversion_threshold, image_format, screen_type) to a
// `devices` table that already holds rows in production. SQLite refuses to add
// a NOT NULL column with no default to a populated table, so color_model and
// conversion_algorithm must carry NOT NULL DEFAULTs. This regression test
// seeds device + dashboard rows at the pre-0009 (0008) state, then applies
// 0009 and asserts it succeeds and backfills the new NOT NULL columns to the
// epaper-profile defaults. It also exercises the render_cache rebuild, which
// must NOT copy the old (device_id-less) render_cache rows.
describe('migration 0009: device-profile columns apply cleanly on a DB with existing device rows', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-0009-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('backfills color_model/conversion_algorithm defaults on device rows seeded before 0009', () => {
    // 1. Bring the DB to the pre-0009 state (devices still has color_mode and
    //    no device-profile columns yet; render_cache is keyed by dashboard_id).
    const sqlite = new Database(dbPath);
    for (const tag of MIGRATIONS_BEFORE_0009) {
      applyMigrationSql(sqlite, tag);
    }

    // Sanity: the pre-0009 devices table has color_mode but none of the new
    // profile columns.
    const preColumns = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preColumns).toContain('color_mode');
    expect(preColumns).not.toContain('color_model');
    expect(preColumns).not.toContain('conversion_algorithm');

    // 2. Seed a dashboard (pre-0009 columns include resolution/color_mode) and
    //    two device rows using ONLY pre-0009 columns. This is the state the
    //    live dev DB was in when the backend crash-looped.
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, resolution_width, resolution_height, orientation, color_mode)
         VALUES (1, ?, ?, ?, ?, ?, ?)`,
      )
      .run('Kitchen', 'single', 800, 480, 'landscape', 'mono');

    sqlite
      .prepare(
        `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation, color_mode, active_dashboard_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(1, 'reTerminal-A', 'hash-a', 800, 480, 'landscape', 'mono', 1);
    sqlite
      .prepare(
        `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation, color_mode, active_dashboard_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(2, 'reTerminal-B', 'hash-b', 480, 800, 'portrait', 'mono', null);

    // 3. Apply migration 0009 (the migration under test). Must NOT throw — a
    //    NOT NULL column with no default would fail here on the populated table.
    expect(() => applyMigrationSql(sqlite, '0009_bent_captain_cross')).not.toThrow();

    // 4. The new NOT NULL profile columns were backfilled to the epaper
    //    defaults on both existing rows; color_mode is gone.
    const postColumns = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postColumns).toContain('color_model');
    expect(postColumns).toContain('conversion_algorithm');
    expect(postColumns).toContain('conversion_threshold');
    expect(postColumns).toContain('image_format');
    expect(postColumns).toContain('screen_type');
    expect(postColumns).not.toContain('color_mode');

    const devicesRows = sqlite
      .prepare(
        `SELECT id, name, color_model, conversion_algorithm, conversion_threshold, image_format, screen_type FROM devices ORDER BY id`,
      )
      .all() as Array<{
      id: number;
      name: string;
      color_model: string;
      conversion_algorithm: string;
      conversion_threshold: number;
      image_format: string;
      screen_type: string | null;
    }>;

    expect(devicesRows).toHaveLength(2);
    for (const row of devicesRows) {
      expect(row.color_model).toBe('1bit-mono');
      expect(row.conversion_algorithm).toBe('dither');
      expect(row.conversion_threshold).toBe(128);
      expect(row.image_format).toBe('png');
      expect(row.screen_type).toBeNull();
    }
    // Pre-existing fields retained.
    expect(devicesRows[0]?.name).toBe('reTerminal-A');
    expect(devicesRows[1]?.name).toBe('reTerminal-B');

    // 5. render_cache was rebuilt with the composite (dashboard_id, device_id)
    //    primary key and now carries a device_id column.
    const renderCacheColumns = sqlite.prepare(`PRAGMA table_info('render_cache')`).all() as Array<{
      name: string;
      pk: number;
    }>;
    const rcNames = renderCacheColumns.map((c) => c.name);
    expect(rcNames).toContain('device_id');
    expect(rcNames).toContain('dashboard_id');
    const pkColumns = renderCacheColumns.filter((c) => c.pk > 0).map((c) => c.name);
    expect(pkColumns.sort()).toEqual(['dashboard_id', 'device_id']);

    // 6. dashboards dropped its device-level rendering columns.
    const dashboardColumns = (
      sqlite.prepare(`PRAGMA table_info('dashboards')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(dashboardColumns).not.toContain('resolution_width');
    expect(dashboardColumns).not.toContain('resolution_height');
    expect(dashboardColumns).not.toContain('color_mode');

    sqlite.close();
  });

  it('applies the full migration set (through 0009) cleanly on a fresh DB', () => {
    // End-state check: running the whole migration set from empty must succeed
    // and inserting a device without the profile columns yields the defaults.
    expect(() => runMigrations(dbPath)).not.toThrow();

    const sqlite = new Database(dbPath);
    sqlite
      .prepare(
        `INSERT INTO devices (name, device_token_hash, resolution_width, resolution_height, orientation)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('reTerminal', 'hash', 800, 480, 'landscape');

    const row = sqlite
      .prepare(`SELECT color_model, conversion_algorithm, image_format FROM devices`)
      .get() as { color_model: string; conversion_algorithm: string; image_format: string };
    sqlite.close();

    expect(row.color_model).toBe('1bit-mono');
    expect(row.conversion_algorithm).toBe('dither');
    expect(row.image_format).toBe('png');
  });
});

// Migration 0010 (device-profile-rendering Phase 2) introduces `device_pages`,
// re-parents `schedules` from `device_id` to `page_id`, and drops
// `devices.active_dashboard_id`. Unlike the earlier ADD-COLUMN backfills, this
// migration must PRESERVE existing data across tables (Requirement 2.5):
//   - every device with a default dashboard gets a page 0 whose
//     default_dashboard_id equals the old active_dashboard_id;
//   - a device with NO default but WITH schedules still gets a page 0 (default =
//     its lowest-id schedule's dashboard) so its schedules can be re-parented;
//   - a device with neither a default nor schedules gets NO page 0 (nothing to
//     preserve; NOT NULL forbids a null default — the CRUD layer backfills later);
//   - every schedule is re-parented to its device's page 0.
// This is exactly the cross-table data copy drizzle-kit cannot express, so the
// generated migration was augmented with hand-written, ordered data steps.
describe('migration 0010: device_pages creation + schedule re-parenting on a populated DB', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-0010-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates page 0 per device from active_dashboard_id and re-parents schedules', () => {
    // 1. Bring the DB to the pre-0010 state (0009): devices still have
    //    active_dashboard_id and the profile columns; schedules keyed by device_id.
    const sqlite = new Database(dbPath);
    for (const tag of MIGRATIONS_BEFORE_0010) {
      applyMigrationSql(sqlite, tag);
    }

    // Sanity: pre-0010 shape.
    const preDeviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preDeviceCols).toContain('active_dashboard_id');
    const preScheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preScheduleCols).toContain('device_id');
    expect(preScheduleCols).not.toContain('page_id');
    const preTables = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(preTables).not.toContain('device_pages');

    // 2. Seed dashboards + three devices covering every case, plus schedules.
    //    (post-0009 dashboards have no resolution/color_mode columns.)
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, ?)`,
      )
      .run(1, 'Kitchen', 'single', 'landscape');
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, ?)`,
      )
      .run(2, 'Office', '2x2', 'landscape');

    const insertDevice = sqlite.prepare(
      `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation, active_dashboard_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    // Device 1: HAS a default dashboard (dashboard 1) + two schedules.
    insertDevice.run(1, 'has-default', 'hash-1', 800, 480, 'landscape', 1);
    // Device 2: NULL default but HAS a schedule (dashboard 2) — page 0 derived
    //           from the schedule's dashboard.
    insertDevice.run(2, 'null-default-with-schedule', 'hash-2', 480, 800, 'portrait', null);
    // Device 3: NULL default and NO schedules — gets NO page 0.
    insertDevice.run(3, 'null-default-no-schedule', 'hash-3', 800, 480, 'landscape', null);

    const insertSchedule = sqlite.prepare(
      `INSERT INTO schedules (id, device_id, dashboard_id, days_of_week, start_time, end_time, priority, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Device 1 schedules.
    insertSchedule.run(10, 1, 1, null, '08:00', '12:00', 5, 1);
    insertSchedule.run(11, 1, 2, '[1,2,3]', '12:00', '18:00', 3, 1);
    // Device 2 schedule (lowest-id = 20, dashboard 2 → becomes its page-0 default).
    insertSchedule.run(20, 2, 2, null, null, null, 0, 1);

    // 3. Apply migration 0010 (the migration under test). Must NOT throw on the
    //    populated DB (NOT NULL page defaults + NOT NULL page_id must be satisfied).
    expect(() => applyMigrationSql(sqlite, '0010_device_pages_and_schedule_pageid')).not.toThrow();

    // 4. Structure changed as expected.
    const postDeviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postDeviceCols).not.toContain('active_dashboard_id');

    const postScheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postScheduleCols).toContain('page_id');
    expect(postScheduleCols).not.toContain('device_id');

    // 5. device_pages: page 0 for device 1 (default 1) and device 2 (default 2);
    //    NONE for device 3.
    const pages = sqlite
      .prepare(
        `SELECT id, device_id, page_order, default_dashboard_id FROM device_pages ORDER BY device_id`,
      )
      .all() as Array<{
      id: number;
      device_id: number;
      page_order: number;
      default_dashboard_id: number;
    }>;
    expect(pages).toHaveLength(2);

    const page1 = pages.find((p) => p.device_id === 1);
    const page2 = pages.find((p) => p.device_id === 2);
    expect(page1).toBeDefined();
    expect(page1?.page_order).toBe(0);
    expect(page1?.default_dashboard_id).toBe(1); // = old active_dashboard_id
    expect(page2).toBeDefined();
    expect(page2?.page_order).toBe(0);
    expect(page2?.default_dashboard_id).toBe(2); // derived from its schedule's dashboard
    expect(pages.find((p) => p.device_id === 3)).toBeUndefined(); // no default, no schedule → no page

    // 6. Schedules re-parented to the correct device's page 0, all other columns
    //    preserved.
    const schedules = sqlite
      .prepare(
        `SELECT id, page_id, dashboard_id, days_of_week, start_time, end_time, priority, is_active FROM schedules ORDER BY id`,
      )
      .all() as Array<{
      id: number;
      page_id: number;
      dashboard_id: number;
      days_of_week: string | null;
      start_time: string | null;
      end_time: string | null;
      priority: number;
      is_active: number;
    }>;
    expect(schedules).toHaveLength(3);

    const s10 = schedules.find((s) => s.id === 10);
    const s11 = schedules.find((s) => s.id === 11);
    const s20 = schedules.find((s) => s.id === 20);
    // Device 1's schedules → device 1's page 0.
    expect(s10?.page_id).toBe(page1?.id);
    expect(s11?.page_id).toBe(page1?.id);
    // Device 2's schedule → device 2's page 0.
    expect(s20?.page_id).toBe(page2?.id);
    // Non-key columns preserved verbatim.
    expect(s10?.dashboard_id).toBe(1);
    expect(s10?.start_time).toBe('08:00');
    expect(s10?.end_time).toBe('12:00');
    expect(s10?.priority).toBe(5);
    expect(s11?.days_of_week).toBe('[1,2,3]');
    expect(s20?.dashboard_id).toBe(2);
    expect(s20?.priority).toBe(0);

    // 7. No page_id points outside device_pages (FK integrity).
    for (const s of schedules) {
      expect(pages.some((p) => p.id === s.page_id)).toBe(true);
    }

    sqlite.close();
  });

  // Production reproduction (regression guard). The populated-DB test above
  // runs 0010 statement-by-statement in auto-commit mode on a connection with
  // foreign_keys at SQLite's default (OFF), so the migration's `DROP TABLE
  // devices` succeeded even while device_pages/schedules/render_cache still
  // referenced devices. Production is different on BOTH axes:
  //   * db/client.ts opens the connection with `foreign_keys = ON`, and
  //   * drizzle's better-sqlite3 migrator runs each migration file INSIDE A
  //     TRANSACTION, where `PRAGMA foreign_keys=OFF/ON` is a no-op.
  // So in production FK enforcement is ON for the whole migration and
  // `DROP TABLE devices` must not be reachable while any table still references
  // it. This test recreates both conditions (FK ON + single transaction) and
  // seeds a render_cache row (an inbound FK the older test never seeded), so it
  // FAILS on the PRAGMA-toggle version of 0010 and PASSES on the dependency-
  // ordered rewrite.
  it('applies 0010 with foreign_keys ON inside a transaction on a populated DB (prod repro)', () => {
    const sqlite = new Database(dbPath);
    // Match production: FK enforcement ON for the whole connection.
    sqlite.pragma('foreign_keys = ON');
    for (const tag of MIGRATIONS_BEFORE_0010) {
      applyMigrationSql(sqlite, tag);
    }

    // Confirm the connection really has FK enforcement on (createDb/migrateAndOpen
    // set this in production; the test mirrors it explicitly).
    const fkState = sqlite.pragma('foreign_keys', { simple: true });
    expect(fkState).toBe(1);

    // Seed dashboards + devices + schedules.
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, ?)`,
      )
      .run(1, 'Kitchen', 'single', 'landscape');
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, ?)`,
      )
      .run(2, 'Office', '2x2', 'landscape');

    const insertDevice = sqlite.prepare(
      `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation, active_dashboard_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertDevice.run(1, 'has-default', 'hash-1', 800, 480, 'landscape', 1);
    insertDevice.run(2, 'null-default-with-schedule', 'hash-2', 480, 800, 'portrait', null);
    insertDevice.run(3, 'null-default-no-schedule', 'hash-3', 800, 480, 'landscape', null);

    const insertSchedule = sqlite.prepare(
      `INSERT INTO schedules (id, device_id, dashboard_id, days_of_week, start_time, end_time, priority, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertSchedule.run(10, 1, 1, null, '08:00', '12:00', 5, 1);
    insertSchedule.run(11, 1, 2, '[1,2,3]', '12:00', '18:00', 3, 1);
    insertSchedule.run(20, 2, 2, null, null, null, 0, 1);

    // Seed at least one render_cache row — an inbound FK to devices. This is the
    // row the original test never created; its presence makes `DROP TABLE
    // devices` an FK violation when enforcement is on.
    sqlite
      .prepare(
        `INSERT INTO render_cache (dashboard_id, device_id, image_data, data_hash, generated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(1, 1, Buffer.from([0x1, 0x2, 0x3]), 'hash-rc', '2025-01-01T00:00:00.000Z');

    // Apply 0010 EXACTLY as production does: inside a transaction, FK ON.
    // On the broken (PRAGMA-toggle) SQL this throws
    //   "FOREIGN KEY constraint failed" at `DROP TABLE devices`.
    expect(() =>
      applyMigrationInTransaction(sqlite, '0010_device_pages_and_schedule_pageid'),
    ).not.toThrow();

    // Structure + data preserved identically to the auto-commit test.
    const postDeviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postDeviceCols).not.toContain('active_dashboard_id');

    const postScheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postScheduleCols).toContain('page_id');
    expect(postScheduleCols).not.toContain('device_id');

    const pages = sqlite
      .prepare(
        `SELECT id, device_id, page_order, default_dashboard_id FROM device_pages ORDER BY device_id`,
      )
      .all() as Array<{
      id: number;
      device_id: number;
      page_order: number;
      default_dashboard_id: number;
    }>;
    expect(pages).toHaveLength(2);
    const page1 = pages.find((p) => p.device_id === 1);
    const page2 = pages.find((p) => p.device_id === 2);
    expect(page1?.page_order).toBe(0);
    expect(page1?.default_dashboard_id).toBe(1);
    expect(page2?.page_order).toBe(0);
    expect(page2?.default_dashboard_id).toBe(2);
    expect(pages.find((p) => p.device_id === 3)).toBeUndefined();

    const schedules = sqlite
      .prepare(`SELECT id, page_id FROM schedules ORDER BY id`)
      .all() as Array<{ id: number; page_id: number }>;
    expect(schedules).toHaveLength(3);
    expect(schedules.find((s) => s.id === 10)?.page_id).toBe(page1?.id);
    expect(schedules.find((s) => s.id === 11)?.page_id).toBe(page1?.id);
    expect(schedules.find((s) => s.id === 20)?.page_id).toBe(page2?.id);

    // render_cache recreated (empty is fine — regenerable cache, not preserved)
    // and still has the composite (dashboard_id, device_id) primary key.
    const renderCacheColumns = sqlite.prepare(`PRAGMA table_info('render_cache')`).all() as Array<{
      name: string;
      pk: number;
    }>;
    const rcNames = renderCacheColumns.map((c) => c.name);
    expect(rcNames).toContain('device_id');
    expect(rcNames).toContain('dashboard_id');
    const pkColumns = renderCacheColumns.filter((c) => c.pk > 0).map((c) => c.name);
    expect(pkColumns.sort()).toEqual(['dashboard_id', 'device_id']);
    const rcCount = (
      sqlite.prepare(`SELECT COUNT(*) AS n FROM render_cache`).get() as { n: number }
    ).n;
    expect(rcCount).toBe(0);

    // The migration's TEMP stash tables were cleaned up.
    const tempTables = sqlite
      .prepare(`SELECT name FROM sqlite_temp_master WHERE type='table' AND name LIKE '_mig0010%'`)
      .all() as Array<{ name: string }>;
    expect(tempTables).toHaveLength(0);

    // Full FK integrity check now that enforcement is on.
    const fkViolations = sqlite.pragma('foreign_key_check') as Array<unknown>;
    expect(fkViolations).toHaveLength(0);

    sqlite.close();
  });

  it('applies the full migration set (through 0010) cleanly on a fresh DB', () => {
    // End-state check: whole migration set from empty succeeds and the new
    // page-scoped shape is present.
    expect(() => runMigrations(dbPath)).not.toThrow();

    const sqlite = new Database(dbPath);
    const tables = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain('device_pages');

    const deviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(deviceCols).not.toContain('active_dashboard_id');

    const scheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(scheduleCols).toContain('page_id');
    expect(scheduleCols).not.toContain('device_id');
    sqlite.close();
  });
});

// _Requirements: 3.1, 3.2_ — migration 0011 (device-profile-rendering Phase 3)
// adds the render-cadence columns `render_mode` (NOT NULL DEFAULT 'lazy') and
// `min_render_interval_seconds` (NOT NULL DEFAULT 300) to the `devices` table.
// Both are purely additive ADD COLUMN changes carrying DEFAULTs, so — unlike
// 0009/0010 — there is NO table rebuild and the migration must apply cleanly to
// a populated `devices` table (SQLite accepts a NOT NULL column that has a
// default on an existing table). This test seeds a device row at the pre-0011
// (post-0010) state the way production applies migrations (foreign_keys = ON,
// inside a transaction) and asserts 0011 backfills the new columns to their
// defaults while leaving device_pages/schedules/render_cache untouched.
describe('migration 0011: render-cadence columns backfill on a populated devices table', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-0011-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('backfills render_mode/min_render_interval_seconds defaults on a device row seeded before 0011 (FK ON, in a transaction)', () => {
    // 1. Bring the DB to the pre-0011 (post-0010) state the production way:
    //    foreign_keys = ON for the whole connection, each migration applied
    //    inside a transaction. 0010 is a table rebuild, so it must be applied
    //    via the in-transaction helper (same path db/client.ts uses in prod).
    const sqlite = new Database(dbPath);
    sqlite.pragma('foreign_keys = ON');
    for (const tag of MIGRATIONS_BEFORE_0011) {
      applyMigrationInTransaction(sqlite, tag);
    }

    const fkState = sqlite.pragma('foreign_keys', { simple: true });
    expect(fkState).toBe(1);

    // Sanity: the pre-0011 devices table has the Phase 2 shape but none of the
    // render-cadence columns yet.
    const preColumns = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preColumns).toContain('color_model');
    expect(preColumns).not.toContain('render_mode');
    expect(preColumns).not.toContain('min_render_interval_seconds');

    // 2. Seed a device row using ONLY pre-0011 columns (no render-cadence fields).
    sqlite
      .prepare(
        `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(1, 'reTerminal-A', 'hash-a', 800, 480, 'landscape');

    // 3. Apply migration 0011 (the migration under test) inside a transaction
    //    with FK enforcement on. Two ADD COLUMNs with DEFAULTs on a populated
    //    table must NOT throw.
    expect(() => applyMigrationInTransaction(sqlite, '0011_lowly_cannonball')).not.toThrow();

    // 4. The new NOT NULL columns exist and were backfilled to their defaults on
    //    the existing row; pre-existing fields are retained.
    const postColumns = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(postColumns).toContain('render_mode');
    expect(postColumns).toContain('min_render_interval_seconds');

    const row = sqlite
      .prepare(
        `SELECT name, color_model, render_mode, min_render_interval_seconds FROM devices WHERE id = 1`,
      )
      .get() as {
      name: string;
      color_model: string;
      render_mode: string;
      min_render_interval_seconds: number;
    };

    expect(row.render_mode).toBe('lazy');
    expect(row.min_render_interval_seconds).toBe(300);
    // Retained: untouched by the ADD COLUMN backfill.
    expect(row.name).toBe('reTerminal-A');
    expect(row.color_model).toBe('1bit-mono');

    // 5. 0011 is additive-only: it must NOT touch device_pages/schedules/
    //    render_cache. Those tables keep their Phase 2 shape.
    const scheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(scheduleCols).toContain('page_id');
    expect(scheduleCols).not.toContain('device_id');

    const rcCols = (
      sqlite.prepare(`PRAGMA table_info('render_cache')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(rcCols).toContain('device_id');
    expect(rcCols).toContain('dashboard_id');

    const tables = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain('device_pages');

    // FK integrity intact with enforcement on.
    const fkViolations = sqlite.pragma('foreign_key_check') as Array<unknown>;
    expect(fkViolations).toHaveLength(0);

    sqlite.close();
  });

  it('applies the full migration set (through 0011) cleanly on a fresh DB with render-cadence defaults', () => {
    // End-state check: whole migration set from empty succeeds and inserting a
    // device without the render-cadence columns yields the 'lazy'/300 defaults.
    expect(() => runMigrations(dbPath)).not.toThrow();

    const sqlite = new Database(dbPath);
    const deviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(deviceCols).toContain('render_mode');
    expect(deviceCols).toContain('min_render_interval_seconds');

    sqlite
      .prepare(
        `INSERT INTO devices (name, device_token_hash, resolution_width, resolution_height, orientation)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('reTerminal', 'hash', 800, 480, 'landscape');

    const row = sqlite
      .prepare(`SELECT render_mode, min_render_interval_seconds FROM devices`)
      .get() as { render_mode: string; min_render_interval_seconds: number };
    sqlite.close();

    expect(row.render_mode).toBe('lazy');
    expect(row.min_render_interval_seconds).toBe(300);
  });
});

// Flexible Layouts (task 3): the migrate runner wires `seedBuiltinLayouts` and
// `backfillDashboardLayouts` in after Drizzle applies the schema migrations, so
// a fresh `runMigrations` leaves the seven read-only built-ins seeded and every
// existing dashboard's `layout_id` backfilled from its former `layout_template`.
// This exercises the runner wiring end-to-end (Properties 7, 19, 20).
// _Requirements: 2.1, 2.2, 2.3, 9.1, 9.2, 9.4, 9.5, 13.1, 13.2_
describe('runMigrations: seed + backfill wiring (flexible-layouts)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-layouts-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('seeds one read-only built-in layout per base preset on a fresh migrated DB', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath, { readonly: true });
    const builtins = sqlite
      .prepare(
        `SELECT builtin_key, read_only, base_preset_key FROM layouts WHERE builtin_key IS NOT NULL ORDER BY builtin_key`,
      )
      .all() as Array<{ builtin_key: string; read_only: number; base_preset_key: string }>;
    sqlite.close();

    expect(builtins).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
    // Pairwise-distinct keys, each read-only, builtin_key === base_preset_key.
    const keys = builtins.map((b) => b.builtin_key);
    expect(new Set(keys).size).toBe(LAYOUT_TEMPLATE_KEYS.length);
    for (const b of builtins) {
      expect(b.read_only).toBe(1);
      expect(b.builtin_key).toBe(b.base_preset_key);
    }
  });

  it('is idempotent: re-running the full runner keeps one built-in per base preset', () => {
    runMigrations(dbPath);
    expect(() => runMigrations(dbPath)).not.toThrow();

    const sqlite = new Database(dbPath, { readonly: true });
    const count = (
      sqlite.prepare(`SELECT COUNT(*) AS n FROM layouts WHERE builtin_key IS NOT NULL`).get() as {
        n: number;
      }
    ).n;
    sqlite.close();
    expect(count).toBe(LAYOUT_TEMPLATE_KEYS.length);
  });

  it('migrateAndOpen also seeds the built-ins (runner parity)', () => {
    const { sqlite } = migrateAndOpen(dbPath);
    try {
      const count = (
        sqlite.prepare(`SELECT COUNT(*) AS n FROM layouts WHERE builtin_key IS NOT NULL`).get() as {
          n: number;
        }
      ).n;
      expect(count).toBe(LAYOUT_TEMPLATE_KEYS.length);
    } finally {
      sqlite.close();
    }
  });

  // Backfill wiring: the runner must map a legacy dashboard (one carrying only
  // the former layout_template, with a null layout_id) to its matching built-in
  // (Property 19). To stage that legacy state the way production reaches it —
  // dashboards migrated through 0011 but not yet given a layout_id — we apply
  // every migration EXCEPT 0012 by hand, seed the dashboards, then let the
  // runner's second pass apply 0012 + seed + backfill. Drizzle's journal is
  // primed so `migrate()` treats the hand-applied files as already done and
  // only applies 0012.
  it('backfills a legacy dashboard layout_id through the runner', () => {
    stageLegacyDashboardsThroughRunner(dbPath, [
      { id: 1, name: 'Kitchen', layoutTemplate: 'single' },
      { id: 2, name: 'Office', layoutTemplate: '2x2' },
    ]);

    const sqlite = new Database(dbPath, { readonly: true });
    const rows = sqlite.prepare(`SELECT id, layout_id FROM dashboards ORDER BY id`).all() as Array<{
      id: number;
      layout_id: number | null;
    }>;
    const builtinId = (key: string): number =>
      (sqlite.prepare(`SELECT id FROM layouts WHERE builtin_key = ?`).get(key) as { id: number })
        .id;
    const singleId = builtinId('single');
    const gridId = builtinId('2x2');
    sqlite.close();

    expect(rows[0]!.layout_id).toBe(singleId);
    expect(rows[1]!.layout_id).toBe(gridId);
    expect(rows.every((r) => r.layout_id !== null)).toBe(true);
  });

  // Task 7 smoke test (Req 9.1, 9.3): on a freshly migrated + seeded +
  // backfilled DB, the former `layout_template` column is gone and every
  // dashboard carries a non-null `layout_id`. Staging legacy dashboards and
  // running the full runner exercises the full ordering: migrate (pre-drop) →
  // seed → backfill → drop `layout_template`.
  it('drops layout_template and leaves every dashboard with a non-null layout_id', () => {
    stageLegacyDashboardsThroughRunner(dbPath, [
      { id: 1, name: 'Kitchen', layoutTemplate: 'single' },
      { id: 2, name: 'Office', layoutTemplate: '2x2' },
      { id: 3, name: 'Studio', layoutTemplate: '1large2small' },
    ]);

    const sqlite = new Database(dbPath, { readonly: true });

    // The former `layout_template` column has been dropped (Req 9.3).
    const dashboardColumns = (
      sqlite.prepare(`PRAGMA table_info('dashboards')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(dashboardColumns).not.toContain('layout_template');
    expect(dashboardColumns).toContain('layout_id');

    // Every dashboard has a non-null layout_id resolving to a seeded built-in
    // (Req 9.1). The backfill ran before the drop, so none are left unresolved.
    const rows = sqlite
      .prepare(`SELECT id, layout_id FROM dashboards ORDER BY id`)
      .all() as Array<{ id: number; layout_id: number | null }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.layout_id !== null)).toBe(true);

    const builtinKeyForId = (id: number): string | null => {
      const row = sqlite.prepare(`SELECT builtin_key FROM layouts WHERE id = ?`).get(id) as
        | { builtin_key: string | null }
        | undefined;
      return row?.builtin_key ?? null;
    };
    expect(builtinKeyForId(rows[0]!.layout_id!)).toBe('single');
    expect(builtinKeyForId(rows[1]!.layout_id!)).toBe('2x2');
    expect(builtinKeyForId(rows[2]!.layout_id!)).toBe('1large2small');

    sqlite.close();
  });

  it('aborts the runner and leaves state intact on an unmapped legacy dashboard', () => {
    expect(() =>
      stageLegacyDashboardsThroughRunner(dbPath, [
        { id: 1, name: 'Legacy', layoutTemplate: 'bogus-template' },
      ]),
    ).toThrow(/dashboard 1/);

    const sqlite = new Database(dbPath, { readonly: true });
    const row = sqlite
      .prepare(`SELECT layout_id, layout_template FROM dashboards WHERE id = 1`)
      .get() as { layout_id: number | null; layout_template: string };
    sqlite.close();
    expect(row.layout_id).toBeNull();
    expect(row.layout_template).toBe('bogus-template');
  });
});

/**
 * Stages a DB in the production "pre-0012, migrated through 0011, with legacy
 * dashboards" state, then runs the full `runMigrations` so its seed + backfill
 * pass executes against real legacy data.
 *
 * Reaching that state requires drizzle's `migrate()` to see 0000–0011 as
 * already applied and apply ONLY 0012. We do that by hand-applying 0000–0011
 * and writing the matching rows into drizzle's `__drizzle_migrations` journal
 * table (hash + created_at from the generated journal), then seeding
 * dashboards, then calling `runMigrations`.
 */
function stageLegacyDashboardsThroughRunner(
  dbPath: string,
  dashboardsToSeed: Array<{ id: number; name: string; layoutTemplate: string }>,
): void {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: Array<{ tag: string; when: number }> };

  const staging = new Database(dbPath);
  staging.pragma('foreign_keys = ON');
  staging.exec(
    `CREATE TABLE IF NOT EXISTS __drizzle_migrations (
       id INTEGER PRIMARY KEY,
       hash TEXT NOT NULL,
       created_at NUMERIC
     )`,
  );
  const insertJournal = staging.prepare(
    `INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)`,
  );
  // Apply every migration up to and including 0011 by hand, recording each in
  // drizzle's journal so the later migrate() pass skips them.
  for (const entry of journal.entries) {
    if (entry.tag === '0012_tranquil_forgotten_one') {
      break;
    }
    applyMigrationInTransaction(staging, entry.tag);
    // drizzle keys "already applied" off created_at (the journal `when`); the
    // exact hash is not re-validated, so a placeholder hash is sufficient.
    insertJournal.run(`hash-${entry.tag}`, entry.when);
  }

  const insertDashboard = staging.prepare(
    `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, 'landscape')`,
  );
  for (const d of dashboardsToSeed) {
    insertDashboard.run(d.id, d.name, d.layoutTemplate);
  }
  staging.close();

  // Full runner: applies ONLY 0012 (layouts + layout_id), then seeds + backfills.
  runMigrations(dbPath);
}
