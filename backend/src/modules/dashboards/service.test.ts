import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import {
  assignWidgetToSlot,
  createDashboard,
  DashboardInUseError,
  DashboardNotFoundError,
  deleteDashboard,
  getDashboard,
  InvalidLayoutTemplateError,
  listDashboards,
  listDashboardWidgets,
  removeWidgetFromSlot,
  SlotIndexOutOfRangeError,
  updateDashboard,
  WidgetNotFoundError,
} from './service.js';
import { getSlotCount, isValidLayoutTemplate, LAYOUT_TEMPLATE_KEYS } from './layoutTemplates.js';

describe('layoutTemplates', () => {
  it('all template keys are recognized as valid', () => {
    for (const key of LAYOUT_TEMPLATE_KEYS) {
      expect(isValidLayoutTemplate(key)).toBe(true);
    }
  });

  it('returns undefined for an unknown template key', () => {
    expect(getSlotCount('nonexistent')).toBeUndefined();
    expect(isValidLayoutTemplate('nonexistent')).toBe(false);
  });

  it('slot counts match expected values', () => {
    expect(getSlotCount('single')).toBe(1);
    expect(getSlotCount('2x1')).toBe(2);
    expect(getSlotCount('1x2')).toBe(2);
    expect(getSlotCount('1x3')).toBe(3);
    expect(getSlotCount('2x2')).toBe(4);
    expect(getSlotCount('1large2small')).toBe(3);
    expect(getSlotCount('2small1large')).toBe(3);
  });
});

describe('dashboard service: slot validation', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  async function createWidget(name = 'Test Widget') {
    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name,
        type: 'static_text',
        config: JSON.stringify({ text: 'Hello' }),
      })
      .returning();
    return widget!;
  }

  async function createSingleDashboard() {
    return createDashboard(db, {
      name: 'Test Dashboard',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
  }

  it('rejects creating a dashboard with an invalid layout template', async () => {
    await expect(
      createDashboard(db, {
        name: 'Bad',
        layoutTemplate: 'invalid_template',
        orientation: 'landscape',
      }),
    ).rejects.toThrow(InvalidLayoutTemplateError);
  });

  it('rejects assigning to a slot index >= slotCount (single template has 1 slot)', async () => {
    const dashboard = await createSingleDashboard();
    const widget = await createWidget();

    // Slot 0 should work
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    // Slot 1 should fail (single template has only slot 0)
    await expect(assignWidgetToSlot(db, dashboard.id, 1, widget.id)).rejects.toThrow(
      SlotIndexOutOfRangeError,
    );
  });

  it('rejects assigning to a negative slot index', async () => {
    const dashboard = await createSingleDashboard();
    const widget = await createWidget();

    await expect(assignWidgetToSlot(db, dashboard.id, -1, widget.id)).rejects.toThrow(
      SlotIndexOutOfRangeError,
    );
  });

  it('rejects assigning to a slot on a 2x2 template with slotIndex >= 4', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutTemplate: '2x2',
      orientation: 'landscape',
    });
    const widget = await createWidget();

    // Slots 0-3 should all work
    for (let i = 0; i < 4; i++) {
      await assignWidgetToSlot(db, dashboard.id, i, widget.id);
    }

    // Slot 4 should fail
    await expect(assignWidgetToSlot(db, dashboard.id, 4, widget.id)).rejects.toThrow(
      SlotIndexOutOfRangeError,
    );
  });

  it('rejects assigning a non-existent widget', async () => {
    const dashboard = await createSingleDashboard();

    await expect(assignWidgetToSlot(db, dashboard.id, 0, 9999)).rejects.toThrow(
      WidgetNotFoundError,
    );
  });

  it('rejects assigning to a non-existent dashboard', async () => {
    const widget = await createWidget();

    await expect(assignWidgetToSlot(db, 9999, 0, widget.id)).rejects.toThrow(
      DashboardNotFoundError,
    );
  });

  it('allows the same widget to be assigned to multiple dashboards (reuse)', async () => {
    const dashboard1 = await createDashboard(db, {
      name: 'Dashboard 1',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
    const dashboard2 = await createDashboard(db, {
      name: 'Dashboard 2',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
    const widget = await createWidget();

    await assignWidgetToSlot(db, dashboard1.id, 0, widget.id);
    await assignWidgetToSlot(db, dashboard2.id, 0, widget.id);

    const slots1 = await listDashboardWidgets(db, dashboard1.id);
    const slots2 = await listDashboardWidgets(db, dashboard2.id);

    expect(slots1).toHaveLength(1);
    expect(slots1[0]!.widgetId).toBe(widget.id);
    expect(slots2).toHaveLength(1);
    expect(slots2[0]!.widgetId).toBe(widget.id);
  });

  it('replaces an existing slot assignment (upsert behavior)', async () => {
    const dashboard = await createSingleDashboard();
    const widget1 = await createWidget('Widget 1');
    const widget2 = await createWidget('Widget 2');

    await assignWidgetToSlot(db, dashboard.id, 0, widget1.id);
    await assignWidgetToSlot(db, dashboard.id, 0, widget2.id);

    const slots = await listDashboardWidgets(db, dashboard.id);
    expect(slots).toHaveLength(1);
    expect(slots[0]!.widgetId).toBe(widget2.id);
  });
});

describe('dashboard service: template-change invalidation', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  async function createWidget(name = 'Widget') {
    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name,
        type: 'static_text',
        config: JSON.stringify({ text: 'Hello' }),
      })
      .returning();
    return widget!;
  }

  it('removes out-of-range slots when template shrinks (2x2 -> single)', async () => {
    // Create a 2x2 dashboard and fill all 4 slots
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutTemplate: '2x2',
      orientation: 'landscape',
    });

    const widgets = await Promise.all([
      createWidget('W0'),
      createWidget('W1'),
      createWidget('W2'),
      createWidget('W3'),
    ]);

    for (let i = 0; i < 4; i++) {
      await assignWidgetToSlot(db, dashboard.id, i, widgets[i]!.id);
    }

    // Change template to 'single' (1 slot)
    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutTemplate: 'single',
    });

    // Slots 1, 2, 3 should have been removed
    expect(removedSlots.sort()).toEqual([1, 2, 3]);

    // Only slot 0 should remain
    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(0);
    expect(remaining[0]!.widgetId).toBe(widgets[0]!.id);
  });

  it('removes out-of-range slots when template shrinks (2x2 -> 2x1)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutTemplate: '2x2',
      orientation: 'landscape',
    });

    const widgets = await Promise.all([
      createWidget('W0'),
      createWidget('W1'),
      createWidget('W2'),
      createWidget('W3'),
    ]);

    for (let i = 0; i < 4; i++) {
      await assignWidgetToSlot(db, dashboard.id, i, widgets[i]!.id);
    }

    // 2x1 has 2 slots
    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutTemplate: '2x1',
    });

    expect(removedSlots.sort()).toEqual([2, 3]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(2);
    expect(remaining.map((r) => r.slotIndex).sort()).toEqual([0, 1]);
  });

  it('keeps all slots when template grows (single -> 2x2)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Single',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const widget = await createWidget();
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutTemplate: '2x2',
    });

    expect(removedSlots).toEqual([]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(0);
  });

  it('no-op when template does not change', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutTemplate: '2x2',
      orientation: 'landscape',
    });

    const widget = await createWidget();
    await assignWidgetToSlot(db, dashboard.id, 3, widget.id);

    // Update only the name, not the template
    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      name: 'Renamed',
    });

    expect(removedSlots).toEqual([]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(3);
  });

  it('after template change, assigning to the old (now invalid) slot index fails', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutTemplate: '2x2',
      orientation: 'landscape',
    });

    // Change to single
    await updateDashboard(db, dashboard.id, { layoutTemplate: 'single' });

    const widget = await createWidget();
    // Slot 1 no longer valid for 'single'
    await expect(assignWidgetToSlot(db, dashboard.id, 1, widget.id)).rejects.toThrow(
      SlotIndexOutOfRangeError,
    );
  });
});

