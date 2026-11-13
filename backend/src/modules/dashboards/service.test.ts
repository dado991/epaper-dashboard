import { rmSync } from 'node:fs';
import fc from 'fast-check';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import { createTestDb, markPreviewsFresh, stalePreviewIds } from '../../db/testHelpers.js';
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
import { DashboardRenderer } from '../render/dashboardRenderer.js';
import { RestoreGate } from '../backup/restoreGate.js';
import { PREVIEW_DEVICE_LARGE, type DeviceRenderProfile } from '../render/pipeline.js';
import { buildApp } from '../../app.js';
import { registerDashboardRoutes } from './routes.js';
import { cloneWidget, downloadWidgetImage, updateWidget } from '../widgets/service.js';
import { createLayout, updateLayout } from '../layouts/service.js';
import { bumpRevisionForDashboards } from '../render/cacheInvalidation.js';
import { isStale, readRevision } from '../render/revisions.js';

/** 1 when the dashboard's thumbnail row is behind the current revisions, else 0. */
function previewStaleFlag(db: DbClient, dashboardId: number): 0 | 1 {
  const row = db
    .select()
    .from(schema.dashboardPreviews)
    .where(eq(schema.dashboardPreviews.dashboardId, dashboardId))
    .get();
  if (!row) throw new Error(`no dashboard_previews row for ${dashboardId}`);
  return isStale(row, readRevision(db, dashboardId)) ? 1 : 0;
}

// imageStore resolves WIDGET_IMAGE_DIR at module import time. vi.hoisted runs
// before the imports above, so the image tests below write to a throwaway dir
// instead of `backend/data/widget-images`.
const thumbImageDir = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epaper-thumb-'));
  process.env.WIDGET_IMAGE_DIR = dir;
  return dir;
});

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
        await expect(assignWidgetToSlot(db, dashboard.id, slotCount, widget.id)).rejects.toThrow(
          SlotIndexOutOfRangeError,
        );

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
        const expectedRetained = Array.from({ length: Math.min(fromCount, toCount) }, (_, i) => i);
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
      restoreGuard: () => () => true,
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

  it('restamps the row (no longer stale) and updates bytes on a successful regeneration', async () => {
    const dashboard = await createSingle();
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([1])).renderer);
    _clearDashboardPreviewInFlight();
    bumpRevisionForDashboards(db, [dashboard.id]);
    expect(previewStaleFlag(db, dashboard.id)).toBe(1);
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([7, 7])).renderer);
    const row = await previewRow(dashboard.id);
    expect(previewStaleFlag(db, dashboard.id)).toBe(0);
    expect(Buffer.from(row!.imageData).equals(Buffer.from([7, 7]))).toBe(true);
  });

  it('leaves a stale row intact (still stale) when the render returns null', async () => {
    const dashboard = await createSingle();
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([1])).renderer);
    _clearDashboardPreviewInFlight();
    bumpRevisionForDashboards(db, [dashboard.id]);
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(null).renderer);
    const row = await previewRow(dashboard.id);
    expect(previewStaleFlag(db, dashboard.id)).toBe(1);
    expect(Buffer.from(row!.imageData).equals(Buffer.from([1]))).toBe(true);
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

  it('projects previewStale: false (no row), false (stale=0), true (stale=1) in list and get', async () => {
    const dashboard = await createSingle('Stale Projection');

    // Missing dashboard_previews row → false.
    expect((await listDashboards(db))[0]!.previewStale).toBe(false);
    expect((await getDashboard(db, dashboard.id)).previewStale).toBe(false);

    // Fresh row (stale = 0) → false.
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(Buffer.from([1])).renderer);
    expect((await listDashboards(db))[0]!.previewStale).toBe(false);
    expect((await getDashboard(db, dashboard.id)).previewStale).toBe(false);

    // Stale row (stale = 1) → true.
    bumpRevisionForDashboards(db, [dashboard.id]);
    expect((await listDashboards(db))[0]!.previewStale).toBe(true);
    expect((await getDashboard(db, dashboard.id)).previewStale).toBe(true);
  });

  it('reports previewStale: false for newly created and cloned dashboards', async () => {
    const dashboard = await createSingle('Source');
    expect(dashboard.previewStale).toBe(false);
    expect(dashboard.previewGeneratedAt).toBeNull();
    expect((await cloneDashboard(db, dashboard.id)).previewStale).toBe(false);
  });
});

/**
 * GET /api/dashboards/:id/preview.png: regenerate-on-view contract.
 * Routes are registered on a bare Fastify instance (no auth hook) so the
 * regeneration timeout can be injected via `previewRegenTimeoutMs`.
 *
 * **Validates: Requirements 2.5, 2.6, 2.7, 2.8, 2.9, 3.9**
 */
