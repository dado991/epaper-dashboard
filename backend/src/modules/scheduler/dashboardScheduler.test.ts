/**
 * Unit tests for the DashboardScheduler (Phase 3 — Requirements 3.3.1, 3.3.2,
 * 3.3.3).
 *
 * Phase 3 made the periodic tick DEVICE-DRIVEN and SCHEDULED-ONLY:
 * - Only devices with `renderMode === 'scheduled'` are iterated; lazy devices
 *   are NEVER rendered by the scheduler (Req 3.3.2).
 * - For each scheduled device the tick walks its `device_pages`; for each page
 *   it resolves the CURRENTLY-ACTIVE dashboard via `resolveDashboardForPage`.
 *   Only that active dashboard per page is a render target — orphaned /
 *   non-active dashboards are never rendered (Req 3.3.1).
 * - Dueness combines the dashboard's `refreshIntervalSeconds` with the device's
 *   `minRenderIntervalSeconds` floor: a target renders when its render_cache
 *   row (keyed `(dashboardId, deviceId)`) is missing OR its age is at least
 *   `max(refreshIntervalSeconds, minRenderIntervalSeconds)`.
 * - Per-target try/catch isolation (Property 5 / Req 3.3.3); overlap guard;
 *   start/stop/isRunning lifecycle; immediate first tick.
 *
 * Tests cover:
 * - isDashboardDue pure function (generalized `intervalSeconds` 2nd param).
 * - Scheduled device + due page target → rendered.
 * - Lazy device → never rendered (Req 3.3.2).
 * - Orphaned dashboard → never rendered (Req 3.3.1).
 * - Only the currently-active dashboard per page is rendered (Req 3.3.1).
 * - Floor + refresh interval dueness: max() governs (Req 3.3).
 * - Per-target error isolation (Req 3.3.3 / Property 5).
 * - Overlap guard + start/stop/isRunning + immediate first tick.
 * - PROPERTY (fast-check): only scheduled-device-reachable, currently-active,
 *   due dashboards are rendered; orphaned/lazy ones never are
 *   (Req 3.3.1, 3.3.2, 3.3.3).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { DashboardScheduler, isDashboardDue, isTargetDue } from './dashboardScheduler.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { bumpRevisionForDashboards } from '../render/cacheInvalidation.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Inserts a minimal dashboard and returns the row. */
async function seedDashboard(
  db: DbClient,
  overrides: Partial<typeof schema.dashboards.$inferInsert> = {},
) {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutId: layout!.id,
      orientation: 'landscape',
      ...overrides,
    })
    .returning();
  return row!;
}

let deviceTokenCounter = 0;

/**
 * Inserts a minimal device and returns the row. Phase 3 devices carry a
 * `renderMode` ('lazy' | 'scheduled') and a `minRenderIntervalSeconds` floor;
 * both are set directly on the inserted row (the schema insert accepts them).
 * Defaults mirror the schema defaults ('lazy' / 300s) unless overridden.
 */
async function seedDevice(
  db: DbClient,
  overrides: Partial<typeof schema.devices.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name: `Device ${deviceTokenCounter}`,
      deviceTokenHash: `token-hash-${deviceTokenCounter++}`,
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      ...overrides,
    })
    .returning();
  return row!;
}

/**
 * Inserts a `device_pages` row (defaulting to page 0) that points the device
 * at a default dashboard — this is how a dashboard becomes a render target in
 * the page model. With no schedules, the page's currently-active dashboard is
 * always this `defaultDashboardId`.
 */
async function seedPage(db: DbClient, deviceId: number, defaultDashboardId: number, pageOrder = 0) {
  const [row] = await db
    .insert(schema.devicePages)
    .values({ deviceId, pageOrder, defaultDashboardId })
    .returning();
  return row!;
}

/**
 * Seeds a dashboard + a SCHEDULED device + page 0 pointing the device at that
 * dashboard, and returns all three. This is the common render-target shape the
 * Phase 3 scheduler iterates: a scheduled device whose page's currently-active
 * dashboard is a render target.
 *
 * `deviceOverrides` lets a test set the device's `minRenderIntervalSeconds` (or
 * flip `renderMode` to 'lazy' to assert it is skipped).
 */
