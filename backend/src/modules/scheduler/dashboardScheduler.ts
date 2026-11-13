/**
 * Dashboard render scheduler (Requirements 8.1, 8.3; 3.3).
 *
 * Phase 3: the periodic tick is DEVICE-DRIVEN and pre-warms only
 * SCHEDULED-mode devices. Lazy-mode devices are served on demand by the image
 * endpoint and are NEVER rendered by this loop (Req 3.3.2). For each scheduled
 * device the tick walks that device's pages, resolves each page's
 * CURRENTLY-ACTIVE dashboard via `resolveDashboardForPage`, and runs a
 * Render_Check for only those (dashboard, device) targets. A dashboard that is
 * not reachable through a scheduled device's active page is never rendered —
 * this is the "no more rendering orphaned dashboards" cleanup (Req 3.3.1).
 *
 * Dueness (Req 8.1) runs a Render_Check for a scheduled target WHEN:
 * - there is no `render_cache` row (never rendered), OR
 * - the row is stale (an edit bumped the dashboard revision it was not built from — fires even within the cadence floor;
 *   Req 5.1–5.3), OR
 * - `now − checkedAt ≥ max(Dashboard_Interval, Device_Floor)` — the age of the
 *   last Render_Check against the effective cadence.
 *
 * `Dashboard_Interval` is the dashboard's `refreshIntervalSeconds` (freshness
 * target — how often the dashboard wants to be re-rendered); `Device_Floor` is
 * the device's `minRenderIntervalSeconds` (the shortest cadence at which a
 * scheduled device may be re-warmed). The effective cadence is the larger of
 * the two: the floor guarantees we never pre-warm more often than the device
 * permits, while a longer dashboard refresh interval still governs when it
 * exceeds the floor. The age uses `checked_at`, falling back to `generated_at`
 * when `checked_at` is null (Req 6.6).
 *
 * Rendering goes through `renderer.renderNow(dashboardId, deviceId)`, whose
 * in-flight guard coalesces duplicate concurrent renders of the same target
 * (Req 3.3 coalescing). A per-target try/catch isolates failures so one target's
 * render error never stops the others (Property 5 / Req 3.3.3). An overlap guard
 * prevents a slow tick from spawning a concurrent second tick.
 *
 * Reuses the existing `SCHEDULER_INTERVAL_MS` env var (default 60 000 ms).
 */

import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { and, eq } from 'drizzle-orm';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { isStale, readRevision } from '../render/revisions.js';
import type { RestoreGateLike } from '../backup/routes.js';
import { resolveDashboardForPage } from './scheduleResolution.js';

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/**
 * Age-based due predicate for a periodic Render_Check.
 *
 * A target is due by age when:
 * - It has never been checked/rendered (`lastCheckedAt` is null/undefined), OR
 * - `lastCheckedAt` is an unparseable timestamp (treated as never checked), OR
 * - The elapsed time since `lastCheckedAt` >= `intervalSeconds`.
 *
 * The caller chooses `intervalSeconds`. The scheduler passes the effective
 * cadence `max(Dashboard_Interval, Device_Floor)` so the per-device floor is
 * respected while the dashboard's own refresh target still governs when it is
 * longer than the floor.
 *
 * `lastCheckedAt` is `render_cache.checkedAt` with a fallback to `generatedAt`
 * when `checkedAt` is null (Req 6.6). The stale flag is handled by the caller
 * (`isTargetDue`), not here: a stale row is due regardless of age (Req 8.1).
 */
export function isDashboardDue(
  lastCheckedAt: string | null,
  intervalSeconds: number,
  now: Date = new Date(),
): boolean {
  if (!lastCheckedAt) {
    // Never checked — immediately due
    return true;
  }

  const checkedTime = new Date(lastCheckedAt).getTime();
  if (isNaN(checkedTime)) {
    // Invalid date — treat as never checked
    return true;
  }

  const elapsedMs = now.getTime() - checkedTime;
  const intervalMs = intervalSeconds * 1000;
  return elapsedMs >= intervalMs;
}

