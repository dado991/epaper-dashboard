/**
 * Unit tests for the DashboardScheduler (Requirements 9.4, 13.3).
 *
 * Tests cover:
 * - Property 5: Per-tick failure isolation in the Dashboard_Scheduler
 * - Property 6: Dashboard due detection (isDashboardDue)
 * - tick() calls renderNow once per due dashboard, skips not-due ones
 * - Overlap guard: concurrent tick() calls
 * - start()/stop() lifecycle
 * - Dashboard with no render_cache row is treated as due
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  DashboardScheduler,
  isDashboardDue,
} from './dashboardScheduler.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Inserts a minimal dashboard and returns the row. */
async function seedDashboard(
  db: DbClient,
  overrides: Partial<typeof schema.dashboards.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutTemplate: 'single',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
      ...overrides,
    })
    .returning();
  return row!;
}

/** Inserts a render_cache row for a given dashboard. */
async function seedRenderCache(
  db: DbClient,
  dashboardId: number,
  generatedAt: string,
) {
  await db.insert(schema.renderCache).values({
    dashboardId,
    imageData: Buffer.from('fake-png'),
    dataHash: 'fake-hash',
    generatedAt,
  });
}

/** Creates a mock DashboardRenderer with a controllable renderNow. */
function createMockRenderer(
  renderNowImpl?: (id: number) => Promise<Buffer | null>,
): DashboardRenderer {
  const fn = renderNowImpl ?? (async () => Buffer.from('ok'));
  return {
    renderNow: vi.fn(fn),
    isInFlight: vi.fn(() => false),
  } as unknown as DashboardRenderer;
}

// ---------------------------------------------------------------------------
// isDashboardDue (pure function)
// ---------------------------------------------------------------------------

