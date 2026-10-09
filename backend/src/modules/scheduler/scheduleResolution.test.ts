/**
 * Unit + property tests for page-scoped schedule resolution and schedule CRUD.
 *
 * Phase 2 (device-profile-rendering): resolution and schedules are scoped to a
 * device PAGE (`device_pages`), not the device directly. A page holds a NOT
 * NULL `defaultDashboardId` and owns its own schedules via `schedules.pageId`.
 *
 * Coverage:
 * - `scheduleMatchesTime` day/time-window matching (pure logic).
 * - `getLocalTimeParts` timezone extraction.
 * - `isValid15MinTime` / `hasScheduleOverlap` validation helpers.
 * - `resolveDashboardForPage` page-scoped resolution (Req 2.4):
 *     - matching schedule wins, highest priority wins, fallback to page default,
 *       missing page → null, two pages of one device resolve independently.
 * - Schedule CRUD keyed by `pageId`.
 * - Property (fast-check) — TOTALITY: for any EXISTING page,
 *   `resolveDashboardForPage` never returns null (Req 2.2.4, 2.4.3).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  scheduleMatchesTime,
  getLocalTimeParts,
  resolveDashboardForPage,
  setPageDefaultDashboard,
  isValid15MinTime,
  hasScheduleOverlap,
  listSchedules,
  createScheduleEntry,
  updateScheduleEntry,
  deleteScheduleEntry,
  ScheduleOverlapError,
  assertOrientationMatch,
  OrientationMismatchError,
} from './scheduleResolution.js';

// ─── Pure logic: assertOrientationMatch (Device_Compatibility filter) ────────

describe('assertOrientationMatch', () => {
  it('accepts a dashboard whose orientation equals the device orientation', () => {
    expect(() => assertOrientationMatch('landscape', 'landscape')).not.toThrow();
    expect(() => assertOrientationMatch('portrait', 'portrait')).not.toThrow();
  });

  it('rejects a dashboard orientation-locked to the opposite device orientation', () => {
    expect(() => assertOrientationMatch('landscape', 'portrait')).toThrow(OrientationMismatchError);
    expect(() => assertOrientationMatch('portrait', 'landscape')).toThrow(OrientationMismatchError);
  });

  it("treats a 'both'-compatible dashboard as compatible with any device", () => {
    // 'both' is the wildcard: it binds to either device orientation.
    expect(() => assertOrientationMatch('both', 'landscape')).not.toThrow();
    expect(() => assertOrientationMatch('both', 'portrait')).not.toThrow();
  });
});

// ─── Pure logic: scheduleMatchesTime ─────────────────────────────────────────

describe('scheduleMatchesTime', () => {
  it('always matches when daysOfWeek, startTime, and endTime are all null', () => {
    const schedule = { daysOfWeek: null, startTime: null, endTime: null };
    expect(scheduleMatchesTime(schedule, 0, '00:00')).toBe(true);
    expect(scheduleMatchesTime(schedule, 3, '12:00')).toBe(true);
    expect(scheduleMatchesTime(schedule, 6, '23:59')).toBe(true);
  });

  it('matches only on specified days of week', () => {
    const schedule = { daysOfWeek: JSON.stringify([1, 3, 5]), startTime: null, endTime: null };
    expect(scheduleMatchesTime(schedule, 1, '12:00')).toBe(true); // Monday
    expect(scheduleMatchesTime(schedule, 3, '12:00')).toBe(true); // Wednesday
    expect(scheduleMatchesTime(schedule, 5, '12:00')).toBe(true); // Friday
    expect(scheduleMatchesTime(schedule, 0, '12:00')).toBe(false); // Sunday
    expect(scheduleMatchesTime(schedule, 2, '12:00')).toBe(false); // Tuesday
  });

  it('matches only within the time window', () => {
    const schedule = { daysOfWeek: null, startTime: '09:00', endTime: '17:00' };
    expect(scheduleMatchesTime(schedule, 1, '09:00')).toBe(true); // start (inclusive)
    expect(scheduleMatchesTime(schedule, 1, '12:00')).toBe(true); // middle
    expect(scheduleMatchesTime(schedule, 1, '16:59')).toBe(true); // just before end
    expect(scheduleMatchesTime(schedule, 1, '17:00')).toBe(false); // end (exclusive)
    expect(scheduleMatchesTime(schedule, 1, '08:59')).toBe(false); // before start
    expect(scheduleMatchesTime(schedule, 1, '23:00')).toBe(false); // after end
  });

  it('matches when only startTime is specified (open-ended)', () => {
    const schedule = { daysOfWeek: null, startTime: '09:00', endTime: null };
    expect(scheduleMatchesTime(schedule, 1, '09:00')).toBe(true);
    expect(scheduleMatchesTime(schedule, 1, '23:59')).toBe(true);
    expect(scheduleMatchesTime(schedule, 1, '08:59')).toBe(false);
  });

  it('matches when only endTime is specified (from start of day)', () => {
    const schedule = { daysOfWeek: null, startTime: null, endTime: '17:00' };
    expect(scheduleMatchesTime(schedule, 1, '00:00')).toBe(true);
    expect(scheduleMatchesTime(schedule, 1, '16:59')).toBe(true);
    expect(scheduleMatchesTime(schedule, 1, '17:00')).toBe(false);
  });

  it('handles invalid daysOfWeek JSON gracefully (treats as every day)', () => {
    const schedule = { daysOfWeek: 'invalid-json', startTime: null, endTime: null };
    expect(scheduleMatchesTime(schedule, 3, '12:00')).toBe(true);
  });
});

// ─── getLocalTimeParts ───────────────────────────────────────────────────────

describe('getLocalTimeParts', () => {
  it('extracts UTC day/time parts', () => {
    // 2024-06-15 is a Saturday; 12:00Z
    const { dayOfWeek, timeHHMM } = getLocalTimeParts(new Date('2024-06-15T12:00:00Z'), 'UTC');
    expect(dayOfWeek).toBe(6); // Saturday
    expect(timeHHMM).toBe('12:00');
  });

  it('applies the given IANA timezone offset', () => {
    // 2024-06-15T00:30:00Z is still Friday 20:30 in New York (UTC-4 in summer)
    const { dayOfWeek, timeHHMM } = getLocalTimeParts(
      new Date('2024-06-15T00:30:00Z'),
      'America/New_York',
    );
    expect(dayOfWeek).toBe(5); // Friday
    expect(timeHHMM).toBe('20:30');
  });

  it('falls back to UTC for an invalid timezone', () => {
    const { timeHHMM } = getLocalTimeParts(new Date('2024-06-15T12:00:00Z'), 'Not/AZone');
    expect(timeHHMM).toBe('12:00');
  });
});

// ─── isValid15MinTime ────────────────────────────────────────────────────────

describe('isValid15MinTime', () => {
  it('accepts valid 15-minute boundary times', () => {
    expect(isValid15MinTime('00:00')).toBe(true);
    expect(isValid15MinTime('00:15')).toBe(true);
    expect(isValid15MinTime('00:30')).toBe(true);
    expect(isValid15MinTime('00:45')).toBe(true);
    expect(isValid15MinTime('12:00')).toBe(true);
    expect(isValid15MinTime('23:45')).toBe(true);
    expect(isValid15MinTime('24:00')).toBe(true); // end-of-day
  });

  it('rejects non-15-minute boundaries', () => {
    expect(isValid15MinTime('00:01')).toBe(false);
    expect(isValid15MinTime('00:10')).toBe(false);
    expect(isValid15MinTime('12:05')).toBe(false);
    expect(isValid15MinTime('12:20')).toBe(false);
  });

  it('rejects invalid formats', () => {
    expect(isValid15MinTime('')).toBe(false);
    expect(isValid15MinTime('9:00')).toBe(false);
    expect(isValid15MinTime('25:00')).toBe(false);
    expect(isValid15MinTime('24:15')).toBe(false);
    expect(isValid15MinTime('abc')).toBe(false);
    expect(isValid15MinTime('12:60')).toBe(false);
  });
});

// ─── hasScheduleOverlap ──────────────────────────────────────────────────────

describe('hasScheduleOverlap', () => {
  const entries = [
    { id: 1, startTime: '08:00', endTime: '12:00' },
    { id: 2, startTime: '14:00', endTime: '18:00' },
  ];

  it('detects overlap with an existing entry', () => {
    expect(hasScheduleOverlap(entries, '10:00', '15:00')).toBe(true);
    expect(hasScheduleOverlap(entries, '07:00', '09:00')).toBe(true);
    expect(hasScheduleOverlap(entries, '11:00', '13:00')).toBe(true);
  });

  it('detects no overlap when range fits in a gap', () => {
    expect(hasScheduleOverlap(entries, '12:00', '14:00')).toBe(false);
    expect(hasScheduleOverlap(entries, '18:00', '20:00')).toBe(false);
    expect(hasScheduleOverlap(entries, '06:00', '08:00')).toBe(false);
  });

  it('adjacent ranges do not overlap (half-open intervals)', () => {
    expect(hasScheduleOverlap(entries, '12:00', '14:00')).toBe(false);
    expect(hasScheduleOverlap(entries, '18:00', '20:00')).toBe(false);
  });

  it('excludes a specific entry by ID (for updates)', () => {
    expect(hasScheduleOverlap(entries, '08:00', '12:00', 1)).toBe(false);
    expect(hasScheduleOverlap(entries, '14:00', '18:00', 1)).toBe(true);
  });

  it('returns false for an empty list', () => {
    expect(hasScheduleOverlap([], '08:00', '12:00')).toBe(false);
  });
});

// ─── DB-backed helpers ───────────────────────────────────────────────────────

/** Common Device_Profile NOT NULL columns (see schema.ts). */
const DEVICE_PROFILE = {
  resolutionWidth: 800,
  resolutionHeight: 480,
  orientation: 'landscape',
  colorModel: '1bit-mono',
  conversionAlgorithm: 'threshold',
} as const;

