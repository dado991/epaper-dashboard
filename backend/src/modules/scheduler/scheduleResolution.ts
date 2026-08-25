/**
 * Schedule-based dashboard resolution (Requirements 7.2, 7.3, 7.4).
 *
 * Resolves which dashboard to serve for a given device at a given time by
 * querying the device's active Schedule entries. The resolution logic:
 *
 * 1. Query all active (isActive = 1) schedules for the device.
 * 2. Filter by current day-of-week and time-of-day window:
 *    - daysOfWeek = null means "every day" (always matches).
 *    - startTime = null means "start of day" (always matches start).
 *    - endTime = null means "end of day" (always matches end).
 * 3. Among matching rows, select the one with the highest priority.
 * 4. If no schedule matches, fall back to the device's activeDashboardId
 *    (most recently assigned dashboard).
 */

import { eq, and } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';

export interface ScheduleRow {
  id: number;
  deviceId: number;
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
 * Resolves the dashboard ID to serve for a given device at the current time.
 *
 * Resolution priority (Requirement 7.2-7.4):
 * 1. Active schedules matching current day/time, highest priority wins.
 * 2. Fallback to device's activeDashboardId if no schedule matches.
 *
 * @returns The dashboard ID to serve, or null if no dashboard is assigned.
 */
export async function resolveDashboardForDevice(
  db: DbClient,
  deviceId: number,
  activeDashboardId: number | null,
  now?: Date,
): Promise<number | null> {
  const currentTime = now ?? new Date();
  const dayOfWeek = currentTime.getDay(); // 0=Sunday
  const hours = currentTime.getHours().toString().padStart(2, '0');
  const minutes = currentTime.getMinutes().toString().padStart(2, '0');
  const timeHHMM = `${hours}:${minutes}`;

  // Query all active schedules for this device
  const schedules = await db
    .select()
    .from(schema.schedules)
    .where(
      and(eq(schema.schedules.deviceId, deviceId), eq(schema.schedules.isActive, 1)),
    );

  // Filter to those matching the current day/time
  const matching = schedules.filter((s) => scheduleMatchesTime(s, dayOfWeek, timeHHMM));

  if (matching.length > 0) {
    // Select the highest priority (Requirement 7.3)
    matching.sort((a, b) => b.priority - a.priority);
    return matching[0]!.dashboardId;
  }

  // Fallback: most recently assigned dashboard (Requirement 7.4)
  // This is the device's activeDashboardId
  return activeDashboardId;
}

/**
 * Assigns a dashboard to a device by creating or updating a single
 * always-active Schedule row (v1 behavior per Requirement 7.1).
 *
 * The Schedule row has:
 * - daysOfWeek = null (every day)
 * - startTime = null (start of day)
 * - endTime = null (end of day)
 * - priority = 0
 * - isActive = 1
 *
 * Also updates the device's activeDashboardId for backward compatibility
 * and as the fallback value.
 */
export async function assignDashboardToDevice(
  db: DbClient,
  deviceId: number,
  dashboardId: number,
): Promise<void> {
  // Update the device's activeDashboardId
  await db
    .update(schema.devices)
    .set({ activeDashboardId: dashboardId })
    .where(eq(schema.devices.id, deviceId));

  // Check if a schedule row already exists for this device (v1: one per device)
  const existing = await db
    .select()
    .from(schema.schedules)
    .where(eq(schema.schedules.deviceId, deviceId));

  if (existing.length > 0) {
    // Update the existing always-active schedule row
    // In v1, we just update the first one (there should be only one)
    await db
      .update(schema.schedules)
      .set({
        dashboardId,
        daysOfWeek: null,
        startTime: null,
        endTime: null,
        priority: 0,
        isActive: 1,
      })
      .where(eq(schema.schedules.id, existing[0]!.id));
  } else {
    // Create a new always-active schedule row
    await db.insert(schema.schedules).values({
      deviceId,
      dashboardId,
      daysOfWeek: null,
      startTime: null,
      endTime: null,
      priority: 0,
      isActive: 1,
    });
  }
}
