/**
 * Unit tests for the widget fetch scheduler, content hashing, and schedule resolution.
 *
 * Tests cover:
 * - Interval-due logic (isWidgetDue) (Req 4.2)
 * - Stable content hashing (Req 4.3, 4.4, correctness property 14)
 * - Schedule-based dashboard resolution (Req 7.2, 7.3, 7.4)
 * - Schedule time matching logic
 * - Widget scheduler tick behavior (Req 4.1-4.5)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { computeContentHash } from './contentHash.js';
import { isWidgetDue, WidgetScheduler } from './widgetScheduler.js';
import {
  scheduleMatchesTime,
  resolveDashboardForDevice,
  assignDashboardToDevice,
} from './scheduleResolution.js';
import { RenderQueue, type RenderFetcher } from '../render/renderQueue.js';

describe('computeContentHash', () => {
  it('produces the same hash for the same data', () => {
    const data = { name: 'test', value: 42 };
    const hash1 = computeContentHash(data);
    const hash2 = computeContentHash(data);
    expect(hash1).toBe(hash2);
  });

  it('produces the same hash regardless of key order (canonical)', () => {
    const data1 = { b: 2, a: 1, c: 3 };
    const data2 = { a: 1, c: 3, b: 2 };
    expect(computeContentHash(data1)).toBe(computeContentHash(data2));
  });

  it('produces different hashes for different data', () => {
    const data1 = { value: 1 };
    const data2 = { value: 2 };
    expect(computeContentHash(data1)).not.toBe(computeContentHash(data2));
  });

  it('handles nested objects with different key orders', () => {
    const data1 = { outer: { z: 3, a: 1 }, list: [1, 2] };
    const data2 = { list: [1, 2], outer: { a: 1, z: 3 } };
    expect(computeContentHash(data1)).toBe(computeContentHash(data2));
  });

  it('preserves array order (arrays are order-significant)', () => {
    const data1 = { items: [1, 2, 3] };
    const data2 = { items: [3, 2, 1] };
    expect(computeContentHash(data1)).not.toBe(computeContentHash(data2));
  });

  it('handles null and undefined', () => {
    const hash1 = computeContentHash(null);
    const hash2 = computeContentHash(undefined);
    // Both should produce a valid hash (different from each other)
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    expect(hash2).toMatch(/^[a-f0-9]{64}$/);
  });

  it('returns a 64-character hex string (SHA-256)', () => {
    const hash = computeContentHash({ test: true });
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('isWidgetDue', () => {
  it('returns true when lastFetchedAt is null (never fetched)', () => {
    expect(isWidgetDue(null, 3600)).toBe(true);
  });

  it('returns true when lastFetchedAt is invalid', () => {
    expect(isWidgetDue('not-a-date', 3600)).toBe(true);
  });

  it('returns true when enough time has elapsed', () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    expect(isWidgetDue(twoHoursAgo, 3600)).toBe(true); // 1h interval, 2h elapsed
  });

  it('returns false when not enough time has elapsed', () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    expect(isWidgetDue(fiveMinutesAgo, 3600)).toBe(false); // 1h interval, 5min elapsed
  });

  it('returns true at exactly the interval boundary', () => {
    const now = new Date();
    const exactlyOneHourAgo = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isWidgetDue(exactlyOneHourAgo, 3600, now)).toBe(true);
  });

  it('returns false just before the interval boundary', () => {
    const now = new Date();
    const almostOneHourAgo = new Date(now.getTime() - 3600 * 1000 + 1).toISOString();
    expect(isWidgetDue(almostOneHourAgo, 3600, now)).toBe(false);
  });
});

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

describe('WidgetScheduler.tick()', () => {
  let db: DbClient;
  let cleanup: () => void;
  let mockFetcher: RenderFetcher;
  let renderQueue: RenderQueue;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;

    mockFetcher = vi.fn(async () => Buffer.from('fake-png'));
    renderQueue = new RenderQueue({ fetcher: mockFetcher });
  });

  afterEach(() => {
    cleanup();
  });

  it('fetches due widgets and updates lastDataJson on success', async () => {
    // Create a static_text widget that is "never fetched" → immediately due
    const [widget] = await db.insert(schema.widgets).values({
      name: 'Test Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Hello' }),
      refreshIntervalSeconds: 3600,
      lastFetchStatus: 'pending',
    }).returning();

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 5000,
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(1);

    // Check widget was updated
    const updated = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget!.id),
    });
    expect(updated!.lastFetchStatus).toBe('ok');
    expect(updated!.lastFetchedAt).not.toBeNull();
    expect(updated!.lastDataJson).not.toBeNull();
  });

  it('does not fetch widgets that are not yet due', async () => {
    // Create a widget fetched very recently
    const recentTime = new Date().toISOString();
    await db.insert(schema.widgets).values({
      name: 'Recent Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Hello' }),
      refreshIntervalSeconds: 3600,
      lastFetchedAt: recentTime,
      lastDataJson: JSON.stringify({ text: 'Hello' }),
      lastFetchStatus: 'ok',
    });

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 5000,
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(0);
  });

  it('preserves lastDataJson on fetch failure (correctness property 10)', async () => {
    // Register a mock provider that will throw
    // We'll use a widget type that doesn't exist to simulate failure at a higher level.
    // Actually, let's insert a widget with a known good lastDataJson and make its provider throw.
    // The google_calendar provider will throw because it has no valid URL.
    const [widget] = await db.insert(schema.widgets).values({
      name: 'Calendar Widget',
      type: 'google_calendar',
      config: JSON.stringify({ icsUrl: 'http://invalid-url-that-will-fail.test/cal.ics' }),
      refreshIntervalSeconds: 60, // due (never fetched)
      lastFetchedAt: null,
      lastDataJson: JSON.stringify({ events: ['old data'] }),
      lastFetchStatus: 'ok',
    }).returning();

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 2000, // Short timeout
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(0); // Failed, so no change

    // Check lastDataJson was preserved
    const updated = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget!.id),
    });
    expect(updated!.lastDataJson).toBe(JSON.stringify({ events: ['old data'] }));
    expect(updated!.lastFetchStatus).toBe('error');
    expect(updated!.lastFetchedAt).not.toBeNull(); // timestamp is updated
  });

  it('does not re-render when data hash is unchanged (Req 4.4)', async () => {
    // Create a widget with existing data that matches what the provider returns
    // static_text provider returns { text: "Hello" } for config { text: "Hello" }
    const existingData = { text: 'Hello' };

    const [widget] = await db.insert(schema.widgets).values({
      name: 'Stable Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Hello' }),
      refreshIntervalSeconds: 60, // due (fetched long ago)
      lastFetchedAt: new Date(Date.now() - 100000).toISOString(), // past
      lastDataJson: JSON.stringify(existingData),
      lastFetchStatus: 'ok',
    }).returning();

    // Create a dashboard referencing this widget
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Dash', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();
    await db.insert(schema.dashboardWidgets).values({
      dashboardId: dashboard!.id,
      widgetId: widget!.id,
      slotIndex: 0,
    });

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 5000,
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(0); // Same data, no change

    // Render queue should NOT have been invoked
    expect(mockFetcher).not.toHaveBeenCalled();
  });

  it('enqueues a re-render on data change for affected dashboards (Req 4.3)', async () => {
    // Create a widget with OLD data
    const [widget] = await db.insert(schema.widgets).values({
      name: 'Changing Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'New Content' }),
      refreshIntervalSeconds: 60, // due (fetched long ago)
      lastFetchedAt: new Date(Date.now() - 100000).toISOString(),
      lastDataJson: JSON.stringify({ text: 'Old Content' }), // Different from what provider returns
      lastFetchStatus: 'ok',
    }).returning();

    // Create a dashboard referencing this widget
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Dash', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();
    await db.insert(schema.dashboardWidgets).values({
      dashboardId: dashboard!.id,
      widgetId: widget!.id,
      slotIndex: 0,
    });

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 5000,
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(1);

    // Render queue should have been called for the affected dashboard
    // Give the async enqueue a moment to fire
    await new Promise((r) => setTimeout(r, 50));
    expect(mockFetcher).toHaveBeenCalledWith(
      `http://localhost:8082/internal/render/${dashboard!.id}`,
      800,
      480,
    );
  });

  it('one provider failure does not block other widgets (correctness property 13)', async () => {
    // Create a widget that will fail (invalid calendar URL)
    await db.insert(schema.widgets).values({
      name: 'Failing Widget',
      type: 'google_calendar',
      config: JSON.stringify({ icsUrl: 'http://fail.test/cal.ics' }),
      refreshIntervalSeconds: 60,
      lastFetchStatus: 'pending',
    });

    // Create a widget that will succeed
    const [goodWidget] = await db.insert(schema.widgets).values({
      name: 'Good Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Works!' }),
      refreshIntervalSeconds: 60,
      lastFetchStatus: 'pending',
    }).returning();

    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 2000,
    });

    const changed = await scheduler.tick();

    // The good widget should have been fetched successfully
    const updatedGood = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, goodWidget!.id),
    });
    expect(updatedGood!.lastFetchStatus).toBe('ok');
    expect(updatedGood!.lastDataJson).not.toBeNull();
  });
});
