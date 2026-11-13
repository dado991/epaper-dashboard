import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { applyRestore } from './importService.js';
import { transformToCurrent } from './transform.js';
import {
  WIDGET_IMAGES_ASSET_DIR,
  type LogicalData,
  type AppConfigRow,
  type DashboardRow,
  type LayoutRow,
  type DashboardWidgetRow,
  type DeviceRow,
  type DevicePageRow,
  type EventRow,
  type LegacyWidgetRowV2,
  type ScheduleRow,
  type SettingsRow,
  type WidgetRow,
} from './format.js';

// ---------------------------------------------------------------------------
// Helpers for building complete, schema-faithful LogicalData rows.
//
// Each builder fills EVERY column `importService.insertAll` binds, matching the
// `$inferSelect` row types from format.ts. The `applyRestore` INSERT statements
// use named parameters, so every property must be present.
// ---------------------------------------------------------------------------

function settingsRow(overrides: Partial<SettingsRow> = {}): SettingsRow {
  return {
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: 'hash',
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
    theme: 'light',
    eventRetentionHours: 72,
    ...overrides,
  };
}

function appConfigRow(key: string, value: string): AppConfigRow {
  return { key, value };
}

function layoutRow(id: number, overrides: Partial<LayoutRow> = {}): LayoutRow {
  return {
    id,
    name: `Layout ${id}`,
    builtinKey: 'single',
    readOnly: 1,
    basePresetKey: 'single',
    dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }),
    ...overrides,
  };
}

function dashboardRow(id: number, overrides: Partial<DashboardRow> = {}): DashboardRow {
  return {
    id,
    name: `Dashboard ${id}`,
    orientation: 'landscape',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalSeconds: 10800,
    // References a Layout present in the backup payload (the restore wipes
    // and replaces the `layouts` table from the backup — see layoutRow()).
    layoutId: 1,
    ...overrides,
  };
}

function widgetRow(id: number, overrides: Partial<WidgetRow> = {}): WidgetRow {
  return {
    id,
    name: `Widget ${id}`,
    type: 'static_text',
    config: JSON.stringify({ text: `widget ${id}` }),
    minFetchIntervalSeconds: 10800,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    lastSuccessAt: null,
    nextRetryAt: null,
    fetchErrorCount: 0,
    ...overrides,
  };
}

