import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { unzipSync } from 'fflate';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { LAYOUT_TEMPLATE_KEYS } from '../dashboards/layoutTemplates.js';
import { exportBackup } from './exportService.js';
import {
  CURRENT_BACKUP_FORMAT_VERSION,
  DATA_FILE_PATHS,
  ENTITY_INSERT_ORDER,
  MANIFEST_PATH,
  WIDGET_IMAGES_ASSET_DIR,
  type BackupManifest,
  type EntityKind,
} from './format.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function textDecode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8');
}

/** Seeds a dashboard + an upload-image widget whose src points into imageDir. */
function seed(db: DbClient, imageDir: string): { widgetId: number; imageBytes: Buffer } {
  const [dashboard] = db
    .insert(schema.dashboards)
    .values({ name: 'Home', layoutId: 1, orientation: 'landscape' })
    .returning()
    .all();

  const imagePath = path.join(imageDir, '1.png');
  const [widget] = db
    .insert(schema.widgets)
    .values({
      name: 'Pic',
      type: 'static_image',
      config: JSON.stringify({ src: imagePath, imageSourceMode: 'upload', alt: '' }),
    })
    .returning()
    .all();

  db.insert(schema.dashboardWidgets)
    .values({ dashboardId: dashboard!.id, widgetId: widget!.id, slotIndex: 0 })
    .run();

  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  return { widgetId: widget!.id, imageBytes };
}

describe('exportBackup', () => {
  let db: DbClient;
  let cleanupDb: () => void;
  let imageDir: string;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-widget-images-'));
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
  });

  it('produces a zip whose manifest records version, counts, and file checksums', async () => {
    const { imageBytes } = seed(db, imageDir);
    writeFileSync(path.join(imageDir, '1.png'), imageBytes);

    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '1.2.3',
      schemaMarker: '0011_lowly_cannonball',
    });

    expect(result.warnings).toEqual([]);
    expect(result.manifest.backupFormatVersion).toBe(CURRENT_BACKUP_FORMAT_VERSION);
    expect(result.manifest.appVersion).toBe('1.2.3');
    expect(result.manifest.schemaMarker).toBe('0011_lowly_cannonball');
    expect(() => new Date(result.manifest.createdAt).toISOString()).not.toThrow();

    // Per-entity counts reflect the seeded data.
    expect(result.manifest.counts.dashboards).toBe(1);
    expect(result.manifest.counts.widgets).toBe(1);
    expect(result.manifest.counts.dashboardWidgets).toBe(1);
    expect(result.manifest.counts.devices).toBe(0);
    expect(result.manifest.counts.events).toBe(0);

    const unzipped = unzipSync(new Uint8Array(result.archive));

    // Manifest + every data/*.json file is present.
    expect(Object.keys(unzipped)).toContain(MANIFEST_PATH);
    for (const archivePath of Object.values(DATA_FILE_PATHS)) {
      expect(Object.keys(unzipped)).toContain(archivePath);
      // Checksum in the manifest matches the actual file bytes.
      expect(result.manifest.files[archivePath]!.sha256).toBe(sha256Hex(unzipped[archivePath]!));
    }

    // The embedded manifest matches the returned manifest.
    const embedded = JSON.parse(textDecode(unzipped[MANIFEST_PATH]!)) as BackupManifest;
    expect(embedded).toEqual(result.manifest);
  });

  it('never writes the dashboard render revision into the archive', async () => {
    seed(db, imageDir);
    db.insert(schema.devices)
      .values({
        name: 'Dev',
        deviceTokenHash: 'tok',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      })
      .run();
    db.insert(schema.settings)
      .values({
        adminUsername: 'admin',
        adminPasswordHash: 'x',
        timezone: 'UTC',
        unitSystem: 'metric',
      })
      .run();
    // Non-default counter, so a leaking column would be visible.
    db.update(schema.dashboards).set({ revision: 4 }).run();
    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '1.2.3',
      schemaMarker: 'x',
    });
    const unzipped = unzipSync(new Uint8Array(result.archive));
    for (const kind of ['settings', 'dashboards', 'devices'] as const) {
      const rows = JSON.parse(textDecode(unzipped[DATA_FILE_PATHS[kind]]!)) as Array<
        Record<string, unknown>
      >;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(Object.keys(row)).not.toContain('revision');
      }
    }
  });
  it('includes a present widget-image asset with a matching checksum', async () => {
    const { widgetId, imageBytes } = seed(db, imageDir);
    writeFileSync(path.join(imageDir, '1.png'), imageBytes);

    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '0.1.0',
      schemaMarker: 'test',
    });

    const assetPath = `${WIDGET_IMAGES_ASSET_DIR}/1.png`;
    const asset = result.manifest.assets.find((a) => a.path === assetPath);
    expect(asset).toBeDefined();
    expect(asset!.present).toBe(true);
    expect(asset!.widgetId).toBe(widgetId);
    expect(asset!.sha256).toBe(sha256Hex(new Uint8Array(imageBytes)));

    const unzipped = unzipSync(new Uint8Array(result.archive));
    expect(Object.keys(unzipped)).toContain(assetPath);
    expect(Buffer.from(unzipped[assetPath]!)).toEqual(imageBytes);
  });

  it('excludes render_cache, widget_previews, dashboard_previews and the Immich cache from the archive', async () => {
    seed(db, imageDir);
    writeFileSync(path.join(imageDir, '1.png'), Buffer.from([1, 2, 3]));

    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '0.1.0',
      schemaMarker: 'test',
    });

    const unzipped = unzipSync(new Uint8Array(result.archive));
    const paths = Object.keys(unzipped);
    expect(paths.some((p) => p.includes('render_cache'))).toBe(false);
    expect(paths.some((p) => p.includes('widget_previews'))).toBe(false);
    expect(paths.some((p) => p.includes('dashboard_previews'))).toBe(false);
    expect(paths.some((p) => p.includes('immich'))).toBe(false);
    expect(result.manifest.counts.renderCache).toBeUndefined();
    expect(result.manifest.counts.widgetPreviews).toBeUndefined();
  });

  it('records present:false and warns for a referenced image missing on disk', async () => {
    // Seed the widget but DO NOT write the file to disk.
    const { widgetId } = seed(db, imageDir);

    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '0.1.0',
      schemaMarker: 'test',
    });

    const assetPath = `${WIDGET_IMAGES_ASSET_DIR}/1.png`;
    const asset = result.manifest.assets.find((a) => a.path === assetPath);
    expect(asset).toBeDefined();
    expect(asset!.present).toBe(false);
    expect(asset!.sha256).toBeNull();
    expect(asset!.widgetId).toBe(widgetId);

    // A warning is surfaced, but the archive is still produced.
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toMatch(/missing on disk/);

    const unzipped = unzipSync(new Uint8Array(result.archive));
    // The missing asset is not written into the zip.
    expect(Object.keys(unzipped)).not.toContain(assetPath);
    // Data files are still present.
    expect(Object.keys(unzipped)).toContain(DATA_FILE_PATHS.widgets);
  });

  it('ignores widget src that does not resolve into the widget image dir', async () => {
    db.insert(schema.widgets)
      .values({
        name: 'External',
        type: 'static_image',
        config: JSON.stringify({ src: 'https://example.com/pic.png', imageSourceMode: 'url' }),
      })
      .run();

    const result = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '0.1.0',
      schemaMarker: 'test',
    });

    expect(result.manifest.assets).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Property-based test (fast-check) — backup-restore spec, Task 1.3.
