/**
 * Unit tests for the revision-bump helpers.
 *
 * Each `bumpRevisionFor*` helper increments `revision` on exactly the entities
 * it targets and leaves the rest untouched; nothing is written to
 * `render_cache` / `dashboard_previews`, so a cached image survives a bump and
 * becomes stale only by comparison (see `revisions.ts`). The full matrix driven
 * through the services (including the name-only no-op) lives in
 * `cacheInvalidationMatrix.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  bumpRevisionForDashboards,
  bumpRevisionForLayout,
  bumpRevisionForWidget,
} from './cacheInvalidation.js';
import { isStale as rowIsStale, readRevision } from './revisions.js';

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

/** Inserts a cache row stamped with the current revision, with a non-empty image. */
async function seedCacheRow(db: DbClient, dashboardId: number, deviceId: number): Promise<void> {
  await db.insert(schema.renderCache).values({
    dashboardId,
    deviceId,
    imageData: Buffer.from([1, 2, 3, 4]),
    dataHash: `hash-${dashboardId}-${deviceId}`,
    generatedAt: new Date().toISOString(),
    dashboardRev: readRevision(db, dashboardId),
  });
}
async function isStale(db: DbClient, dashboardId: number, deviceId: number): Promise<boolean> {
  const row = await db.query.renderCache.findFirst({
    where: (t, { and, eq: e }) => and(e(t.dashboardId, dashboardId), e(t.deviceId, deviceId)),
  });
  return rowIsStale(row!, readRevision(db, dashboardId));
}
async function dashboardRevision(db: DbClient, id: number): Promise<number> {
  return (await db.query.dashboards.findFirst({ where: eq(schema.dashboards.id, id) }))!.revision;
}
/** Inserts a dashboard_previews row stamped with the current revision. */
async function seedPreviewRow(db: DbClient, dashboardId: number): Promise<void> {
  await db.insert(schema.dashboardPreviews).values({
    dashboardId,
    imageData: Buffer.from([5, 6, 7, 8]),
    generatedAt: new Date().toISOString(),
    dashboardRev: readRevision(db, dashboardId),
  });
}
async function isThumbnailStale(db: DbClient, dashboardId: number): Promise<boolean> {
  const row = await db.query.dashboardPreviews.findFirst({
    where: eq(schema.dashboardPreviews.dashboardId, dashboardId),
  });
  return rowIsStale(row!, readRevision(db, dashboardId));
}

// ─── Tests ──────────────────────────────────────────────────────────────────
describe('cacheInvalidation (revision bumps)', () => {
  let db: DbClient;
  let cleanup: () => void;
  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
  });
  afterEach(() => {
    cleanup();
  });
  it('bumpRevisionForDashboards bumps only the listed dashboards', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dashA, device);
    await seedCacheRow(db, dashB, device);
    bumpRevisionForDashboards(db, [dashA]);
    expect(await dashboardRevision(db, dashA)).toBe(1);
    expect(await dashboardRevision(db, dashB)).toBe(0);
    expect(await isStale(db, dashA, device)).toBe(true);
    expect(await isStale(db, dashB, device)).toBe(false);
  });
  it('bumpRevisionForDashboards increments on every call', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    bumpRevisionForDashboards(db, [dash]);
    bumpRevisionForDashboards(db, [dash]);
    expect(await dashboardRevision(db, dash)).toBe(2);
  });
  it('bumpRevisionForDashboards with an empty list is a no-op', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dash, device);
    bumpRevisionForDashboards(db, []);
    expect(await dashboardRevision(db, dash)).toBe(0);
    expect(await isStale(db, dash, device)).toBe(false);
  });
  it('bumpRevisionForWidget bumps every dashboard that contains the widget', async () => {
    const layoutId = await seedLayout(db);
    const dashWith = await seedDashboard(db, layoutId);
    const dashAlso = await seedDashboard(db, layoutId);
    const dashWithout = await seedDashboard(db, layoutId);
    const widget = await seedWidget(db);
    await placeWidget(db, dashWith, widget, 0);
    await placeWidget(db, dashAlso, widget, 0);
    bumpRevisionForWidget(db, widget);
    expect(await dashboardRevision(db, dashWith)).toBe(1);
    expect(await dashboardRevision(db, dashAlso)).toBe(1);
    expect(await dashboardRevision(db, dashWithout)).toBe(0);
  });
  it('bumpRevisionForWidget bumps once for a widget placed twice in one dashboard', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const widget = await seedWidget(db);
    await placeWidget(db, dash, widget, 0);
    await placeWidget(db, dash, widget, 1);
    bumpRevisionForWidget(db, widget);
    expect(await dashboardRevision(db, dash)).toBe(1);
  });
  it('bumpRevisionForWidget bumps nothing when the widget is unplaced', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const widget = await seedWidget(db);
    bumpRevisionForWidget(db, widget);
    expect(await dashboardRevision(db, dash)).toBe(0);
  });
  it('bumpRevisionForLayout bumps every dashboard that references the layout', async () => {
    const layoutUsed = await seedLayout(db);
    const layoutOther = await seedLayout(db);
    const dashUsed = await seedDashboard(db, layoutUsed);
    const dashOther = await seedDashboard(db, layoutOther);
    bumpRevisionForLayout(db, layoutUsed);
    expect(await dashboardRevision(db, dashUsed)).toBe(1);
    expect(await dashboardRevision(db, dashOther)).toBe(0);
  });
  it('a bump never touches or deletes the cached image (Req 5.3)', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await seedCacheRow(db, dash, device);
    const before = await db.query.renderCache.findFirst();
    bumpRevisionForDashboards(db, [dash]);
    const row = await db.query.renderCache.findFirst();
    expect(row).toEqual(before);
    expect(Buffer.from(row!.imageData).equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
  });
  it('a dashboard bump makes the thumbnail stale without touching the preview row', async () => {
    const layoutId = await seedLayout(db);
    const dashA = await seedDashboard(db, layoutId);
    const dashB = await seedDashboard(db, layoutId);
    await seedPreviewRow(db, dashA);
    await seedPreviewRow(db, dashB);
    const before = await db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, dashA),
    });
    bumpRevisionForDashboards(db, [dashA]);
    expect(await isThumbnailStale(db, dashA)).toBe(true);
    expect(await isThumbnailStale(db, dashB)).toBe(false);
    const after = await db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, dashA),
    });
    expect(after).toEqual(before);
  });
  it('a row without stamps (schema default -1) is stale', async () => {
    const layoutId = await seedLayout(db);
    const dash = await seedDashboard(db, layoutId);
    const device = await seedDevice(db, 'd1');
    await db.insert(schema.renderCache).values({
      dashboardId: dash,
      deviceId: device,
      imageData: Buffer.from([1]),
      dataHash: 'h',
      generatedAt: new Date().toISOString(),
    });
    expect(await isStale(db, dash, device)).toBe(true);
  });
});
