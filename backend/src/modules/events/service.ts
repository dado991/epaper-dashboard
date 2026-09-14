/**
 * Event query + prune service for the Event Tracing feature. Provides the
 * read surface (`listEvents`) consumed by the admin API and the retention
 * enforcement primitive (`pruneEvents`) used by the periodic prune job and the
 * immediate-prune-on-retention-change path.
 *
 * The events table is the authoritative store for filtering/retention/GUI
 * display (Req 6.2). Filters are combined with AND semantics (Req 9.3); results
 * are ordered most-recent-first (Req 9.1) and bounded by a clamped limit so the
 * high-volume image-download case stays cheap.
 */
import { and, desc, eq, gte, lt, lte, type SQL } from 'drizzle-orm';

import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { EventType } from './eventTypes.js';

/**
 * Criteria for querying trace events. Every present criterion is combined with
 * AND semantics (Req 9.3); absent criteria are ignored.
 */
export interface EventFilter {
  /** ISO datetime, inclusive lower bound on `createdAt` (Req 9.6). */
  from?: string;
  /** ISO datetime, inclusive upper bound on `createdAt` (Req 9.6). */
  to?: string;
  /** Match events whose device reference equals this id (Req 9.4, 10.2). */
  deviceId?: number;
  /** Match events whose dashboard reference equals this id (Req 10.3). */
  dashboardId?: number;
  /** Match events whose widget reference equals this id (Req 10.4). */
  widgetId?: number;
  /** Match events of this event type (Req 9.5). */
  eventType?: EventType;
  /** Max rows returned; clamped to [1, MAX_EVENT_LIMIT], default DEFAULT_EVENT_LIMIT. */
  limit?: number;
}

/** A trace event as returned by `listEvents`. */
export interface EventRecord {
  id: number;
  eventType: string;
  createdAt: string;
  description: string;
  deviceId: number | null;
  dashboardId: number | null;
  widgetId: number | null;
}

/** Default number of events returned when a query does not specify a limit. */
export const DEFAULT_EVENT_LIMIT = 200;

/** Hard upper bound on the number of events a single query may return. */
export const MAX_EVENT_LIMIT = 1000;

/**
 * Returns events matching ALL provided filter criteria, ordered from most
 * recent to least recent (Req 9.1, 9.3). The result size is clamped to
 * [1, MAX_EVENT_LIMIT], defaulting to DEFAULT_EVENT_LIMIT.
 */
export async function listEvents(db: DbClient, filter?: EventFilter): Promise<EventRecord[]> {
  const conditions: SQL[] = [];

  if (filter?.from !== undefined) {
    conditions.push(gte(schema.events.createdAt, filter.from));
  }
  if (filter?.to !== undefined) {
    conditions.push(lte(schema.events.createdAt, filter.to));
  }
  if (filter?.deviceId !== undefined) {
    conditions.push(eq(schema.events.deviceId, filter.deviceId));
  }
  if (filter?.dashboardId !== undefined) {
    conditions.push(eq(schema.events.dashboardId, filter.dashboardId));
  }
  if (filter?.widgetId !== undefined) {
    conditions.push(eq(schema.events.widgetId, filter.widgetId));
  }
  if (filter?.eventType !== undefined) {
    conditions.push(eq(schema.events.eventType, filter.eventType));
  }

  const limit = clampLimit(filter?.limit);

  const rows = await db
    .select()
    .from(schema.events)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(schema.events.createdAt), desc(schema.events.id))
    .limit(limit);

  return rows.map(toEventRecord);
}

/**
 * Deletes every event whose `createdAt` is strictly older than `olderThan`
 * (an ISO datetime), returning the number of events deleted (Req 8.1, 8.2,
 * 8.4). Idempotent: with nothing older than the cutoff it is a no-op.
 */
export async function pruneEvents(db: DbClient, olderThan: string): Promise<number> {
  const deleted = await db
    .delete(schema.events)
    .where(lt(schema.events.createdAt, olderThan))
    .returning({ id: schema.events.id });
  return deleted.length;
}

/** Clamps a requested limit to [1, MAX_EVENT_LIMIT], defaulting to DEFAULT_EVENT_LIMIT. */
function clampLimit(limit?: number): number {
  if (limit === undefined) return DEFAULT_EVENT_LIMIT;
  return Math.max(1, Math.min(MAX_EVENT_LIMIT, Math.floor(limit)));
}

/** Maps a raw DB row to the public `EventRecord` shape. */
function toEventRecord(row: typeof schema.events.$inferSelect): EventRecord {
  return {
    id: row.id,
    eventType: row.eventType,
    createdAt: row.createdAt,
    description: row.description,
    deviceId: row.deviceId,
    dashboardId: row.dashboardId,
    widgetId: row.widgetId,
  };
}
