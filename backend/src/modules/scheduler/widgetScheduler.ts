/**
 * Widget fetch scheduler (Requirements 4.1–4.5).
 *
 * A periodic job that scans all widgets, evaluates which are due for a
 * refresh, invokes their provider's `fetch`, computes a stable content
 * hash of the result, and on a data change:
 * - Updates `lastDataJson`, `lastFetchedAt`, `lastFetchStatus`.
 * - Enqueues exactly one re-render job per dashboard referencing the changed widget.
 *
 * On failure:
 * - Preserves previous `lastDataJson` (correctness property 10).
 * - Records `lastFetchStatus = 'error'`.
 * - Does NOT prevent remaining widgets from being fetched (correctness property 13).
 *
 * The scheduler is designed to be start/stoppable for testing.
 */

import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider } from '../widgets/providers/index.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import { computeContentHash } from './contentHash.js';
import type { RenderQueue } from '../render/renderQueue.js';
import { triggerPreviewGeneration } from '../widgets/service.js';

export interface SchedulerOptions {
  db: DbClient;
  renderQueue: RenderQueue;
  /**
   * Base URL for the internal render-target endpoint.
   * e.g. 'http://localhost:8082'
   */
  internalRenderBaseUrl: string;
  /**
   * The tick interval in milliseconds (default: 60000 = 1 minute).
   */
  intervalMs?: number;
  /**
   * Per-widget fetch timeout in milliseconds (default: 30000 = 30s).
   */
  fetchTimeoutMs?: number;
  /**
   * Maximum time (ms) a widget URL download may remain in 'fetching' state
   * before being considered stale and transitioned to 'error'.
   * Default: 120000 (2 minutes).
   */
  staleFetchTimeoutMs?: number;
  /**
   * Logger interface.
   */
  logger?: {
    info: (msg: string, ...args: unknown[]) => void;
    error: (msg: string, ...args: unknown[]) => void;
    warn: (msg: string, ...args: unknown[]) => void;
  };
}

/**
 * Determines if a widget is due for a fetch based on its lastFetchedAt
 * and refreshIntervalSeconds.
 */