describe('isDashboardDue', () => {
  /**
   * **Validates: Requirement 9.4**
   *
   * Property 6: Dashboard due detection
   *
   * isDashboardDue SHALL return true if the dashboard has no render_cache row
   * (lastGeneratedAt is null), or if elapsed time since generatedAt >= refreshIntervalSeconds;
   * otherwise false.
   */

  it('returns true when lastGeneratedAt is null (never rendered)', () => {
    expect(isDashboardDue(null, 3600)).toBe(true);
  });

  it('returns true when lastGeneratedAt is an invalid date string', () => {
    expect(isDashboardDue('not-a-date', 3600)).toBe(true);
  });

  it('returns true when elapsed time >= interval', () => {
    const now = new Date();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    expect(isDashboardDue(twoHoursAgo, 3600, now)).toBe(true);
  });

  it('returns true at exactly the interval boundary', () => {
    const now = new Date();
    const exactlyOneHourAgo = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isDashboardDue(exactlyOneHourAgo, 3600, now)).toBe(true);
  });

  it('returns false when recently rendered (elapsed < interval)', () => {
    const now = new Date();
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    expect(isDashboardDue(fiveMinutesAgo, 3600, now)).toBe(false);
  });

  it('returns false just before the interval boundary', () => {
    const now = new Date();
    const almostOneHourAgo = new Date(now.getTime() - 3600 * 1000 + 1).toISOString();
    expect(isDashboardDue(almostOneHourAgo, 3600, now)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DashboardScheduler
// ---------------------------------------------------------------------------

describe('DashboardScheduler', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  // -----------------------------------------------------------------------
  // tick() — basic rendering behavior
  // -----------------------------------------------------------------------

  describe('tick()', () => {
    it('calls renderNow once per due dashboard', async () => {
      const d1 = await seedDashboard(db, {
        name: 'Due 1',
        refreshIntervalSeconds: 3600,
      });
      const d2 = await seedDashboard(db, {
        name: 'Due 2',
        refreshIntervalSeconds: 3600,
      });
      // Both dashboards have no cache → both due

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      expect(renderer.renderNow).toHaveBeenCalledWith(d1.id);
      expect(renderer.renderNow).toHaveBeenCalledWith(d2.id);
    });

    it('skips dashboards that are not due', async () => {
      const d1 = await seedDashboard(db, {
        name: 'Due',
        refreshIntervalSeconds: 3600,
      });
      const d2 = await seedDashboard(db, {
        name: 'Not Due',
        refreshIntervalSeconds: 3600,
      });

      // d1: no cache row → due
      // d2: recently rendered → not due
      await seedRenderCache(db, d2.id, new Date().toISOString());

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(d1.id);
    });

    it('treats a dashboard with no render_cache row as due', async () => {
      await seedDashboard(db, { refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
    });

    it('returns 0 when no dashboards exist', async () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('returns 0 when all dashboards are not due', async () => {
      const d1 = await seedDashboard(db, { refreshIntervalSeconds: 3600 });
      const d2 = await seedDashboard(db, { refreshIntervalSeconds: 3600 });

      await seedRenderCache(db, d1.id, new Date().toISOString());
      await seedRenderCache(db, d2.id, new Date().toISOString());

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Property 5: Per-tick failure isolation (Req 13.3)
  // -----------------------------------------------------------------------

  describe('Property 5: Per-tick failure isolation', () => {
    /**
     * **Validates: Requirements 13.3**
     *
     * For any tick() execution evaluating a set of due dashboards where one
     * dashboard's renderNow call throws or rejects, every other due dashboard
     * in that same tick SHALL still have renderNow invoked.
     */

    it('one dashboard render failure does not block others in the same tick', async () => {
      const d1 = await seedDashboard(db, { name: 'Fails' });
      const d2 = await seedDashboard(db, { name: 'Succeeds' });
      // Both due (no cache rows)

      const renderer = createMockRenderer(async (id: number) => {
        if (id === d1.id) {
          throw new Error('render service exploded');
        }
        return Buffer.from('ok');
      });

      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      // tick should NOT throw, even though d1's render fails
      const rendered = await scheduler.tick();

      // Both dashboards were attempted (both due)
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      expect(renderer.renderNow).toHaveBeenCalledWith(d1.id);
      expect(renderer.renderNow).toHaveBeenCalledWith(d2.id);
    });

    it('all failures still returns the count of due dashboards attempted', async () => {
      const d1 = await seedDashboard(db, { name: 'Fails A' });
      const d2 = await seedDashboard(db, { name: 'Fails B' });

      const renderer = createMockRenderer(async () => {
        throw new Error('everything broke');
      });

      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Overlap guard: concurrent tick() calls
  // -----------------------------------------------------------------------

  describe('overlap guard', () => {
    it('a second concurrent tick() returns 0 immediately', async () => {
      vi.useRealTimers(); // need real timers for promise scheduling
      await seedDashboard(db, { name: 'Due Dashboard' });

      let resolveRender!: (buf: Buffer) => void;
      const renderer = createMockRenderer(
        () => new Promise<Buffer>((resolve) => { resolveRender = resolve; }),
      );

      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      // Start first tick — it will block inside renderNow
      const tick1Promise = scheduler.tick();

      // Wait for tick1 to enter its loop and call renderNow
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      // Second tick should return 0 immediately (overlap guard)
      const tick2Result = await scheduler.tick();
      expect(tick2Result).toBe(0);

      // Clean up: resolve the blocked render so tick1 completes
      resolveRender(Buffer.from('ok'));
      const tick1Result = await tick1Promise;
      expect(tick1Result).toBe(1);

      vi.useFakeTimers(); // restore for afterEach
    });

    it('after first tick completes, a new tick proceeds normally', async () => {
      await seedDashboard(db, { name: 'Dashboard' });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const first = await scheduler.tick();
      expect(first).toBe(1);

      // Seed fresh cache so second tick sees it as not-due
      // (this confirms the second tick actually ran its evaluation)
      const dashboards = await db.select().from(schema.dashboards);
      await seedRenderCache(db, dashboards[0]!.id, new Date().toISOString());

      const second = await scheduler.tick();
      expect(second).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // start()/stop() lifecycle
  // -----------------------------------------------------------------------

  describe('start()/stop() lifecycle', () => {
    it('isRunning is false before start', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      expect(scheduler.isRunning).toBe(false);
    });

    it('isRunning becomes true after start, false after stop', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      scheduler.start();
      expect(scheduler.isRunning).toBe(true);

      scheduler.stop();
      expect(scheduler.isRunning).toBe(false);
    });

    it('start() fires an immediate first tick', async () => {
      await seedDashboard(db);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      scheduler.start();

      // The immediate tick is fire-and-forget (void this.tick()), so wait a moment
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      scheduler.stop();
    });

    it('calling start() twice does not create duplicate intervals', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      scheduler.start();
      scheduler.start(); // should be a no-op

      expect(scheduler.isRunning).toBe(true);
      scheduler.stop();
    });

    it('stop() is safe to call when already stopped', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      // Should not throw
      scheduler.stop();
      scheduler.stop();
      expect(scheduler.isRunning).toBe(false);
    });

    it('periodic ticks fire at the configured interval', async () => {
      await seedDashboard(db);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 30_000,
      });

      scheduler.start();

      // Immediate tick fires first
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      // Advance time by 30 seconds — another tick should fire
      vi.advanceTimersByTime(30_000);

      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      });

      scheduler.stop();
    });
  });

  // -----------------------------------------------------------------------
  // Property 6: Dashboard due detection via render_cache.generatedAt
  // -----------------------------------------------------------------------

  describe('Property 6: Dashboard due detection in tick context', () => {
    /**
     * **Validates: Requirements 9.4**
     *
     * The scheduler determines due-ness by comparing elapsed time since
     * render_cache.generatedAt against the dashboard's refreshIntervalSeconds.
     * A dashboard with no render_cache row is always due.
     */

    it('renders a dashboard whose cache is older than its refresh interval', async () => {
      const d = await seedDashboard(db, { refreshIntervalSeconds: 3600 });
      // Cache was generated 2 hours ago
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      await seedRenderCache(db, d.id, twoHoursAgo);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(d.id);
    });

    it('skips a dashboard whose cache is fresher than its refresh interval', async () => {
      const d = await seedDashboard(db, { refreshIntervalSeconds: 3600 });
      // Cache was generated 5 minutes ago — not due yet
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      await seedRenderCache(db, d.id, fiveMinutesAgo);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('uses each dashboard own refreshIntervalSeconds independently', async () => {
      const frequent = await seedDashboard(db, {
        name: 'Frequent',
        refreshIntervalSeconds: 900,  // 15 min
      });
      const infrequent = await seedDashboard(db, {
        name: 'Infrequent',
        refreshIntervalSeconds: 7200, // 2 hours
      });

      // Both rendered 30 minutes ago
      const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      await seedRenderCache(db, frequent.id, thirtyMinAgo);
      await seedRenderCache(db, infrequent.id, thirtyMinAgo);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
      });

      const rendered = await scheduler.tick();
      // 'Frequent' (15min interval, 30min elapsed) → due
      // 'Infrequent' (2h interval, 30min elapsed) → not due
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(frequent.id);
      expect(renderer.renderNow).not.toHaveBeenCalledWith(infrequent.id);
    });
  });
});