function deviceRow(id: number, overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    id,
    name: `Device ${id}`,
    deviceTokenHash: `token-hash-${id}`,
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    conversionThreshold: 128,
    imageFormat: 'png',
    jpegQuality: 80,
    screenType: null,
    renderMode: 'lazy',
    minRenderIntervalSeconds: 300,
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function devicePageRow(
  id: number,
  deviceId: number,
  defaultDashboardId: number,
  pageOrder: number,
): DevicePageRow {
  return { id, deviceId, pageOrder, defaultDashboardId };
}

function dashboardWidgetRow(
  dashboardId: number,
  widgetId: number,
  slotIndex: number,
): DashboardWidgetRow {
  return { dashboardId, widgetId, slotIndex };
}

function scheduleRow(
  id: number,
  pageId: number,
  dashboardId: number,
  overrides: Partial<ScheduleRow> = {},
): ScheduleRow {
  return {
    id,
    pageId,
    dashboardId,
    daysOfWeek: null,
    startTime: null,
    endTime: null,
    priority: 0,
    isActive: 1,
    ...overrides,
  };
}

function eventRow(id: number, overrides: Partial<EventRow> = {}): EventRow {
  return {
    id,
    eventType: 'backup-created',
    createdAt: '2025-01-01T00:00:00.000Z',
    description: `event ${id}`,
    deviceId: null,
    dashboardId: null,
    widgetId: null,
    ...overrides,
  };
}

/** An empty LogicalData payload; each facet is filled per-test. */
function emptyData(): LogicalData {
  return {
    settings: [],
    appConfig: [],
    layouts: [],
    dashboards: [],
    widgets: [],
    devices: [],
    devicePages: [],
    dashboardWidgets: [],
    schedules: [],
    events: [],
  };
}

// ---------------------------------------------------------------------------
// Snapshotting: capture every in-scope table as plain row arrays so we can do
// deep-equality "DB unchanged" / "DB equals backup" assertions.
// ---------------------------------------------------------------------------

/** The in-scope tables, in a stable order, keyed as plain SQL table names. */
const SNAPSHOT_TABLES = [
  'settings',
  'app_config',
  'dashboards',
  'widgets',
  'devices',
  'device_pages',
  'dashboard_widgets',
  'schedules',
  'events',
] as const;

type Snapshot = Record<string, Array<Record<string, unknown>>>;

/** Reads every in-scope table into a comparable snapshot (ordered by rowid). */
function snapshot(sqlite: Database.Database): Snapshot {
  const snap: Snapshot = {};
  for (const table of SNAPSHOT_TABLES) {
    snap[table] = sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<
      Record<string, unknown>
    >;
  }
  return snap;
}

/** Seeds a non-empty baseline installation directly via SQL (ids preserved). */
function seedBaseline(sqlite: Database.Database): void {
  sqlite
    .prepare(
      `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system,
         language, locale, theme, event_retention_hours)
       VALUES (1, 'olduser', 'oldhash', 'Europe/Rome', 'imperial', 'it', 'it', 'dark', 24)`,
    )
    .run();
  sqlite
    .prepare(`INSERT INTO app_config (key, value) VALUES ('session_secret', 'old-secret')`)
    .run();
  sqlite
    .prepare(
      `INSERT INTO dashboards (id, name, layout_id, orientation)
       VALUES (10, 'Old Dashboard', 1, 'portrait')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO widgets (id, name, type, config)
       VALUES (20, 'Old Widget', 'static_text', '{"text":"old"}')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation)
       VALUES (30, 'Old Device', 'old-token', 800, 480, 'landscape')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO device_pages (id, device_id, page_order, default_dashboard_id)
       VALUES (40, 30, 0, 10)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO dashboard_widgets (dashboard_id, widget_id, slot_index) VALUES (10, 20, 0)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO schedules (id, page_id, dashboard_id, priority, is_active)
       VALUES (50, 40, 10, 5, 1)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO events (id, event_type, created_at, description)
       VALUES (60, 'backup-created', '2024-12-31T00:00:00.000Z', 'old event')`,
    )
    .run();
}

/**
 * Builds a complete, FK-consistent backup payload distinct from the baseline:
 * different ids, different values, so a restore is clearly observable.
 */
function distinctBackup(): LogicalData {
  return {
    settings: [settingsRow({ adminUsername: 'restored', timezone: 'America/New_York' })],
    appConfig: [appConfigRow('session_secret', 'restored-secret'), appConfigRow('extra', 'v')],
    layouts: [layoutRow(1)],
    dashboards: [dashboardRow(1), dashboardRow(2, { name: 'Second' })],
    widgets: [widgetRow(3), widgetRow(4)],
    devices: [deviceRow(5)],
    devicePages: [devicePageRow(6, 5, 1, 0)],
    dashboardWidgets: [dashboardWidgetRow(1, 3, 0), dashboardWidgetRow(2, 4, 0)],
    schedules: [scheduleRow(7, 6, 2, { priority: 9 })],
    events: [eventRow(8, { description: 'restored event' })],
  };
}

describe('applyRestore', () => {
  let db: DbClient;
  let sqlite: Database.Database;
  let cleanupDb: () => void;
  let imageDir: string;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    sqlite = t.sqlite;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restore-img-'));
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
  });

  it('fully replaces a non-empty DB with the backup rows, ids preserved (Req 10.1, 10.2, 10.3)', async () => {
    seedBaseline(sqlite);
    const data = distinctBackup();

    const result = await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });
    expect(result.assetsWritten).toBe(0);
    expect(result.assetsSkipped).toBe(0);

    // Old rows are gone; the restored rows (with their exact ids) are present.
    const dashboards = db.select().from(schema.dashboards).all();
    expect(dashboards.map((d) => d.id).sort((a, b) => a - b)).toEqual([1, 2]);

    const widgets = db.select().from(schema.widgets).all();
    expect(widgets.map((w) => w.id).sort((a, b) => a - b)).toEqual([3, 4]);

    const devices = db.select().from(schema.devices).all();
    expect(devices.map((d) => d.id)).toEqual([5]);

    const pages = db.select().from(schema.devicePages).all();
    expect(pages.map((p) => p.id)).toEqual([6]);
    expect(pages[0]!.deviceId).toBe(5);
    expect(pages[0]!.defaultDashboardId).toBe(1);

    const schedules = db.select().from(schema.schedules).all();
    expect(schedules.map((s) => s.id)).toEqual([7]);
    expect(schedules[0]!.priority).toBe(9);

    const events = db.select().from(schema.events).all();
    expect(events.map((e) => e.id)).toEqual([8]);

    const settings = db.select().from(schema.settings).all();
    expect(settings).toHaveLength(1);
    expect(settings[0]!.adminUsername).toBe('restored');
    expect(settings[0]!.timezone).toBe('America/New_York');

    const appConfig = db.select().from(schema.appConfig).all();
    expect(appConfig.map((r) => r.key).sort()).toEqual(['extra', 'session_secret']);
    expect(appConfig.find((r) => r.key === 'session_secret')!.value).toBe('restored-secret');

    // The old baseline ids (10/20/30/40/50/60) are entirely gone.
    expect(dashboards.some((d) => d.id === 10)).toBe(false);
    expect(widgets.some((w) => w.id === 20)).toBe(false);
    expect(devices.some((d) => d.id === 30)).toBe(false);
  });

  it('restores an archive without any render-revision field: dashboard revision takes the DB default and render_cache is wiped', async () => {
    // The row builders model the archive format, which carries no revision
    // field (an archive written before render revisions existed looks the same).
    seedBaseline(sqlite);
    sqlite.prepare('UPDATE dashboards SET revision = 7 WHERE id = 10').run();
    sqlite
      .prepare(
        `INSERT INTO render_cache (dashboard_id, device_id, image_data, data_hash, generated_at,
           dashboard_rev)
         VALUES (10, 30, X'0102', 'h', '2025-01-01T00:00:00.000Z', 7)`,
      )
      .run();
    const data = distinctBackup();
    expect(Object.keys(data.dashboards[0]!)).not.toContain('revision');

    await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });

    const dashboards = db.select().from(schema.dashboards).all();
    expect(dashboards.length).toBeGreaterThan(0);
    expect(dashboards.every((d) => d.revision === 0)).toBe(true);
    const rc = sqlite.prepare('SELECT COUNT(*) AS n FROM render_cache').get() as { n: number };
    expect(rc.n).toBe(0);
  });
  it('places staged widget-image assets into the live dir after a successful apply (Req 10.6)', async () => {
    seedBaseline(sqlite);
    const data = emptyData();
    data.widgets = [widgetRow(1)];

    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const assets = new Map<string, Uint8Array>([
      [`${WIDGET_IMAGES_ASSET_DIR}/1.png`, new Uint8Array(imageBytes)],
    ]);

    const result = await applyRestore(sqlite, db, data, assets, { widgetImageDir: imageDir });

    expect(result.assetsWritten).toBe(1);
    expect(result.assetsSkipped).toBe(0);

    const placed = path.join(imageDir, '1.png');
    expect(readdirSync(imageDir)).toContain('1.png');
    expect(readFileSync(placed)).toEqual(imageBytes);

    // No staging directory remnants left behind.
    expect(readdirSync(imageDir).some((f) => f.startsWith('.restore-staging-'))).toBe(false);
  });

  it('wipes the regenerable preview caches (widget_previews, dashboard_previews) and does not repopulate them (Req 10.7)', async () => {
    // Seed pre-existing baseline data plus a widget_previews and a
    // dashboard_previews row (both regenerable caches). The apply must clear
    // them as part of the wipe and never re-insert — they stay empty and are
    // refilled by the post-restore regeneration pass / on-demand.
    seedBaseline(sqlite);
    sqlite
      .prepare(
        `INSERT INTO widget_previews (widget_id, image_data, generated_at)
         VALUES (20, X'0102', '2025-01-01T00:00:00.000Z')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO dashboard_previews (dashboard_id, image_data, generated_at)
         VALUES (10, X'0304', '2025-01-01T00:00:00.000Z')`,
      )
      .run();

    // A clean backup carrying only a layout + a dashboard + a widget.
    const data = emptyData();
    data.layouts = [layoutRow(1)];
    data.dashboards = [dashboardRow(1)];
    data.widgets = [widgetRow(3)];

    await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });

    // Both regenerable caches are empty after the restore (never repopulated).
    const wp = sqlite.prepare('SELECT COUNT(*) AS n FROM widget_previews').get() as { n: number };
    const dp = sqlite.prepare('SELECT COUNT(*) AS n FROM dashboard_previews').get() as {
      n: number;
    };
    expect(wp.n).toBe(0);
    expect(dp.n).toBe(0);
  });

  it('rolls back the whole apply on a mid-transaction error, leaving the DB unchanged (Req 10.8)', async () => {
    seedBaseline(sqlite);
    const before = snapshot(sqlite);

    // A device_pages row referencing a non-existent device id (99) violates the
    // FK — the INSERT throws inside the transaction, forcing a full rollback.
    const data = emptyData();
    data.layouts = [layoutRow(1)];
    data.dashboards = [dashboardRow(1)];
    data.devicePages = [devicePageRow(1, 99, 1, 0)];

    await expect(
      applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir }),
    ).rejects.toThrow();

    // The live DB is byte-for-byte identical to its pre-apply state.
    expect(snapshot(sqlite)).toEqual(before);
  });

  it('leaves the DB unchanged when asset staging fails before the transaction (Req 10.5)', async () => {
    seedBaseline(sqlite);
    const before = snapshot(sqlite);

    // Point widgetImageDir at a path under a REGULAR FILE so creating the
    // staging directory (mkdir) fails with ENOTDIR — staging throws before any
    // DB write happens.
    const blockingFile = path.join(imageDir, 'not-a-dir');
    writeFileSync(blockingFile, 'x');
    const badImageDir = path.join(blockingFile, 'images');

    const data = distinctBackup();
    const assets = new Map<string, Uint8Array>([
      [`${WIDGET_IMAGES_ASSET_DIR}/1.png`, new Uint8Array([1, 2, 3])],
    ]);

    await expect(
      applyRestore(sqlite, db, data, assets, { widgetImageDir: badImageDir }),
    ).rejects.toThrow();

    // No wipe, no insert — the DB equals the pre-apply snapshot.
    expect(snapshot(sqlite)).toEqual(before);
  });

  it('skips an unusable (traversal) asset path without failing the apply', async () => {
    // A skippable (traversal) asset path is skipped, not fatal; the apply still
    // succeeds. Covered here to pin the skip vs. fail boundary.
    seedBaseline(sqlite);
    const data = emptyData();
    data.widgets = [widgetRow(1)];

    const assets = new Map<string, Uint8Array>([
      ['assets/widget-images/..', new Uint8Array([1, 2, 3])],
    ]);

    const result = await applyRestore(sqlite, db, data, assets, { widgetImageDir: imageDir });
    expect(result.assetsSkipped).toBe(1);
    expect(result.assetsWritten).toBe(0);
    // The restore still applied.
    expect(
      db
        .select()
        .from(schema.widgets)
        .all()
        .map((w) => w.id),
    ).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// Property-based test (fast-check) — backup-restore spec, Task 6.2.
//
// Property: "For any backup applied over any existing state, a successful
// restore replaces all in-scope entities with exactly the backup's rows
// (identifiers preserved), and any failure during asset staging or the apply
// transaction leaves the live database identical to its pre-apply state."
//
// Validates: Requirements 10.1, 10.2, 10.3, 10.5, 10.8
//
// Strategy: generate an arbitrary FK-consistent PRE-EXISTING state and an
// arbitrary FK-consistent BACKUP state, both with explicit ids. A single
// migrated DB is reused across runs (per-run migration is too slow); each run
// resets all tables + autoincrement first. Two facets per run:
//   (success) seed pre-state, apply backup, assert the DB equals exactly the
//             backup rows with ids preserved.
//   (failure) seed pre-state, snapshot, apply a backup mutated to violate a FK
//             mid-transaction, assert the throw AND the DB equals the snapshot.
// ---------------------------------------------------------------------------

/** A generated FK-consistent logical state with explicit ids. */
interface GenState {
  withSettings: boolean;
  appConfig: Array<{ key: string; value: string }>;
  dashboardCount: number;
  widgetCount: number;
  deviceCount: number;
  eventCount: number;
  pagePlans: Array<{ deviceSel: number; dashSel: number }>;
  dwPlans: Array<{ dashSel: number; widgetSel: number }>;
  schedulePlans: Array<{ pageSel: number; dashSel: number }>;
}

/** fast-check generator for FK-consistent states. */
function genStateArb(): fc.Arbitrary<GenState> {
  return fc.record({
    withSettings: fc.boolean(),
    appConfig: fc
      .uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 4 })
      .map((keys) => keys.map((key, i) => ({ key, value: `v${i}` }))),
    dashboardCount: fc.integer({ min: 0, max: 4 }),
    widgetCount: fc.integer({ min: 0, max: 4 }),
    deviceCount: fc.integer({ min: 0, max: 3 }),
    eventCount: fc.integer({ min: 0, max: 3 }),
    pagePlans: fc.array(fc.record({ deviceSel: fc.nat(), dashSel: fc.nat() }), { maxLength: 5 }),
    dwPlans: fc.array(fc.record({ dashSel: fc.nat(), widgetSel: fc.nat() }), { maxLength: 6 }),
    schedulePlans: fc.array(fc.record({ pageSel: fc.nat(), dashSel: fc.nat() }), { maxLength: 5 }),
  });
}

