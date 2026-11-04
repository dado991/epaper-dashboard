/**
 * Unit tests for the cache invalidation helpers (Render & Refresh Consistency
 * Req 5.2, 5.3).
 *
 * These cover the module's own scoping: each `markStale*` helper flips `stale`
 * to 1 on exactly the rows it targets and leaves the rest not-stale, and
 * marking stale never deletes a cached image (Req 5.3). The full invalidation
 * matrix driven through the services (including the name-only no-op) is task
 * 3.6; these stay focused on the module in isolation.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  markAllStale,
  markStaleForDashboards,
  markStaleForDevice,
  markStaleForLayout,
  markStaleForWidget,
  markThumbnailStaleForDashboards,
  markThumbnailStaleForLayout,
  markThumbnailStaleForWidget,
} from './cacheInvalidation.js';

// ─── Seeding helpers ──────────────────────────────────────────────────────────

async function seedLayout(db: DbClient): Promise<number> {
  const [row] = await db
    .insert(schema.layouts)
    .values({
      name: 'L',
      builtinKey: null,
      readOnly: 0,
      basePresetKey: 'single',
      dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }),
    })
    .returning();
  return row!.id;
}

async function seedDashboard(db: DbClient, layoutId: number): Promise<number> {
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name: 'D', orientation: 'landscape', layoutId })
    .returning();
  return row!.id;
}

async function seedDevice(db: DbClient, name: string): Promise<number> {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name,
      deviceTokenHash: `hash-${name}`,
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
    })
    .returning();
  return row!.id;
}

async function seedWidget(db: DbClient): Promise<number> {
  const [row] = await db
    .insert(schema.widgets)
    .values({ name: 'W', type: 'static_text', config: '{}' })
    .returning();
  return row!.id;
}

async function placeWidget(
  db: DbClient,
  dashboardId: number,
  widgetId: number,
  slotIndex: number,
): Promise<void> {
  await db.insert(schema.dashboardWidgets).values({ dashboardId, widgetId, slotIndex });
}

/** Inserts a non-stale cache row with a non-empty image so we can assert it survives. */
async function seedCacheRow(db: DbClient, dashboardId: number, deviceId: number): Promise<void> {
  await db.insert(schema.renderCache).values({
    dashboardId,
    deviceId,
    imageData: Buffer.from([1, 2, 3, 4]),
    dataHash: `hash-${dashboardId}-${deviceId}`,
    generatedAt: new Date().toISOString(),
  });
}

async function isStale(db: DbClient, dashboardId: number, deviceId: number): Promise<boolean> {
  const row = await db.query.renderCache.findFirst({
    where: and(
      eq(schema.renderCache.dashboardId, dashboardId),
      eq(schema.renderCache.deviceId, deviceId),
    ),
  });
  return row?.stale === 1;
}

/** Inserts a non-stale dashboard_previews row so we can assert its stale flag. */
async function seedPreviewRow(db: DbClient, dashboardId: number): Promise<void> {
  await db.insert(schema.dashboardPreviews).values({
    dashboardId,
    imageData: Buffer.from([5, 6, 7, 8]),
    generatedAt: new Date().toISOString(),
  });
}