//
// Property: "For any seeded installation state, an exported Backup_Archive
// contains the logical data for every in-scope entity with original
// identifiers preserved, excludes all regenerable state, and records a matching
// checksum and count for each included file."
//
// Validates: Requirements 1.1, 1.2, 1.3, 1.4, 2.3, 2.4, 3.1, 3.2, 3.3
//
// Strategy: generate FK-consistent installation states of varying size
// (dashboards, widgets, devices, device_pages, dashboard_widgets, schedules,
// events, settings, app_config), seed a fresh temp DB, export, then unzip and
// assert the three facets of the property on the actual archive bytes.
// ---------------------------------------------------------------------------

/** The in-scope entities the archive must round-trip (every ENTITY_INSERT_ORDER kind). */
const ALL_ENTITY_KINDS: readonly EntityKind[] = ENTITY_INSERT_ORDER;

/** Tables that are regenerable and MUST never appear in the archive (Req 2.3, 3.*). */
const EXCLUDED_TABLE_MARKERS = ['render_cache', 'widget_previews', 'dashboard_previews', 'immich'];

/**
 * A generated, FK-consistent installation state. All ids are chosen by the
 * generator so we can assert they are preserved verbatim in the export.
 */
interface GeneratedState {
  withSettings: boolean;
  appConfig: Array<{ key: string; value: string }>;
  dashboards: Array<{ id: number; name: string }>;
  widgets: Array<{ id: number; name: string; withImage: boolean }>;
  devices: Array<{ id: number; name: string }>;
  // page -> (deviceIdx, dashboardIdx)
  devicePages: Array<{ deviceIdx: number; dashboardIdx: number; pageOrder: number }>;
  // dashboard_widgets -> (dashboardIdx, widgetIdx, slotIndex)
  dashboardWidgets: Array<{ dashboardIdx: number; widgetIdx: number; slotIndex: number }>;
  // schedules -> (pageIdx, dashboardIdx)
  schedules: Array<{ pageIdx: number; dashboardIdx: number }>;
  events: Array<{ description: string }>;
}