/**
 * Materializes a generated state into a complete, FK-consistent LogicalData
 * payload with explicit, FK-safe ids. ids are chosen 1-based per entity kind so
 * the resulting payload can be inserted directly by `applyRestore` (which
 * preserves ids verbatim).
 */
function materialize(state: GenState): LogicalData {
  const data = emptyData();

  if (state.withSettings) data.settings = [settingsRow()];
  data.appConfig = state.appConfig.map((r) => appConfigRow(r.key, r.value));

  const dashboardIds = Array.from({ length: state.dashboardCount }, (_v, i) => i + 1);
  // Every dashboardRow points at layout id 1 (see dashboardRow); include that
  // layout whenever any dashboard exists so the dashboard inserts satisfy the
  // layouts FK (the restore wipes + re-inserts layouts before dashboards).
  if (dashboardIds.length > 0) data.layouts = [layoutRow(1)];
  data.dashboards = dashboardIds.map((id) => dashboardRow(id));

  const widgetIds = Array.from({ length: state.widgetCount }, (_v, i) => i + 1);
  data.widgets = widgetIds.map((id) => widgetRow(id));

  const deviceIds = Array.from({ length: state.deviceCount }, (_v, i) => i + 1);
  data.devices = deviceIds.map((id) => deviceRow(id));

  // device_pages: need a device AND a dashboard. UNIQUE(deviceId, pageOrder).
  const pageIds: number[] = [];
  if (deviceIds.length > 0 && dashboardIds.length > 0) {
    const perDeviceOrder = new Map<number, number>();
    let nextPageId = 1;
    for (const plan of state.pagePlans) {
      const deviceId = deviceIds[plan.deviceSel % deviceIds.length]!;
      const dashboardId = dashboardIds[plan.dashSel % dashboardIds.length]!;
      const order = perDeviceOrder.get(deviceId) ?? 0;
      perDeviceOrder.set(deviceId, order + 1);
      const id = nextPageId++;
      pageIds.push(id);
      data.devicePages.push(devicePageRow(id, deviceId, dashboardId, order));
    }
  }

  // dashboard_widgets: PK (dashboardId, slotIndex). Need a dashboard + a widget.
  if (dashboardIds.length > 0 && widgetIds.length > 0) {
    const perDashboardSlot = new Map<number, number>();
    for (const plan of state.dwPlans) {
      const dashboardId = dashboardIds[plan.dashSel % dashboardIds.length]!;
      const widgetId = widgetIds[plan.widgetSel % widgetIds.length]!;
      const slot = perDashboardSlot.get(dashboardId) ?? 0;
      perDashboardSlot.set(dashboardId, slot + 1);
      data.dashboardWidgets.push(dashboardWidgetRow(dashboardId, widgetId, slot));
    }
  }

  // schedules: need a device_page AND a dashboard.
  if (pageIds.length > 0 && dashboardIds.length > 0) {
    let nextScheduleId = 1;
    for (const plan of state.schedulePlans) {
      const pageId = pageIds[plan.pageSel % pageIds.length]!;
      const dashboardId = dashboardIds[plan.dashSel % dashboardIds.length]!;
      data.schedules.push(scheduleRow(nextScheduleId++, pageId, dashboardId));
    }
  }

  for (let i = 1; i <= state.eventCount; i++) {
    data.events.push(eventRow(i));
  }

  return data;
}

