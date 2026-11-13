/**
 * Render revisions: the single place that decides whether a cached image or
 * thumbnail is stale.
 *
 * Edits that change what a dashboard looks like bump `dashboards.revision` (see
 * `cacheInvalidation.ts`). A render reads the counter BEFORE it reads any data
 * and stamps that value on the cache row it persists. Staleness is computed by
 * comparing the stamp with the current counter, so an edit that lands while a
 * render is in flight leaves the persisted row behind (stale) instead of being
 * lost, and nothing is ever cleared.
 *
 * Settings and device profile changes do not bump anything: they are picked up
 * by the render fingerprint at the next due check.
 */
import { sql } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';

/**
 * Value reported for a dashboard that does not exist (deleted). Real revisions
 * start at 0 and stamps default to -1, so it never matches either.
 */
export const MISSING_REVISION = -2;

/**
 * Reads the current revision of a dashboard.
 *
 * Synchronous on purpose (better-sqlite3): callers rely on no other task
 * running between this read and the decision/registration that follows it.
 */
export function readRevision(db: DbClient, dashboardId: number): number {
  const row = db.get<{ revision: number | null }>(
    sql`SELECT revision FROM dashboards WHERE id = ${dashboardId}`,
  );
  return row?.revision ?? MISSING_REVISION;
}

export function sameRevision(a: number, b: number): boolean {
  return a === b;
}

/** True when the cached image or thumbnail was built from an older revision than `current`. */
export function isStale(row: { dashboardRev: number }, current: number): boolean {
  return row.dashboardRev !== current;
}