describe('dashboard service: deletion protection', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  let tokenCounter = 0;

  async function createDevice() {
    tokenCounter += 1;
    const [device] = await db
      .insert(schema.devices)
      .values({
        name: `Device ${tokenCounter}`,
        deviceTokenHash: `fakehash-${tokenCounter}`,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      })
      .returning();
    return device!;
  }

  async function createPage(deviceId: number, defaultDashboardId: number, pageOrder = 0) {
    const [page] = await db
      .insert(schema.devicePages)
      .values({ deviceId, pageOrder, defaultDashboardId })
      .returning();
    return page!;
  }

  it('rejects deleting a dashboard referenced only by a page schedule (409)', async () => {
    // The dashboard under test is used by a page SCHEDULE (not the page default),
    // so force can resolve it (by deleting the schedule).
    const defaultDashboard = await createDashboard(db, {
      name: 'Default',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, defaultDashboard.id);

    await db.insert(schema.schedules).values({
      pageId: page.id,
      dashboardId: scheduled.id,
      priority: 0,
    });

    await expect(deleteDashboard(db, scheduled.id)).rejects.toThrow(DashboardInUseError);
  });

  it('lists the referencing schedule ids in the error (page schedule)', async () => {
    const defaultDashboard = await createDashboard(db, {
      name: 'Default',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, defaultDashboard.id);
    const [schedule] = await db
      .insert(schema.schedules)
      .values({ pageId: page.id, dashboardId: scheduled.id, priority: 0 })
      .returning();

    await expect(deleteDashboard(db, scheduled.id)).rejects.toMatchObject({
      references: { pages: [], schedules: [schedule!.id] },
    });
  });

  it('rejects deleting a dashboard referenced as a page default (409) and lists the usage site', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Dashboard',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const device = await createDevice();
    await createPage(device.id, dashboard.id, 0);

    await expect(deleteDashboard(db, dashboard.id)).rejects.toMatchObject({
      name: 'DashboardInUseError',
      references: {
        pages: [{ deviceId: device.id, pageOrder: 0 }],
        schedules: [],
      },
    });
  });

  it('force-deletes a dashboard referenced only by a page schedule (schedule removed)', async () => {
    const defaultDashboard = await createDashboard(db, {
      name: 'Default',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, defaultDashboard.id);
    await db.insert(schema.schedules).values({
      pageId: page.id,
      dashboardId: scheduled.id,
      priority: 0,
    });

    // Force delete should succeed: the only reference is a schedule.
    await deleteDashboard(db, scheduled.id, true);

    // Dashboard is gone …
    await expect(getDashboard(db, scheduled.id)).rejects.toThrow(DashboardNotFoundError);
    // … and the referencing schedule was removed.
    const remainingSchedules = await db.query.schedules.findMany({
      where: (s, { eq }) => eq(s.dashboardId, scheduled.id),
    });
    expect(remainingSchedules).toHaveLength(0);
  });

  it('refuses to force-delete a dashboard that is still a page default (NOT NULL default)', async () => {
    // Phase 2: device_pages.defaultDashboardId is NOT NULL and has no safe
    // fallback, so force cannot resolve a page default. Even force throws.
    const dashboard = await createDashboard(db, {
      name: 'Dashboard',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, dashboard.id, 0);
    // Also add a schedule referencing it so we can confirm force removes the
    // schedule but still refuses because of the page default.
    await db.insert(schema.schedules).values({
      pageId: page.id,
      dashboardId: dashboard.id,
      priority: 0,
    });

    await expect(deleteDashboard(db, dashboard.id, true)).rejects.toMatchObject({
      name: 'DashboardInUseError',
      references: {
        pages: [{ deviceId: device.id, pageOrder: 0 }],
        schedules: [],
      },
    });

    // Dashboard still exists (force refused).
    await expect(getDashboard(db, dashboard.id)).resolves.toBeTruthy();
    // The removable schedule reference was cleaned up by the force attempt.
    const remainingSchedules = await db.query.schedules.findMany({
      where: (s, { eq }) => eq(s.dashboardId, dashboard.id),
    });
    expect(remainingSchedules).toHaveLength(0);
  });

  it('allows deleting a dashboard with no references', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Lonely',
      layoutTemplate: 'single',
      orientation: 'landscape',
    });

    await deleteDashboard(db, dashboard.id);

    await expect(getDashboard(db, dashboard.id)).rejects.toThrow(DashboardNotFoundError);
  });
});