/** Resets all in-scope tables + autoincrement so each run starts clean. */
function resetDb(sqlite: Database.Database): void {
  const order = [
    'render_cache',
    'widget_previews',
    'dashboard_previews',
    'schedules',
    'dashboard_widgets',
    'device_pages',
    'events',
    'devices',
    'widgets',
    'dashboards',
    'app_config',
    'settings',
  ];
  for (const table of order) sqlite.prepare(`DELETE FROM ${table}`).run();
  sqlite.exec('DELETE FROM sqlite_sequence');
}

describe('applyRestore — property: full replace preserves ids; any failure leaves the DB unchanged', () => {
  let propDb: DbClient;
  let propSqlite: Database.Database;
  let cleanupPropDb: () => void;
  let propImageDir: string;

  beforeEach(() => {
    const t = createTestDb();
    propDb = t.db;
    propSqlite = t.sqlite;
    cleanupPropDb = t.cleanup;
    propImageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restore-prop-'));
  });

  afterEach(() => {
    cleanupPropDb();
    rmSync(propImageDir, { recursive: true, force: true });
  });

  it('a successful restore replaces all state with exactly the backup rows (ids preserved) (Req 10.1, 10.2, 10.3)', async () => {
    await fc.assert(
      fc.asyncProperty(genStateArb(), genStateArb(), async (preState, backupState) => {
        resetDb(propSqlite);
        for (const f of readdirSync(propImageDir))
          rmSync(path.join(propImageDir, f), { force: true });

        // Seed arbitrary pre-existing state via the real apply path (no assets).
        const pre = materialize(preState);
        await applyRestore(propSqlite, propDb, pre, new Map(), { widgetImageDir: propImageDir });

        // Restore the backup OVER the pre-existing state, then snapshot.
        const backup = materialize(backupState);
        await applyRestore(propSqlite, propDb, backup, new Map(), { widgetImageDir: propImageDir });
        const afterRestore = snapshot(propSqlite);

        // Build the "expected" snapshot: reset and seed ONLY the backup.
        resetDb(propSqlite);
        await applyRestore(propSqlite, propDb, backup, new Map(), { widgetImageDir: propImageDir });
        const expected = snapshot(propSqlite);

        expect(afterRestore).toEqual(expected);
      }),
      { numRuns: 60 },
    );
  }, 30000);

  it('a failure during the apply transaction leaves the DB identical to its pre-apply state (Req 10.8)', async () => {
    await fc.assert(
      fc.asyncProperty(genStateArb(), genStateArb(), async (preState, backupState) => {
        resetDb(propSqlite);

        const pre = materialize(preState);
        await applyRestore(propSqlite, propDb, pre, new Map(), { widgetImageDir: propImageDir });
        const before = snapshot(propSqlite);

        // Mutate the backup to guarantee a mid-transaction FK violation: a
        // device_pages row pointing at a device id that does not exist in the
        // payload. This insert throws inside the txn, forcing a full rollback.
        const backup = materialize(backupState);
        // dashboardRow(1) references layout 1; include it so the dashboard
        // insert succeeds and the FK violation we assert comes from the bogus
        // device_pages.deviceId (999999), not a missing layout.
        backup.layouts = [layoutRow(1)];
        backup.dashboards = [dashboardRow(1)];
        backup.devicePages = [devicePageRow(1, 999999, 1, 0)];

        await expect(
          applyRestore(propSqlite, propDb, backup, new Map(), { widgetImageDir: propImageDir }),
        ).rejects.toThrow();

        expect(snapshot(propSqlite)).toEqual(before);
      }),
      { numRuns: 60 },
    );
  }, 30000);

  it('a failure during asset staging leaves the DB identical to its pre-apply state (Req 10.5)', async () => {
    await fc.assert(
      fc.asyncProperty(genStateArb(), genStateArb(), async (preState, backupState) => {
        resetDb(propSqlite);
        for (const f of readdirSync(propImageDir))
          rmSync(path.join(propImageDir, f), { force: true });

        const pre = materialize(preState);
        await applyRestore(propSqlite, propDb, pre, new Map(), { widgetImageDir: propImageDir });
        const before = snapshot(propSqlite);

        // Make staging fail: a widgetImageDir whose staging dir cannot be
        // created because an ancestor path component is a regular file.
        const blockingFile = path.join(
          propImageDir,
          `blocker-${Math.random().toString(36).slice(2)}`,
        );
        writeFileSync(blockingFile, 'x');
        const badDir = path.join(blockingFile, 'images');

        const backup = materialize(backupState);
        const assets = new Map<string, Uint8Array>([
          [`${WIDGET_IMAGES_ASSET_DIR}/1.png`, new Uint8Array([1, 2, 3])],
        ]);

        await expect(
          applyRestore(propSqlite, propDb, backup, assets, { widgetImageDir: badDir }),
        ).rejects.toThrow();

        expect(snapshot(propSqlite)).toEqual(before);
      }),
      { numRuns: 60 },
    );
  }, 30000);
});