/**
 * The scheduled-target Render_Check predicate (Req 8.1).
 *
 * A scheduled (dashboard, device) target is due when:
 * - there is no cache row (`cacheRow` is null/undefined — never rendered), OR
 * - the row is stale (an edit bumped the dashboard revision it was not built from — fires even within the cadence floor;
 *   Req 5.1–5.3), OR
 * - its age is due: `now − (checkedAt ?? generatedAt) ≥ intervalSeconds`
 *   (Req 6.6 fallback), where `intervalSeconds = max(Dashboard_Interval,
 *   Device_Floor)`.
 *
 * This mirrors the lazy image endpoint's `cacheIsStale()` predicate, differing
 * only in the cadence passed in (the scheduler uses `max(D, F)`; lazy uses the
 * floor alone).
 */
export function isTargetDue(
  cacheRow:
    | Pick<typeof schema.renderCache.$inferSelect, 'dashboardRev' | 'checkedAt' | 'generatedAt'>
    | null
    | undefined,
  revision: number,
  intervalSeconds: number,
  now: Date = new Date(),
): boolean {
  if (!cacheRow) {
    return true;
  }
  if (isStale(cacheRow, revision)) {
    return true;
  }
  return isDashboardDue(cacheRow.checkedAt ?? cacheRow.generatedAt, intervalSeconds, now);
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export interface DashboardSchedulerOptions {
  db: DbClient;
  renderer: DashboardRenderer;
  /** Tick interval in ms. Defaults to 60 000 (reuses SCHEDULER_INTERVAL_MS). */
  intervalMs?: number;
  logger?: Logger;
  /**
   * Optional Restore_Gate. When present and active, `tick()` early-returns `0`
   * so no scheduled render runs during a restore (Req 9.1). Absent in existing
   * tests — the scheduler behaves unchanged when it is not provided (backward
   * compatible).
   */
  restoreGate?: RestoreGateLike;
}

export class DashboardScheduler {
  private readonly db: DbClient;
  private readonly renderer: DashboardRenderer;
  private readonly intervalMs: number;
  private readonly logger?: Logger;
  private readonly restoreGate?: RestoreGateLike;

  private timer: ReturnType<typeof setInterval> | null = null;

  /** Overlap guard — prevents a new tick from starting while one is running. */
  private ticking = false;

  constructor(options: DashboardSchedulerOptions) {
    this.db = options.db;
    this.renderer = options.renderer;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.logger = options.logger;
    this.restoreGate = options.restoreGate;
  }

  /** Starts the periodic scheduler. Fires an immediate first tick. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    // Immediate first tick
    void this.tick();
  }

  /** Stops the scheduler. Does not cancel an in-progress tick. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** True if the scheduler timer is active. */
  get isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Runs one device-driven tick (Phase 3, Req 3.3):
   *
   * 1. Load only devices with `renderMode === 'scheduled'`. Lazy devices are
   *    served on-demand by the image endpoint and are skipped entirely here —
   *    the scheduler never renders a lazy device (Req 3.3.2).
   * 2. For each scheduled device, iterate its `device_pages`. For each page,
   *    resolve the CURRENTLY-ACTIVE dashboard via `resolveDashboardForPage`
   *    (a page resolves to exactly one active dashboard at `now`). Only that
   *    active dashboard is a render target — non-active and orphaned dashboards
   *    are never pre-rendered (Req 3.3.1).
   * 3. A target is due (Req 8.1) when its `render_cache` row (keyed by
   *    (dashboardId, deviceId)) is missing OR the row is stale OR its age
   *    (`checkedAt ?? generatedAt`) >= `max(refreshIntervalSeconds,
   *    minRenderIntervalSeconds)` — the dashboard's freshness target floored by
   *    the device's minimum render interval.
   * 4. Due targets are rendered via `renderer.renderNow(dashboardId, deviceId)`,
   *    whose in-flight guard coalesces duplicate concurrent renders.
   * 5. Each render is wrapped in its own try/catch so one target's failure does
   *    not stop the others (Property 5 / Req 3.3.3).
   *
   * Returns the count of (dashboard, device) targets that were due and had
   * `renderNow` invoked (regardless of whether the render itself succeeded).
   *
   * If a tick is already running, returns 0 immediately (overlap guard).
   *
   * While a restore is in progress the injected Restore_Gate is active and the
   * tick is a no-op — it returns 0 before touching the database so no scheduled
   * render runs during a restore (Req 9.1). When no gate is injected this guard
   * is skipped and behavior is unchanged (backward compatible).
   */
  async tick(): Promise<number> {
    if (this.restoreGate?.isActive) {
      return 0;
    }

    if (this.ticking) {
      return 0;
    }

    this.ticking = true;
    let renderedCount = 0;

    try {
      // Read the user-configured timezone once for schedule resolution.
      const settingsRow = await this.db.query.settings.findFirst();
      const timezone = settingsRow?.timezone ?? 'UTC';

      // Load all dashboards so we can resolve each one's refresh interval.
      const allDashboards = await this.db.select().from(schema.dashboards);
      const dashboardById = new Map(allDashboards.map((d) => [d.id, d]));

      // Step 1: load ONLY scheduled-mode devices. Lazy devices are never
      // rendered by the scheduler (Req 3.3.2) — the image endpoint serves them
      // on demand.
      const scheduledDevices = await this.db
        .select()
        .from(schema.devices)
        .where(eq(schema.devices.renderMode, 'scheduled'));

      // Load all device pages, grouped by device, so we can walk each
      // scheduled device's pages.
      const allPages = await this.db.select().from(schema.devicePages);
      const pagesByDevice = new Map<number, typeof allPages>();
      for (const page of allPages) {
        const list = pagesByDevice.get(page.deviceId);
        if (list) {
          list.push(page);
        } else {
          pagesByDevice.set(page.deviceId, [page]);
        }
      }

      const now = new Date();

      for (const device of scheduledDevices) {
        const pages = pagesByDevice.get(device.id) ?? [];

        for (const page of pages) {
          // Step 2: resolve the page's CURRENTLY-ACTIVE dashboard for `now`.
          // null means the page is missing (can't happen while iterating
          // existing pages), so skip defensively.
          const dashboardId = await resolveDashboardForPage(
            this.db,
            device.id,
            page.pageOrder,
            now,
            timezone,
          );
          if (dashboardId == null) {
            continue;
          }

          const dashboard = dashboardById.get(dashboardId);
          if (!dashboard) {
            continue;
          }

          // Step 3: run a Render_Check when the target is due (Req 8.1). Due =
          // no cache row OR stale OR age(checkedAt ?? generatedAt) >= the
          // effective cadence. The effective cadence combines the dashboard's
          // refresh target with the device's minimum-render-interval floor: the
          // larger of the two — never pre-warm faster than the device floor,
          // but honor a longer dashboard refresh interval when it exceeds the
          // floor.
          const effectiveIntervalSeconds = Math.max(
            dashboard.refreshIntervalSeconds,
            device.minRenderIntervalSeconds,
          );

          // Read the cache row right before deciding, not once per tick: the
          // targets are rendered one after another, so a tick can run for a
          // while. Meanwhile another path (a device fetching /image on a cache
          // miss, a manual refresh) may have rendered this target, or an edit
          // may have bumped a revision. A row read at the start of the tick would
          // render the first case twice and miss the second until the next tick.
          const cacheRow = await this.db.query.renderCache.findFirst({
            where: and(
              eq(schema.renderCache.dashboardId, dashboardId),
              eq(schema.renderCache.deviceId, device.id),
            ),
          });

          // Current revision is read after the row (synchronously): an edit in
          // between only makes the row look behind, which costs one render.
          const revision = readRevision(this.db, dashboardId);
          // Age against the moment of the decision, for the same reason.
          if (!isTargetDue(cacheRow, revision, effectiveIntervalSeconds, new Date())) {
            continue;
          }

          // Step 4 + 5: due — render with coalescing (renderNow's in-flight
          // guard) and per-target error isolation (Property 5 / Req 3.3.3).
          renderedCount++;
          try {
            await this.renderer.renderNow(dashboardId, device.id);
          } catch (err) {
            this.logger?.error(
              `Dashboard ${dashboardId} render failed for device ${device.id} during scheduler tick: ${err}`,
            );
            // Continue to next target — do NOT rethrow
          }
        }
      }
    } catch (err) {
      this.logger?.error(`Scheduler tick failed unexpectedly: ${err}`);
    } finally {
      this.ticking = false;
    }

    return renderedCount;
  }
}