async function seedScheduledTarget(
  db: DbClient,
  dashboardOverrides: Partial<typeof schema.dashboards.$inferInsert> = {},
  deviceOverrides: Partial<typeof schema.devices.$inferInsert> = {},
) {
  const dashboard = await seedDashboard(db, dashboardOverrides);
  const device = await seedDevice(db, { renderMode: 'scheduled', ...deviceOverrides });
  const page = await seedPage(db, device.id, dashboard.id);
  return { dashboard, device, page };
}

/**
 * Inserts a render_cache row for a given (dashboard, device) target.
 *
 * `generatedAt` sets `generated_at`. Optional `extras` sets the Phase 3
 * `checked_at` (the primary cadence timestamp; falls back to `generated_at`
 * when null — Req 6.6) and whether the row is stale (1 = behind the current revisions).
 */
async function seedRenderCache(
  db: DbClient,
  dashboardId: number,
  deviceId: number,
  generatedAt: string,
  extras: { checkedAt?: string | null; stale?: number } = {},
) {
  await db.insert(schema.renderCache).values({
    dashboardId,
    deviceId,
    imageData: Buffer.from('fake-png'),
    dataHash: 'fake-hash',
    generatedAt,
    checkedAt: extras.checkedAt ?? null,
    // Fresh rows carry the current revisions (all 0 in a new test DB); a stale
    // row keeps the schema default stamps (-1), which never match.
    ...(extras.stale ? {} : { dashboardRev: 0 }),
  });
}

