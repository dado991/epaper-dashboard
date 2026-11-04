/**
 * Cache invalidation (Render & Refresh Consistency, Phase 3 — Req 5.2, 5.3, 5.4).
 *
 * When an edit changes what a device image would look like, the affected
 * `render_cache` rows are marked stale (`stale = 1`). A stale row forces a
 * Render_Check on the next render opportunity (lazy poll or scheduler tick),
 * so an edit reaches devices without waiting a full interval (Req 5.2).
 *
 * These helpers ONLY set the flag — they never delete a cached image, so a
 * stale image is still served if the subsequent re-render fails (Req 5.3). The
 * flag is cleared later by a full render (task 3.3).
 *
 * The functions are called from the feature SERVICES after a successful write,
 * and ONLY on rendering-relevant changes — a name-only edit marks nothing. The
 * name-only guard lives at each call site (it knows which fields are
 * rendering-relevant); this module just scopes the UPDATE to the right rows.
 *
 * New widget data fetched during a render must NOT go through here (Req 5.4):
 * the Render_Fingerprint (task 3.3) detects changed data on its own, so the
 * render-time fetch path never calls these helpers.
 *
 * `markThumbnailStaleFor*` (dashboard-thumbnail-invalidation bugfix, Req
 * 2.1-2.4) are the analogous fan-out for the `dashboard_previews` list
 * thumbnail: they reuse the SAME dashboard-resolution queries as their
 * `markStaleFor*` counterparts above, but flip `dashboard_previews.stale`
 * instead of `render_cache.stale`. They only flip existing rows — never
 * insert a row, never render — the thumbnail is regenerated lazily on the
 * next `preview.png` GET.
 */

import { eq, inArray } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';

/**
 * Marks every cache row for the given dashboards stale. An empty list is a
 * no-op (SQLite would reject an empty `IN ()` and there is nothing to mark).
 */
export async function markStaleForDashboards(db: DbClient, dashboardIds: number[]): Promise<void> {
  if (dashboardIds.length === 0) return;
  await db
    .update(schema.renderCache)
    .set({ stale: 1 })
    .where(inArray(schema.renderCache.dashboardId, dashboardIds));
}

/**
 * Marks stale every cache row for a dashboard that contains the given widget
 * (joined through `dashboard_widgets`). A widget not placed in any dashboard
 * marks nothing.
 */
export async function markStaleForWidget(db: DbClient, widgetId: number): Promise<void> {
  const placements = await db
    .select({ dashboardId: schema.dashboardWidgets.dashboardId })
    .from(schema.dashboardWidgets)
    .where(eq(schema.dashboardWidgets.widgetId, widgetId));

  const dashboardIds = [...new Set(placements.map((p) => p.dashboardId))];
  await markStaleForDashboards(db, dashboardIds);
}

/**
 * Marks stale every cache row for a dashboard that references the given layout.
 * Editing a layout's dividers / base preset affects every dashboard using it.
 */
export async function markStaleForLayout(db: DbClient, layoutId: number): Promise<void> {
  const dashboards = await db
    .select({ id: schema.dashboards.id })
    .from(schema.dashboards)
    .where(eq(schema.dashboards.layoutId, layoutId));

  const dashboardIds = dashboards.map((d) => d.id);
  await markStaleForDashboards(db, dashboardIds);
}

/**
 * Marks stale every cache row for the given device. A device's render profile
 * or resolution/orientation change affects every (dashboard, device) image for
 * that device.
 */
export async function markStaleForDevice(db: DbClient, deviceId: number): Promise<void> {
  await db
    .update(schema.renderCache)
    .set({ stale: 1 })
    .where(eq(schema.renderCache.deviceId, deviceId));
}

/**
 * Marks every cache row stale. Used when a global setting that affects every
 * render changes (timezone / language / locale / unit system).
 */
export async function markAllStale(db: DbClient): Promise<void> {
  await db.update(schema.renderCache).set({ stale: 1 });
}

/**
 * Marks the `dashboard_previews` row for each given dashboard stale. An empty
 * list is a no-op (SQLite would reject an empty `IN ()` and there is nothing
 * to mark). Only flips existing rows — never inserts a row and never renders.
 */
export async function markThumbnailStaleForDashboards(
  db: DbClient,
  dashboardIds: number[],
): Promise<void> {
  if (dashboardIds.length === 0) return;
  await db
    .update(schema.dashboardPreviews)
    .set({ stale: 1 })
    .where(inArray(schema.dashboardPreviews.dashboardId, dashboardIds));
}

/**
 * Marks stale the `dashboard_previews` row for every dashboard that contains
 * the given widget (joined through `dashboard_widgets`, same query as
 * `markStaleForWidget`). A widget not placed in any dashboard marks nothing.
 */
export async function markThumbnailStaleForWidget(db: DbClient, widgetId: number): Promise<void> {
  const placements = await db
    .select({ dashboardId: schema.dashboardWidgets.dashboardId })
    .from(schema.dashboardWidgets)
    .where(eq(schema.dashboardWidgets.widgetId, widgetId));

  const dashboardIds = [...new Set(placements.map((p) => p.dashboardId))];
  await markThumbnailStaleForDashboards(db, dashboardIds);
}

/**
 * Marks stale the `dashboard_previews` row for every dashboard that
 * references the given layout (same query as `markStaleForLayout`). Editing a
 * layout's dividers / base preset affects every dashboard using it.
 */
export async function markThumbnailStaleForLayout(db: DbClient, layoutId: number): Promise<void> {
  const dashboards = await db
    .select({ id: schema.dashboards.id })
    .from(schema.dashboards)
    .where(eq(schema.dashboards.layoutId, layoutId));

  const dashboardIds = dashboards.map((d) => d.id);
  await markThumbnailStaleForDashboards(db, dashboardIds);
}