/** A fast-check generator for FK-consistent installation states. */
function stateArb(): fc.Arbitrary<GeneratedState> {
  return fc
    .record({
      withSettings: fc.boolean(),
      appConfigKeys: fc.uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 4 }),
      dashboardCount: fc.integer({ min: 0, max: 4 }),
      widgetCount: fc.integer({ min: 0, max: 5 }),
      deviceCount: fc.integer({ min: 0, max: 3 }),
      eventCount: fc.integer({ min: 0, max: 4 }),
      // raw pools used to derive FK-consistent children below
      pagePlans: fc.array(fc.record({ deviceSel: fc.nat(), dashSel: fc.nat() }), { maxLength: 6 }),
      dwPlans: fc.array(fc.record({ dashSel: fc.nat(), widgetSel: fc.nat() }), { maxLength: 8 }),
      schedulePlans: fc.array(fc.record({ pageSel: fc.nat(), dashSel: fc.nat() }), {
        maxLength: 6,
      }),
      widgetHasImage: fc.array(fc.boolean(), { maxLength: 5 }),
    })
    .map((raw) => {
      const dashboards = Array.from({ length: raw.dashboardCount }, (_v, i) => ({
        id: i + 1,
        name: `Dashboard ${i + 1}`,
      }));
      const widgets = Array.from({ length: raw.widgetCount }, (_v, i) => ({
        id: i + 1,
        name: `Widget ${i + 1}`,
        withImage: raw.widgetHasImage[i] ?? false,
      }));
      const devices = Array.from({ length: raw.deviceCount }, (_v, i) => ({
        id: i + 1,
        name: `Device ${i + 1}`,
      }));

      // device_pages require a device AND a dashboard; only buildable when both exist.
      // Enforce UNIQUE(deviceId, pageOrder) by assigning a per-device incrementing order.
      const devicePages: GeneratedState['devicePages'] = [];
      if (devices.length > 0 && dashboards.length > 0) {
        const perDeviceOrder = new Map<number, number>();
        for (const plan of raw.pagePlans) {
          const deviceIdx = plan.deviceSel % devices.length;
          const dashboardIdx = plan.dashSel % dashboards.length;
          const nextOrder = perDeviceOrder.get(deviceIdx) ?? 0;
          perDeviceOrder.set(deviceIdx, nextOrder + 1);
          devicePages.push({ deviceIdx, dashboardIdx, pageOrder: nextOrder });
        }
      }

      // dashboard_widgets require a dashboard AND a widget; PK is (dashboardId, slotIndex).
      const dashboardWidgets: GeneratedState['dashboardWidgets'] = [];
      if (dashboards.length > 0 && widgets.length > 0) {
        const perDashboardSlot = new Map<number, number>();
        for (const plan of raw.dwPlans) {
          const dashboardIdx = plan.dashSel % dashboards.length;
          const widgetIdx = plan.widgetSel % widgets.length;
          const slotIndex = perDashboardSlot.get(dashboardIdx) ?? 0;
          perDashboardSlot.set(dashboardIdx, slotIndex + 1);
          dashboardWidgets.push({ dashboardIdx, widgetIdx, slotIndex });
        }
      }

      // schedules require a device_page AND a dashboard.
      const schedules: GeneratedState['schedules'] = [];
      if (devicePages.length > 0 && dashboards.length > 0) {
        for (const plan of raw.schedulePlans) {
          const pageIdx = plan.pageSel % devicePages.length;
          const dashboardIdx = plan.dashSel % dashboards.length;
          schedules.push({ pageIdx, dashboardIdx });
        }
      }

      const events = Array.from({ length: raw.eventCount }, (_v, i) => ({
        description: `event ${i + 1}`,
      }));

      return {
        withSettings: raw.withSettings,
        appConfig: raw.appConfigKeys.map((key, i) => ({ key, value: `value ${i}` })),
        dashboards,
        widgets,
        devices,
        devicePages,
        dashboardWidgets,
        schedules,
        events,
      } satisfies GeneratedState;
    });
}