let tokenCounter = 0;
function uniqueTokenHash(): string {
  tokenCounter += 1;
  return `hash-${tokenCounter}-${Math.random().toString(36).slice(2)}`;
}

async function insertDashboard(db: DbClient, name: string): Promise<number> {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name, layoutId: layout!.id, orientation: 'landscape' })
    .returning();
  return row!.id;
}

async function insertDevice(db: DbClient, name: string): Promise<number> {
  const [row] = await db
    .insert(schema.devices)
    .values({ name, deviceTokenHash: uniqueTokenHash(), ...DEVICE_PROFILE })
    .returning();
  return row!.id;
}

async function insertPage(
  db: DbClient,
  deviceId: number,
  pageOrder: number,
  defaultDashboardId: number,
): Promise<number> {
  const [row] = await db
    .insert(schema.devicePages)
    .values({ deviceId, pageOrder, defaultDashboardId })
    .returning();
  return row!.id;
}

// ─── resolveDashboardForPage ─────────────────────────────────────────────────

describe('resolveDashboardForPage', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  it('resolves to the page default when no schedules exist', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const deviceId = await insertDevice(db, 'Device');
    await insertPage(db, deviceId, 0, dashDefault);

    const result = await resolveDashboardForPage(db, deviceId, 0);
    expect(result).toBe(dashDefault);
  });

  it('resolves via a schedule that matches the current day/time', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const dashScheduled = await insertDashboard(db, 'Scheduled');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashDefault);

    await db.insert(schema.schedules).values({
      pageId,
      dashboardId: dashScheduled,
      daysOfWeek: null,
      startTime: '09:00',
      endTime: '17:00',
      priority: 0,
      isActive: 1,
    });

    // 2024-06-15T12:00Z falls inside the 09:00–17:00 window (UTC).
    const noon = new Date('2024-06-15T12:00:00Z');
    expect(await resolveDashboardForPage(db, deviceId, 0, noon, 'UTC')).toBe(dashScheduled);
  });

  it('selects the highest-priority matching schedule (Req 2.4)', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const dashLow = await insertDashboard(db, 'Low');
    const dashHigh = await insertDashboard(db, 'High');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashDefault);

    await db.insert(schema.schedules).values([
      {
        pageId,
        dashboardId: dashLow,
        daysOfWeek: null,
        startTime: '08:00',
        endTime: '20:00',
        priority: 1,
        isActive: 1,
      },
      {
        pageId,
        dashboardId: dashHigh,
        daysOfWeek: null,
        startTime: '08:00',
        endTime: '20:00',
        priority: 5,
        isActive: 1,
      },
    ]);

    const noon = new Date('2024-06-15T12:00:00Z');
    expect(await resolveDashboardForPage(db, deviceId, 0, noon, 'UTC')).toBe(dashHigh);
  });

  it('falls back to the page default when no schedule matches the time', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const dashScheduled = await insertDashboard(db, 'Scheduled');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashDefault);

    // Only active 03:00–04:00 — will not match noon.
    await db.insert(schema.schedules).values({
      pageId,
      dashboardId: dashScheduled,
      daysOfWeek: null,
      startTime: '03:00',
      endTime: '04:00',
      priority: 10,
      isActive: 1,
    });

    const noon = new Date('2024-06-15T12:00:00Z');
    expect(await resolveDashboardForPage(db, deviceId, 0, noon, 'UTC')).toBe(dashDefault);
  });

  it('ignores inactive schedules and falls back to the page default', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const dashScheduled = await insertDashboard(db, 'Scheduled');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashDefault);

    await db.insert(schema.schedules).values({
      pageId,
      dashboardId: dashScheduled,
      daysOfWeek: null,
      startTime: '09:00',
      endTime: '17:00',
      priority: 10,
      isActive: 0, // inactive
    });

    const noon = new Date('2024-06-15T12:00:00Z');
    expect(await resolveDashboardForPage(db, deviceId, 0, noon, 'UTC')).toBe(dashDefault);
  });

  it('returns null for a non-existent page (no device_pages row)', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const deviceId = await insertDevice(db, 'Device');
    // Only page 0 exists.
    await insertPage(db, deviceId, 0, dashDefault);

    // Page order 1 does not exist for this device.
    expect(await resolveDashboardForPage(db, deviceId, 1)).toBeNull();
    // A device with no pages at all.
    expect(await resolveDashboardForPage(db, 99999, 0)).toBeNull();
  });

  it('resolves two pages of the same device independently', async () => {
    const dashA = await insertDashboard(db, 'A default');
    const dashB = await insertDashboard(db, 'B default');
    const dashBScheduled = await insertDashboard(db, 'B scheduled');
    const deviceId = await insertDevice(db, 'Device');

    const page0 = await insertPage(db, deviceId, 0, dashA);
    const page1 = await insertPage(db, deviceId, 1, dashB);

    // Only page 1 has a matching schedule at noon.
    await db.insert(schema.schedules).values({
      pageId: page1,
      dashboardId: dashBScheduled,
      daysOfWeek: null,
      startTime: '09:00',
      endTime: '17:00',
      priority: 0,
      isActive: 1,
    });
    // Page 0 has a schedule that does NOT match noon.
    await db.insert(schema.schedules).values({
      pageId: page0,
      dashboardId: dashBScheduled,
      daysOfWeek: null,
      startTime: '03:00',
      endTime: '04:00',
      priority: 0,
      isActive: 1,
    });

    const noon = new Date('2024-06-15T12:00:00Z');
    // Page 0 → its own default (no matching schedule).
    expect(await resolveDashboardForPage(db, deviceId, 0, noon, 'UTC')).toBe(dashA);
    // Page 1 → its scheduled dashboard.
    expect(await resolveDashboardForPage(db, deviceId, 1, noon, 'UTC')).toBe(dashBScheduled);
  });

  it('resolves different dashboards at different times of day', async () => {
    const dashDefault = await insertDashboard(db, 'Default');
    const dashMorning = await insertDashboard(db, 'Morning');
    const dashAfternoon = await insertDashboard(db, 'Afternoon');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashDefault);

    await db.insert(schema.schedules).values([
      {
        pageId,
        dashboardId: dashMorning,
        daysOfWeek: null,
        startTime: '06:00',
        endTime: '12:00',
        priority: 0,
        isActive: 1,
      },
      {
        pageId,
        dashboardId: dashAfternoon,
        daysOfWeek: null,
        startTime: '12:00',
        endTime: '18:00',
        priority: 0,
        isActive: 1,
      },
    ]);

    const morning = new Date('2024-06-15T08:00:00Z');
    const afternoon = new Date('2024-06-15T14:00:00Z');
    const night = new Date('2024-06-15T22:00:00Z');

    expect(await resolveDashboardForPage(db, deviceId, 0, morning, 'UTC')).toBe(dashMorning);
    expect(await resolveDashboardForPage(db, deviceId, 0, afternoon, 'UTC')).toBe(dashAfternoon);
    // Night — no schedule matches, falls back to the page default.
    expect(await resolveDashboardForPage(db, deviceId, 0, night, 'UTC')).toBe(dashDefault);
  });
});

