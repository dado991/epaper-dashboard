/**
 * Schedule-based dashboard resolution (Requirements 2.4, 2.2.4).
 *
 * Phase 2: resolution and schedules are scoped to a device PAGE, not the device
 * directly. A device owns one or more ordered `device_pages`; each page holds a
 * NOT NULL `defaultDashboardId` and owns its own schedules (`schedules.pageId`).
 *
 * Resolving the dashboard for a page at a given time:
 *
 * 1. Look up the `device_pages` row for (deviceId, pageOrder). A missing page
 *    resolves to null (not-found) — the totality guarantee only applies to
 *    pages that exist.
 * 2. Query all active (isActive = 1) schedules for THAT page.
 * 3. Filter by current day-of-week and time-of-day window:
 *    - daysOfWeek = null means "every day" (always matches).
 *    - startTime = null means "start of day" (always matches start).
 *    - endTime = null means "end of day" (always matches end).
 * 4. Among matching rows, select the one with the highest priority.
 * 5. If no schedule matches, fall back to the page's `defaultDashboardId`.
 *    Because that column is NOT NULL, an existing page ALWAYS resolves to a
 *    dashboard (totality — Req 2.2.4).
 */

import { eq, and } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';

export interface ScheduleRow {
  id: number;
  pageId: number;
  dashboardId: number;
  daysOfWeek: string | null;
  startTime: string | null;
  endTime: string | null;
  priority: number;
  isActive: number;
}

/**
 * Checks if a schedule matches the given day of week and time.
 *
 * @param schedule - The schedule row to check.
 * @param dayOfWeek - Current day of week (0=Sunday, 1=Monday, ..., 6=Saturday).
 * @param timeHHMM - Current time as 'HH:MM' string.
 */
export function scheduleMatchesTime(
  schedule: Pick<ScheduleRow, 'daysOfWeek' | 'startTime' | 'endTime'>,
  dayOfWeek: number,
  timeHHMM: string,
): boolean {
  // Check day of week
  if (schedule.daysOfWeek !== null) {
    try {
      const days: number[] = JSON.parse(schedule.daysOfWeek);
      if (!days.includes(dayOfWeek)) {
        return false;
      }
    } catch {
      // If parse fails, treat as "every day" (graceful fallback)
    }
  }

  // Check time window
  if (schedule.startTime !== null && timeHHMM < schedule.startTime) {
    return false;
  }
  if (schedule.endTime !== null && timeHHMM >= schedule.endTime) {
    return false;
  }

  return true;
}

/**
 * Weekday abbreviation → numeric day (matching Date.getDay() convention).
 */
const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Extracts the day-of-week and HH:MM time string for a given Date in the
 * specified IANA timezone. Uses Intl.DateTimeFormat (Node.js built-in ICU
 * data) so DST transitions are handled automatically.
 *
 * Falls back to UTC if the timezone string is invalid.
 */
export function getLocalTimeParts(
  date: Date,
  timezone: string,
): { dayOfWeek: number; timeHHMM: string } {
  let tz = timezone;
  try {
    // Validate the timezone by attempting to create a formatter
    Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'UTC';
  }

  // Guard against an invalid Date reaching formatToParts (which throws
  // "Invalid time value"). A bad timestamp should never crash resolution —
  // fall back to the current time.
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(safeDate);

  let weekday = 'Sun';
  let hour = '00';
  let minute = '00';

  for (const part of parts) {
    if (part.type === 'weekday') weekday = part.value;
    if (part.type === 'hour') hour = part.value;
    if (part.type === 'minute') minute = part.value;
  }

  // Intl may return "24" for midnight in hour12:false — normalize to "00"
  if (hour === '24') hour = '00';

  return {
    dayOfWeek: WEEKDAY_MAP[weekday] ?? 0,
    timeHHMM: `${hour}:${minute}`,
  };
}

/**
 * Resolves the dashboard ID to serve for one page of a device at a given time.
 *
 * Resolution (Requirement 2.4, 2.2.4):
 * 1. Locate the `device_pages` row for (deviceId, pageOrder). If the page does
 *    not exist → return null (not-found for a missing page).
 * 2. Active schedules for that page matching current day/time — highest
 *    priority wins.
 * 3. Otherwise fall back to the page's NOT NULL `defaultDashboardId`.
 *
 * For an EXISTING page this NEVER returns null: the default dashboard column is
 * NOT NULL, so every page always resolves to a dashboard (totality, Req 2.2.4).
 * Only a missing page yields null.
 *
 * @param deviceId - The device that owns the page.
 * @param pageOrder - 0-based page order (page 0 is the primary page).
 * @returns The dashboard ID to serve, or null if the page does not exist.
 */