/**
 * Seeds a fresh DB from a generated state and returns the actual inserted ids
 * per entity kind (SQLite assigns autoincrement ids; because each pool is
 * seeded into an empty table in order, the ids come back as 1..n matching the
 * generator's 1-based ids). Image files are written to `imageDir` for widgets
 * flagged `withImage`.
 */
function seedState(
  db: DbClient,
  imageDir: string,
  state: GeneratedState,
): { expectedCounts: Record<EntityKind, number> } {
  if (state.withSettings) {
    db.insert(schema.settings)
      .values({
        id: 1,
        adminUsername: 'admin',
        adminPasswordHash: 'hash',
        timezone: 'UTC',
        unitSystem: 'metric',
      })
      .run();
  }
  for (const row of state.appConfig) {
    db.insert(schema.appConfig).values({ key: row.key, value: row.value }).run();
  }

  const dashboardIds: number[] = [];
  for (const d of state.dashboards) {
    const [row] = db
      .insert(schema.dashboards)
      .values({ name: d.name, layoutId: 1, orientation: 'landscape' })
      .returning()
      .all();
    dashboardIds.push(row!.id);
  }

  const widgetIds: number[] = [];
  for (const w of state.widgets) {
    const config: Record<string, unknown> = { imageSourceMode: 'url' };
    const [row] = db
      .insert(schema.widgets)
      .values({ name: w.name, type: 'static_image', config: JSON.stringify(config) })
      .returning()
      .all();
    widgetIds.push(row!.id);
    if (w.withImage) {
      const fileName = `${row!.id}.png`;
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, row!.id & 0xff, 1, 2, 3]);
      writeFileSync(path.join(imageDir, fileName), bytes);
      // Point the widget's src at the managed image dir so it is backed up.
      db.update(schema.widgets)
        .set({
          config: JSON.stringify({
            imageSourceMode: 'upload',
            src: path.join(imageDir, fileName),
          }),
        })
        .where(eq(schema.widgets.id, row!.id))
        .run();
    }
  }

  const deviceIds: number[] = [];
  for (const dev of state.devices) {
    const [row] = db
      .insert(schema.devices)
      .values({
        name: dev.name,
        deviceTokenHash: `tok-${dev.name}-${Math.random().toString(36).slice(2)}`,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      })
      .returning()
      .all();
    deviceIds.push(row!.id);
  }

  const pageIds: number[] = [];
  for (const p of state.devicePages) {
    const [row] = db
      .insert(schema.devicePages)
      .values({
        deviceId: deviceIds[p.deviceIdx]!,
        pageOrder: p.pageOrder,
        defaultDashboardId: dashboardIds[p.dashboardIdx]!,
      })
      .returning()
      .all();
    pageIds.push(row!.id);
  }

  for (const dw of state.dashboardWidgets) {
    db.insert(schema.dashboardWidgets)
      .values({
        dashboardId: dashboardIds[dw.dashboardIdx]!,
        widgetId: widgetIds[dw.widgetIdx]!,
        slotIndex: dw.slotIndex,
      })
      .run();
  }

  for (const s of state.schedules) {
    db.insert(schema.schedules)
      .values({ pageId: pageIds[s.pageIdx]!, dashboardId: dashboardIds[s.dashboardIdx]! })
      .run();
  }

  for (const e of state.events) {
    db.insert(schema.events)
      .values({ eventType: 'backup-created', description: e.description })
      .run();
  }

  const expectedCounts: Record<EntityKind, number> = {
    settings: state.withSettings ? 1 : 0,
    appConfig: state.appConfig.length,
    layouts: LAYOUT_TEMPLATE_KEYS.length,
    dashboards: state.dashboards.length,
    widgets: state.widgets.length,
    devices: state.devices.length,
    devicePages: state.devicePages.length,
    dashboardWidgets: state.dashboardWidgets.length,
    schedules: state.schedules.length,
    events: state.events.length,
  };
  return { expectedCounts };
}

/**
 * Deletes every in-scope row (reverse FK order) and resets SQLite's
 * autoincrement counters so each property run starts from a clean slate with
 * ids restarting at 1 — letting us assert the generator's 1-based ids are the
 * ones that get exported (identifier preservation).
 */
function resetDb(db: DbClient, sqlite: Database.Database): void {
  db.delete(schema.schedules).run();
  db.delete(schema.dashboardWidgets).run();
  db.delete(schema.devicePages).run();
  db.delete(schema.devices).run();
  db.delete(schema.widgets).run();
  db.delete(schema.dashboards).run();
  db.delete(schema.events).run();
  db.delete(schema.appConfig).run();
  db.delete(schema.settings).run();
  // Reset autoincrement so the next seed's ids restart at 1.
  sqlite.exec('DELETE FROM sqlite_sequence');
}

