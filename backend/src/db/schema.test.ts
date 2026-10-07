import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrateAndOpen, runMigrations } from './migrate.js';
import * as schema from './schema.js';
import { createTestDb } from './testHelpers.js';

interface TableColumnInfo {
  name: string;
  notnull: number;
  dflt_value: string | null;
}

interface IndexListInfo {
  name: string;
}

describe('schema CRUD round-trips', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  it('dashboards: create, read, update, delete', async () => {
    const client = db();

    const [inserted] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Kitchen',
        orientation: 'landscape',
      })
      .returning();
    expect(inserted).toBeDefined();
    expect(inserted!.id).toBeTypeOf('number');

    const found = await client.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, inserted!.id),
    });
    expect(found?.name).toBe('Kitchen');

    await client
      .update(schema.dashboards)
      .set({ name: 'Kitchen Renamed' })
      .where(eq(schema.dashboards.id, inserted!.id));
    const updated = await client.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, inserted!.id),
    });
    expect(updated?.name).toBe('Kitchen Renamed');

    await client.delete(schema.dashboards).where(eq(schema.dashboards.id, inserted!.id));
    const deleted = await client.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, inserted!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('devices: create, read, update, delete, and a page can reference a dashboard', async () => {
    const client = db();

    const [dashboard] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Hallway',
        orientation: 'landscape',
      })
      .returning();

    const [device] = await client
      .insert(schema.devices)
      .values({
        name: 'reTerminal-1',
        deviceTokenHash: 'hash-abc',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      })
      .returning();
    expect(device?.createdAt).toBeTruthy();

    // Phase 2: the per-device default dashboard lives on page 0's
    // `device_pages.defaultDashboardId` (the former `devices.activeDashboardId`
    // was removed).
    const [page] = await client
      .insert(schema.devicePages)
      .values({
        deviceId: device!.id,
        pageOrder: 0,
        defaultDashboardId: dashboard!.id,
      })
      .returning();
    expect(page?.defaultDashboardId).toBe(dashboard!.id);

    const found = await client.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(found?.deviceTokenHash).toBe('hash-abc');

    await client
      .update(schema.devices)
      .set({ name: 'reTerminal-1-renamed' })
      .where(eq(schema.devices.id, device!.id));
    const updated = await client.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updated?.name).toBe('reTerminal-1-renamed');

    // Remove the referencing page first (device_pages FKs the device).
    await client.delete(schema.devicePages).where(eq(schema.devicePages.id, page!.id));
    await client.delete(schema.devices).where(eq(schema.devices.id, device!.id));
    const deleted = await client.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('devices: deviceTokenHash uniqueness is enforced', async () => {
    const client = db();

    await client.insert(schema.devices).values({
      name: 'Device A',
      deviceTokenHash: 'dup-hash',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
    });

    await expect(
      client.insert(schema.devices).values({
        name: 'Device B',
        deviceTokenHash: 'dup-hash',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      }),
    ).rejects.toThrow();
  });

  it('widgets: create, read, update, delete', async () => {
    const client = db();

    const [widget] = await client
      .insert(schema.widgets)
      .values({
        name: 'Clock',
        type: 'datetime',
        config: JSON.stringify({ format: 'HH:mm' }),
      })
      .returning();
    expect(widget?.refreshIntervalSeconds).toBe(10800);
    expect(widget?.lastFetchStatus).toBeNull();

    const found = await client.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget!.id),
    });
    expect(found?.type).toBe('datetime');

    await client
      .update(schema.widgets)
      .set({ lastDataJson: JSON.stringify({ now: '12:00' }), lastFetchStatus: 'ok' })
      .where(eq(schema.widgets.id, widget!.id));
    const updated = await client.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget!.id),
    });
    expect(updated?.lastFetchStatus).toBe('ok');

    await client.delete(schema.widgets).where(eq(schema.widgets.id, widget!.id));
    const deleted = await client.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('dashboard_widgets: create, read, update, delete (composite key)', async () => {
    const client = db();

    const [dashboard] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Office',
        orientation: 'landscape',
      })
      .returning();
    const [widgetA] = await client
      .insert(schema.widgets)
      .values({ name: 'Widget A', type: 'static_text', config: '{}' })
      .returning();
    const [widgetB] = await client
      .insert(schema.widgets)
      .values({ name: 'Widget B', type: 'static_text', config: '{}' })
      .returning();

    await client.insert(schema.dashboardWidgets).values({
      dashboardId: dashboard!.id,
      widgetId: widgetA!.id,
      slotIndex: 0,
    });

    const found = await client.query.dashboardWidgets.findFirst({
      where: eq(schema.dashboardWidgets.dashboardId, dashboard!.id),
    });
    expect(found?.widgetId).toBe(widgetA!.id);

    // Update: reassign slot 0 to widget B.
    await client
      .update(schema.dashboardWidgets)
      .set({ widgetId: widgetB!.id })
      .where(eq(schema.dashboardWidgets.dashboardId, dashboard!.id));
    const updated = await client.query.dashboardWidgets.findFirst({
      where: eq(schema.dashboardWidgets.dashboardId, dashboard!.id),
    });
    expect(updated?.widgetId).toBe(widgetB!.id);

    await client
      .delete(schema.dashboardWidgets)
      .where(eq(schema.dashboardWidgets.dashboardId, dashboard!.id));
    const deleted = await client.query.dashboardWidgets.findFirst({
      where: eq(schema.dashboardWidgets.dashboardId, dashboard!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('schedules: create, read, update, delete', async () => {
    const client = db();

    const [dashboard] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Living Room',
        orientation: 'landscape',
      })
      .returning();
    const [device] = await client
      .insert(schema.devices)
      .values({
        name: 'Device X',
        deviceTokenHash: 'hash-x',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      })
      .returning();

    // Phase 2: a schedule belongs to a device PAGE (not the device directly),
    // so create page 0 first and reference its id as the schedule's pageId.
    const [page] = await client
      .insert(schema.devicePages)
      .values({
        deviceId: device!.id,
        pageOrder: 0,
        defaultDashboardId: dashboard!.id,
      })
      .returning();

    const [schedule] = await client
      .insert(schema.schedules)
      .values({
        pageId: page!.id,
        dashboardId: dashboard!.id,
      })
      .returning();
    expect(schedule?.priority).toBe(0);
    expect(schedule?.isActive).toBe(1);
    expect(schedule?.daysOfWeek).toBeNull();

    const found = await client.query.schedules.findFirst({
      where: eq(schema.schedules.id, schedule!.id),
    });
    expect(found?.pageId).toBe(page!.id);

    await client
      .update(schema.schedules)
      .set({ priority: 5 })
      .where(eq(schema.schedules.id, schedule!.id));
    const updated = await client.query.schedules.findFirst({
      where: eq(schema.schedules.id, schedule!.id),
    });
    expect(updated?.priority).toBe(5);

    await client.delete(schema.schedules).where(eq(schema.schedules.id, schedule!.id));
    const deleted = await client.query.schedules.findFirst({
      where: eq(schema.schedules.id, schedule!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('render_cache: create, read, update (replace), delete', async () => {
    const client = db();

    const [dashboard] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Cache Target',
        orientation: 'landscape',
      })
      .returning();

    // render_cache is keyed by the composite (dashboardId, deviceId), so a
    // device row must exist for the cache entry to reference.
    const [device] = await client
      .insert(schema.devices)
      .values({
        name: 'Cache Device',
        deviceTokenHash: 'hash-cache',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      })
      .returning();

    await client.insert(schema.renderCache).values({
      dashboardId: dashboard!.id,
      deviceId: device!.id,
      imageData: Buffer.from([1, 2, 3]),
      dataHash: 'hash-1',
      generatedAt: new Date().toISOString(),
    });

    const found = await client.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(found?.dataHash).toBe('hash-1');
    expect(Buffer.from(found!.imageData).equals(Buffer.from([1, 2, 3]))).toBe(true);

    // Replacing the cache row for the same (dashboard, device) target (per
    // design: "replacing any prior row for that target").
    await client
      .update(schema.renderCache)
      .set({
        imageData: Buffer.from([4, 5, 6]),
        dataHash: 'hash-2',
        generatedAt: new Date().toISOString(),
      })
      .where(eq(schema.renderCache.dashboardId, dashboard!.id));
    const updated = await client.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(updated?.dataHash).toBe('hash-2');

    await client
      .delete(schema.renderCache)
      .where(eq(schema.renderCache.dashboardId, dashboard!.id));
    const deleted = await client.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(deleted).toBeUndefined();
  });

  it('settings: create the single row, read, update, delete', async () => {
    const client = db();

    await client.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'hashed-pw',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });

    const found = await client.query.settings.findFirst();
    expect(found?.id).toBe(1);
    expect(found?.adminUsername).toBe('admin');

    await client.update(schema.settings).set({ timezone: 'UTC' }).where(eq(schema.settings.id, 1));
    const updated = await client.query.settings.findFirst();
    expect(updated?.timezone).toBe('UTC');

    await client.delete(schema.settings).where(eq(schema.settings.id, 1));
    const deleted = await client.query.settings.findFirst();
    expect(deleted).toBeUndefined();
  });

  it('settings: only a single row can ever exist', async () => {
    const client = db();

    await client.insert(schema.settings).values({
      id: 1,
      adminUsername: 'admin',
      adminPasswordHash: 'hashed-pw',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });

    await expect(
      client.insert(schema.settings).values({
        id: 2,
        adminUsername: 'admin2',
        adminPasswordHash: 'hashed-pw-2',
        timezone: 'UTC',
        unitSystem: 'imperial',
      }),
    ).rejects.toThrow();
  });
});