// ─── setPageDefaultDashboard ─────────────────────────────────────────────────

describe('setPageDefaultDashboard', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  it('updates the page default dashboard and changes what resolution returns', async () => {
    const dashA = await insertDashboard(db, 'A');
    const dashB = await insertDashboard(db, 'B');
    const deviceId = await insertDevice(db, 'Device');
    const pageId = await insertPage(db, deviceId, 0, dashA);

    expect(await resolveDashboardForPage(db, deviceId, 0)).toBe(dashA);

    await setPageDefaultDashboard(db, pageId, dashB);

    const page = await db.query.devicePages.findFirst({
      where: eq(schema.devicePages.id, pageId),
    });
    expect(page!.defaultDashboardId).toBe(dashB);
    expect(await resolveDashboardForPage(db, deviceId, 0)).toBe(dashB);
  });
});

// ─── Schedule CRUD (page-scoped) ─────────────────────────────────────────────

describe('schedule CRUD operations (page-scoped)', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  async function seedPage(): Promise<{ pageId: number; dashboardId: number }> {
    const dashboardId = await insertDashboard(db, 'Test Dashboard');
    const deviceId = await insertDevice(db, 'Test Device');
    const pageId = await insertPage(db, deviceId, 0, dashboardId);
    return { pageId, dashboardId };
  }

  it('creates a schedule entry keyed by pageId', async () => {
    const { pageId, dashboardId } = await seedPage();
    const entry = await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    expect(entry.pageId).toBe(pageId);
    expect(entry.dashboardId).toBe(dashboardId);
    expect(entry.startTime).toBe('08:00');
    expect(entry.endTime).toBe('12:00');
    expect(entry.isActive).toBe(1);
    expect(entry.priority).toBe(0);
    expect(entry.daysOfWeek).toBeNull();
  });

  it('lists schedule entries for a page ordered by startTime', async () => {
    const { pageId, dashboardId } = await seedPage();

    await createScheduleEntry(db, pageId, dashboardId, '14:00', '18:00');
    await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    const entries = await listSchedules(db, pageId);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.startTime).toBe('08:00');
    expect(entries[1]!.startTime).toBe('14:00');
  });

  it('scopes listSchedules to a single page', async () => {
    const dashboardId = await insertDashboard(db, 'Dash');
    const deviceId = await insertDevice(db, 'Device');
    const page0 = await insertPage(db, deviceId, 0, dashboardId);
    const page1 = await insertPage(db, deviceId, 1, dashboardId);

    await createScheduleEntry(db, page0, dashboardId, '08:00', '12:00');
    await createScheduleEntry(db, page1, dashboardId, '08:00', '12:00');
    await createScheduleEntry(db, page1, dashboardId, '13:00', '15:00');

    expect(await listSchedules(db, page0)).toHaveLength(1);
    expect(await listSchedules(db, page1)).toHaveLength(2);
  });

  it('rejects overlapping schedule entries', async () => {
    const { pageId, dashboardId } = await seedPage();

    await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    await expect(createScheduleEntry(db, pageId, dashboardId, '10:00', '14:00')).rejects.toThrow(
      ScheduleOverlapError,
    );
  });

  it('allows adjacent (non-overlapping) entries', async () => {
    const { pageId, dashboardId } = await seedPage();

    await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');
    const entry2 = await createScheduleEntry(db, pageId, dashboardId, '12:00', '16:00');

    expect(entry2.startTime).toBe('12:00');
    expect(entry2.endTime).toBe('16:00');
  });

  it('allows same-time entries on different pages (overlap is per-page)', async () => {
    const dashboardId = await insertDashboard(db, 'Dash');
    const deviceId = await insertDevice(db, 'Device');
    const page0 = await insertPage(db, deviceId, 0, dashboardId);
    const page1 = await insertPage(db, deviceId, 1, dashboardId);

    await createScheduleEntry(db, page0, dashboardId, '08:00', '12:00');
    // Same window on a different page must not be treated as an overlap.
    const entry = await createScheduleEntry(db, page1, dashboardId, '08:00', '12:00');
    expect(entry.pageId).toBe(page1);
  });

  it('updates a schedule entry', async () => {
    const { pageId, dashboardId } = await seedPage();
    const entry = await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    const updated = await updateScheduleEntry(db, entry.id, {
      startTime: '09:00',
      endTime: '13:00',
    });

    expect(updated!.startTime).toBe('09:00');
    expect(updated!.endTime).toBe('13:00');
  });

  it('rejects update that causes overlap', async () => {
    const { pageId, dashboardId } = await seedPage();

    await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');
    const entry2 = await createScheduleEntry(db, pageId, dashboardId, '14:00', '18:00');

    await expect(updateScheduleEntry(db, entry2.id, { startTime: '10:00' })).rejects.toThrow(
      ScheduleOverlapError,
    );
  });

  it('allows update of an entry to its own time range', async () => {
    const { pageId, dashboardId } = await seedPage();
    const entry = await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    const updated = await updateScheduleEntry(db, entry.id, {
      startTime: '08:00',
      endTime: '12:00',
    });
    expect(updated!.startTime).toBe('08:00');
  });

  it('deletes a schedule entry', async () => {
    const { pageId, dashboardId } = await seedPage();
    const entry = await createScheduleEntry(db, pageId, dashboardId, '08:00', '12:00');

    const deleted = await deleteScheduleEntry(db, entry.id);
    expect(deleted).toBe(true);

    expect(await listSchedules(db, pageId)).toHaveLength(0);
  });

  it('returns false when deleting a non-existent entry', async () => {
    expect(await deleteScheduleEntry(db, 9999)).toBe(false);
  });

  it('returns null when updating a non-existent entry', async () => {
    expect(await updateScheduleEntry(db, 9999, { startTime: '08:00' })).toBeNull();
  });
});

