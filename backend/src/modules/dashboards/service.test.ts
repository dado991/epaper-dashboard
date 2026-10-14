import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import {
  assignWidgetToSlot,
  cloneDashboard,
  createDashboard,
  DashboardInUseError,
  DashboardNotFoundError,
  deleteDashboard,
  getDashboard,
  LayoutReferenceNotFoundError,
  listDashboards,
  listDashboardWidgets,
  SlotIndexOutOfRangeError,
  updateDashboard,
  WidgetNotFoundError,
  regenerateDashboardPreview,
  _clearDashboardPreviewInFlight,
} from './service.js';
import {
  getSlotCount,
  isValidLayoutTemplate,
  LAYOUT_TEMPLATE_KEYS,
  type LayoutTemplateKey,
} from './layoutTemplates.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { PREVIEW_DEVICE_LARGE, type DeviceRenderProfile } from '../render/pipeline.js';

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
    expect(getSlotCount('3x1')).toBe(3);
    expect(getSlotCount('2x3')).toBe(6);
    expect(getSlotCount('3x2')).toBe(6);
    expect(getSlotCount('3x3')).toBe(9);
    expect(getSlotCount('4x2')).toBe(8);
    expect(getSlotCount('2x4')).toBe(8);
  });
});

/**
 * Resolves the seeded built-in layout id for a base preset key. The migrate
 * runner (via `createTestDb`) seeds exactly one read-only built-in per preset
 * keyed on `builtinKey`, so every key maps to a stable id.
 */
async function builtinLayoutId(db: DbClient, key: LayoutTemplateKey): Promise<number> {
  const row = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, key),
  });
  if (!row) throw new Error(`no seeded built-in for '${key}'`);
  return row.id;
}

