/**
 * Dashboard render scheduler (Requirements 9.4, 9.5).
 *
 * A periodic tick evaluates which
 * dashboards are due for a re-render (based on `render_cache.generatedAt`
 * vs each dashboard's `refreshIntervalSeconds`) and calls
 * `DashboardRenderer.renderNow()` for each. Per-dashboard try/catch
 * ensures one failure doesn't stop the rest (Property 5). An overlap
 * guard prevents a slow tick from spawning a concurrent second tick.
 *
 * Reuses the existing `SCHEDULER_INTERVAL_MS` env var (default 60 000 ms).
 */

import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { resolveDashboardForPage } from './scheduleResolution.js';

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/**
 * Determines whether a dashboard is due for a periodic render.
 *
 * A dashboard is due when:
 * - It has never been rendered (`lastGeneratedAt` is null/undefined), OR
 * - The elapsed time since `lastGeneratedAt` >= `refreshIntervalSeconds`.
 *
 * Requirement 9.4: `render_cache.generatedAt` is the sole timestamp used.
 * Requirement 9.5: no additional "last checked" column introduced.
 */
export function isDashboardDue(
  lastGeneratedAt: string | null,
  refreshIntervalSeconds: number,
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
  const intervalMs = refreshIntervalSeconds * 1000;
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
}

export class DashboardScheduler {
  private readonly db: DbClient;
  private readonly renderer: DashboardRenderer;
  private readonly intervalMs: number;
  private readonly logger?: Logger;

  private timer: ReturnType<typeof setInterval> | null = null;

  /** Overlap guard — prevents a new tick from starting while one is running. */
  private ticking = false;

  constructor(options: DashboardSchedulerOptions) {
    this.db = options.db;
    this.renderer = options.renderer;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.logger = options.logger;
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
   * Runs one tick over the Phase 2 PAGE model: loads all `device_pages`,
   * resolves each page's active dashboard for the current time via
   * `resolveDashboardForPage`, joins against `render_cache` (keyed by the
   * composite (dashboardId, deviceId)) for `generatedAt`, filters to due
   * (dashboard, device) targets via `isDashboardDue`, and calls
   * `renderer.renderNow(dashboardId, deviceId)` for each with per-target
   * try/catch (Property 5).
   *
   * Renders are device-scoped — the render target is the (dashboard, device)
   * pair a page points at. A dashboard that no page references is never
   * rendered here.
   *
   * NOTE (Phase 2 — MINIMAL): this is deliberately the straightforward
   * per-page due check. The Phase 3 scheduled/lazy/floor selection logic is
   * NOT implemented here — task 18 rewrites this file to add it.
   *
   * Returns the count of (dashboard, device) targets that were due and had
   * `renderNow` invoked (regardless of whether the render itself succeeded).
   *
   * If a tick is already running, returns 0 immediately (overlap guard).
   */
  async tick(): Promise<number> {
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

      // Load all device pages — each page is a potential render target.
      const allPages = await this.db.select().from(schema.devicePages);

      // Load all render_cache rows so we can look up generatedAt per
      // (dashboardId, deviceId) target.
      const cacheRows = await this.db.select().from(schema.renderCache);
      const cacheByTarget = new Map(
        cacheRows.map((row) => [`${row.dashboardId}:${row.deviceId}`, row]),
      );

      const now = new Date();

      for (const page of allPages) {
        // Resolve the page's active dashboard for the current time. null means
        // the page is missing (can't happen while iterating existing pages),
        // so skip defensively.
        const dashboardId = await resolveDashboardForPage(
          this.db,
          page.deviceId,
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

        const cacheRow = cacheByTarget.get(`${dashboardId}:${page.deviceId}`);
        const lastGeneratedAt = cacheRow?.generatedAt ?? null;

        if (!isDashboardDue(lastGeneratedAt, dashboard.refreshIntervalSeconds, now)) {
          continue;
        }

        // Due — render with per-target error isolation (Property 5)
        renderedCount++;
        try {
          await this.renderer.renderNow(dashboardId, page.deviceId);
        } catch (err) {
          this.logger?.error(
            `Dashboard ${dashboardId} render failed for device ${page.deviceId} during scheduler tick: ${err}`,
          );
          // Continue to next target — do NOT rethrow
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
