/**
 * Render invalidation by revision bump.
 *
 * When an edit changes what a dashboard image or thumbnail would look like, the
 * affected dashboards' `revision` counter is incremented (atomically, with
 * `SET revision = revision + 1`). Cached images and thumbnails record the
 * revision they were built from, so they become stale by comparison (see
 * `revisions.ts`); nothing is written to `render_cache` or `dashboard_previews`
 * and no render is ever blocked.
 *
 * Ordering invariant (edit side): call these helpers AFTER the data write has
 * completed. A render reads revisions before it reads data, so a bump that
 * lands after the write can only make a render look stale, never fresh. A bump
 * before the write could be consumed by a render that still reads the old data.
 *
 * Only user-initiated edits that change the dashboard's visual representation
 * may bump; the guard lives at each call site (it knows which fields are
 * rendering-relevant). New widget data fetched during a render must NOT go
 * through here: the Render_Fingerprint detects changed data on its own. Global
 * settings and device profile changes bump nothing either; the fingerprint
 * picks them up at the next due check.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';

/** Bumps the revision of the given dashboards. An empty list is a no-op. */
export function bumpRevisionForDashboards(db: DbClient, dashboardIds: number[]): void {
  if (dashboardIds.length === 0) return;
  db.update(schema.dashboards)
    .set({ revision: sql`${schema.dashboards.revision} + 1` })
    .where(inArray(schema.dashboards.id, dashboardIds))
    .run();
}

/**
 * Bumps every dashboard that contains the given widget, in one statement (no
 * gap between finding the dashboards and bumping them). A widget placed in no
 * dashboard bumps nothing.
 */
export function bumpRevisionForWidget(db: DbClient, widgetId: number): void {
  db.update(schema.dashboards)
    .set({ revision: sql`${schema.dashboards.revision} + 1` })
    .where(
      inArray(
        schema.dashboards.id,
        db
          .select({ id: schema.dashboardWidgets.dashboardId })
          .from(schema.dashboardWidgets)
          .where(eq(schema.dashboardWidgets.widgetId, widgetId)),
      ),
    )
    .run();
}

/** Bumps every dashboard that references the given layout. */
export function bumpRevisionForLayout(db: DbClient, layoutId: number): void {
  db.update(schema.dashboards)
    .set({ revision: sql`${schema.dashboards.revision} + 1` })
    .where(eq(schema.dashboards.layoutId, layoutId))
    .run();
}