// ─── Property: totality of resolution for existing pages ─────────────────────
//
// **Validates: Requirements 2.2.4, 2.4.3**
//
// For any EXISTING page (which always has a NOT NULL defaultDashboardId),
// resolveDashboardForPage must NEVER return null — regardless of the set of
// schedules (matching or not), their priorities/time windows, and the query
// time. The result must always be one of the known dashboard ids.

describe('resolveDashboardForPage — totality property', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  // A time on a 15-min boundary in "HH:MM" form.
  const timeArb = fc
    .record({ h: fc.integer({ min: 0, max: 23 }), m: fc.constantFrom(0, 15, 30, 45) })
    .map(({ h, m }) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);

  // A schedule spec with random (possibly null) day/time window + priority.
  const scheduleArb = fc.record({
    daysOfWeek: fc.option(
      fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }),
      { nil: null },
    ),
    startTime: fc.option(timeArb, { nil: null }),
    endTime: fc.option(timeArb, { nil: null }),
    priority: fc.integer({ min: -5, max: 10 }),
    isActive: fc.constantFrom(0, 1),
    // which dashboard this schedule points to (index into the dashboard pool)
    dashIndex: fc.integer({ min: 0, max: 3 }),
  });

  it('for any existing page, resolution never returns null (totality)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(scheduleArb, { maxLength: 12 }),
        // pageOrder for the page we create + query
        fc.integer({ min: 0, max: 3 }),
        // query time (epoch ms within a plausible range). noInvalidDate keeps
        // fast-check from emitting an Invalid Date, which would otherwise reach
        // Intl.DateTimeFormat.formatToParts and throw "Invalid time value".
        fc.date({
          min: new Date('2020-01-01T00:00:00Z'),
          max: new Date('2030-01-01T00:00:00Z'),
          noInvalidDate: true,
        }),
        // which dashboard is the page default
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom('UTC', 'America/New_York', 'Asia/Tokyo', 'Europe/Rome'),
        async (schedules, pageOrder, now, defaultIndex, tz) => {
          // Fresh isolated state per run.
          const dashIds: number[] = [];
          for (let i = 0; i < 4; i += 1) {
            dashIds.push(await insertDashboard(db, `Dash ${i}`));
          }
          const deviceId = await insertDevice(db, 'Prop Device');
          const pageId = await insertPage(db, deviceId, pageOrder, dashIds[defaultIndex]!);

          if (schedules.length > 0) {
            await db.insert(schema.schedules).values(
              schedules.map((s) => ({
                pageId,
                dashboardId: dashIds[s.dashIndex]!,
                daysOfWeek: s.daysOfWeek === null ? null : JSON.stringify(s.daysOfWeek),
                startTime: s.startTime,
                endTime: s.endTime,
                priority: s.priority,
                isActive: s.isActive,
              })),
            );
          }

          const result = await resolveDashboardForPage(db, deviceId, pageOrder, now, tz);

          // Totality: an existing page always resolves to a real dashboard.
          expect(result).not.toBeNull();
          expect(dashIds).toContain(result);

          // Clean out rows so each property run starts from a clean slate
          // (the same temp DB is reused across runs within this test).
          await db.delete(schema.schedules).where(eq(schema.schedules.pageId, pageId));
          await db.delete(schema.devicePages).where(eq(schema.devicePages.id, pageId));
          await db.delete(schema.devices).where(eq(schema.devices.id, deviceId));
          for (const id of dashIds) {
            await db.delete(schema.dashboards).where(eq(schema.dashboards.id, id));
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