describe('dashboard service: refreshIntervalMinutes', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  const baseDashboardInput = {
    name: 'Test Dashboard',
    layoutTemplate: 'single' as const,
    orientation: 'landscape',
  };

  it('defaults refreshIntervalMinutes to 180 (10800 seconds / 60) when not provided', async () => {
    const dashboard = await createDashboard(db, baseDashboardInput);

    expect(dashboard.refreshIntervalMinutes).toBe(180);
    // The raw seconds field should not appear in the formatted output
    expect((dashboard as any).refreshIntervalSeconds).toBeUndefined();
  });

  it('accepts a custom refreshIntervalSeconds and returns it as minutes', async () => {
    const dashboard = await createDashboard(db, {
      ...baseDashboardInput,
      refreshIntervalSeconds: 900, // 15 minutes
    });

    expect(dashboard.refreshIntervalMinutes).toBe(15);
  });

  it('returns refreshIntervalMinutes in getDashboard', async () => {
    const created = await createDashboard(db, {
      ...baseDashboardInput,
      refreshIntervalSeconds: 5400, // 90 minutes
    });

    const fetched = await getDashboard(db, created.id);
    expect(fetched.refreshIntervalMinutes).toBe(90);
    expect((fetched as any).refreshIntervalSeconds).toBeUndefined();
  });

  it('returns refreshIntervalMinutes in listDashboards', async () => {
    await createDashboard(db, {
      ...baseDashboardInput,
      refreshIntervalSeconds: 1800, // 30 minutes
    });

    const dashboards = await listDashboards(db);
    expect(dashboards).toHaveLength(1);
    expect(dashboards[0]!.refreshIntervalMinutes).toBe(30);
    expect((dashboards[0] as any).refreshIntervalSeconds).toBeUndefined();
  });

  it('persists and returns updated refreshIntervalMinutes via updateDashboard', async () => {
    const created = await createDashboard(db, baseDashboardInput);
    expect(created.refreshIntervalMinutes).toBe(180); // default

    const { dashboard: updated } = await updateDashboard(db, created.id, {
      refreshIntervalSeconds: 43200, // 720 minutes
    });

    expect(updated.refreshIntervalMinutes).toBe(720);
    expect((updated as any).refreshIntervalSeconds).toBeUndefined();

    // Verify persistence via getDashboard
    const fetched = await getDashboard(db, created.id);
    expect(fetched.refreshIntervalMinutes).toBe(720);
  });
});