// ---------------------------------------------------------------------------
// Backup v2 -> v3 end-to-end at the IMPORTER level (Req 11.2, 11.3).
//
// transform.test.ts already proves the pure v2 -> v3 transform in isolation.
// This suite closes the remaining gap: it drives a v2 LogicalData payload
// (legacy widget rows carrying `refreshIntervalSeconds`, with none of the
// Phase-2 columns) through the REAL `transformToCurrent` AND the REAL
// `applyRestore` insert path, then reads the widget rows back out of SQLite.
//
// This is the guard for the importer-insert fix from task 4.6: `insertAll`
// binds `min_fetch_interval_seconds`, `last_success_at`, `next_retry_at` and
// `fetch_error_count`, so a regression that dropped one of those bindings (or
// mis-mapped the legacy interval) would be caught here — the pure-transform
// test alone would not notice, because it never touches the database.
// ---------------------------------------------------------------------------

/** Builds a legacy (v2) widget row carrying `refreshIntervalSeconds`. */
function legacyWidgetV2(
  id: number,
  refreshIntervalSeconds: number,
  overrides: Partial<LegacyWidgetRowV2> = {},
): LegacyWidgetRowV2 {
  return {
    id,
    name: `Legacy Widget ${id}`,
    type: 'weather',
    config: JSON.stringify({ provider: 'metno', lat: 0, lon: 0 }),
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    refreshIntervalSeconds,
    ...overrides,
  };
}