describe('dashboard service: layoutId binding + slot resolution', () => {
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
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
  }

  it('persists the dashboard with the referenced layoutId and surfaces it (Req 9.6)', async () => {
    const layoutId = await builtinLayoutId(db, '2x2');
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId,
      orientation: 'landscape',
    });

    expect(dashboard.layoutId).toBe(layoutId);
    const fetched = await getDashboard(db, dashboard.id);
    expect(fetched.layoutId).toBe(layoutId);
  });

  it('rejects creating a dashboard with a layoutId that references no layout (Req 9.7)', async () => {
    await expect(
      createDashboard(db, {
        name: 'Bad',
        layoutId: 999999,
        orientation: 'landscape',
      }),
    ).rejects.toThrow(LayoutReferenceNotFoundError);

    // Nothing was persisted.
    const all = await listDashboards(db);
    expect(all).toHaveLength(0);
  });

  it('rejects updating a dashboard to a layoutId that references no layout (Req 9.7)', async () => {
    const dashboard = await createSingleDashboard();

    await expect(updateDashboard(db, dashboard.id, { layoutId: 999999 })).rejects.toThrow(
      LayoutReferenceNotFoundError,
    );

    // The dashboard still points at its original layout.
    const singleId = await builtinLayoutId(db, 'single');
    const fetched = await getDashboard(db, dashboard.id);
    expect(fetched.layoutId).toBe(singleId);
  });

  it('resolves slot bounds from the referenced layout base preset (single -> 1 slot)', async () => {
    const dashboard = await createSingleDashboard();
    const widget = await createWidget();

    // Slot 0 works
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    // Slot 1 fails (single has 1 slot)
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

  it('resolves slot bounds for a 2x2 layout (slotIndex >= 4 rejected)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId: await builtinLayoutId(db, '2x2'),
      orientation: 'landscape',
    });
    const widget = await createWidget();

    for (let i = 0; i < 4; i++) {
      await assignWidgetToSlot(db, dashboard.id, i, widget.id);
    }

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
    const singleId = await builtinLayoutId(db, 'single');
    const dashboard1 = await createDashboard(db, {
      name: 'Dashboard 1',
      layoutId: singleId,
      orientation: 'landscape',
    });
    const dashboard2 = await createDashboard(db, {
      name: 'Dashboard 2',
      layoutId: singleId,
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

  it('clone copies the source layoutId (shared reference, Req 9.6)', async () => {
    const layoutId = await builtinLayoutId(db, '2x1');
    const dashboard = await createDashboard(db, {
      name: 'Original',
      layoutId,
      orientation: 'landscape',
    });

    const clone = await cloneDashboard(db, dashboard.id);
    expect(clone.layoutId).toBe(layoutId);
    expect(clone.name).toBe('Original (copy)');
  });
});

describe('dashboard service: removed-slot cleanup on layout switch', () => {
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

  it('removes out-of-range slots when switching to a smaller layout (2x2 -> single)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId: await builtinLayoutId(db, '2x2'),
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

    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutId: await builtinLayoutId(db, 'single'),
    });

    expect(removedSlots.sort()).toEqual([1, 2, 3]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(0);
    expect(remaining[0]!.widgetId).toBe(widgets[0]!.id);
  });

  it('removes out-of-range slots when switching to a smaller layout (2x2 -> 2x1)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId: await builtinLayoutId(db, '2x2'),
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

    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutId: await builtinLayoutId(db, '2x1'),
    });

    expect(removedSlots.sort()).toEqual([2, 3]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(2);
    expect(remaining.map((r) => r.slotIndex).sort()).toEqual([0, 1]);
  });

  it('keeps all slots when switching to a larger layout (single -> 2x2)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Single',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });

    const widget = await createWidget();
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      layoutId: await builtinLayoutId(db, '2x2'),
    });

    expect(removedSlots).toEqual([]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(0);
  });

  it('no-op when layoutId is not part of the update', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId: await builtinLayoutId(db, '2x2'),
      orientation: 'landscape',
    });

    const widget = await createWidget();
    await assignWidgetToSlot(db, dashboard.id, 3, widget.id);

    const { removedSlots } = await updateDashboard(db, dashboard.id, {
      name: 'Renamed',
    });

    expect(removedSlots).toEqual([]);

    const remaining = await listDashboardWidgets(db, dashboard.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.slotIndex).toBe(3);
  });

  it('after a layout switch, assigning to the old (now invalid) slot index fails', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Grid',
      layoutId: await builtinLayoutId(db, '2x2'),
      orientation: 'landscape',
    });

    await updateDashboard(db, dashboard.id, {
      layoutId: await builtinLayoutId(db, 'single'),
    });

    const widget = await createWidget();
    await expect(assignWidgetToSlot(db, dashboard.id, 1, widget.id)).rejects.toThrow(
      SlotIndexOutOfRangeError,
    );
  });
});

/**
 * Property-based coverage for the dashboards layoutId swap.
 *
 * Property 18 — layoutId binding + slot resolution: a dashboard created with a
 *   built-in layoutId persists that id, and its slot bounds equal the base
 *   preset's slot count (Req 9.6, 9.9).
 * Property 21 — removed-slot cleanup on a layout switch equals exactly the set
 *   `{ slotIndex >= N }` for the new base preset's slot count N, retaining
 *   `0..N-1` (Req 12.3–12.6).
 * Property 22 — junction/base-preset invariance: a create/update/delete of a
 *   *layout* never changes a Base_Preset's slot count/indices, and the
 *   `dashboard_widgets` junction is untouched by layout edits (Req 12.1, 12.2).
 */