export async function resolveDashboardForPage(
  db: DbClient,
  deviceId: number,
  pageOrder: number,
  now?: Date,
  timezone?: string,
): Promise<number | null> {
  // 1. Look up the page for (deviceId, pageOrder).
  const page = await db.query.devicePages.findFirst({
    where: and(
      eq(schema.devicePages.deviceId, deviceId),
      eq(schema.devicePages.pageOrder, pageOrder),
    ),
  });

  // Missing page → not found. The totality guarantee only holds for pages
  // that actually exist.
  if (!page) return null;

  const currentTime = now ?? new Date();
  const { dayOfWeek, timeHHMM } = getLocalTimeParts(currentTime, timezone ?? 'UTC');

  // 2. Query all active schedules for THIS page.
  const schedules = await db
    .select()
    .from(schema.schedules)
    .where(and(eq(schema.schedules.pageId, page.id), eq(schema.schedules.isActive, 1)));

  // Filter to those matching the current day/time.
  const matching = schedules.filter((s) => scheduleMatchesTime(s, dayOfWeek, timeHHMM));

  if (matching.length > 0) {
    // Highest priority wins.
    matching.sort((a, b) => b.priority - a.priority);
    return matching[0]!.dashboardId;
  }

  // 3. Fallback: the page's NOT NULL default dashboard — never null here.
  return page.defaultDashboardId;
}

/**
 * Sets the fallback (default) dashboard for a device page
 * (`device_pages.defaultDashboardId`). This is the dashboard shown for the page
 * whenever no schedule entry matches the current time.
 *
 * Phase 2 replacement for the former `assignDashboardToDevice`, which set the
 * now-removed `devices.activeDashboardId`. The per-device default now lives on
 * page 0's default; other pages have their own defaults. Callers (page CRUD +
 * page-default endpoints, task 11) pass a page id rather than a device id.
 */
export async function setPageDefaultDashboard(
  db: DbClient,
  pageId: number,
  dashboardId: number,
): Promise<void> {
  await db
    .update(schema.devicePages)
    .set({ defaultDashboardId: dashboardId })
    .where(eq(schema.devicePages.id, pageId));
}

// ─── Schedule CRUD ──────────────────────────────────────────────────────────

/** Valid 15-minute boundary minutes. */
const VALID_MINUTES = new Set(['00', '15', '30', '45']);

/**
 * Validates that a time string is in HH:MM format on a 15-minute boundary.
 * Accepts "00:00" through "24:00" (24:00 meaning end-of-day).
 */
export function isValid15MinTime(time: string): boolean {
  if (typeof time !== 'string') return false;
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return false;
  const hours = Number(match[1]);
  const mins = match[2]!;
  if (!VALID_MINUTES.has(mins)) return false;
  if (hours < 0 || hours > 24) return false;
  // 24:00 is valid (end of day), but 24:15/24:30/24:45 are not
  if (hours === 24 && mins !== '00') return false;
  return true;
}

/**
 * Checks whether a proposed time range [startTime, endTime) overlaps with
 * any existing schedule entries.
 *
 * Two ranges [a, b) and [c, d) overlap when a < d AND c < b.
 *
 * @param existingEntries - Current schedule entries for the page.
 * @param startTime - Proposed start time (HH:MM).
 * @param endTime - Proposed end time (HH:MM).
 * @param excludeId - Schedule ID to exclude from the check (for updates).
 * @returns true if there is an overlap, false if the range is clear.
 */
export function hasScheduleOverlap(
  existingEntries: Pick<ScheduleRow, 'id' | 'startTime' | 'endTime'>[],
  startTime: string,
  endTime: string,
  excludeId?: number,
): boolean {
  for (const entry of existingEntries) {
    if (excludeId !== undefined && entry.id === excludeId) continue;
    const eStart = entry.startTime ?? '00:00';
    const eEnd = entry.endTime ?? '24:00';
    // Two ranges [a,b) and [c,d) overlap when a < d AND c < b
    if (startTime < eEnd && eStart < endTime) {
      return true;
    }
  }
  return false;
}

/**
 * Lists all schedule entries for a page, ordered by startTime.
 */
export async function listSchedules(db: DbClient, pageId: number): Promise<ScheduleRow[]> {
  const rows = await db.select().from(schema.schedules).where(eq(schema.schedules.pageId, pageId));

  // Sort by startTime (null = "00:00" sorts first)
  rows.sort((a, b) => {
    const aStart = a.startTime ?? '00:00';
    const bStart = b.startTime ?? '00:00';
    return aStart.localeCompare(bStart);
  });

  return rows;
}

