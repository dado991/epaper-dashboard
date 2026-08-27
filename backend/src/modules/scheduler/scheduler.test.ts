/**
 * Unit tests for schedule resolution.
 *
 * Tests cover:
 * - Schedule-based dashboard resolution (Req 7.2, 7.3, 7.4)
 * - Schedule time matching logic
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
      apiKeyHash: 'hash123',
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

  it('resolves via schedule when an always-active schedule exists', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    // Create an always-active schedule pointing to dashboard 2
    await db.insert(schema.schedules).values({
      deviceId,
      dashboardId: dashboardId2,
      daysOfWeek: null, startTime: null, endTime: null,
      priority: 0, isActive: 1,
    });

    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1);
    expect(result).toBe(dashboardId2);
  });

  it('selects highest priority schedule when multiple match (Req 7.3)', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    await db.insert(schema.schedules).values([
      {
        deviceId, dashboardId: dashboardId1,
        daysOfWeek: null, startTime: null, endTime: null,
        priority: 1, isActive: 1,
      },
      {
        deviceId, dashboardId: dashboardId2,
        daysOfWeek: null, startTime: null, endTime: null,
        priority: 5, isActive: 1,
      },
    ]);

    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1);
    expect(result).toBe(dashboardId2); // priority 5 wins
  });

  it('ignores inactive schedules', async () => {
    const { deviceId, dashboardId1, dashboardId2 } = await seedDevice();

    await db.insert(schema.schedules).values({
      deviceId, dashboardId: dashboardId2,
      daysOfWeek: null, startTime: null, endTime: null,
      priority: 10, isActive: 0, // inactive
    });

    const result = await resolveDashboardForDevice(db, deviceId, dashboardId1);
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
      apiKeyHash: 'hash456',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const result = await resolveDashboardForDevice(db, device!.id, null);
    expect(result).toBeNull();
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

  it('creates a schedule row and updates activeDashboardId', async () => {
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Test', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    const [device] = await db.insert(schema.devices).values({
      name: 'Device', apiKeyHash: 'hash789',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    await assignDashboardToDevice(db, device!.id, dashboard!.id);

    // Check device has activeDashboardId set
    const updatedDevice = await db.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updatedDevice!.activeDashboardId).toBe(dashboard!.id);

    // Check schedule row was created
    const schedules = await db.select().from(schema.schedules)
      .where(eq(schema.schedules.deviceId, device!.id));
    expect(schedules).toHaveLength(1);
    expect(schedules[0]!.dashboardId).toBe(dashboard!.id);
    expect(schedules[0]!.daysOfWeek).toBeNull();
    expect(schedules[0]!.startTime).toBeNull();
    expect(schedules[0]!.endTime).toBeNull();
    expect(schedules[0]!.priority).toBe(0);
    expect(schedules[0]!.isActive).toBe(1);
  });

  it('updates the existing schedule row on reassignment (Req 7.1)', async () => {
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
      name: 'Device', apiKeyHash: 'hashABC',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    // First assignment
    await assignDashboardToDevice(db, device!.id, d1!.id);

    // Second assignment — should update, not create a new row
    await assignDashboardToDevice(db, device!.id, d2!.id);

    const schedules = await db.select().from(schema.schedules)
      .where(eq(schema.schedules.deviceId, device!.id));
    expect(schedules).toHaveLength(1);
    expect(schedules[0]!.dashboardId).toBe(d2!.id);

    const updatedDevice = await db.query.devices.findFirst({
      where: eq(schema.devices.id, device!.id),
    });
    expect(updatedDevice!.activeDashboardId).toBe(d2!.id);
  });
});


