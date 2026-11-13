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
 * Incremental `0003` migration: render revisions.
 *
 * Staleness of `render_cache` / `dashboard_previews` is computed from revision
 * stamps instead of a stored `stale` flag. `0003` drops both `stale` columns and
 * adds `dashboards.revision` (default 0) plus the `dashboard_rev` stamp columns
 * (default -1, so a pre-existing cached row is stale once). Verified for a fresh install and for an existing DB that has only
 * the earlier migrations applied. Everything runs against throwaway temp files.
 */
describe('migration 0003: render revisions', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-migrate-revisions-'));
    dbPath = path.join(dir, 'test.sqlite');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  type Col = { name: string; notnull: number; dflt_value: string | null };
  const columns = (sqlite: Database.Database, table: string): Col[] =>
    sqlite.prepare(`PRAGMA table_info('${table}')`).all() as Col[];
  it('fresh DB: revision columns exist with the expected defaults and stale is gone', () => {
    runMigrations(dbPath);
    const sqlite = new Database(dbPath);
    try {
      const expectDefault = (table: string, name: string, dflt: string) => {
        const col = columns(sqlite, table).find((c) => c.name === name);
        expect(col, `${table}.${name}`).toBeDefined();
        expect(col!.notnull).toBe(1);
        expect(col!.dflt_value).toBe(dflt);
      };
      expectDefault('dashboards', 'revision', '0');
      expectDefault('render_cache', 'dashboard_rev', '-1');
      expectDefault('dashboard_previews', 'dashboard_rev', '-1');
      expect(columns(sqlite, 'devices').some((c) => c.name === 'revision')).toBe(false);
      expect(columns(sqlite, 'settings').some((c) => c.name === 'render_revision')).toBe(false);
      expect(columns(sqlite, 'render_cache').some((c) => c.name === 'stale')).toBe(false);
      expect(columns(sqlite, 'dashboard_previews').some((c) => c.name === 'stale')).toBe(false);
    } finally {
      sqlite.close();
    }
  });
  it('existing DB (0000-0002 applied): 0003 keeps rows, revisions start at 0, stamps at -1', () => {
    // Stage a pre-0003 DB by running Drizzle's own migrator against a folder with
    // every migration except 0003 (and the matching journal), so the full run
    // below applies only 0003 on top of existing data.
    const priorFolder = path.join(dir, 'prior');
    const priorMeta = path.join(priorFolder, 'meta');
    mkdirSync(priorMeta, { recursive: true });
    const fullJournal = JSON.parse(
      readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { version: string; dialect: string; entries: Array<{ tag: string }> };
    const prior = fullJournal.entries.filter((e) => !e.tag.startsWith('0003_'));
    for (const e of prior) {
      copyFileSync(
        path.join(migrationsFolder, `${e.tag}.sql`),
        path.join(priorFolder, `${e.tag}.sql`),
      );
    }
    writeFileSync(
      path.join(priorMeta, '_journal.json'),
      JSON.stringify({ ...fullJournal, entries: prior }, null, 2),
    );
    const preSqlite = new Database(dbPath);
    migrate(drizzle(preSqlite), { migrationsFolder: priorFolder });
    expect(columns(preSqlite, 'render_cache').map((c) => c.name)).toContain('stale');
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

    runMigrations(dbPath);
    const sqlite = new Database(dbPath);
    try {
      const row = sqlite
        .prepare(
          `SELECT dashboard_id, image_data, generated_at, dashboard_rev FROM dashboard_previews`,
        )
        .get() as {
        dashboard_id: number;
        image_data: Buffer;
        generated_at: string;
        dashboard_rev: number;
      };
      expect(row.dashboard_id).toBe(dashId);
      expect(Array.from(row.image_data)).toEqual([9, 9, 9]);
      expect(row.generated_at).toBe('2024-06-01T00:00:00.000Z');
      // Pre-existing cached rows are stale once (stamps never match a real revision).
      expect(row.dashboard_rev).toBe(-1);
      expect(
        (sqlite.prepare(`SELECT revision FROM dashboards`).get() as { revision: number }).revision,
      ).toBe(0);
      expect(columns(sqlite, 'dashboard_previews').some((c) => c.name === 'stale')).toBe(false);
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