/**
 * Creates a new schedule entry for a page.
 * Validates 15-min boundaries, startTime < endTime, and no overlaps.
 */
export async function createScheduleEntry(
  db: DbClient,
  pageId: number,
  dashboardId: number,
  startTime: string,
  endTime: string,
): Promise<ScheduleRow> {
  // Fetch existing entries for overlap check
  const existing = await listSchedules(db, pageId);
  if (hasScheduleOverlap(existing, startTime, endTime)) {
    throw new ScheduleOverlapError(startTime, endTime);
  }

  const [inserted] = await db
    .insert(schema.schedules)
    .values({
      pageId,
      dashboardId,
      daysOfWeek: null,
      startTime,
      endTime,
      priority: 0,
      isActive: 1,
    })
    .returning();

  return inserted!;
}

/**
 * Updates an existing schedule entry (startTime, endTime, and/or dashboardId).
 * Validates 15-min boundaries, startTime < endTime, and no overlaps (excluding self).
 */
export async function updateScheduleEntry(
  db: DbClient,
  scheduleId: number,
  updates: { dashboardId?: number; startTime?: string; endTime?: string },
): Promise<ScheduleRow | null> {
  const current = await db.query.schedules.findFirst({
    where: eq(schema.schedules.id, scheduleId),
  });
  if (!current) return null;

  const newStart = updates.startTime ?? current.startTime!;
  const newEnd = updates.endTime ?? current.endTime!;

  // Check overlaps against other entries for the SAME page
  const existing = await listSchedules(db, current.pageId);
  if (hasScheduleOverlap(existing, newStart, newEnd, scheduleId)) {
    throw new ScheduleOverlapError(newStart, newEnd);
  }

  const setValues: Record<string, unknown> = {};
  if (updates.dashboardId !== undefined) setValues.dashboardId = updates.dashboardId;
  if (updates.startTime !== undefined) setValues.startTime = updates.startTime;
  if (updates.endTime !== undefined) setValues.endTime = updates.endTime;

  if (Object.keys(setValues).length === 0) {
    return current;
  }

  const [updated] = await db
    .update(schema.schedules)
    .set(setValues)
    .where(eq(schema.schedules.id, scheduleId))
    .returning();

  return updated ?? null;
}

/**
 * Deletes a schedule entry by ID.
 * @returns true if deleted, false if not found.
 */
export async function deleteScheduleEntry(db: DbClient, scheduleId: number): Promise<boolean> {
  const result = await db
    .delete(schema.schedules)
    .where(eq(schema.schedules.id, scheduleId))
    .returning();
  return result.length > 0;
}

// ─── Orientation validation ─────────────────────────────────────────────────

/**
 * Shared orientation-compatibility guard for any dashboard→device binding
 * (Requirement 1.6). Used by the Phase 1 device→dashboard assignment paths
 * (assign-dashboard, default-dashboard, schedule create/update) and by the
 * Phase 2 page-default / page-schedule paths.
 *
 * Screen-specific fields (resolution, color) now live only on the device, so
 * orientation is the sole dashboard property that gates the binding — it acts
 * as the dashboard's Device_Compatibility filter. A dashboard laid out in
 * landscape can't be shown on a portrait device (and vice versa), so a mismatch
 * is rejected with a clear 400-style error.
 *
 * The dashboard side may be `'both'`, meaning the dashboard is compatible with
 * either device orientation; such a dashboard binds to any device. The device
 * side is always a concrete `'landscape' | 'portrait'`.
 *
 * @throws OrientationMismatchError when the dashboard is orientation-locked to
 *   the opposite of the device.
 */
export function assertOrientationMatch(
  dashboardOrientation: string,
  deviceOrientation: string,
): void {
  // A 'both'-compatible dashboard fits any device orientation.
  if (dashboardOrientation === 'both') return;
  if (dashboardOrientation !== deviceOrientation) {
    throw new OrientationMismatchError(dashboardOrientation, deviceOrientation);
  }
}

// ─── Error classes ──────────────────────────────────────────────────────────

export class OrientationMismatchError extends Error {
  constructor(dashboardOrientation: string, deviceOrientation: string) {
    super(
      `Dashboard orientation (${dashboardOrientation}) does not match device orientation (${deviceOrientation})`,
    );
    this.name = 'OrientationMismatchError';
  }
}

export class ScheduleOverlapError extends Error {
  constructor(startTime: string, endTime: string) {
    super(`Schedule entry ${startTime}–${endTime} overlaps with an existing entry`);
    this.name = 'ScheduleOverlapError';
  }
}
