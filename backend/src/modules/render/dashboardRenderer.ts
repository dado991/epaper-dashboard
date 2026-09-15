/**
 * Dashboard render primitive (Requirements 8.1, 8.3, 10.1–10.3, 11.1).
 *
 * The single code path for producing a fresh dashboard screenshot. Three
 * triggers call `renderNow`: manual refresh, the periodic dashboard scheduler,
 * and the image-serving cache-miss fallback. An in-flight `Map<number, Promise>`
 * guard ensures concurrent calls for the same dashboardId coalesce rather than
 * starting duplicate renders.
 *
 * Widget data is only re-fetched when the per-widget staleness gate says so;
 * the screenshot-and-conversion step always runs unconditionally (no content
 * hash gating — Requirement 11.1, 11.2).
 */

import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { recordEvent } from '../events/recorder.js';
import { getProvider } from '../widgets/providers/index.js';
import { classifyDataSource } from '../widgets/dataSource.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import { processAndCacheRender } from './pipeline.js';

/**
 * Render fetcher function shape; injected for testability
 * so unit tests can supply a fake without hitting the real render service.
 */
export type RenderFetcher = (
  url: string,
  width: number,
  height: number,
) => Promise<Buffer>;

export interface DashboardRendererOptions {
  db: DbClient;
  /** Base URL for internal render-target endpoints, e.g. `http://localhost:8082`. */
  internalRenderBaseUrl: string;
  /** Injectable screenshot fetcher; defaults to an HTTP call to the render service. */
  fetcher: RenderFetcher;
  logger?: Logger;
}

/**
 * Determines if a widget is due for a data fetch.
 *
 * The static/live gate is authoritative: `'static'` widgets (per
 * {@link classifyDataSource}) are never scheduled for a fetch, regardless of
 * their stored interval. For `'live'` widgets, staleness is decided from
 * `lastFetchedAt` and `refreshIntervalSeconds`.
 *
 * Lives inside the dashboard renderer so it is self-contained.
 */
export function isWidgetDue(
  widget: { type: string; config: string; lastFetchedAt: string | null; refreshIntervalSeconds: number },
  now: Date = new Date(),
): boolean {
  const { type, config, lastFetchedAt, refreshIntervalSeconds } = widget;

  // Static widgets carry no refreshable data — never due (single source of
  // truth = classifyDataSource, not the derived interval).
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(config);
  } catch {
    parsedConfig = {};
  }
  if (classifyDataSource(type, parsedConfig) === 'static') {
    return false;
  }

  // Defensive: a live widget with a zero interval has no cadence to fetch on.
  if (refreshIntervalSeconds === 0) {
    return false;
  }

  if (!lastFetchedAt) {
    // Never fetched — immediately due
    return true;
  }

  const lastFetched = new Date(lastFetchedAt).getTime();
  if (isNaN(lastFetched)) {
    // Invalid date — treat as never fetched
    return true;
  }

  const elapsedMs = now.getTime() - lastFetched;
  const intervalMs = refreshIntervalSeconds * 1000;
  return elapsedMs >= intervalMs;
}

export class DashboardRenderer {
  private readonly db: DbClient;
  private readonly internalRenderBaseUrl: string;
  private readonly fetcher: RenderFetcher;
  private readonly logger?: Logger;

  /**
   * In-flight guard: concurrent calls to `renderNow` for the same dashboardId
   * join the already-running promise instead of starting a second render
   * (Requirement 8.3).
   */
  private readonly inFlight = new Map<number, Promise<Buffer | null>>();

  constructor(options: DashboardRendererOptions) {
    this.db = options.db;
    this.internalRenderBaseUrl = options.internalRenderBaseUrl;
    this.fetcher = options.fetcher;
    this.logger = options.logger;
  }

  /**
   * Renders one dashboard now: applies the widget staleness gate, fetches a
   * screenshot, runs the conversion pipeline, and persists to `render_cache`.
   *
   * Concurrent calls for the same dashboardId join the same in-flight promise.
   */
  renderNow(dashboardId: number): Promise<Buffer | null> {
    const existing = this.inFlight.get(dashboardId);
    if (existing) {
      return existing;
    }

    // Record the render outcome exactly once per render call, regardless of
    // trigger (scheduler tick, manual refresh, or image-endpoint cache-miss
    // fallback), by attaching to the shared doRender promise. Recording is
    // fire-and-forget and never alters control flow (Req 12.1–12.6).
    const promise = this.doRender(dashboardId)
      .then(async (result) => {
        const label = await this.describeDashboard(dashboardId);
        recordEvent(
          this.db,
          result
            ? {
                type: 'dashboard-render-success',
                description: `Dashboard rendered: ${label}`,
                dashboardId,
              }
            : {
                type: 'dashboard-render-error',
                description: `Dashboard render failed: ${label}`,
                dashboardId,
              },
        );
        return result;
      })
      .catch(async (err: unknown) => {
        const label = await this.describeDashboard(dashboardId);
        recordEvent(this.db, {
          type: 'dashboard-render-error',
          description: `Dashboard render failed: ${label} — ${String(err).slice(0, 200)}`,
          dashboardId,
        });
        throw err;
      })
      .finally(() => {
        this.inFlight.delete(dashboardId);
      });

    this.inFlight.set(dashboardId, promise);
    return promise;
  }