/** Creates a mock DashboardRenderer with a controllable renderNow. */
function createMockRenderer(
  renderNowImpl?: (dashboardId: number, deviceId: number) => Promise<Buffer | null>,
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
   * **Validates: Requirement 3.3**
   *
   * Dashboard due detection. In Phase 3 the 2nd param is the generalized
   * `intervalSeconds` (the caller passes
   * `max(refreshIntervalSeconds, minRenderIntervalSeconds)`).
   *
   * isDashboardDue SHALL return true if the target has no render_cache row
   * (lastGeneratedAt is null) or its generatedAt is an invalid date, or if the
   * elapsed time since generatedAt >= intervalSeconds; otherwise false.
   */

  it('returns true when lastGeneratedAt is null (never rendered)', () => {
    expect(isDashboardDue(null, 3600)).toBe(true);
  });

  it('returns true when lastGeneratedAt is an invalid date string', () => {
    expect(isDashboardDue('not-a-date', 3600)).toBe(true);
  });

  it('returns true when elapsed time >= intervalSeconds', () => {
    const now = new Date();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    expect(isDashboardDue(twoHoursAgo, 3600, now)).toBe(true);
  });

  it('returns true at exactly the interval boundary', () => {
    const now = new Date();
    const exactlyOneHourAgo = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isDashboardDue(exactlyOneHourAgo, 3600, now)).toBe(true);
  });

  it('returns false when recently rendered (elapsed < intervalSeconds)', () => {
    const now = new Date();
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    expect(isDashboardDue(fiveMinutesAgo, 3600, now)).toBe(false);
  });

  it('returns false just before the interval boundary', () => {
    const now = new Date();
    const almostOneHourAgo = new Date(now.getTime() - 3600 * 1000 + 1).toISOString();
    expect(isDashboardDue(almostOneHourAgo, 3600, now)).toBe(false);
  });

  it('uses the passed timestamp (checkedAt) as the age anchor', () => {
    const now = new Date();
    const checkedAt = new Date(now.getTime() - 100 * 1000).toISOString();
    // 100s elapsed, interval 3600 → not due.
    expect(isDashboardDue(checkedAt, 3600, now)).toBe(false);
    // 100s elapsed, interval 60 → due.
    expect(isDashboardDue(checkedAt, 60, now)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isTargetDue (pure function — the Req 8.1 Render_Check predicate)
// ---------------------------------------------------------------------------

describe('isTargetDue (Req 8.1)', () => {
  const REV = 0;
  const CURRENT = { dashboardRev: 0 };
  const BEHIND = { dashboardRev: -1 };
  /**
   * **Validates: Requirement 8.1**
   *
   * A scheduled (dashboard, device) target is due for a Render_Check WHEN:
   * there is no cache row, OR the row is stale, OR
   * `now − (checkedAt ?? generatedAt) ≥ intervalSeconds`. The caller passes
   * `intervalSeconds = max(Dashboard_Interval, Device_Floor)`.
   */

  const now = new Date();

  it('is due when the cache row is missing (null)', () => {
    expect(isTargetDue(null, REV, 3600, now)).toBe(true);
  });

  it('is due when the cache row is missing (undefined)', () => {
    expect(isTargetDue(undefined, REV, 3600, now)).toBe(true);
  });

  it('is due when the row is stale, even well within the cadence floor', () => {
    const justChecked = new Date(now.getTime() - 1_000).toISOString();
    // Age ~1s, interval 3600s → not due by age, but stale forces due.
    expect(
      isTargetDue({ ...BEHIND, checkedAt: justChecked, generatedAt: justChecked }, REV, 3600, now),
    ).toBe(true);
  });

  it('is due when checkedAt age >= interval', () => {
    const old = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isTargetDue({ ...CURRENT, checkedAt: old, generatedAt: old }, REV, 3600, now)).toBe(
      true,
    );
  });

  it('is not due when fresh and not stale', () => {
    const recent = new Date(now.getTime() - 60 * 1000).toISOString();
    expect(
      isTargetDue({ ...CURRENT, checkedAt: recent, generatedAt: recent }, REV, 3600, now),
    ).toBe(false);
  });

  it('falls back to generatedAt for the age when checkedAt is null (Req 6.6)', () => {
    const oldGenerated = new Date(now.getTime() - 4000 * 1000).toISOString();
    // checkedAt null → use generatedAt (4000s old) ≥ 3600 → due.
    expect(
      isTargetDue({ ...CURRENT, checkedAt: null, generatedAt: oldGenerated }, REV, 3600, now),
    ).toBe(true);

    const recentGenerated = new Date(now.getTime() - 60 * 1000).toISOString();
    // checkedAt null → use generatedAt (60s old) < 3600 → not due.
    expect(
      isTargetDue({ ...CURRENT, checkedAt: null, generatedAt: recentGenerated }, REV, 3600, now),
    ).toBe(false);
  });

  it('prefers checkedAt over generatedAt when both are present', () => {
    const oldGenerated = new Date(now.getTime() - 5000 * 1000).toISOString();
    const recentChecked = new Date(now.getTime() - 60 * 1000).toISOString();
    // generatedAt is old but checkedAt is recent → use checkedAt → not due.
    expect(
      isTargetDue(
        { ...CURRENT, checkedAt: recentChecked, generatedAt: oldGenerated },
        REV,
        3600,
        now,
      ),
    ).toBe(false);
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
  // tick() — scheduled device rendering behavior
  // -----------------------------------------------------------------------

  describe('tick()', () => {
    it('renders a scheduled device whose page target is due (Req 3.3)', async () => {
      // Scheduled device + page 0, no cache → due.
      const t = await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });

    it('renders once per due scheduled target across multiple devices', async () => {
      const t1 = await seedScheduledTarget(db, { name: 'Due 1', refreshIntervalSeconds: 3600 });
      const t2 = await seedScheduledTarget(db, { name: 'Due 2', refreshIntervalSeconds: 3600 });
      // Both targets have no cache → both due.

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      expect(renderer.renderNow).toHaveBeenCalledWith(t1.dashboard.id, t1.device.id);
      expect(renderer.renderNow).toHaveBeenCalledWith(t2.dashboard.id, t2.device.id);
    });

    it('skips a scheduled target that is not due (fresh cache)', async () => {
      const t1 = await seedScheduledTarget(db, { name: 'Due', refreshIntervalSeconds: 3600 });
      const t2 = await seedScheduledTarget(db, { name: 'Not Due', refreshIntervalSeconds: 3600 });

      // t1: no cache row → due. t2: just rendered → not due.
      await seedRenderCache(db, t2.dashboard.id, t2.device.id, new Date().toISOString());

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t1.dashboard.id, t1.device.id);
    });

    it('returns 0 when no devices exist', async () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('skips a target whose cache row was written after the tick started', async () => {
      // Both targets are cold when the tick begins. While the scheduler renders
      // the first one, the second gets its first image from another path (a
      // device fetching /image renders on a cache miss). The tick must see that
      // fresh row instead of rendering the second target again.
      const t1 = await seedScheduledTarget(db, { name: 'First', refreshIntervalSeconds: 3600 });
      const t2 = await seedScheduledTarget(db, { name: 'Second', refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer(async (dashboardId) => {
        if (dashboardId === t1.dashboard.id) {
          await seedRenderCache(db, t2.dashboard.id, t2.device.id, new Date().toISOString(), {
            checkedAt: new Date().toISOString(),
          });
        }
        return Buffer.from('ok');
      });
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t1.dashboard.id, t1.device.id);
    });

    it('still renders a target whose row was marked stale after the tick started', async () => {
      // The fresh read must not hide an edit that arrives mid-tick.
      const t1 = await seedScheduledTarget(db, { name: 'First', refreshIntervalSeconds: 3600 });
      const t2 = await seedScheduledTarget(db, { name: 'Second', refreshIntervalSeconds: 3600 });
      await seedRenderCache(db, t2.dashboard.id, t2.device.id, new Date().toISOString(), {
        checkedAt: new Date().toISOString(),
      });

      const renderer = createMockRenderer(async (dashboardId) => {
        if (dashboardId === t1.dashboard.id) {
          bumpRevisionForDashboards(db, [t2.dashboard.id]);
        }
        return Buffer.from('ok');
      });
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledWith(t2.dashboard.id, t2.device.id);
    });

    it('returns 0 when all scheduled targets are not due', async () => {
      const t1 = await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });
      const t2 = await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });

      await seedRenderCache(db, t1.dashboard.id, t1.device.id, new Date().toISOString());
      await seedRenderCache(db, t2.dashboard.id, t2.device.id, new Date().toISOString());

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Restore_Gate: tick() is a no-op while a restore is applying (Req 9.1)
  // -----------------------------------------------------------------------

  describe('Restore_Gate quiesce (Req 9.1)', () => {
    /**
     * **Validates: Requirements 9.1, 15.1**
     *
     * Part of the gate property: *While the Restore_Gate is active, no
     * scheduled render occurs.* When an active gate is injected, `tick()` SHALL
     * early-return `0` before touching the database or the renderer — even for
     * a target that would otherwise be due (no cache row = strongest due
     * signal). When the gate is inactive, or no gate is injected (backward
     * compatible), the tick behaves normally.
     */

    it('renders nothing while an active gate is injected, even for a due target', async () => {
      // A scheduled, due target (no cache row) that WOULD render if the gate
      // were inactive.
      await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
        restoreGate: { isActive: true },
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('renders the due target when the injected gate is inactive', async () => {
      const t = await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
        restoreGate: { isActive: false },
      });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });

    it('resumes rendering once a previously-active gate is lifted', async () => {
      const t = await seedScheduledTarget(db, { refreshIntervalSeconds: 3600 });

      // A mutable gate the test flips mid-run, mirroring the orchestrator's
      // begin()/end() lifecycle.
      const gate = { isActive: true };
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({
        db,
        renderer,
        intervalMs: 60_000,
        restoreGate: gate,
      });

      // Active → no-op.
      expect(await scheduler.tick()).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();

      // Lifted → the still-due target renders.
      gate.isActive = false;
      expect(await scheduler.tick()).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });
  });

  // -----------------------------------------------------------------------
  // Lazy devices are NEVER rendered by the scheduler (Req 3.3.2)
  // -----------------------------------------------------------------------

  describe('lazy devices are never rendered (Req 3.3.2)', () => {
    /**
     * **Validates: Requirements 3.3.2**
     *
     * A device with `renderMode === 'lazy'` is served on-demand by the image
     * endpoint and SHALL NOT be rendered by the periodic scheduler — even when
     * its page target has no cache (missing/stale), the strongest "due" signal.
     */

    it('does not render a lazy device even when its target has no cache', async () => {
      const dashboard = await seedDashboard(db, { refreshIntervalSeconds: 3600 });
      const device = await seedDevice(db, { renderMode: 'lazy' });
      await seedPage(db, device.id, dashboard.id);
      // No cache row → would be due if it were scheduled.

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('renders only the scheduled device when a scheduled and a lazy device coexist', async () => {
      const scheduled = await seedScheduledTarget(db, { name: 'Scheduled dash' });

      const lazyDash = await seedDashboard(db, { name: 'Lazy dash' });
      const lazyDevice = await seedDevice(db, { renderMode: 'lazy' });
      await seedPage(db, lazyDevice.id, lazyDash.id);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(scheduled.dashboard.id, scheduled.device.id);
      expect(renderer.renderNow).not.toHaveBeenCalledWith(lazyDash.id, lazyDevice.id);
    });
  });

  // -----------------------------------------------------------------------
  // Orphaned dashboards are never rendered (Req 3.3.1)
  // -----------------------------------------------------------------------

  describe('orphaned dashboards are never rendered (Req 3.3.1)', () => {
    /**
     * **Validates: Requirements 3.3.1**
     *
     * A dashboard that no scheduled device's active page points at is NOT a
     * render target and SHALL never be rendered by the scheduler.
     */

    it('does not render a dashboard with no device page referencing it', async () => {
      // Dashboard exists but no device_pages row references it → orphan.
      await seedDashboard(db, { refreshIntervalSeconds: 3600 });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('does not render a dashboard referenced only by a lazy device', async () => {
      // The only reference to this dashboard is through a lazy device's page,
      // so it is effectively orphaned from the scheduler's perspective.
      const dashboard = await seedDashboard(db, { name: 'Lazy-only dash' });
      const lazyDevice = await seedDevice(db, { renderMode: 'lazy' });
      await seedPage(db, lazyDevice.id, dashboard.id);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Only the currently-active dashboard per page is rendered (Req 3.3.1)
  // -----------------------------------------------------------------------

  describe('only the currently-active dashboard per page is rendered (Req 3.3.1)', () => {
    /**
     * **Validates: Requirements 3.3.1**
     *
     * When a page has a schedule that makes dashboard A active now while the
     * page default is a different dashboard B, the scheduler SHALL render only
     * A (the currently-active dashboard), never B.
     *
     * The scheduler uses `new Date()` internally; the schedule here covers the
     * whole day (startTime/endTime null, every day), so A is ALWAYS the active
     * dashboard regardless of wall-clock time — deterministic without clock
     * games.
     */

    it('renders the active scheduled dashboard A, not the page default B', async () => {
      const dashA = await seedDashboard(db, { name: 'Scheduled A' });
      const dashB = await seedDashboard(db, { name: 'Default B' });
      const device = await seedDevice(db, { renderMode: 'scheduled' });
      // Page default is B.
      const page = await seedPage(db, device.id, dashB.id);

      // Always-active schedule pointing at A (null day/time window = every day,
      // all day), higher priority wins over the default fallback.
      await db.insert(schema.schedules).values({
        pageId: page.id,
        dashboardId: dashA.id,
        daysOfWeek: null,
        startTime: null,
        endTime: null,
        priority: 10,
        isActive: 1,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(dashA.id, device.id);
      expect(renderer.renderNow).not.toHaveBeenCalledWith(dashB.id, device.id);
    });
  });

  // -----------------------------------------------------------------------
  // Floor + refresh interval dueness: max() governs (Req 3.3)
  // -----------------------------------------------------------------------

  describe('dueness uses max(refreshIntervalSeconds, minRenderIntervalSeconds) (Req 3.3)', () => {
    /**
     * **Validates: Requirements 3.3**
     *
     * The effective cadence is the larger of the dashboard's
     * `refreshIntervalSeconds` and the device's `minRenderIntervalSeconds`.
     */

    it('refresh interval larger than floor: cache age between the two → not due', async () => {
      // floor=300, refresh=900 → effective=900. Age 600 < 900 → not due.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const sixHundredSecAgo = new Date(Date.now() - 600 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, sixHundredSecAgo);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('refresh interval larger than floor: cache age past the max → due', async () => {
      // floor=300, refresh=900 → effective=900. Age 1000 >= 900 → due.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const thousandSecAgo = new Date(Date.now() - 1000 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, thousandSecAgo);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });

    it('floor larger than refresh interval: age below the floor → not due', async () => {
      // floor=3600, refresh=300 → effective=3600. Age 600 < 3600 → not due.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 300 },
        { minRenderIntervalSeconds: 3600 },
      );
      const sixHundredSecAgo = new Date(Date.now() - 600 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, sixHundredSecAgo, {
        checkedAt: sixHundredSecAgo,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Stale flag + checked_at cadence (Req 8.1, 6.6)
  // -----------------------------------------------------------------------

  describe('stale flag and checked_at cadence (Req 8.1, 6.6)', () => {
    /**
     * **Validates: Requirements 8.1, 6.6**
     *
     * The scheduler's Render_Check predicate is: no cache row OR stale OR
     * age(checkedAt ?? generatedAt) >= max(Dashboard_Interval, Device_Floor).
     */

    it('renders a stale target even when its checked_at age is well within the floor', async () => {
      // Big effective cadence (3600) with a very recent checked_at → not due by
      // age, but stale forces a Render_Check.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 3600 },
        { minRenderIntervalSeconds: 3600 },
      );
      const justChecked = new Date(Date.now() - 1_000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, justChecked, {
        checkedAt: justChecked,
        stale: 1,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });

    it('does NOT render a fresh, non-stale target (checked_at recent)', async () => {
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const recent = new Date(Date.now() - 60 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, recent, {
        checkedAt: recent,
        stale: 0,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('uses checked_at for the age, not generated_at, when both exist', async () => {
      // generated_at is far in the past (would be due) but checked_at is recent
      // (not due) → the scheduler must honor checked_at and skip.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const oldGenerated = new Date(Date.now() - 5000 * 1000).toISOString();
      const recentChecked = new Date(Date.now() - 60 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, oldGenerated, {
        checkedAt: recentChecked,
        stale: 0,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });

    it('falls back to generated_at when checked_at is null (Req 6.6) — due when old', async () => {
      // checked_at null, generated_at old enough to be due.
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const oldGenerated = new Date(Date.now() - 1000 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, oldGenerated, {
        checkedAt: null,
        stale: 0,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(1);
      expect(renderer.renderNow).toHaveBeenCalledWith(t.dashboard.id, t.device.id);
    });

    it('falls back to generated_at when checked_at is null (Req 6.6) — not due when recent', async () => {
      const t = await seedScheduledTarget(
        db,
        { refreshIntervalSeconds: 900 },
        { minRenderIntervalSeconds: 300 },
      );
      const recentGenerated = new Date(Date.now() - 60 * 1000).toISOString();
      await seedRenderCache(db, t.dashboard.id, t.device.id, recentGenerated, {
        checkedAt: null,
        stale: 0,
      });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const rendered = await scheduler.tick();
      expect(rendered).toBe(0);
      expect(renderer.renderNow).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Property 5: Per-target failure isolation (Req 3.3.3)
  // -----------------------------------------------------------------------

  describe('Property 5: Per-target failure isolation (Req 3.3.3)', () => {
    /**
     * **Validates: Requirements 3.3.3**
     *
     * For any tick() evaluating a set of due scheduled targets where one
     * target's renderNow call throws or rejects, every other due target in that
     * same tick SHALL still have renderNow invoked, and tick() SHALL NOT throw.
     */

    it('one target render failure does not block others in the same tick', async () => {
      const t1 = await seedScheduledTarget(db, { name: 'Fails' });
      const t2 = await seedScheduledTarget(db, { name: 'Succeeds' });
      // Both due (no cache rows).

      const renderer = createMockRenderer(async (dashboardId: number) => {
        if (dashboardId === t1.dashboard.id) {
          throw new Error('render service exploded');
        }
        return Buffer.from('ok');
      });

      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      // tick should NOT throw, even though t1's render fails.
      const rendered = await scheduler.tick();

      // Both targets were attempted (both due).
      expect(rendered).toBe(2);
      expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      expect(renderer.renderNow).toHaveBeenCalledWith(t1.dashboard.id, t1.device.id);
      expect(renderer.renderNow).toHaveBeenCalledWith(t2.dashboard.id, t2.device.id);
    });

    it('all failures still returns the count of due targets attempted', async () => {
      await seedScheduledTarget(db, { name: 'Fails A' });
      await seedScheduledTarget(db, { name: 'Fails B' });

      const renderer = createMockRenderer(async () => {
        throw new Error('everything broke');
      });

      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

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
      await seedScheduledTarget(db, { name: 'Due Dashboard' });

      let resolveRender!: (buf: Buffer) => void;
      const renderer = createMockRenderer(
        () =>
          new Promise<Buffer>((resolve) => {
            resolveRender = resolve;
          }),
      );

      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      // Start first tick — it will block inside renderNow.
      const tick1Promise = scheduler.tick();

      // Wait for tick1 to enter its loop and call renderNow.
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      // Second tick should return 0 immediately (overlap guard).
      const tick2Result = await scheduler.tick();
      expect(tick2Result).toBe(0);

      // Clean up: resolve the blocked render so tick1 completes.
      resolveRender(Buffer.from('ok'));
      const tick1Result = await tick1Promise;
      expect(tick1Result).toBe(1);

      vi.useFakeTimers(); // restore for afterEach
    });

    it('after first tick completes, a new tick proceeds normally', async () => {
      const target = await seedScheduledTarget(db, { name: 'Dashboard' });

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      const first = await scheduler.tick();
      expect(first).toBe(1);

      // Seed fresh cache so the second tick sees it as not-due (this confirms
      // the second tick actually ran its evaluation).
      await seedRenderCache(db, target.dashboard.id, target.device.id, new Date().toISOString());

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
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      expect(scheduler.isRunning).toBe(false);
    });

    it('isRunning becomes true after start, false after stop', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      scheduler.start();
      expect(scheduler.isRunning).toBe(true);

      scheduler.stop();
      expect(scheduler.isRunning).toBe(false);
    });

    it('start() fires an immediate first tick', async () => {
      await seedScheduledTarget(db);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      scheduler.start();

      // The immediate tick is fire-and-forget (void this.tick()), so wait.
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      scheduler.stop();
    });

    it('calling start() twice does not create duplicate intervals', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      scheduler.start();
      scheduler.start(); // should be a no-op

      expect(scheduler.isRunning).toBe(true);
      scheduler.stop();
    });

    it('stop() is safe to call when already stopped', () => {
      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });

      // Should not throw.
      scheduler.stop();
      scheduler.stop();
      expect(scheduler.isRunning).toBe(false);
    });

    it('periodic ticks fire at the configured interval', async () => {
      await seedScheduledTarget(db);

      const renderer = createMockRenderer();
      const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 30_000 });

      scheduler.start();

      // Immediate tick fires first.
      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(1);
      });

      // Advance time by 30 seconds — another tick should fire.
      vi.advanceTimersByTime(30_000);

      await vi.waitFor(() => {
        expect(renderer.renderNow).toHaveBeenCalledTimes(2);
      });

      scheduler.stop();
    });
  });

  // -----------------------------------------------------------------------
  // PROPERTY (fast-check): scheduler render-target selection
  // -----------------------------------------------------------------------

  describe('Property: scheduler renders exactly the eligible target set', () => {
    /**
     * **Validates: Requirements 3.3.1, 3.3.2, 3.3.3**
     *
     * Given a random mix of devices (random renderMode lazy/scheduled), each
     * with a page 0 pointing at a dashboard drawn from a small pool (some
     * dashboards left unreferenced = orphans) and a random render-cache age,
     * one tick() SHALL invoke renderNow for EXACTLY the set of
     * (dashboardId, deviceId) pairs that are:
     *   (a) owned by a SCHEDULED device,
     *   (b) the page's currently-active dashboard (= the page default here,
     *       since no schedules are seeded → the default is always active), and
     *   (c) due by the max(refreshIntervalSeconds, minRenderIntervalSeconds)
     *       rule against the cache age.
     *
     * Lazy-device targets and orphan dashboards must NEVER appear.
     *
     * No clock games are needed: with no schedules, "currently active" is the
     * page default, so the expected set is a pure function of the seeded data
     * and the real `now` captured at tick time (which we mirror below).
     */

    // Fresh timers for the property body (DB + async work, no fake timers).
    beforeEach(() => {
      vi.useRealTimers();
    });
    afterEach(() => {
      vi.useFakeTimers();
    });

    it('only scheduled, active, due targets are rendered (orphans/lazy never)', async () => {
      const deviceArb = fc.record({
        renderMode: fc.constantFrom('lazy', 'scheduled'),
        minRenderIntervalSeconds: fc.constantFrom(300, 900, 3600),
        // Index into the dashboard pool that this device's page points at.
        dashIndex: fc.integer({ min: 0, max: 3 }),
        // Cache age in seconds; null = no cache row (always due). Chosen to
        // straddle the interval choices below so dueness varies.
        cacheAgeSeconds: fc.option(fc.constantFrom(60, 600, 1200, 4000), { nil: null }),
      });

      const dashRefreshArb = fc.constantFrom(300, 900, 1800);

      await fc.assert(
        fc.asyncProperty(
          // Refresh interval per dashboard in the pool of 4.
          fc.array(dashRefreshArb, { minLength: 4, maxLength: 4 }),
          // 1..6 devices, each with its own page target.
          fc.array(deviceArb, { minLength: 1, maxLength: 6 }),
          async (dashRefreshes, deviceSpecs) => {
            // Isolate DB state per run.
            await db.delete(schema.renderCache);
            await db.delete(schema.schedules);
            await db.delete(schema.devicePages);
            await db.delete(schema.devices);
            await db.delete(schema.dashboards);

            // Seed the dashboard pool (4). Not all are referenced → orphans.
            const dashIds: number[] = [];
            for (let i = 0; i < 4; i += 1) {
              const d = await seedDashboard(db, {
                name: `Dash ${i}`,
                refreshIntervalSeconds: dashRefreshes[i]!,
              });
              dashIds.push(d.id);
            }

            // Capture `now` right before tick so our dueness mirror matches the
            // scheduler's internal `new Date()` closely (seconds granularity).
            const now = Date.now();

            const expected = new Set<string>();

            for (const spec of deviceSpecs) {
              const device = await seedDevice(db, {
                renderMode: spec.renderMode,
                minRenderIntervalSeconds: spec.minRenderIntervalSeconds,
              });
              const dashId = dashIds[spec.dashIndex]!;
              await seedPage(db, device.id, dashId);

              let lastGeneratedAt: string | null = null;
              if (spec.cacheAgeSeconds !== null) {
                lastGeneratedAt = new Date(now - spec.cacheAgeSeconds * 1000).toISOString();
                await seedRenderCache(db, dashId, device.id, lastGeneratedAt);
              }

              // Mirror the eligibility rule.
              if (spec.renderMode !== 'scheduled') continue; // lazy never renders
              const refresh = dashRefreshes[spec.dashIndex]!;
              const effective = Math.max(refresh, spec.minRenderIntervalSeconds);
              const due = isDashboardDue(lastGeneratedAt, effective, new Date(now));
              if (due) {
                expected.add(`${dashId}:${device.id}`);
              }
            }

            // Record every (dashboardId, deviceId) renderNow was called with.
            const calls = new Set<string>();
            const renderer = createMockRenderer(async (dashboardId, deviceId) => {
              calls.add(`${dashboardId}:${deviceId}`);
              return Buffer.from('ok');
            });

            const scheduler = new DashboardScheduler({ db, renderer, intervalMs: 60_000 });
            await scheduler.tick();

            // The rendered set is EXACTLY the eligible set — no orphans, no
            // lazy-device targets, no not-due targets.
            expect([...calls].sort()).toEqual([...expected].sort());
          },
        ),
        { numRuns: 40 },
      );
    });
  });
});