describe('events table migration (0007)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function open() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created;
  }

  it('creates the events table with the expected columns after migration', () => {
    const { sqlite } = open();

    const columns = sqlite.prepare(`PRAGMA table_info('events')`).all() as TableColumnInfo[];
    const columnNames = columns.map((c) => c.name).sort();

    expect(columnNames).toEqual(
      [
        'created_at',
        'dashboard_id',
        'description',
        'device_id',
        'event_type',
        'id',
        'widget_id',
      ].sort(),
    );

    // event_type and description are NOT NULL; entity refs are nullable.
    const byName = new Map(columns.map((c) => [c.name, c]));
    expect(byName.get('event_type')?.notnull).toBe(1);
    expect(byName.get('description')?.notnull).toBe(1);
    expect(byName.get('created_at')?.notnull).toBe(1);
    expect(byName.get('device_id')?.notnull).toBe(0);
    expect(byName.get('dashboard_id')?.notnull).toBe(0);
    expect(byName.get('widget_id')?.notnull).toBe(0);
  });

  it('creates all five expected indexes on the events table', () => {
    const { sqlite } = open();

    const indexes = sqlite.prepare(`PRAGMA index_list('events')`).all() as IndexListInfo[];
    const indexNames = indexes.map((i) => i.name);

    for (const expected of [
      'events_created_at_idx',
      'events_device_id_idx',
      'events_dashboard_id_idx',
      'events_widget_id_idx',
      'events_event_type_idx',
    ]) {
      expect(indexNames).toContain(expected);
    }
  });

  it('adds the settings.event_retention_hours column defaulting to 72', () => {
    const { sqlite } = open();

    const columns = sqlite.prepare(`PRAGMA table_info('settings')`).all() as TableColumnInfo[];
    const retention = columns.find((c) => c.name === 'event_retention_hours');

    expect(retention).toBeDefined();
    expect(retention!.notnull).toBe(1);
    expect(retention!.dflt_value).toBe('72');
  });

  it('defaults settings.eventRetentionHours to 72 when a row is inserted without it', async () => {
    const { db } = open();

    await db.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'hashed-pw',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });

    const found = await db.query.settings.findFirst();
    expect(found?.eventRetentionHours).toBe(72);
  });

  // _Requirements: 10.1, 10.2_ — migration 0008 adds the theme column.
  it('adds the settings.theme column defaulting to light, not null', () => {
    const { sqlite } = open();

    const columns = sqlite.prepare(`PRAGMA table_info('settings')`).all() as TableColumnInfo[];
    const theme = columns.find((c) => c.name === 'theme');

    expect(theme).toBeDefined();
    expect(theme!.notnull).toBe(1);
    // SQLite reports the default with surrounding quotes for a text literal.
    expect(theme!.dflt_value).toBe("'light'");
  });

  it('defaults settings.theme to light when a row is inserted without it', async () => {
    const { db } = open();

    await db.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'hashed-pw',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });

    const found = await db.query.settings.findFirst();
    expect(found?.theme).toBe('light');
  });

  it('inserts and reads back an event round-trip', async () => {
    const { db } = open();

    const [inserted] = await db
      .insert(schema.events)
      .values({
        eventType: 'dashboard-created',
        description: 'created dashboard',
        dashboardId: 42,
      })
      .returning();
    expect(inserted?.id).toBeTypeOf('number');

    const found = await db.query.events.findFirst({
      where: eq(schema.events.id, inserted!.id),
    });
    expect(found?.eventType).toBe('dashboard-created');
    expect(found?.description).toBe('created dashboard');
    expect(found?.dashboardId).toBe(42);
    // Unset entity refs are stored as null.
    expect(found?.deviceId).toBeNull();
    expect(found?.widgetId).toBeNull();
    expect(found?.createdAt).toBeTruthy();
  });

  it('persists an inserted event across a database reopen (durability)', async () => {
    // Use a persisted temp file (not the in-memory helper) so we can close and
    // reopen the same database and confirm the row survived.
    const dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-durability-'));
    const dbPath = path.join(dir, 'test.sqlite');
    try {
      runMigrations(dbPath);

      // First connection: insert an event, then close it.
      const first = createDb(dbPath);
      const [inserted] = await first.db
        .insert(schema.events)
        .values({
          eventType: 'device-created',
          description: 'enrolled device',
          deviceId: 7,
        })
        .returning();
      const insertedId = inserted!.id;
      first.sqlite.close();

      // Reopen the same file and confirm the row is still present unchanged.
      const second = migrateAndOpen(dbPath);
      try {
        const found = await second.db.query.events.findFirst({
          where: eq(schema.events.id, insertedId),
        });
        expect(found).toBeDefined();
        expect(found?.eventType).toBe('device-created');
        expect(found?.description).toBe('enrolled device');
        expect(found?.deviceId).toBe(7);
      } finally {
        second.sqlite.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('layouts table + dashboards.layout_id migration (0012)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function open() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created;
  }

  // _Requirements: 1.1_ — the layouts table exposes the six expected columns
  // with the right nullability/default.
  it('creates the layouts table with the expected columns after migration', () => {
    const { sqlite } = open();

    const columns = sqlite.prepare(`PRAGMA table_info('layouts')`).all() as TableColumnInfo[];
    const columnNames = columns.map((c) => c.name).sort();

    expect(columnNames).toEqual(
      ['base_preset_key', 'builtin_key', 'divider_percentages', 'id', 'name', 'read_only'].sort(),
    );

    const byName = new Map(columns.map((c) => [c.name, c]));
    // name, base_preset_key, divider_percentages are NOT NULL; builtin_key is nullable.
    expect(byName.get('name')?.notnull).toBe(1);
    expect(byName.get('base_preset_key')?.notnull).toBe(1);
    expect(byName.get('divider_percentages')?.notnull).toBe(1);
    expect(byName.get('builtin_key')?.notnull).toBe(0);
    // read_only is NOT NULL and defaults to 0.
    expect(byName.get('read_only')?.notnull).toBe(1);
    expect(byName.get('read_only')?.dflt_value).toBe('0');
  });

  // _Requirements: 9.1_ — dashboards carries a nullable layout_id FK column
  // (nullable so the earlier ADD COLUMN was backfill-safe; the non-null
  // invariant is enforced at the service layer). The former layout_template
  // column has been dropped (Task 7).
  it('has the nullable dashboards.layout_id column and no layout_template column', () => {
    const { sqlite } = open();

    const columns = sqlite.prepare(`PRAGMA table_info('dashboards')`).all() as TableColumnInfo[];
    const layoutId = columns.find((c) => c.name === 'layout_id');

    expect(layoutId).toBeDefined();
    expect(layoutId!.notnull).toBe(0);

    // layout_template was dropped post-backfill (Req 9.3).
    expect(columns.some((c) => c.name === 'layout_template')).toBe(false);
  });

  // _Requirements: 1.1, 9.1_ — a layout row round-trips and a dashboard can
  // reference it via layout_id through the Drizzle schema.
  it('inserts a layout and references it from a dashboard via layout_id', async () => {
    const { db } = open();

    const [layout] = await db
      .insert(schema.layouts)
      .values({
        name: 'Even halves',
        builtinKey: '2x1',
        readOnly: 1,
        basePresetKey: '2x1',
        dividerPercentages: JSON.stringify({ columnSizes: [50, 50], rowSizes: [100] }),
      })
      .returning();
    expect(layout?.id).toBeTypeOf('number');
    // read_only defaults to 0 when omitted.
    expect(layout?.builtinKey).toBe('2x1');

    const [custom] = await db
      .insert(schema.layouts)
      .values({
        name: 'Custom',
        basePresetKey: 'single',
        dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }),
      })
      .returning();
    expect(custom?.builtinKey).toBeNull();
    expect(custom?.readOnly).toBe(0);

    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Bound',
        orientation: 'landscape',
        layoutId: layout!.id,
      })
      .returning();
    expect(dashboard?.layoutId).toBe(layout!.id);

    // layout_id is nullable: a dashboard may be inserted without it.
    const [unbound] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Unbound',
        orientation: 'landscape',
      })
      .returning();
    expect(unbound?.layoutId).toBeNull();
  });
});