describe('dashboard preview.png GET: regenerate-on-view', () => {
  const OLD_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const NEW_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 2, 2]);

  let db: DbClient;
  let cleanup: () => void;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    cleanup();
  });

  function stubRenderer(behavior: 'ok' | 'null' | 'throw' | 'hang'): {
    renderer: DashboardRenderer;
    calls: () => number;
  } {
    let count = 0;
    const renderer = {
      renderPreview: async () => {
        count += 1;
        if (behavior === 'throw') throw new Error('boom');
        if (behavior === 'hang') return new Promise<Buffer | null>(() => {});
        return behavior === 'ok' ? NEW_BYTES : null;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, calls: () => count };
  }

  async function arrange(opts: { stale: 0 | 1; withRow?: boolean }) {
    const dashboard = await createDashboard(db, {
      name: 'Dash',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
    if (opts.withRow !== false) {
      await db.insert(schema.dashboardPreviews).values({
        dashboardId: dashboard.id,
        imageData: OLD_BYTES,
        generatedAt: new Date().toISOString(),
        // Fresh: built from the current revisions (0 in a new DB). Stale: the
        // schema default stamps (-1), which never match.
        ...(opts.stale === 0 ? { dashboardRev: 0 } : {}),
      });
    }
    return dashboard;
  }

  async function get(id: number, renderer?: DashboardRenderer, timeoutMs?: number) {
    app = Fastify();
    registerDashboardRoutes(app, db, { renderer, previewRegenTimeoutMs: timeoutMs });
    return app.inject({ method: 'GET', url: `/api/dashboards/${id}/preview.png` });
  }

  async function staleOf(id: number) {
    return previewStaleFlag(db, id);
  }

  it('404s with zero renders when there is no preview row', async () => {
    const dashboard = await arrange({ stale: 0, withRow: false });
    const stub = stubRenderer('ok');

    const res = await get(dashboard.id, stub.renderer);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'No preview available' });
    expect(stub.calls()).toBe(0);
  });

  it('serves stored bytes with zero renders when the row is fresh', async () => {
    const dashboard = await arrange({ stale: 0 });
    const stub = stubRenderer('ok');

    const res = await get(dashboard.id, stub.renderer);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
    expect(stub.calls()).toBe(0);
  });

  it('renders exactly once on a stale row, clears the flag and serves fresh bytes', async () => {
    const dashboard = await arrange({ stale: 1 });
    const stub = stubRenderer('ok');

    const res = await get(dashboard.id, stub.renderer);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.rawPayload.equals(NEW_BYTES)).toBe(true);
    expect(stub.calls()).toBe(1);
    expect(await staleOf(dashboard.id)).toBe(0);
  });

  it('keeps the flag and serves stale bytes with no-store when the render fails (null)', async () => {
    const dashboard = await arrange({ stale: 1 });
    const stub = stubRenderer('null');

    const res = await get(dashboard.id, stub.renderer);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
    expect(stub.calls()).toBe(1);
    expect(await staleOf(dashboard.id)).toBe(1);
  });

  it('keeps the flag and serves stale bytes with no-store when the render throws', async () => {
    const dashboard = await arrange({ stale: 1 });
    const stub = stubRenderer('throw');

    const res = await get(dashboard.id, stub.renderer);

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
    expect(await staleOf(dashboard.id)).toBe(1);
  });

  it('keeps the flag and serves stale bytes with no-store when the render times out', async () => {
    const dashboard = await arrange({ stale: 1 });
    const stub = stubRenderer('hang');

    const res = await get(dashboard.id, stub.renderer, 20);

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
    expect(stub.calls()).toBe(1);
    expect(await staleOf(dashboard.id)).toBe(1);
  });

  it('serves stale bytes as-is with no-store when no renderer is wired', async () => {
    const dashboard = await arrange({ stale: 1 });

    const res = await get(dashboard.id);

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
    expect(await staleOf(dashboard.id)).toBe(1);
  });
});

afterAll(() => {
  rmSync(thumbImageDir, { recursive: true, force: true });
});

/**
 * Bug condition exploration: dashboard list thumbnails must follow render-relevant
 * widget / layout edits (dashboard-thumbnail-invalidation, Property 1).
 *
 * These tests encode the EXPECTED behavior and are meant to FAIL on unfixed code
 * (no `dashboard_previews.stale` column, flag never flipped, GET never renders).
 *
 * **Validates: Requirements 1.1, 1.2, 1.3, 2.1, 2.2, 2.3, 2.7, 2.10**
 */
