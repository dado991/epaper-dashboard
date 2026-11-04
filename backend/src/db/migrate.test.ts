import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { migrateAndOpen, migrationsFolder, runMigrations } from './migrate.js';
import { LAYOUT_TEMPLATE_KEYS } from '../modules/dashboards/layoutTemplates.js';

/**
 * Migrate-runner tests.
 *
 * The schema is consolidated into a single baseline migration, so these tests
 * no longer stage legacy pre-migration states or exercise data backfills.
 * They verify the runner against a fresh DB: the baseline creates the full
 * schema, re-running is idempotent, and the built-in-layout seed is wired in.
 */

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
        'dashboard_previews',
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

  it('creates the current (consolidated) devices shape with its profile defaults', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    const deviceCols = (
      sqlite.prepare(`PRAGMA table_info('devices')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    // The former pre-consolidation columns never exist in the baseline schema.
    expect(deviceCols).not.toContain('active_dashboard_id');
    expect(deviceCols).not.toContain('color_mode');
    expect(deviceCols).toContain('color_model');
    expect(deviceCols).toContain('render_mode');
    expect(deviceCols).toContain('min_render_interval_seconds');

    sqlite
      .prepare(
        `INSERT INTO devices (name, device_token_hash, resolution_width, resolution_height, orientation)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('reTerminal', 'hash', 800, 480, 'landscape');

    const row = sqlite
      .prepare(
        `SELECT color_model, conversion_algorithm, image_format, render_mode, min_render_interval_seconds FROM devices`,
      )
      .get() as {
      color_model: string;
      conversion_algorithm: string;
      image_format: string;
      render_mode: string;
      min_render_interval_seconds: number;
    };
    sqlite.close();

    expect(row.color_model).toBe('1bit-mono');
    expect(row.conversion_algorithm).toBe('dither');
    expect(row.image_format).toBe('png');
    expect(row.render_mode).toBe('lazy');
    expect(row.min_render_interval_seconds).toBe(300);
  });

  it('creates the page-scoped schedule shape (page_id, no device_id) and device_pages', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    const tables = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain('device_pages');

    const scheduleCols = (
      sqlite.prepare(`PRAGMA table_info('schedules')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(scheduleCols).toContain('page_id');
    expect(scheduleCols).not.toContain('device_id');

    // render_cache carries the composite (dashboard_id, device_id) primary key.
    const renderCacheColumns = sqlite.prepare(`PRAGMA table_info('render_cache')`).all() as Array<{
      name: string;
      pk: number;
    }>;
    const pkColumns = renderCacheColumns.filter((c) => c.pk > 0).map((c) => c.name);
    expect(pkColumns.sort()).toEqual(['dashboard_id', 'device_id']);

    sqlite.close();
  });

  it('leaves dashboards without a layout_template column and with a nullable layout_id', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath, { readonly: true });
    const columns = sqlite.prepare(`PRAGMA table_info('dashboards')`).all() as Array<{
      name: string;
      notnull: number;
    }>;
    sqlite.close();

    const layoutId = columns.find((c) => c.name === 'layout_id');
    expect(layoutId).toBeDefined();
    expect(layoutId!.notnull).toBe(0);
    // The former `layout_template` column never exists in the baseline schema.
    expect(columns.some((c) => c.name === 'layout_template')).toBe(false);
  });
});

/**
 * Incremental `0001` migration — `dashboard_previews.stale`.
 *
 * The baseline (`0000_sparkling_adam_destine`) created `dashboard_previews`
 * WITHOUT `stale`; `0001_gigantic_iron_man` appends the column via
 * `ALTER TABLE ... ADD`. These tests verify the column lands correctly in
 * BOTH apply directions — a fresh install (baseline + 0001 together) and an
 * existing DB that already has only the baseline applied — and that the
 * incremental migration preserves existing rows. Everything runs against
 * throwaway temp SQLite files (never the dev/prod volume).
 */
describe('migration 0001: dashboard_previews.stale', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-stale-'));
    dbPath = path.join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fresh DB: dashboard_previews has a stale column defaulting to 0', () => {
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    try {
      const staleCol = (
        sqlite.prepare(`PRAGMA table_info('dashboard_previews')`).all() as Array<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((c) => c.name === 'stale');
      expect(staleCol).toBeDefined();
      expect(staleCol!.notnull).toBe(1);

      // A row inserted without specifying `stale` defaults to 0.
      sqlite
        .prepare(`INSERT INTO dashboards (name, orientation) VALUES (?, ?)`)
        .run('D', 'landscape');
      const dashId = (sqlite.prepare(`SELECT id FROM dashboards`).get() as { id: number }).id;
      sqlite
        .prepare(
          `INSERT INTO dashboard_previews (dashboard_id, image_data, generated_at) VALUES (?, ?, ?)`,
        )
        .run(dashId, Buffer.from([1, 2, 3]), '2025-01-01T00:00:00.000Z');
      const row = sqlite
        .prepare(`SELECT stale FROM dashboard_previews WHERE dashboard_id = ?`)
        .get(dashId) as { stale: number };
      expect(row.stale).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('existing DB (baseline only): 0001 adds stale defaulting to 0 and preserves existing rows', () => {
    // Simulate a pre-existing dev DB whose Drizzle journal already recorded
    // only the original baseline. Stage that state faithfully by running
    // Drizzle's own migrator against a migrations folder containing ONLY the
    // baseline + a single-entry journal — this populates the
    // `__drizzle_migrations` bookkeeping exactly as a real baseline-era DB has
    // it, so the subsequent full run detects 0000 as applied and runs only
    // the incremental 0001 (rather than trying to re-create existing tables).
    const baselineFolder = path.join(dir, 'baseline-only');
    const baselineMeta = path.join(baselineFolder, 'meta');
    mkdirSync(baselineMeta, { recursive: true });
    copyFileSync(
      path.join(migrationsFolder, '0000_sparkling_adam_destine.sql'),
      path.join(baselineFolder, '0000_sparkling_adam_destine.sql'),
    );
    copyFileSync(
      path.join(migrationsFolder, 'meta', '0000_snapshot.json'),
      path.join(baselineMeta, '0000_snapshot.json'),
    );
    // A journal listing only the baseline entry.
    const fullJournal = JSON.parse(
      readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { version: string; dialect: string; entries: Array<{ tag: string }> };
    const baselineOnlyJournal = {
      ...fullJournal,
      entries: fullJournal.entries.filter((e) => e.tag === '0000_sparkling_adam_destine'),
    };
    writeFileSync(
      path.join(baselineMeta, '_journal.json'),
      JSON.stringify(baselineOnlyJournal, null, 2),
    );

    const preSqlite = new Database(dbPath);
    const preDb = drizzle(preSqlite);
    migrate(preDb, { migrationsFolder: baselineFolder });

    // `dashboard_previews` must NOT yet have the stale column at this point.
    const preCols = (
      preSqlite.prepare(`PRAGMA table_info('dashboard_previews')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preCols).not.toContain('stale');

    preSqlite
      .prepare(`INSERT INTO dashboards (name, orientation) VALUES (?, ?)`)
      .run('D', 'landscape');
    const dashId = (preSqlite.prepare(`SELECT id FROM dashboards`).get() as { id: number }).id;
    preSqlite
      .prepare(
        `INSERT INTO dashboard_previews (dashboard_id, image_data, generated_at) VALUES (?, ?, ?)`,
      )
      .run(dashId, Buffer.from([9, 9, 9]), '2024-06-01T00:00:00.000Z');
    preSqlite.close();

    // Now run the full migrator: Drizzle must detect 0000 as already applied
    // (via its migrations journal) and apply ONLY the incremental 0001.
    runMigrations(dbPath);

    const sqlite = new Database(dbPath);
    try {
      const staleCol = (
        sqlite.prepare(`PRAGMA table_info('dashboard_previews')`).all() as Array<{
          name: string;
          notnull: number;
        }>
      ).find((c) => c.name === 'stale');
      expect(staleCol).toBeDefined();
      expect(staleCol!.notnull).toBe(1);

      // The pre-existing row survives and backfills stale = 0.
      const row = sqlite
        .prepare(`SELECT dashboard_id, image_data, generated_at, stale FROM dashboard_previews`)
        .get() as {
        dashboard_id: number;
        image_data: Buffer;
        generated_at: string;
        stale: number;
      };
      expect(row.dashboard_id).toBe(dashId);
      expect(Array.from(row.image_data)).toEqual([9, 9, 9]);
      expect(row.generated_at).toBe('2024-06-01T00:00:00.000Z');
      expect(row.stale).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});

// The migrate runner wires `seedBuiltinLayouts` in after Drizzle applies the
// schema migrations, so a fresh `runMigrations` leaves the seven read-only
// built-ins seeded.
// _Requirements: 2.1, 2.2, 2.3_
describe('runMigrations: built-in layout seed wiring (flexible-layouts)', () => {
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
});