describe('dashboard service: layoutId swap — properties', () => {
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

  async function createWidget(name = 'W') {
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

  const presetArb = fc.constantFrom(...LAYOUT_TEMPLATE_KEYS);

  it('Property 18: created dashboards bind layoutId and resolve slot bounds from the base preset', async () => {
    await fc.assert(
      fc.asyncProperty(presetArb, async (key) => {
        const layoutId = await builtinLayoutId(db, key);
        const dashboard = await createDashboard(db, {
          name: `D-${key}`,
          layoutId,
          orientation: 'landscape',
        });

        // Binding: the persisted layoutId matches the referenced layout.
        expect(dashboard.layoutId).toBe(layoutId);

        // Slot resolution: every in-range index accepts an assignment and the
        // first out-of-range index is rejected — i.e. bounds equal slotCount.
        const slotCount = getSlotCount(key)!;
        const widget = await createWidget();
        for (let i = 0; i < slotCount; i++) {
          await assignWidgetToSlot(db, dashboard.id, i, widget.id);
        }
        await expect(
          assignWidgetToSlot(db, dashboard.id, slotCount, widget.id),
        ).rejects.toThrow(SlotIndexOutOfRangeError);

        // Clean up for the next iteration (shared db across the property run).
        await db
          .delete(schema.dashboardWidgets)
          .where(eq(schema.dashboardWidgets.dashboardId, dashboard.id));
        await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, dashboard.id));
        await db.delete(schema.dashboards).where(eq(schema.dashboards.id, dashboard.id));
      }),
      { numRuns: 100 },
    );
  });

  it('Property 21: a layout switch removes exactly {slotIndex >= N} and retains 0..N-1', async () => {
    await fc.assert(
      fc.asyncProperty(presetArb, presetArb, async (fromKey, toKey) => {
        const fromCount = getSlotCount(fromKey)!;
        const toCount = getSlotCount(toKey)!;

        const dashboard = await createDashboard(db, {
          name: `D-${fromKey}-${toKey}`,
          layoutId: await builtinLayoutId(db, fromKey),
          orientation: 'landscape',
        });

        // Fill every slot of the source preset.
        const widget = await createWidget();
        for (let i = 0; i < fromCount; i++) {
          await assignWidgetToSlot(db, dashboard.id, i, widget.id);
        }

        const { removedSlots } = await updateDashboard(db, dashboard.id, {
          layoutId: await builtinLayoutId(db, toKey),
        });

        // Expected removed set: every originally-filled index >= toCount.
        const expectedRemoved = Array.from({ length: fromCount }, (_, i) => i).filter(
          (i) => i >= toCount,
        );
        expect([...removedSlots].sort((a, b) => a - b)).toEqual(expectedRemoved);

        // Retained indices are exactly 0..min(fromCount,toCount)-1.
        const remaining = await listDashboardWidgets(db, dashboard.id);
        const retained = remaining.map((r) => r.slotIndex).sort((a, b) => a - b);
        const expectedRetained = Array.from(
          { length: Math.min(fromCount, toCount) },
          (_, i) => i,
        );
        expect(retained).toEqual(expectedRetained);

        // Cleanup for the next iteration.
        await db
          .delete(schema.dashboardWidgets)
          .where(eq(schema.dashboardWidgets.dashboardId, dashboard.id));
        await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, dashboard.id));
        await db.delete(schema.dashboards).where(eq(schema.dashboards.id, dashboard.id));
      }),
      { numRuns: 100 },
    );
  }, 20_000);

  it('Property 22: editing a layout leaves the base-preset slot count and the junction unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(presetArb, async (key) => {
        const layoutId = await builtinLayoutId(db, key);
        const slotCountBefore = getSlotCount(key)!;

        const dashboard = await createDashboard(db, {
          name: `D-${key}`,
          layoutId,
          orientation: 'landscape',
        });

        const widget = await createWidget();
        for (let i = 0; i < slotCountBefore; i++) {
          await assignWidgetToSlot(db, dashboard.id, i, widget.id);
        }

        const junctionBefore = (await listDashboardWidgets(db, dashboard.id))
          .map((r) => r.slotIndex)
          .sort((a, b) => a - b);

        // Simulate a *layout* edit: change only the layout's divider
        // percentages (the sizing), not its base preset. This must not touch
        // the dashboard_widgets junction or the base preset's slot count.
        await db
          .update(schema.layouts)
          .set({ dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }) })
          .where(eq(schema.layouts.id, layoutId));

        // Base preset slot count is still the registry value.
        expect(getSlotCount(key)).toBe(slotCountBefore);

        // The junction is byte-for-byte the same set of slot indices.
        const junctionAfter = (await listDashboardWidgets(db, dashboard.id))
          .map((r) => r.slotIndex)
          .sort((a, b) => a - b);
        expect(junctionAfter).toEqual(junctionBefore);

        // Restore the layout's equal-share dividers + clean up the dashboard.
        await db
          .delete(schema.dashboardWidgets)
          .where(eq(schema.dashboardWidgets.dashboardId, dashboard.id));
        await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, dashboard.id));
        await db.delete(schema.dashboards).where(eq(schema.dashboards.id, dashboard.id));
      }),
      { numRuns: 100 },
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

  async function singleId() {
    return builtinLayoutId(db, 'single');
  }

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
    const defaultDashboard = await createDashboard(db, {
      name: 'Default',
      layoutId: await singleId(),
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutId: await singleId(),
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
      layoutId: await singleId(),
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutId: await singleId(),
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
      layoutId: await singleId(),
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
      layoutId: await singleId(),
      orientation: 'landscape',
    });
    const scheduled = await createDashboard(db, {
      name: 'Scheduled',
      layoutId: await singleId(),
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, defaultDashboard.id);
    await db.insert(schema.schedules).values({
      pageId: page.id,
      dashboardId: scheduled.id,
      priority: 0,
    });

    await deleteDashboard(db, scheduled.id, true);

    await expect(getDashboard(db, scheduled.id)).rejects.toThrow(DashboardNotFoundError);
    const remainingSchedules = await db.query.schedules.findMany({
      where: (s, { eq }) => eq(s.dashboardId, scheduled.id),
    });
    expect(remainingSchedules).toHaveLength(0);
  });

  it('refuses to force-delete a dashboard that is still a page default (NOT NULL default)', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Dashboard',
      layoutId: await singleId(),
      orientation: 'landscape',
    });

    const device = await createDevice();
    const page = await createPage(device.id, dashboard.id, 0);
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

    await expect(getDashboard(db, dashboard.id)).resolves.toBeTruthy();
    const remainingSchedules = await db.query.schedules.findMany({
      where: (s, { eq }) => eq(s.dashboardId, dashboard.id),
    });
    expect(remainingSchedules).toHaveLength(0);
  });

  it('allows deleting a dashboard with no references', async () => {
    const dashboard = await createDashboard(db, {
      name: 'Lonely',
      layoutId: await singleId(),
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

  async function baseDashboardInput() {
    return {
      name: 'Test Dashboard',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    };
  }

  it('defaults refreshIntervalMinutes to 180 (10800 seconds / 60) when not provided', async () => {
    const dashboard = await createDashboard(db, await baseDashboardInput());

    expect(dashboard.refreshIntervalMinutes).toBe(180);
    expect((dashboard as Record<string, unknown>).refreshIntervalSeconds).toBeUndefined();
  });

  it('accepts a custom refreshIntervalSeconds and returns it as minutes', async () => {
    const dashboard = await createDashboard(db, {
      ...(await baseDashboardInput()),
      refreshIntervalSeconds: 900,
    });

    expect(dashboard.refreshIntervalMinutes).toBe(15);
  });

  it('returns refreshIntervalMinutes in getDashboard', async () => {
    const created = await createDashboard(db, {
      ...(await baseDashboardInput()),
      refreshIntervalSeconds: 5400,
    });

    const fetched = await getDashboard(db, created.id);
    expect(fetched.refreshIntervalMinutes).toBe(90);
    expect((fetched as Record<string, unknown>).refreshIntervalSeconds).toBeUndefined();
  });

  it('returns refreshIntervalMinutes in listDashboards', async () => {
    await createDashboard(db, {
      ...(await baseDashboardInput()),
      refreshIntervalSeconds: 1800,
    });

    const dashboards = await listDashboards(db);
    expect(dashboards).toHaveLength(1);
    expect(dashboards[0]!.refreshIntervalMinutes).toBe(30);
    expect((dashboards[0] as Record<string, unknown>).refreshIntervalSeconds).toBeUndefined();
  });

  it('persists and returns updated refreshIntervalMinutes via updateDashboard', async () => {
    const created = await createDashboard(db, await baseDashboardInput());
    expect(created.refreshIntervalMinutes).toBe(180);

    const { dashboard: updated } = await updateDashboard(db, created.id, {
      refreshIntervalSeconds: 43200,
    });

    expect(updated.refreshIntervalMinutes).toBe(720);
    expect((updated as Record<string, unknown>).refreshIntervalSeconds).toBeUndefined();

    const fetched = await getDashboard(db, created.id);
    expect(fetched.refreshIntervalMinutes).toBe(720);
  });
});

describe('dashboard service: persisted list-thumbnail preview', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  async function createSingle(name = 'Dash') {
    return createDashboard(db, {
      name,
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
  }

  /**
   * A minimal stub standing in for the DashboardRenderer: only `renderPreview`
   * is exercised by the preview-regen path. It records the (dashboardId,
   * profile) it was called with and returns the configured bytes (or null).
   */
  function stubRenderer(image: Buffer | null): {
    renderer: DashboardRenderer;
    calls: Array<{ dashboardId: number; profile: DeviceRenderProfile }>;
  } {
    const calls: Array<{ dashboardId: number; profile: DeviceRenderProfile }> = [];
    const renderer = {
      renderPreview: async (dashboardId: number, profile: DeviceRenderProfile) => {
        calls.push({ dashboardId, profile });
        return image;
      },
    } as unknown as DashboardRenderer;
    return { renderer, calls };
  }

  async function previewRow(dashboardId: number) {
    return db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, dashboardId),
    });
  }

  it('renders on the Large generic preview device and upserts into dashboard_previews', async () => {
    const dashboard = await createSingle();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const { renderer, calls } = stubRenderer(png);

    await regenerateDashboardPreview(db, dashboard.id, renderer);

    // Rendered once, on the generic "dumb" preview device (full-colour 800x480).
    expect(calls).toHaveLength(1);
    expect(calls[0]!.dashboardId).toBe(dashboard.id);
    expect(calls[0]!.profile).toEqual(PREVIEW_DEVICE_LARGE);

    const row = await previewRow(dashboard.id);
    expect(row).toBeDefined();
    expect(Buffer.from(row!.imageData).equals(png)).toBe(true);
    expect(row!.generatedAt).toBeTruthy();
  });

  it('overwrites the previous preview on a second regeneration (upsert)', async () => {
    const dashboard = await createSingle();

    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([1])).renderer);
    _clearDashboardPreviewInFlight();
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([2, 2])).renderer);

    const rows = await db.query.dashboardPreviews.findMany({
      where: eq(schema.dashboardPreviews.dashboardId, dashboard.id),
    });
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]!.imageData).equals(Buffer.from([2, 2]))).toBe(true);
  });

  it('leaves no row (and does not throw) when the render returns null', async () => {
    const dashboard = await createSingle();

    await expect(
      regenerateDashboardPreview(db, dashboard.id, stubRenderer(null).renderer),
    ).resolves.toBeUndefined();

    expect(await previewRow(dashboard.id)).toBeUndefined();
  });

  it('surfaces previewGeneratedAt in getDashboard and listDashboards', async () => {
    const dashboard = await createSingle('Has Preview');
    // No preview yet → null.
    expect((await getDashboard(db, dashboard.id)).previewGeneratedAt).toBeNull();

    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([9])).renderer);

    const fetched = await getDashboard(db, dashboard.id);
    expect(fetched.previewGeneratedAt).toBeTruthy();

    const listed = await listDashboards(db);
    const entry = listed.find((d) => d.id === dashboard.id)!;
    expect(entry.previewGeneratedAt).toBe(fetched.previewGeneratedAt);
  });

  it('reports null previewGeneratedAt for a dashboard with no preview in listDashboards', async () => {
    await createSingle('No Preview');
    const listed = await listDashboards(db);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.previewGeneratedAt).toBeNull();
  });
});