describe('dashboard thumbnail invalidation: bug condition (Property 1)', () => {
  const SESSION_SECRET = 'test-secret-at-least-32-characters-long';
  const OLD_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const NEW_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 2, 2]);

  let db: DbClient;
  let cleanup: () => void;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    app = undefined;
    cleanup();
  });

  function stubRenderer(image: Buffer | null) {
    let count = 0;
    const renderer = {
      renderPreview: async () => {
        count += 1;
        return image;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, calls: () => count };
  }

  /** 1 when the thumbnail row is behind the current revisions, else 0. */
  function staleOf(dashboardId: number): unknown {
    return previewStaleFlag(db, dashboardId);
  }

  /** Dashboard on a custom 2x1 layout placing one widget, with a fresh preview row. */
  async function arrange(widgetValues: Partial<typeof schema.widgets.$inferInsert> = {}) {
    const layout = await createLayout(db, {
      name: 'Custom',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });
    const dashboard = await createDashboard(db, {
      name: 'Dash',
      layoutId: layout.id,
      orientation: 'landscape',
    });
    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'W',
        type: 'static_text',
        config: JSON.stringify({ text: 'before' }),
        ...widgetValues,
      })
      .returning();
    await assignWidgetToSlot(db, dashboard.id, 0, widget!.id);
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(OLD_BYTES).renderer);
    _clearDashboardPreviewInFlight();
    return { layout, dashboard, widget: widget! };
  }

  async function authedApp(
    renderer: DashboardRenderer,
  ): Promise<{ app: FastifyInstance; cookie: string }> {
    app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET, renderer });
    await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'super-secret-password' },
    });
    const header = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'][0]
      : login.headers['set-cookie'];
    return { app, cookie: header?.split(';')[0] ?? '' };
  }

  /** Asserts the Expected Behavior of the next GET of a stale thumbnail. */
  async function expectRegenerateOnView(dashboardId: number) {
    const regen = stubRenderer(NEW_BYTES);
    const { app: a, cookie } = await authedApp(regen.renderer);
    const res = await a.inject({
      method: 'GET',
      url: `/api/dashboards/${dashboardId}/preview.png`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(regen.calls()).toBe(1);
    expect(staleOf(dashboardId)).toBe(0);
    expect(res.rawPayload.equals(NEW_BYTES)).toBe(true);
  }

  it('widget-config edit on a placed widget flags the thumbnail stale (no render) and GET regenerates once', async () => {
    const { dashboard, widget } = await arrange();

    await updateWidget(db, widget.id, { config: { text: 'after' } });

    expect(staleOf(dashboard.id)).toBe(1);
    await expectRegenerateOnView(dashboard.id);
  });

  it('widget-image replace via downloadWidgetImage flags the thumbnail stale and GET regenerates once', async () => {
    const png = await sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );
    const { dashboard, widget } = await arrange({
      type: 'static_image',
      config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://example.com/a.png' }),
    });

    await downloadWidgetImage(db, widget.id, 'http://example.com/a.png');

    expect(staleOf(dashboard.id)).toBe(1);
    await expectRegenerateOnView(dashboard.id);
  });

  it('widget-image replace via the upload-image route flags the thumbnail stale without rendering, and GET regenerates once', async () => {
    const png = await sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 9, g: 8, b: 7 } },
    })
      .png()
      .toBuffer();
    const { dashboard, widget } = await arrange({
      type: 'static_image',
      config: JSON.stringify({ imageSourceMode: 'upload' }),
    });
    const spy = stubRenderer(NEW_BYTES);
    const { app: a, cookie } = await authedApp(spy.renderer);

    const boundary = '----thumbBoundary';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n` +
          `Content-Type: image/png\r\n\r\n`,
      ),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upload = await a.inject({
      method: 'POST',
      url: `/api/widgets/${widget.id}/upload-image`,
      headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(upload.statusCode).toBe(200);

    expect(spy.calls()).toBe(0); // no render on the edit path
    expect(staleOf(dashboard.id)).toBe(1);

    const res = await a.inject({
      method: 'GET',
      url: `/api/dashboards/${dashboard.id}/preview.png`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(spy.calls()).toBe(1);
    expect(staleOf(dashboard.id)).toBe(0);
    expect(res.rawPayload.equals(NEW_BYTES)).toBe(true);
  });

  it('layout divider edit flags every using dashboard stale, leaves others alone, and GET regenerates once', async () => {
    const { layout, dashboard } = await arrange();
    const second = await createDashboard(db, {
      name: 'Second',
      layoutId: layout.id,
      orientation: 'landscape',
    });
    await regenerateDashboardPreview(db, second.id, stubRenderer(OLD_BYTES).renderer);
    const unrelated = await createDashboard(db, {
      name: 'Unrelated',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
    await regenerateDashboardPreview(db, unrelated.id, stubRenderer(OLD_BYTES).renderer);
    _clearDashboardPreviewInFlight();

    await updateLayout(db, layout.id, {
      dividerPercentages: { columnSizes: [30, 70], rowSizes: [100] },
    });

    expect(staleOf(dashboard.id)).toBe(1);
    expect(staleOf(second.id)).toBe(1);
    expect(staleOf(unrelated.id)).toBe(0);
    await expectRegenerateOnView(dashboard.id);
  });
});

/**
 * Preservation: non-bug-condition edits behave identically on unfixed code
 * (dashboard-thumbnail-invalidation, Property 2).
 *
 * These tests observe and pin the EXISTING behavior for `NOT isBugCondition(X)`
 * inputs — they must pass both before and after the fix. The `stale` column
 * does not exist yet on unfixed code, so instead of asserting a column value,
 * every assertion compares the FULL raw `dashboard_previews` row (`SELECT *`)
 * before/after via `rowSnapshot`/`expectRowUnchanged`. This stays valid after
 * the fix adds `stale` (an unflipped row keeps `stale = 0`, unchanged).
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7**
 */
describe('dashboard thumbnail invalidation: preservation (Property 2)', () => {
  const OLD_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);

  let db: DbClient;
  let sqlite: ReturnType<typeof createTestDb>['sqlite'];
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    sqlite = created.sqlite;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  function stubRenderer(image: Buffer | null) {
    let count = 0;
    const renderer = {
      renderPreview: async () => {
        count += 1;
        return image;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, calls: () => count };
  }

  /** Full raw `dashboard_previews` row for a dashboard, or undefined if none exists. */
  function rowSnapshot(dashboardId: number): Record<string, unknown> | undefined {
    return sqlite
      .prepare('SELECT * FROM dashboard_previews WHERE dashboard_id = ?')
      .get(dashboardId) as Record<string, unknown> | undefined;
  }

  /** Asserts the dashboard's `dashboard_previews` row (or absence) is byte-for-byte unchanged. */
  function expectRowUnchanged(dashboardId: number, before: Record<string, unknown> | undefined) {
    expect(rowSnapshot(dashboardId)).toEqual(before);
  }

  async function createPlacedDashboard(name = 'Dash', layoutId?: number) {
    const dashboard = await createDashboard(db, {
      name,
      layoutId: layoutId ?? (await builtinLayoutId(db, 'single')),
      orientation: 'landscape',
    });
    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: `${name} widget`,
        type: 'static_text',
        config: JSON.stringify({ text: 'before' }),
      })
      .returning();
    await assignWidgetToSlot(db, dashboard.id, 0, widget!.id);
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer(OLD_BYTES).renderer);
    _clearDashboardPreviewInFlight();
    return { dashboard, widget: widget! };
  }

  it('a name-only widget edit marks nothing (no dashboard_previews row touched)', async () => {
    const { dashboard, widget } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await updateWidget(db, widget.id, { name: 'Renamed' });

    expectRowUnchanged(dashboard.id, before);
  });

  it('an interval-only widget edit marks nothing', async () => {
    const { dashboard, widget } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await updateWidget(db, widget.id, { minFetchIntervalSeconds: 600 });

    expectRowUnchanged(dashboard.id, before);
  });

  it('a no-op widget resave (identical config) marks nothing', async () => {
    const { dashboard, widget } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await updateWidget(db, widget.id, { config: { text: 'before' } });

    expectRowUnchanged(dashboard.id, before);
  });

  it('a name-only layout edit marks nothing', async () => {
    const layout = await createLayout(db, {
      name: 'Custom',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });
    const { dashboard } = await createPlacedDashboard('Dash', layout.id);
    const before = rowSnapshot(dashboard.id);

    await updateLayout(db, layout.id, { name: 'Renamed layout' });

    expectRowUnchanged(dashboard.id, before);
  });

  it('a no-op layout divider resave (identical percentages) marks nothing', async () => {
    const layout = await createLayout(db, {
      name: 'Custom',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });
    const { dashboard } = await createPlacedDashboard('Dash', layout.id);
    const before = rowSnapshot(dashboard.id);

    await updateLayout(db, layout.id, {
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });

    expectRowUnchanged(dashboard.id, before);
  });

  it('a name-only dashboard edit marks nothing', async () => {
    const { dashboard } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await updateDashboard(db, dashboard.id, { name: 'Renamed dashboard' });

    expectRowUnchanged(dashboard.id, before);
  });

  it('a refresh-interval-only dashboard edit marks nothing', async () => {
    const { dashboard } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await updateDashboard(db, dashboard.id, { refreshIntervalSeconds: 900 });

    expectRowUnchanged(dashboard.id, before);
  });

  it('creating a widget (unplaced) marks nothing for any existing dashboard', async () => {
    const { dashboard } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await db.insert(schema.widgets).values({
      name: 'Fresh unplaced',
      type: 'static_text',
      config: JSON.stringify({ text: 'hi' }),
    });

    expectRowUnchanged(dashboard.id, before);
  });

  it('cloning a widget (clone stays unplaced) marks nothing for any existing dashboard', async () => {
    const { dashboard, widget } = await createPlacedDashboard();
    const before = rowSnapshot(dashboard.id);

    await cloneWidget(db, widget.id);

    expectRowUnchanged(dashboard.id, before);
  });

  it('a render-relevant edit affecting one dashboard leaves an unrelated dashboard untouched', async () => {
    const layout = await createLayout(db, {
      name: 'Shared',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });
    await createPlacedDashboard('Affected', layout.id);
    const { dashboard: unrelated } = await createPlacedDashboard('Unrelated');
    const unrelatedBefore = rowSnapshot(unrelated.id);

    await updateLayout(db, layout.id, {
      dividerPercentages: { columnSizes: [20, 80], rowSizes: [100] },
    });

    // The unrelated dashboard (different layout) is never touched. (The
    // affected dashboard's own row is the bug-condition case, covered by the
    // Property 1 exploration test above.)
    expectRowUnchanged(unrelated.id, unrelatedBefore);
  });

  describe('over HTTP (admin API)', () => {
    let app: FastifyInstance | undefined;

    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    async function authedApp(
      renderer: DashboardRenderer,
    ): Promise<{ app: FastifyInstance; cookie: string }> {
      app = buildApp({
        listener: 'admin',
        db,
        sessionSecret: 'test-secret-at-least-32-characters-long',
        renderer,
      });
      await app.inject({
        method: 'POST',
        url: '/api/setup',
        payload: {
          username: 'admin',
          password: 'super-secret-password',
          timezone: 'Europe/Rome',
          unitSystem: 'metric',
        },
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/login',
        payload: { username: 'admin', password: 'super-secret-password' },
      });
      const header = Array.isArray(login.headers['set-cookie'])
        ? login.headers['set-cookie'][0]
        : login.headers['set-cookie'];
      return { app, cookie: header?.split(';')[0] ?? '' };
    }

    it('a fresh GET serves the stored bytes with zero renders and leaves the row untouched', async () => {
      const { dashboard } = await createPlacedDashboard();
      const before = rowSnapshot(dashboard.id);
      const spy = stubRenderer(Buffer.from([9, 9, 9]));
      const { app: a, cookie } = await authedApp(spy.renderer);

      const res = await a.inject({
        method: 'GET',
        url: `/api/dashboards/${dashboard.id}/preview.png`,
        headers: { cookie },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.rawPayload.equals(OLD_BYTES)).toBe(true);
      expect(spy.calls()).toBe(0);
      expectRowUnchanged(dashboard.id, before);
    });

    it('a GET with no preview row responds 404 with zero renders', async () => {
      const dashboard = await createDashboard(db, {
        name: 'No preview',
        layoutId: await builtinLayoutId(db, 'single'),
        orientation: 'landscape',
      });
      const spy = stubRenderer(Buffer.from([9]));
      const { app: a, cookie } = await authedApp(spy.renderer);

      const res = await a.inject({
        method: 'GET',
        url: `/api/dashboards/${dashboard.id}/preview.png`,
        headers: { cookie },
      });

      expect(res.statusCode).toBe(404);
      expect(spy.calls()).toBe(0);
    });

    it('only visual dashboard save / slot changes regenerate eagerly; non-visual ones start no render', async () => {
      const { dashboard, widget } = await createPlacedDashboard();
      const spy = stubRenderer(Buffer.from([7, 7, 7]));
      const { app: a, cookie } = await authedApp(spy.renderer);
      const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
      const patch = (payload: Record<string, unknown>) =>
        a.inject({
          method: 'PATCH',
          url: `/api/dashboards/${dashboard.id}`,
          headers: { cookie },
          payload,
        });
      // Non-visual: name-only, interval-only, identical slot assignment.
      expect((await patch({ name: 'Renamed via PATCH' })).statusCode).toBe(200);
      expect((await patch({ refreshIntervalMinutes: 30 })).statusCode).toBe(200);
      const same = await a.inject({
        method: 'PUT',
        url: `/api/dashboards/${dashboard.id}/widgets/0`,
        headers: { cookie },
        payload: { widgetId: widget.id },
      });
      expect(same.statusCode).toBe(204);
      await settle();
      expect(spy.calls()).toBe(0);
      // Visual dashboard save.
      expect((await patch({ boxBorderWidth: 3 })).statusCode).toBe(200);
      await vi.waitFor(() => expect(spy.calls()).toBe(1));
      // Real slot remove.
      const remove = await a.inject({
        method: 'DELETE',
        url: `/api/dashboards/${dashboard.id}/widgets/0`,
        headers: { cookie },
      });
      expect(remove.statusCode).toBe(204);
      await vi.waitFor(() => expect(spy.calls()).toBe(2));
      // Removing an already-empty slot starts no render.
      const removeEmpty = await a.inject({
        method: 'DELETE',
        url: `/api/dashboards/${dashboard.id}/widgets/0`,
        headers: { cookie },
      });
      expect(removeEmpty.statusCode).toBe(204);
      await settle();
      expect(spy.calls()).toBe(2);
      // Real slot assign.
      const assign = await a.inject({
        method: 'PUT',
        url: `/api/dashboards/${dashboard.id}/widgets/0`,
        headers: { cookie },
        payload: { widgetId: widget.id },
      });
      expect(assign.statusCode).toBe(204);
      await vi.waitFor(() => expect(spy.calls()).toBe(3));
      const row = await db.query.dashboardPreviews.findFirst({
        where: eq(schema.dashboardPreviews.dashboardId, dashboard.id),
      });
      expect(row?.imageData.equals(Buffer.from([7, 7, 7]))).toBe(true);
    });
  });
});

/**
 * Property-based preservation coverage (Property 2, task 2.1): across random
 * non-bug edit kinds (name-only, interval-only, no-op resave, unplaced widget
 * create/clone) and random dashboard sets, no `dashboard_previews` row is
 * flipped and no render occurs on unrelated dashboards.
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7**
 */
describe('dashboard thumbnail invalidation: preservation property (Property 2, fast-check)', () => {
  let db: DbClient;
  let sqlite: ReturnType<typeof createTestDb>['sqlite'];
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    sqlite = created.sqlite;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  function stubRenderer(image: Buffer | null) {
    let count = 0;
    const renderer = {
      renderPreview: async () => {
        count += 1;
        return image;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, calls: () => count };
  }

  function rowSnapshot(dashboardId: number): Record<string, unknown> | undefined {
    return sqlite
      .prepare('SELECT * FROM dashboard_previews WHERE dashboard_id = ?')
      .get(dashboardId) as Record<string, unknown> | undefined;
  }

  /** Builds `count` dashboards, each placing one widget, each with an existing preview row. */
  async function buildDashboardSet(count: number) {
    const singleId = await builtinLayoutId(db, 'single');
    const items: { dashboardId: number; widgetId: number }[] = [];
    for (let i = 0; i < count; i++) {
      const dashboard = await createDashboard(db, {
        name: `D${i}-${Math.random()}`,
        layoutId: singleId,
        orientation: 'landscape',
      });
      const [widget] = await db
        .insert(schema.widgets)
        .values({
          name: `W${i}`,
          type: 'static_text',
          config: JSON.stringify({ text: 'same' }),
        })
        .returning();
      await assignWidgetToSlot(db, dashboard.id, 0, widget!.id);
      await regenerateDashboardPreview(
        db,
        dashboard.id,
        stubRenderer(Buffer.from([1, 2, 3])).renderer,
      );
      _clearDashboardPreviewInFlight();
      items.push({ dashboardId: dashboard.id, widgetId: widget!.id });
    }
    return items;
  }

  async function cleanupDashboardSet(items: { dashboardId: number; widgetId: number }[]) {
    for (const { dashboardId, widgetId } of items) {
      await db
        .delete(schema.dashboardWidgets)
        .where(eq(schema.dashboardWidgets.dashboardId, dashboardId));
      await db
        .delete(schema.dashboardPreviews)
        .where(eq(schema.dashboardPreviews.dashboardId, dashboardId));
      await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, dashboardId));
      await db.delete(schema.dashboards).where(eq(schema.dashboards.id, dashboardId));
      await db.delete(schema.widgets).where(eq(schema.widgets.id, widgetId));
    }
  }

  const editKindArb = fc.constantFrom(
    'name-only-widget',
    'interval-only-widget',
    'no-op-widget-resave',
    'unplaced-widget-create',
    'unplaced-widget-clone',
  );

  it('Property 2: random non-bug edits across random dashboard sets flip no row and render nothing unrelated', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 4 }),
        editKindArb,
        async (dashboardCount, targetIndexRaw, editKind) => {
          const items = await buildDashboardSet(dashboardCount);
          const targetIndex = targetIndexRaw % dashboardCount;
          const target = items[targetIndex]!;

          const before = items.map((it) => rowSnapshot(it.dashboardId));

          switch (editKind) {
            case 'name-only-widget':
              await updateWidget(db, target.widgetId, { name: `Renamed-${Math.random()}` });
              break;
            case 'interval-only-widget':
              await updateWidget(db, target.widgetId, { minFetchIntervalSeconds: 300 });
              break;
            case 'no-op-widget-resave':
              await updateWidget(db, target.widgetId, { config: { text: 'same' } });
              break;
            case 'unplaced-widget-create':
              await db.insert(schema.widgets).values({
                name: `Unplaced-${Math.random()}`,
                type: 'static_text',
                config: JSON.stringify({ text: 'new' }),
              });
              break;
            case 'unplaced-widget-clone':
              await cloneWidget(db, target.widgetId);
              break;
          }

          // No dashboard_previews row — including the "target" dashboard's own
          // row — was flipped by any of these non-bug-condition edit kinds.
          const after = items.map((it) => rowSnapshot(it.dashboardId));
          expect(after).toEqual(before);

          await cleanupDashboardSet(items);
        },
      ),
      { numRuns: 50 },
    );
  }, 30_000);
});

/**
 * Wiring sites (dashboard-thumbnail-invalidation, task 5.2): `updateDashboard`
 * flags only the edited dashboard's thumbnail, under the render-relevant guard,
 * with no render on the edit path. Includes the fan-out property (5.2.1).
 *
 * **Validates: Requirements 2.4, 3.2, 3.3, 3.4**
 */
describe('dashboard thumbnail invalidation: wiring sites (dashboards, fan-out)', () => {
  let db: DbClient;
  let sqlite: ReturnType<typeof createTestDb>['sqlite'];
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    sqlite = created.sqlite;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  function stubRenderer() {
    return {
      renderPreview: async () => Buffer.from([1, 2, 3]),
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
  }

  function staleIds(): number[] {
    return stalePreviewIds(sqlite);
  }

  async function makeDashboard(layoutId: number, name: string) {
    const dashboard = await createDashboard(db, { name, layoutId, orientation: 'landscape' });
    await regenerateDashboardPreview(db, dashboard.id, stubRenderer());
    _clearDashboardPreviewInFlight();
    return dashboard;
  }

  it('a render-relevant dashboard edit flags only that dashboard, with no render', async () => {
    const single = await builtinLayoutId(db, 'single');
    const target = await makeDashboard(single, 'Target');
    const other = await makeDashboard(single, 'Other');
    const generatedBefore = sqlite
      .prepare('SELECT generated_at, image_data FROM dashboard_previews WHERE dashboard_id = ?')
      .get(target.id);

    await updateDashboard(db, target.id, { boxBackground: '#ffffff' });

    expect(staleIds()).toEqual([target.id]);
    expect(staleIds()).not.toContain(other.id);
    // The service takes no renderer: the flag flips and the stored bytes stay as they were.
    expect(
      sqlite
        .prepare('SELECT generated_at, image_data FROM dashboard_previews WHERE dashboard_id = ?')
        .get(target.id),
    ).toEqual(generatedBefore);
  });

  it('orientation and layout changes flag the dashboard', async () => {
    const single = await builtinLayoutId(db, 'single');
    const a = await makeDashboard(single, 'A');
    await updateDashboard(db, a.id, { orientation: 'portrait' });
    expect(staleIds()).toEqual([a.id]);

    const b = await makeDashboard(single, 'B');
    await updateDashboard(db, b.id, { layoutId: await builtinLayoutId(db, '2x1') });
    expect(staleIds()).toEqual([a.id, b.id].sort((x, y) => x - y));
  });

  it('name-only, interval-only and no-op dashboard edits flag nothing', async () => {
    const dashboard = await makeDashboard(await builtinLayoutId(db, 'single'), 'D');

    await updateDashboard(db, dashboard.id, { name: 'Renamed' });
    await updateDashboard(db, dashboard.id, { refreshIntervalSeconds: 900 });
    await updateDashboard(db, dashboard.id, { orientation: 'landscape' });

    expect(staleIds()).toEqual([]);
  });

  it('Property: stale thumbnail set equals the dashboards using the edited widget / layout', async () => {
    const layoutIds = [
      await builtinLayoutId(db, 'single'),
      await builtinLayoutId(db, '2x1'),
      await builtinLayoutId(db, '2x2'),
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 5 }),
        fc.array(fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 3 }), {
          minLength: 1,
          maxLength: 5,
        }),
        async (layoutPicks, placementPicks) => {
          const dashboards = [];
          for (let i = 0; i < Math.max(layoutPicks.length, placementPicks.length); i++) {
            const layoutIndex = layoutPicks[i % layoutPicks.length]!;
            dashboards.push(await makeDashboard(layoutIds[layoutIndex]!, `P${i}-${Math.random()}`));
          }
          const widgets = [];
          for (let w = 0; w < 3; w++) {
            const [widget] = await db
              .insert(schema.widgets)
              .values({
                name: `PW${w}`,
                type: 'static_text',
                config: JSON.stringify({ text: 'x' }),
              })
              .returning();
            widgets.push(widget!);
          }
          // Random placements: dashboard i places the widget indices picked for it (one slot each).
          const using = new Set<number>();
          const target = widgets[0]!;
          for (const [i, d] of dashboards.entries()) {
            const picks = [...new Set(placementPicks[i % placementPicks.length]!)];
            for (const [slot, widgetIndex] of picks.entries()) {
              await db
                .insert(schema.dashboardWidgets)
                .values({ dashboardId: d.id, widgetId: widgets[widgetIndex]!.id, slotIndex: slot });
              if (widgetIndex === 0) using.add(d.id);
            }
          }

          await updateWidget(db, target.id, { config: { text: `y-${Math.random()}` } });
          expect(staleIds()).toEqual([...using].sort((x, y) => x - y));

          // Layout fan-out: reset flags, then edit a custom layout shared by a subset.
          markPreviewsFresh(sqlite);
          const custom = await createLayout(db, {
            name: `L-${Math.random()}`,
            basePresetKey: '2x1',
            dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
          });
          const onCustom = dashboards.filter((_, i) => layoutPicks[i % layoutPicks.length] === 1);
          for (const d of onCustom) await updateDashboard(db, d.id, { layoutId: custom.id });
          markPreviewsFresh(sqlite);
          await updateLayout(db, custom.id, {
            dividerPercentages: { columnSizes: [30, 70], rowSizes: [100] },
          });
          expect(staleIds()).toEqual(onCustom.map((d) => d.id).sort((x, y) => x - y));

          // Cleanup so iterations are independent.
          for (const d of dashboards) {
            await db
              .delete(schema.dashboardWidgets)
              .where(eq(schema.dashboardWidgets.dashboardId, d.id));
            await db
              .delete(schema.dashboardPreviews)
              .where(eq(schema.dashboardPreviews.dashboardId, d.id));
            await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, d.id));
            await db.delete(schema.dashboards).where(eq(schema.dashboards.id, d.id));
          }
          for (const w of widgets)
            await db.delete(schema.widgets).where(eq(schema.widgets.id, w.id));
          await db.delete(schema.layouts).where(eq(schema.layouts.id, custom.id));
        },
      ),
      { numRuns: 25 },
    );
  }, 60_000);
});

/**
 * Thumbnail regeneration under concurrent edits (render-cache revisions):
 * the same lost-update cases as the device images.
 *
 *   A  no thumbnail row yet, edit during the regeneration: the new row is behind.
 *   B  existing row, edit during the regeneration: finishing does not hide the edit.
 *   C  a regeneration requested after the edit does not join the pre-edit one: it
 *      waits for one follow-up (several outdated callers share it).
 */
describe('dashboard thumbnail regeneration: concurrent edits are never lost', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
    _clearDashboardPreviewInFlight();
  });
  afterEach(() => {
    cleanup();
  });

  /** A renderer whose renderPreview calls are held until `release(i)` is called. */
  function heldRenderer() {
    const gates: Array<() => void> = [];
    const entered: Array<() => void> = [];
    const enteredPromises: Promise<void>[] = Array.from(
      { length: 4 },
      (_, i) => new Promise<void>((res) => (entered[i] = res)),
    );
    let calls = 0;
    const holdFirst = new Set<number>();
    const renderer = {
      renderPreview: async () => {
        const index = calls++;
        entered[index]?.();
        if (holdFirst.has(index)) {
          await new Promise<void>((res) => (gates[index] = res));
        }
        return Buffer.from([index]);
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return {
      renderer,
      hold: (i: number) => holdFirst.add(i),
      entered: (i: number) => enteredPromises[i]!,
      release: (i: number) => gates[i]?.(),
      calls: () => calls,
    };
  }

  async function arrange() {
    const dashboard = await createDashboard(db, {
      name: 'Dash',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
    const [widget] = await db
      .insert(schema.widgets)
      .values({ name: 'W', type: 'static_text', config: JSON.stringify({ text: 'before' }) })
      .returning();
    await assignWidgetToSlot(db, dashboard.id, 0, widget!.id);
    return { dashboard, widget: widget! };
  }

  it('A: no row yet, edit during the regeneration: the stored row is behind the edit', async () => {
    const { dashboard, widget } = await arrange();
    const held = heldRenderer();
    held.hold(0);
    const regen = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered(0);
    await updateWidget(db, widget.id, { config: { text: 'after' } });
    held.release(0);
    await regen;
    expect(previewStaleFlag(db, dashboard.id)).toBe(1);
    // The next regeneration (e.g. regenerate-on-view) brings it up to date.
    await regenerateDashboardPreview(db, dashboard.id, held.renderer);
    expect(previewStaleFlag(db, dashboard.id)).toBe(0);
  });

  it('B: existing row, edit during the regeneration: finishing does not hide the edit', async () => {
    const { dashboard, widget } = await arrange();
    const held = heldRenderer();
    await regenerateDashboardPreview(db, dashboard.id, held.renderer); // call 0, fresh row
    await updateWidget(db, widget.id, { config: { text: 'middle' } });
    held.hold(1);
    const regen = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered(1);
    await updateWidget(db, widget.id, { config: { text: 'after' } });
    held.release(1);
    await regen;
    expect(previewStaleFlag(db, dashboard.id)).toBe(1);
  });

  it('C: a regeneration requested after the edit waits for a follow-up render', async () => {
    const { dashboard, widget } = await arrange();
    const held = heldRenderer();
    held.hold(0);
    const first = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered(0);
    await updateWidget(db, widget.id, { config: { text: 'after' } });
    const outdated = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    held.release(0);
    await Promise.all([first, outdated]);
    expect(held.calls()).toBe(2);
    expect(previewStaleFlag(db, dashboard.id)).toBe(0);
    const row = await db.query.dashboardPreviews.findFirst();
    expect(Buffer.from(row!.imageData).equals(Buffer.from([1]))).toBe(true);
  });

  it('C: callers that are not outdated coalesce; outdated callers share one follow-up', async () => {
    const { dashboard, widget } = await arrange();
    const held = heldRenderer();
    held.hold(0);
    const first = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered(0);
    const joiner = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await updateWidget(db, widget.id, { config: { text: 'after' } });
    const o1 = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    const o2 = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    held.release(0);
    await Promise.all([first, joiner, o1, o2]);
    expect(held.calls()).toBe(2);
  });
});

describe('dashboard thumbnail regeneration across a restore', () => {
  let db: DbClient;
  let cleanup: () => void;
  let gate: RestoreGate;

  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
    _clearDashboardPreviewInFlight();
    gate = new RestoreGate();
  });
  afterEach(() => {
    cleanup();
  });

  /** A real renderer (real restore guard) whose renderPreview is held on demand. */
  function gatedRenderer(hold: boolean) {
    const renderer = new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher: async () => Buffer.alloc(0),
      restoreGate: gate,
    });
    let release!: () => void;
    const released = new Promise<void>((res) => (release = res));
    let entered!: () => void;
    const enteredPromise = new Promise<void>((res) => (entered = res));
    vi.spyOn(renderer, 'renderPreview').mockImplementation(async () => {
      entered();
      if (hold) await released;
      return Buffer.from([5]);
    });
    return { renderer, release, entered: enteredPromise };
  }

  async function seedDashboard() {
    return createDashboard(db, {
      name: 'Dash',
      layoutId: await builtinLayoutId(db, 'single'),
      orientation: 'landscape',
    });
  }

  it('a preview that began before the restore persists nothing after it', async () => {
    const dashboard = await seedDashboard();
    const held = gatedRenderer(true);
    const regen = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered;
    gate.begin();
    gate.end();
    held.release();
    await regen;
    expect(await db.query.dashboardPreviews.findFirst()).toBeUndefined();
  });

  it('a preview that began before the restore persists nothing while the gate is still active', async () => {
    const dashboard = await seedDashboard();
    const held = gatedRenderer(true);
    const regen = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    await held.entered;
    gate.begin();
    held.release();
    await regen;
    gate.end();
    expect(await db.query.dashboardPreviews.findFirst()).toBeUndefined();
  });

  it('regenerate-on-view during the active gate renders and persists nothing', async () => {
    const dashboard = await seedDashboard();
    const held = gatedRenderer(false);
    gate.begin();
    await regenerateDashboardPreview(db, dashboard.id, held.renderer);
    gate.end();
    expect(held.renderer.renderPreview).not.toHaveBeenCalled();
    expect(await db.query.dashboardPreviews.findFirst()).toBeUndefined();
  });
  it('a view started under the gate cannot stamp pre-restore bytes on a reused id', async () => {
    const dashboard = await seedDashboard();
    const held = gatedRenderer(true);
    // Restore begins first; a view then starts under the gate (not the post-restore pass).
    gate.begin();
    const view = regenerateDashboardPreview(db, dashboard.id, held.renderer);
    held.release();
    await view;
    gate.end();
    expect(await db.query.dashboardPreviews.findFirst()).toBeUndefined();
  });
  it('the post-restore pass (started under the active gate) may persist', async () => {
    const dashboard = await seedDashboard();
    gate.begin();
    const { renderer } = gatedRenderer(false);
    await regenerateDashboardPreview(db, dashboard.id, renderer, { postRestore: true });
    gate.end();
    const row = await db.query.dashboardPreviews.findFirst();
    expect(row?.dashboardId).toBe(dashboard.id);
  });
});