  /**
   * Builds a secret-free label for a dashboard by id, including its name when
   * available: `id <id> (<name>)`, falling back to `id <id>` when the dashboard
   * can't be resolved (e.g. already deleted). Used only for trace descriptions.
   */
  private async describeDashboard(dashboardId: number): Promise<string> {
    try {
      const d = await this.db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
        columns: { name: true },
      });
      return d?.name ? `id ${dashboardId} (${d.name})` : `id ${dashboardId}`;
    } catch {
      return `id ${dashboardId}`;
    }
  }

  /** True if a render for this dashboardId is currently in progress. */
  isInFlight(dashboardId: number): boolean {
    return this.inFlight.has(dashboardId);
  }

  // ----------------------------------------------------------------
  // Private implementation
  // ----------------------------------------------------------------

  private async doRender(dashboardId: number): Promise<Buffer | null> {
    // 1. Load dashboard
    const dashboard = await this.db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });

    if (!dashboard) {
      this.logger?.error(`Dashboard ${dashboardId} not found during render`);
      return null;
    }

    // 2. Load assigned widgets (via dashboardWidgets join)
    const assignments = await this.db.query.dashboardWidgets.findMany({
      where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
    });

    const widgetIds = assignments.map((a) => a.widgetId);
    const widgetRows =
      widgetIds.length > 0
        ? await this.db.query.widgets.findMany({
            where: (widgets, { inArray }) => inArray(widgets.id, widgetIds),
          })
        : [];

    // 3. Get provider context (timezone, unitSystem) for fetches
    const ctx = await this.getProviderContext();
    const now = new Date();

    // 4. For each widget: apply staleness gate, fetch if due (Req 10.1–10.3)
    for (const widget of widgetRows) {
      if (!isWidgetDue(widget, now)) {
        // Not due — reuse cached lastDataJson (Req 10.3)
        continue;
      }

      // Due — fetch provider data
      await this.fetchWidgetData(widget, ctx, now);
    }

    // 5. Always perform the screenshot-and-conversion step (Req 11.1, 11.2)
    const renderUrl = `${this.internalRenderBaseUrl}/internal/render/${dashboardId}`;

    let screenshot: Buffer;
    try {
      screenshot = await this.fetcher(
        renderUrl,
        dashboard.resolutionWidth,
        dashboard.resolutionHeight,
      );
    } catch (err) {
      this.logger?.error(
        `Screenshot fetch failed for dashboard ${dashboardId}: ${err}`,
      );
      return null;
    }

    // 6. Delegate conversion + persistence to the existing pipeline
    const result = await processAndCacheRender(
      this.db,
      dashboardId,
      screenshot,
      this.logger,
    );

    return result;
  }

  /**
   * Fetches a single widget's provider data.
   *
   * On success: updates lastDataJson, lastFetchedAt, lastFetchStatus = 'ok'.
   * On failure: preserves lastDataJson, updates lastFetchedAt, sets
   *             lastFetchStatus = 'error' (Requirement 10.2).
   */
  private async fetchWidgetData(
    widget: typeof schema.widgets.$inferSelect,
    ctx: ProviderContext,
    now: Date,
  ): Promise<void> {
    const provider = getProvider(widget.type);
    if (!provider) {
      this.logger?.warn(
        `No provider registered for widget type: ${widget.type} (widget ${widget.id})`,
      );
      return;
    }

    let config: unknown;
    try {
      config = JSON.parse(widget.config);
    } catch {
      config = {};
    }

    try {
      const data = await provider.fetch(config, ctx);

      // Success: update data + timestamp + status (Req 10.2)
      await this.db
        .update(schema.widgets)
        .set({
          lastDataJson: JSON.stringify(data),
          lastFetchedAt: now.toISOString(),
          lastFetchStatus: 'ok',
        })
        .where(eq(schema.widgets.id, widget.id));

      // Record a light, low-noise success event (no fetched payload — Req 3.2).
      recordEvent(this.db, {
        type: 'widget-fetch-success',
        description: `Widget fetch ok: id ${widget.id} (${widget.name}) [${widget.type}]`,
        widgetId: widget.id,
      });
    } catch (err) {
      // Failure: preserve lastDataJson, record error status (Req 10.2)
      this.logger?.error(
        `Widget ${widget.id} (${widget.type}) fetch failed during dashboard render: ${err}`,
      );

      await this.db
        .update(schema.widgets)
        .set({
          lastFetchedAt: now.toISOString(),
          lastFetchStatus: 'error',
        })
        .where(eq(schema.widgets.id, widget.id));

      // Record the failure with a bounded failure-reason summary (Req 3.3, 3.4).
      recordEvent(this.db, {
        type: 'widget-fetch-error',
        description: `Widget fetch failed: id ${widget.id} (${widget.name}) [${widget.type}] — ${String(err).slice(0, 200)}`,
        widgetId: widget.id,
      });
    }
  }

  /**
   * Reads system settings to build the ProviderContext.
   */
  private async getProviderContext(): Promise<ProviderContext> {
    const settingsRow = await this.db.query.settings.findFirst();
    return {
      timezone: settingsRow?.timezone ?? 'UTC',
      unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
      language: (settingsRow?.language as 'en' | 'it') ?? 'en',
      locale: (settingsRow?.locale as 'en' | 'it') ?? 'en',
    };
  }
}