export function isWidgetDue(
  lastFetchedAt: string | null,
  refreshIntervalSeconds: number,
  now: Date = new Date(),
): boolean {
  // Static widgets (interval = 0) are never due for a refresh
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

export class WidgetScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly db: DbClient;
  private readonly renderQueue: RenderQueue;
  private readonly internalRenderBaseUrl: string;
  private readonly intervalMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly staleFetchTimeoutMs: number;
  private readonly logger: SchedulerOptions['logger'];

  constructor(options: SchedulerOptions) {
    this.db = options.db;
    this.renderQueue = options.renderQueue;
    this.internalRenderBaseUrl = options.internalRenderBaseUrl;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 30_000;
    this.staleFetchTimeoutMs = options.staleFetchTimeoutMs ?? 120_000;
    this.logger = options.logger;
  }

  /**
   * Starts the periodic scheduler tick.
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    // Run an immediate tick on start
    void this.tick();
  }

  /**
   * Stops the scheduler. Does not cancel an in-progress tick.
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Returns true if the scheduler timer is active.
   */
  get isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Executes a single scheduler tick. Can be called directly for testing.
   * Returns the number of widgets that had data changes.
   */
  async tick(): Promise<number> {
    if (this.running) {
      // Prevent overlapping ticks
      return 0;
    }

    this.running = true;
    let changedCount = 0;

    try {
      // Get provider context (timezone, unitSystem)
      const ctx = await this.getProviderContext();

      // Load all widgets
      const allWidgets = await this.db.select().from(schema.widgets);

      const now = new Date();

      // Detect and transition stale fetches (Req 5.6, 5.7)
      await this.expireStaleFetches(allWidgets, now);

      for (const widget of allWidgets) {
        if (!isWidgetDue(widget.lastFetchedAt, widget.refreshIntervalSeconds, now)) {
          continue;
        }

        const changed = await this.fetchWidget(widget, ctx, now);
        if (changed) {
          changedCount++;
        }
      }
    } catch (err) {
      this.logger?.error('Scheduler tick failed unexpectedly', err);
    } finally {
      this.running = false;
    }

    return changedCount;
  }

  /**
   * Fetches a single widget and handles the result.
   * Returns true if the widget's data changed (triggering re-renders).
   */
  private async fetchWidget(
    widget: typeof schema.widgets.$inferSelect,
    ctx: ProviderContext,
    now: Date,
  ): Promise<boolean> {
    const provider = getProvider(widget.type);
    if (!provider) {
      this.logger?.warn(`No provider registered for widget type: ${widget.type} (widget ${widget.id})`);
      return false;
    }

    let config: unknown;
    try {
      config = JSON.parse(widget.config);
    } catch {
      config = {};
    }

    try {
      // Fetch with a timeout to prevent hanging providers from blocking the scheduler
      const data = await this.fetchWithTimeout(provider.fetch(config, ctx));

      // Compute stable content hash
      const newHash = computeContentHash(data);
      const oldHash = widget.lastDataJson ? computeContentHash(JSON.parse(widget.lastDataJson)) : null;

      const dataChanged = newHash !== oldHash;

      // Update the widget: always update lastFetchedAt and status, update data on change
      const updates: Record<string, unknown> = {
        lastFetchedAt: now.toISOString(),
        lastFetchStatus: 'ok',
      };

      if (dataChanged) {
        updates.lastDataJson = JSON.stringify(data);
      }

      await this.db
        .update(schema.widgets)
        .set(updates)
        .where(eq(schema.widgets.id, widget.id));

      // On data change, enqueue re-renders for affected dashboards (Req 4.3)
      if (dataChanged) {
        await this.enqueueRerenders(widget.id);

        // Also regenerate the widget preview thumbnail
        triggerPreviewGeneration(
          this.db,
          widget.id,
          widget.type,
          config,
          ctx,
          { renderQueue: this.renderQueue, internalRenderBaseUrl: this.internalRenderBaseUrl },
        );
      }

      return dataChanged;
    } catch (err) {
      // Failure: preserve lastDataJson, record error status (correctness property 10)
      this.logger?.error(`Widget ${widget.id} (${widget.type}) fetch failed`, err);

      await this.db
        .update(schema.widgets)
        .set({
          lastFetchedAt: now.toISOString(),
          lastFetchStatus: 'error',
        })
        .where(eq(schema.widgets.id, widget.id));

      return false;
    }
  }

  /**
   * Enqueues a re-render for every dashboard that includes the given widget.
   * Uses the RenderQueue which handles job coalescing (Req 4.3, 4.5).
   */
  private async enqueueRerenders(widgetId: number): Promise<void> {
    // Find all dashboards referencing this widget
    const assignments = await this.db
      .select()
      .from(schema.dashboardWidgets)
      .where(eq(schema.dashboardWidgets.widgetId, widgetId));

    // De-duplicate dashboard IDs
    const dashboardIds = [...new Set(assignments.map((a) => a.dashboardId))];

    for (const dashboardId of dashboardIds) {
      // Get dashboard dimensions
      const dashboard = await this.db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });

      if (!dashboard) continue;

      const renderUrl = `${this.internalRenderBaseUrl}/internal/render/${dashboardId}`;

      // Enqueue the render job. The RenderQueue coalesces duplicate jobs
      // for the same dashboardId (no duplicate renders).
      this.renderQueue
        .enqueue({
          dashboardId,
          url: renderUrl,
          width: dashboard.resolutionWidth,
          height: dashboard.resolutionHeight,
        })
        .then(async (result) => {
          // Process and cache the render result
          const { processAndCacheRender } = await import('../render/pipeline.js');
          await processAndCacheRender(this.db, dashboardId, result.screenshot, this.logger as any);
        })
        .catch((err) => {
          this.logger?.error(`Re-render failed for dashboard ${dashboardId}`, err);
        });
    }
  }

  /**
   * Detects widgets stuck in 'fetching' state for longer than the configured
   * stale fetch timeout, and transitions them to 'error' (Req 5.6, 5.7).
   */
  private async expireStaleFetches(
    allWidgets: (typeof schema.widgets.$inferSelect)[],
    now: Date,
  ): Promise<void> {
    for (const widget of allWidgets) {
      if (widget.lastFetchStatus !== 'fetching') continue;
      if (!widget.lastFetchedAt) continue;

      const fetchStarted = new Date(widget.lastFetchedAt).getTime();
      if (isNaN(fetchStarted)) continue;

      const elapsed = now.getTime() - fetchStarted;
      if (elapsed > this.staleFetchTimeoutMs) {
        this.logger?.warn(
          `Widget ${widget.id} stale fetch detected (${elapsed}ms > ${this.staleFetchTimeoutMs}ms), marking as error`,
        );
        await this.db
          .update(schema.widgets)
          .set({ lastFetchStatus: 'error' })
          .where(eq(schema.widgets.id, widget.id));
      }
    }
  }

  /**
   * Wraps a promise with a timeout to prevent hanging providers from
   * blocking the entire scheduler tick (correctness property 13).
   */
  private fetchWithTimeout<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Provider fetch timed out after ${this.fetchTimeoutMs}ms`));
      }, this.fetchTimeoutMs);

      promise
        .then((result) => {
          clearTimeout(timer);
          resolve(result);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  /**
   * Reads system settings to build the ProviderContext.
   */
  private async getProviderContext(): Promise<ProviderContext> {
    const settingsRow = await this.db.query.settings.findFirst();
    return {
      timezone: settingsRow?.timezone ?? 'UTC',
      unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
    };
  }
}
