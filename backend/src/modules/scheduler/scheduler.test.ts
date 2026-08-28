/**
 * Unit tests for schedule resolution and schedule CRUD.
 *
 * Tests cover:
 * - Schedule-based dashboard resolution (Req 7.2, 7.3, 7.4)
 * - Schedule time matching logic
 * - assignDashboardToDevice (now only sets activeDashboardId)
 * - Schedule CRUD operations (create, update, delete, overlap validation)
 * - 15-minute boundary validation
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  scheduleMatchesTime,
  resolveDashboardForDevice,
  assignDashboardToDevice,
  isValid15MinTime,
  hasScheduleOverlap,
  listSchedules,
  createScheduleEntry,
  updateScheduleEntry,
  deleteScheduleEntry,
  ScheduleOverlapError,
} from './scheduleResolution.js';

describe('scheduleMatchesTime', () => {
  it('always matches when daysOfWeek, startTime, and endTime are all null', () => {
    const schedule = { daysOfWeek: null, startTime: null, endTime: null };
    // Test various days and times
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
    expect(scheduleMatchesTime(schedule, 1, '09:00')).toBe(true); // Exactly at start
    expect(scheduleMatchesTime(schedule, 1, '12:00')).toBe(true); // In the middle
    expect(scheduleMatchesTime(schedule, 1, '16:59')).toBe(true); // Just before end
    expect(scheduleMatchesTime(schedule, 1, '17:00')).toBe(false); // Exactly at end (exclusive)
    expect(scheduleMatchesTime(schedule, 1, '08:59')).toBe(false); // Before start
    expect(scheduleMatchesTime(schedule, 1, '23:00')).toBe(false); // After end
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
    // [08:00, 12:00) and [12:00, 14:00) — no overlap
    expect(hasScheduleOverlap(entries, '12:00', '14:00')).toBe(false);
    // [14:00, 18:00) and [18:00, 20:00) — no overlap
    expect(hasScheduleOverlap(entries, '18:00', '20:00')).toBe(false);
  });

  it('excludes a specific entry by ID (for updates)', () => {
    // Without excluding: 10:00–15:00 overlaps entry 1 (08:00–12:00)
    expect(hasScheduleOverlap(entries, '08:00', '12:00', 1)).toBe(false);
    // But still overlaps entry 2
    expect(hasScheduleOverlap(entries, '14:00', '18:00', 1)).toBe(true);
  });

  it('returns false for an empty list', () => {
    expect(hasScheduleOverlap([], '08:00', '12:00')).toBe(false);
  });
});

describe('resolveDashboardForDevice', () => {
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

  async function seedDevice(): Promise<{ deviceId: number; dashboardId1: number; dashboardId2: number }> {
    const [d1] = await db.insert(schema.dashboards).values({
      name: 'Dashboard 1', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();
    const [d2] = await db.insert(schema.dashboards).values({
      name: 'Dashboard 2', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const [device] = await db.insert(schema.devices).values({
      name: 'Test Device',
      deviceTokenHash: 'hash123',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
      activeDashboardId: d1!.id,
    }).returning();

    return { deviceId: device!.id, dashboardId1: d1!.id, dashboardId2: d2!.id };
  }

  it('falls back to activeDashboardId when no schedules exist', async () => {
    const { deviceId, dashboardId1 } = await seedDevice();
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1);
    expect(result).toBe(dashboardId1);
  });

  it('resolves via schedule when a time-based schedule matches', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    // Create a schedule entry for 09:00–17:00
    await db.insert(schema.schedules).values({
      deviceId,
      dashboardId: dashboardId2,
      daysOfWeek: null, startTime: '09:00', endTime: '17:00',
      priority: 0, isActive: 1,
    });

    // Test at 12:00 — should match
    const noon = new Date('2024-06-15T12:00:00Z');
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1, noon);
    expect(result).toBe(dashboardId2);
  });

  it('selects highest priority schedule when multiple match (Req 7.3)', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    await db.insert(schema.schedules).values([
      {
        deviceId, dashboardId: dashboardId1,
        daysOfWeek: null, startTime: '08:00', endTime: '20:00',
        priority: 1, isActive: 1,
      },
      {
        deviceId, dashboardId: dashboardId2,
        daysOfWeek: null, startTime: '08:00', endTime: '20:00',
        priority: 5, isActive: 1,
      },
    ]);

    const noon = new Date('2024-06-15T12:00:00Z');
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1, noon);
    expect(result).toBe(dashboardId2); // priority 5 wins
  });

  it('ignores inactive schedules', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId2,
      daysOfWeek: null, startTime: '09:00', endTime: '17:00',
      priority: 10, isActive: 0, // inactive
    });

    const noon = new Date('2024-06-15T12:00:00Z');
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1, noon);
    // Falls back to activeDashboardId since the schedule is inactive
    expect(result).toBe(dashboardId1);
  });

  it('ignores schedules that do not match the current time', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    // Schedule only valid 03:00 - 04:00
    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId2,
      daysOfWeek: null, startTime: '03:00', endTime: '04:00',
      priority: 10, isActive: 1,
    });

    // Test at 12:00 — should NOT match
    const noon = new Date('2024-06-15T12:00:00Z');
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1, noon);
    expect(result).toBe(dashboardId1);
  });

  it('matches schedule within the time window', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    // Schedule valid 09:00 - 17:00
    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId2,
      daysOfWeek: null, startTime: '09:00', endTime: '17:00',
      priority: 0, isActive: 1,
    });

    // Test at 12:00 — should match
    const noon = new Date('2024-06-15T12:00:00Z');
    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1, noon);
    expect(result).toBe(dashboardId2);
  });

  it('returns null when no dashboard is assigned and no schedules exist', async () => {
    const [device] = await db.insert(schema.devices).values({
      name: 'Bare Device',
      deviceTokenHash: 'hash456',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const result = await resolveDashboardForDevice(db, device!.id, null);
    expect(result).toBeNull();
  });

  it('resolves different dashboards at different times of day', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    // Morning dashboard: 06:00–12:00
    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId1,
      daysOfWeek: null, startTime: '06:00', endTime: '12:00',
      priority: 0, isActive: 1,
    });

    // Afternoon dashboard: 12:00–18:00
    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId2,
      daysOfWeek: null, startTime: '12:00', endTime: '18:00',
      priority: 0, isActive: 1,
    });

    const morning = new Date('2024-06-15T08:00:00Z');
    const afternoon = new Date('2024-06-15T14:00:00Z');
    const night = new Date('2024-06-15T22:00:00Z');

    expect(await resolveDashboardForDevice(db, deviceId, dashboardId1, morning)).toBe(dashboardId1);
    expect(await resolveDashboardForDevice(db, deviceId, dashboardId1, afternoon)).toBe(dashboardId2);
    // Night — no schedule matches, falls back to default
    expect(await resolveDashboardForDevice(db, deviceId, dashboardId1, night)).toBe(dashboardId1);
  });
});

describe('assignDashboardToDevice', () => {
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

  it('sets activeDashboardId without creating a schedule row', async () => {
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Test', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const [device] = await db.insert(schema.devices).values({
      name: 'Device', deviceTokenHash: 'hash789',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    await assignDashboardToDevice(db, device!.id, dashboard!.id);

    // Check device has activeDashboardId set
    const updatedDevice = await db.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updatedDevice!.activeDashboardId).toBe(dashboard!.id);

    // No schedule row should be created
    const schedules = await db.select().from(schema.schedules)
      .where(eq(schema.schedules.deviceId, device!.id));
    expect(schedules).toHaveLength(0);
  });

  it('updates activeDashboardId on reassignment without touching schedules', async () => {
    const [d1] = await db.insert(schema.dashboards).values({
      name: 'D1', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();
    const [d2] = await db.insert(schema.dashboards).values({
      name: 'D2', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const [device] = await db.insert(schema.devices).values({
      name: 'Device', deviceTokenHash: 'hashABC',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    // First assignment
    await assignDashboardToDevice(db, device!.id, d1!.id);

    // Second assignment — should update, not create a schedule row
    await assignDashboardToDevice(db, device!.id, d2!.id);

    const updatedDevice = await db.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updatedDevice!.activeDashboardId).toBe(d2!.id);

    // Still no schedule rows
    const schedules = await db.select().from(schema.schedules)
      .where(eq(schema.schedules.deviceId, device!.id));
    expect(schedules).toHaveLength(0);
  });
});

describe('schedule CRUD operations', () => {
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

  async function seedDevice(): Promise<{ deviceId: number; dashboardId: number }> {
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Test Dashboard', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const [device] = await db.insert(schema.devices).values({
      name: 'Test Device',
      deviceTokenHash: 'hashCRUD',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    return { deviceId: device!.id, dashboardId: dashboard!.id };
  }

  it('creates a schedule entry', async () => {
    const { deviceId, dashboardId } = await seedDevice();
    const entry = await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    expect(entry.deviceId).toBe(deviceId);
    expect(entry.dashboardId).toBe(dashboardId);
    expect(entry.startTime).toBe('08:00');
    expect(entry.endTime).toBe('12:00');
    expect(entry.isActive).toBe(1);
    expect(entry.priority).toBe(0);
    expect(entry.daysOfWeek).toBeNull();
  });

  it('lists schedule entries ordered by startTime', async () => {
    const { deviceId, dashboardId } = await seedDevice();

    await createScheduleEntry(db, deviceId, dashboardId, '14:00', '18:00');
    await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    const entries = await listSchedules(db, deviceId);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.startTime).toBe('08:00');
    expect(entries[1]!.startTime).toBe('14:00');
  });

  it('rejects overlapping schedule entries', async () => {
    const { deviceId, dashboardId } = await seedDevice();

    await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    await expect(
      createScheduleEntry(db, deviceId, dashboardId, '10:00', '14:00'),
    ).rejects.toThrow(ScheduleOverlapError);
  });

  it('allows adjacent (non-overlapping) entries', async () => {
    const { deviceId, dashboardId } = await seedDevice();

    await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');
    const entry2 = await createScheduleEntry(db, deviceId, dashboardId, '12:00', '16:00');

    expect(entry2.startTime).toBe('12:00');
    expect(entry2.endTime).toBe('16:00');
  });

  it('updates a schedule entry', async () => {
    const { deviceId, dashboardId } = await seedDevice();
    const entry = await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    const updated = await updateScheduleEntry(db, entry.id, {
      startTime: '09:00',
      endTime: '13:00',
    });

    expect(updated!.startTime).toBe('09:00');
    expect(updated!.endTime).toBe('13:00');
  });

  it('rejects update that causes overlap', async () => {
    const { deviceId, dashboardId } = await seedDevice();

    await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');
    const entry2 = await createScheduleEntry(db, deviceId, dashboardId, '14:00', '18:00');

    // Try to expand entry2 to overlap with entry1
    await expect(
      updateScheduleEntry(db, entry2.id, { startTime: '10:00' }),
    ).rejects.toThrow(ScheduleOverlapError);
  });

  it('allows update of an entry to its own time range', async () => {
    const { deviceId, dashboardId } = await seedDevice();
    const entry = await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    // Update to the exact same range — should succeed (excludeId)
    const updated = await updateScheduleEntry(db, entry.id, {
      startTime: '08:00',
      endTime: '12:00',
    });
    expect(updated!.startTime).toBe('08:00');
  });

  it('deletes a schedule entry', async () => {
    const { deviceId, dashboardId } = await seedDevice();
    const entry = await createScheduleEntry(db, deviceId, dashboardId, '08:00', '12:00');

    const deleted = await deleteScheduleEntry(db, entry.id);
    expect(deleted).toBe(true);

    const entries = await listSchedules(db, deviceId);
    expect(entries).toHaveLength(0);
  });

  it('returns false when deleting non-existent entry', async () => {
    const deleted = await deleteScheduleEntry(db, 9999);
    expect(deleted).toBe(false);
  });

  it('returns null when updating non-existent entry', async () => {
    const result = await updateScheduleEntry(db, 9999, { startTime: '08:00' });
    expect(result).toBeNull();
  });
});