describe('exportBackup — property: logical completeness, exclusion, and manifest integrity', () => {
  // A single migrated DB is reused across property runs (migrating per-run is
  // too slow); each run clears all tables + resets autoincrement first.
  let propDb: DbClient;
  let propSqlite: Database.Database;
  let cleanupPropDb: () => void;
  let propImageDir: string;

  beforeEach(() => {
    const t = createTestDb();
    propDb = t.db;
    propSqlite = t.sqlite;
    cleanupPropDb = t.cleanup;
    propImageDir = mkdtempSync(path.join(tmpdir(), 'epaper-prop-img-'));
  });

  afterEach(() => {
    cleanupPropDb();
    rmSync(propImageDir, { recursive: true, force: true });
  });

  it('for any seeded installation state, the archive round-trips every in-scope entity (ids preserved), excludes regenerable state, and records matching checksums + counts', async () => {
    await fc.assert(
      fc.asyncProperty(stateArb(), async (state) => {
        resetDb(propDb, propSqlite);
        // Clear any image files left by a prior run.
        for (const f of readdirSync(propImageDir)) {
          rmSync(path.join(propImageDir, f), { force: true });
        }
        const db = propDb;
        {
          const { expectedCounts } = seedState(db, propImageDir, state);

          const result = await exportBackup(db, {
            widgetImageDir: propImageDir,
            appVersion: '9.9.9',
            schemaMarker: 'prop',
          });

          const unzipped = unzipSync(new Uint8Array(result.archive));
          const archivePaths = Object.keys(unzipped);

          // (A) Exclusion — no regenerable state anywhere in the archive (Req 2.3, 3.*).
          for (const marker of EXCLUDED_TABLE_MARKERS) {
            expect(archivePaths.some((p) => p.includes(marker))).toBe(false);
          }

          // (B) Completeness + ids preserved — every in-scope entity file is present,
          // parses to exactly the seeded rows, and preserves original identifiers.
          for (const kind of ALL_ENTITY_KINDS) {
            const dataPath = DATA_FILE_PATHS[kind];
            expect(archivePaths).toContain(dataPath);

            const rows = JSON.parse(textDecode(unzipped[dataPath]!)) as Array<
              Record<string, unknown>
            >;
            // Count recorded in the manifest matches the file's actual row count.
            expect(result.manifest.counts[kind]).toBe(rows.length);
            // ...and matches what we seeded.
            expect(rows.length).toBe(expectedCounts[kind]);

            // (C) Checksum in the manifest matches the actual file bytes (Req 2.4, 3.*).
            expect(result.manifest.files[dataPath]!.sha256).toBe(sha256Hex(unzipped[dataPath]!));
          }

          // Identifier preservation: the exported id set equals exactly what we
          // seeded for the id-bearing entities (1..n), confirming no remapping.
          const exportedDashboardIds = (
            JSON.parse(textDecode(unzipped[DATA_FILE_PATHS.dashboards]!)) as Array<{ id: number }>
          )
            .map((r) => r.id)
            .sort((a, b) => a - b);
          expect(exportedDashboardIds).toEqual(state.dashboards.map((d) => d.id));

          const exportedWidgetIds = (
            JSON.parse(textDecode(unzipped[DATA_FILE_PATHS.widgets]!)) as Array<{ id: number }>
          )
            .map((r) => r.id)
            .sort((a, b) => a - b);
          expect(exportedWidgetIds).toEqual(state.widgets.map((w) => w.id));

          const exportedDeviceIds = (
            JSON.parse(textDecode(unzipped[DATA_FILE_PATHS.devices]!)) as Array<{ id: number }>
          )
            .map((r) => r.id)
            .sort((a, b) => a - b);
          expect(exportedDeviceIds).toEqual(state.devices.map((d) => d.id));

          // (D) Every present asset has a matching checksum both in the manifest
          // and against the actual archived bytes; FK (widgetId) is preserved.
          const seededWidgetIds = new Set(state.widgets.map((w) => w.id));
          for (const asset of result.manifest.assets) {
            expect(seededWidgetIds.has(asset.widgetId)).toBe(true);
            if (asset.present) {
              expect(archivePaths).toContain(asset.path);
              expect(asset.sha256).toBe(sha256Hex(unzipped[asset.path]!));
            }
          }
          // All generated widget images exist on disk, so no missing-asset warnings.
          expect(result.warnings).toEqual([]);
        }
      }),
      { numRuns: 100 },
    );
  }, 30000);
});