/** A v2 LogicalData payload whose widgets are legacy (refreshIntervalSeconds) rows. */
function v2DataWithWidgets(legacyWidgets: LegacyWidgetRowV2[]): LogicalData {
  return {
    settings: [],
    appConfig: [],
    layouts: [],
    dashboards: [],
    widgets: legacyWidgets as unknown as LogicalData['widgets'],
    devices: [],
    devicePages: [],
    dashboardWidgets: [],
    schedules: [],
    events: [],
  };
}

describe('backup v2 -> v3: transform + applyRestore writes the new widget columns (Req 11.2, 11.3)', () => {
  let db: DbClient;
  let sqlite: Database.Database;
  let cleanupDb: () => void;
  let imageDir: string;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    sqlite = t.sqlite;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restore-v2v3-'));
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
  });

  it('maps refreshIntervalSeconds -> min_fetch_interval_seconds and defaults the new columns on import', async () => {
    // A v2 archive with two legacy widgets: a 3h interval and a "no limit" (0).
    const v2 = v2DataWithWidgets([
      legacyWidgetV2(1, 10800, { name: 'Three Hours' }),
      legacyWidgetV2(2, 0, { name: 'No Limit' }),
    ]);

    // Upgrade v2 -> v3 (CURRENT) through the real transform chain, then import.
    const { data, skipped } = transformToCurrent(v2, 2);
    expect(skipped).toEqual([]);

    await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });

    const rows = db
      .select()
      .from(schema.widgets)
      .all()
      .sort((a, b) => a.id - b.id);
    expect(rows.map((w) => w.id)).toEqual([1, 2]);

    // The legacy interval is preserved verbatim into the floor column...
    expect(rows[0]!.minFetchIntervalSeconds).toBe(10800);
    expect(rows[1]!.minFetchIntervalSeconds).toBe(0);

    // ...and the three Phase-2 bookkeeping columns are defaulted on every row.
    for (const w of rows) {
      expect(w.lastSuccessAt).toBeNull();
      expect(w.nextRetryAt).toBeNull();
      expect(w.fetchErrorCount).toBe(0);
    }
  });

  it('preserves the non-interval widget columns across the v2 -> v3 import', async () => {
    const v2 = v2DataWithWidgets([
      legacyWidgetV2(7, 1200, {
        name: 'Keep Me',
        type: 'weather',
        config: '{"provider":"metno","lat":1,"lon":2}',
        lastFetchedAt: '2024-02-03T04:05:06.000Z',
        lastDataJson: '{"temp":21}',
        lastFetchStatus: 'ok',
      }),
    ]);

    const { data } = transformToCurrent(v2, 2);
    await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });

    const row = db.select().from(schema.widgets).all()[0]!;
    expect(row.id).toBe(7);
    expect(row.name).toBe('Keep Me');
    expect(row.type).toBe('weather');
    expect(row.config).toBe('{"provider":"metno","lat":1,"lon":2}');
    expect(row.lastFetchedAt).toBe('2024-02-03T04:05:06.000Z');
    expect(row.lastDataJson).toBe('{"temp":21}');
    expect(row.lastFetchStatus).toBe('ok');
    expect(row.minFetchIntervalSeconds).toBe(1200);
  });

  it('property: any valid legacy interval lands verbatim in min_fetch_interval_seconds after import', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 86_400 }), async (seconds) => {
        // Reset the single reused DB each run (migrating per run is too slow).
        resetDb(sqlite);

        const v2 = v2DataWithWidgets([legacyWidgetV2(1, seconds)]);
        const { data } = transformToCurrent(v2, 2);
        await applyRestore(sqlite, db, data, new Map(), { widgetImageDir: imageDir });

        const row = db.select().from(schema.widgets).all()[0]!;
        expect(row.minFetchIntervalSeconds).toBe(seconds);
        expect(row.lastSuccessAt).toBeNull();
        expect(row.nextRetryAt).toBeNull();
        expect(row.fetchErrorCount).toBe(0);
      }),
      { numRuns: 40 },
    );
  }, 30000);
});
