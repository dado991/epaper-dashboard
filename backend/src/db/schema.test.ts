import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from './schema.js';
import { createTestDb } from './testHelpers.js';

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
        layoutTemplate: '2x2',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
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

  it('devices: create, read, update, delete, and can reference a dashboard', async () => {
    const client = db();

    const [dashboard] = await client
      .insert(schema.dashboards)
      .values({
        name: 'Hallway',
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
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
        colorMode: 'monochrome',
        activeDashboardId: dashboard!.id,
      })
      .returning();
    expect(device?.createdAt).toBeTruthy();

    const found = await client.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(found?.deviceTokenHash).toBe('hash-abc');
    expect(found?.activeDashboardId).toBe(dashboard!.id);

    await client
      .update(schema.devices)
      .set({ name: 'reTerminal-1-renamed' })
      .where(eq(schema.devices.id, device!.id));
    const updated = await client.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updated?.name).toBe('reTerminal-1-renamed');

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
      colorMode: 'monochrome',
    });

    await expect(
      client.insert(schema.devices).values({
        name: 'Device B',
        deviceTokenHash: 'dup-hash',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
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
        layoutTemplate: '2x1',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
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
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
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
        colorMode: 'monochrome',
      })
      .returning();

    const [schedule] = await client
      .insert(schema.schedules)
      .values({
        deviceId: device!.id,
        dashboardId: dashboard!.id,
      })
      .returning();
    expect(schedule?.priority).toBe(0);
    expect(schedule?.isActive).toBe(1);
    expect(schedule?.daysOfWeek).toBeNull();

    const found = await client.query.schedules.findFirst({
      where: eq(schema.schedules.id, schedule!.id),
    });
    expect(found?.deviceId).toBe(device!.id);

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
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    await client.insert(schema.renderCache).values({
      dashboardId: dashboard!.id,
      imageData: Buffer.from([1, 2, 3]),
      dataHash: 'hash-1',
      generatedAt: new Date().toISOString(),
    });

    const found = await client.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(found?.dataHash).toBe('hash-1');
    expect(Buffer.from(found!.imageData).equals(Buffer.from([1, 2, 3]))).toBe(true);

    // Replacing the cache row for the same dashboard (per design: "replacing
    // any prior row for that dashboard").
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
