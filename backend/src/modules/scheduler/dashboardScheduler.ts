/**
 * Dashboard render scheduler (Requirements 3.3, 9.4, 9.5).
 *
 * Phase 3: the periodic tick is DEVICE-DRIVEN and pre-warms only
 * SCHEDULED-mode devices. Lazy-mode devices are served on demand by the image
 * endpoint and are NEVER rendered by this loop (Req 3.3.2). For each scheduled
 * device the tick walks that device's pages, resolves each page's
 * CURRENTLY-ACTIVE dashboard via `resolveDashboardForPage`, and renders only
 * those (dashboard, device) targets. A dashboard that is not reachable through
 * a scheduled device's active page is never rendered — this is the "no more
 * rendering orphaned dashboards" cleanup (Req 3.3.1).
 *
 * Dueness combines two intervals against the per-target `render_cache.generatedAt`:
 * the dashboard's `refreshIntervalSeconds` (freshness target — how often the
 * dashboard wants to be re-rendered) and the device's `minRenderIntervalSeconds`
 * (per-device floor — the shortest cadence at which a scheduled device may be
 * re-warmed). A scheduled target is due when its cache row is missing OR its age
 * is at least `max(refreshIntervalSeconds, minRenderIntervalSeconds)`: the floor
 * guarantees we never pre-warm more often than the device permits, while a
 * larger dashboard refresh interval still governs when it genuinely wants a
 * fresh render (design.md Phase 3 §3.3 — "Dueness combines the dashboard's
 * refreshIntervalSeconds (freshness target) with the device's
 * minRenderIntervalSeconds (floor)").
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
import { eq } from 'drizzle-orm';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import type { RestoreGateLike } from '../backup/routes.js';
import { resolveDashboardForPage } from './scheduleResolution.js';

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/**
 * Determines whether a target is due for a periodic render.
 *
 * A target is due when:
 * - It has never been rendered (`lastGeneratedAt` is null/undefined), OR
 * - The elapsed time since `lastGeneratedAt` >= `intervalSeconds`.
 *
 * The caller chooses `intervalSeconds`. In Phase 3 the scheduler passes the
 * effective cadence `max(dashboard.refreshIntervalSeconds, device.minRenderIntervalSeconds)`
 * so the per-device floor is respected while the dashboard's own refresh target
 * still governs when it is longer than the floor.
 *
 * Requirement 9.4: `render_cache.generatedAt` is the sole timestamp used.
 * Requirement 9.5: no additional "last checked" column introduced.
 */
export function isDashboardDue(
  lastGeneratedAt: string | null,
  intervalSeconds: number,
  now: Date = new Date(),
): boolean {
  if (!lastGeneratedAt) {
    // Never rendered — immediately due
    return true;
  }

  const generatedTime = new Date(lastGeneratedAt).getTime();
  if (isNaN(generatedTime)) {
    // Invalid date — treat as never rendered
    return true;
  }

  const elapsedMs = now.getTime() - generatedTime;
  const intervalMs = intervalSeconds * 1000;
  return elapsedMs >= intervalMs;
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
   * 3. A target is due when its `render_cache` row (keyed by (dashboardId,
   *    deviceId)) is missing OR its age >= `max(refreshIntervalSeconds,
   *    minRenderIntervalSeconds)` — the dashboard's freshness target floored by
   *    the device's minimum render interval (design.md Phase 3 §3.3).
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

      // Load all render_cache rows so we can look up generatedAt per
      // (dashboardId, deviceId) target.
      const cacheRows = await this.db.select().from(schema.renderCache);
      const cacheByTarget = new Map(
        cacheRows.map((row) => [`${row.dashboardId}:${row.deviceId}`, row]),
      );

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

          // Step 3: dueness combines the dashboard's refresh target with the
          // device's minimum-render-interval floor. The effective cadence is
          // the larger of the two: never pre-warm faster than the device floor,
          // but honor a longer dashboard refresh interval when it exceeds the
          // floor (design.md Phase 3 §3.3).
          const effectiveIntervalSeconds = Math.max(
            dashboard.refreshIntervalSeconds,
            device.minRenderIntervalSeconds,
          );

          const cacheRow = cacheByTarget.get(`${dashboardId}:${device.id}`);
          const lastGeneratedAt = cacheRow?.generatedAt ?? null;

          if (!isDashboardDue(lastGeneratedAt, effectiveIntervalSeconds, now)) {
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