async function isThumbnailStale(db: DbClient, dashboardId: number): Promise<boolean | undefined> {
  const row = await db.query.dashboardPreviews.findFirst({
    where: eq(schema.dashboardPreviews.dashboardId, dashboardId),
  });
  if (!row) return undefined;
  return row.stale === 1;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('cacheInvalidation', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
  });

  afterEach(() => {
    cleanup();
  });

  it('markStaleForDashboards marks only the listed dashboards', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dashA, device);
    await seedCacheRow(db, dashB, device);

    await markStaleForDashboards(db, [dashA]);

    expect(await isStale(db, dashA, device)).toBe(true);
    expect(await isStale(db, dashB, device)).toBe(false);
  });

  it('markStaleForDashboards with an empty list is a no-op', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dash, device);

    await markStaleForDashboards(db, []);

    expect(await isStale(db, dash, device)).toBe(false);
  });

  it('markStaleForWidget marks every dashboard that contains the widget', async () => {
    const layoutId = await seedLayout(db);
    const dashWith = await seedDashboard(db, layoutId);
    const dashWithout = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    const widget = await seedWidget(db);
    await placeWidget(db, dashWith, widget, 0);
    await seedCacheRow(db, dashWith, device);
    await seedCacheRow(db, dashWithout, device);

    await markStaleForWidget(db, widget);

    expect(await isStale(db, dashWith, device)).toBe(true);
    expect(await isStale(db, dashWithout, device)).toBe(false);
  });

  it('markStaleForWidget marks nothing when the widget is unplaced', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    const widget = await seedWidget(db);
    await seedCacheRow(db, dash, device);

    await markStaleForWidget(db, widget);

    expect(await isStale(db, dash, device)).toBe(false);
  });

  it('markStaleForLayout marks every dashboard that references the layout', async () => {
    const layoutUsed = await seedLayout(db);
    const layoutOther = await seedLayout(db);
    const dashUsed = await seedDashboard(db, layoutUsed);
    const dashOther = await seedDashboard(db, layoutOther);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dashUsed, device);
    await seedCacheRow(db, dashOther, device);

    await markStaleForLayout(db, layoutUsed);

    expect(await isStale(db, dashUsed, device)).toBe(true);
    expect(await isStale(db, dashOther, device)).toBe(false);
  });

  it('markStaleForDevice marks only that device across its dashboards', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    const deviceTarget = await seedDevice(db, 'target');
    const deviceOther = await seedDevice(db, 'other');
    await seedCacheRow(db, dashA, deviceTarget);
    await seedCacheRow(db, dashB, deviceTarget);
    await seedCacheRow(db, dashA, deviceOther);

    await markStaleForDevice(db, deviceTarget);

    expect(await isStale(db, dashA, deviceTarget)).toBe(true);
    expect(await isStale(db, dashB, deviceTarget)).toBe(true);
    expect(await isStale(db, dashA, deviceOther)).toBe(false);
  });

  it('markAllStale marks every cache row', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    const deviceA = await seedDevice(db, 'a');
    const deviceB = await seedDevice(db, 'b');
    await seedCacheRow(db, dashA, deviceA);
    await seedCacheRow(db, dashB, deviceB);

    await markAllStale(db);

    expect(await isStale(db, dashA, deviceA)).toBe(true);
    expect(await isStale(db, dashB, deviceB)).toBe(true);
  });

  it('marking stale preserves the cached image bytes (Req 5.3)', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dash, device);

    await markStaleForDashboards(db, [dash]);

    const row = await db.query.renderCache.findFirst({
      where: and(eq(schema.renderCache.dashboardId, dash), eq(schema.renderCache.deviceId, device)),
    });
    expect(row).toBeDefined();
    expect(row!.stale).toBe(1);
    expect(Buffer.from(row!.imageData).equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
    expect(row!.dataHash).toBe(`hash-${dash}-${device}`);
  });

  // ─── Thumbnail-stale fan-out (dashboard-thumbnail-invalidation bugfix) ──────

  it('markThumbnailStaleForDashboards marks only the listed dashboards', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    await seedPreviewRow(db, dashA);
    await seedPreviewRow(db, dashB);

    await markThumbnailStaleForDashboards(db, [dashA]);

    expect(await isThumbnailStale(db, dashA)).toBe(true);
    expect(await isThumbnailStale(db, dashB)).toBe(false);
  });

  it('markThumbnailStaleForDashboards with an empty list is a no-op', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    await seedPreviewRow(db, dash);

    await markThumbnailStaleForDashboards(db, []);

    expect(await isThumbnailStale(db, dash)).toBe(false);
  });

  it('markThumbnailStaleForDashboards skips dashboards with no existing preview row (never inserts)', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    // No seedPreviewRow call — the dashboard has no dashboard_previews row.

    await markThumbnailStaleForDashboards(db, [dash]);

    expect(await isThumbnailStale(db, dash)).toBeUndefined();
    const row = await db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, dash),
    });
    expect(row).toBeUndefined();
  });

  it('markThumbnailStaleForWidget marks every dashboard that places the widget', async () => {
    const layoutId = await seedLayout(db);
    const dashWith = await seedDashboard(db, layoutId);
    const dashWithout = await seedDashboard(db, layoutId);
    const widget = await seedWidget(db);
    await placeWidget(db, dashWith, widget, 0);
    await seedPreviewRow(db, dashWith);
    await seedPreviewRow(db, dashWithout);

    await markThumbnailStaleForWidget(db, widget);

    expect(await isThumbnailStale(db, dashWith)).toBe(true);
    expect(await isThumbnailStale(db, dashWithout)).toBe(false);
  });

  it('markThumbnailStaleForWidget marks nothing when the widget is unplaced', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const widget = await seedWidget(db);
    await seedPreviewRow(db, dash);

    await markThumbnailStaleForWidget(db, widget);

    expect(await isThumbnailStale(db, dash)).toBe(false);
  });

  it('markThumbnailStaleForLayout marks every dashboard that references the layout', async () => {
    const layoutUsed = await seedLayout(db);
    const layoutOther = await seedLayout(db);
    const dashUsed = await seedDashboard(db, layoutUsed);
    const dashOther = await seedDashboard(db, layoutOther);
    await seedPreviewRow(db, dashUsed);
    await seedPreviewRow(db, dashOther);

    await markThumbnailStaleForLayout(db, layoutUsed);

    expect(await isThumbnailStale(db, dashUsed)).toBe(true);
    expect(await isThumbnailStale(db, dashOther)).toBe(false);
  });

  it('marking the thumbnail stale preserves the cached image bytes', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    await seedPreviewRow(db, dash);

    await markThumbnailStaleForDashboards(db, [dash]);

    const row = await db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, dash),
    });
    expect(row).toBeDefined();
    expect(row!.stale).toBe(1);
    expect(Buffer.from(row!.imageData).equals(Buffer.from([5, 6, 7, 8]))).toBe(true);
  });
});
