/**
 * Dashboard render primitive (Requirements 8.1, 8.3, 10.1–10.3, 11.1).
 *
 * The single code path for producing a fresh dashboard screenshot. Three
 * triggers call `renderNow`: manual refresh, the periodic dashboard scheduler,
 * and the image-serving cache-miss fallback. Renders are device-scoped: an
 * in-flight `Map<string, Promise>` guard keyed by `${dashboardId}:${deviceId}`
 * ensures concurrent calls for the same (dashboard, device) pair coalesce
 * rather than starting duplicate renders. Different devices rendering the same
 * dashboard do NOT coalesce — they produce independent cache rows.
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
import {
  applyConversionPipeline,
  encodeImage,
  processAndCacheRender,
  type ConversionAlgorithm,
  type DeviceRenderProfile,
  type ImageFormat,
} from './pipeline.js';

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
   * In-flight guard: concurrent calls to `renderNow` for the same
   * (dashboardId, deviceId) pair join the already-running promise instead of
   * starting a second render (Requirement 8.3). Keyed by the composite string
   * `${dashboardId}:${deviceId}` so renders of the same dashboard for different
   * devices run independently and never coalesce.
   */
  private readonly inFlight = new Map<string, Promise<Buffer | null>>();

  constructor(options: DashboardRendererOptions) {
    this.db = options.db;
    this.internalRenderBaseUrl = options.internalRenderBaseUrl;
    this.fetcher = options.fetcher;
    this.logger = options.logger;
  }

  /**
   * Renders one dashboard for one device now: applies the widget staleness
   * gate, fetches a device-sized screenshot, runs the device's conversion
   * pipeline, and persists to `render_cache` keyed by (dashboardId, deviceId).
   *
   * Concurrent calls for the same (dashboardId, deviceId) join the same
   * in-flight promise; different devices for the same dashboard render
   * independently.
   */
  renderNow(dashboardId: number, deviceId: number): Promise<Buffer | null> {
    const key = this.inFlightKey(dashboardId, deviceId);
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    // Record the render outcome exactly once per render call, regardless of
    // trigger (scheduler tick, manual refresh, or image-endpoint cache-miss
    // fallback), by attaching to the shared doRender promise. Recording is
    // fire-and-forget and never alters control flow (Req 12.1–12.6).
    const promise = this.doRender(dashboardId, deviceId)
      .then(async (result) => {
        const label = await this.describeRenderTarget(dashboardId, deviceId);
        recordEvent(
          this.db,
          result
            ? {
                type: 'dashboard-render-success',
                description: `Dashboard rendered: ${label}`,
                dashboardId,
                deviceId,
              }
            : {
                type: 'dashboard-render-error',
                description: `Dashboard render failed: ${label}`,
                dashboardId,
                deviceId,
              },
        );
        return result;
      })
      .catch(async (err: unknown) => {
        const label = await this.describeRenderTarget(dashboardId, deviceId);
        recordEvent(this.db, {
          type: 'dashboard-render-error',
          description: `Dashboard render failed: ${label} — ${String(err).slice(0, 200)}`,
          dashboardId,
          deviceId,
        });
        throw err;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Renders an ephemeral preview of a dashboard against an explicit render
   * profile, WITHOUT touching `render_cache`. Used by the admin preview UI so a
   * dashboard can be previewed even when no device is assigned (via the
   * synthetic {@link GENERIC_PREVIEW_PROFILE}) or against a chosen real device's
   * profile — in neither case does it read or overwrite the real per-(dashboard,
   * device) cache that physical devices fetch.
   *
   * The document is sized by explicit `?w=&h=` query params (no device lookup
   * in the render target), then the screenshot runs through the same
   * conversion + encode steps as a real render.
   *
   * @returns the encoded image bytes, or null if the dashboard is missing/has
   *   no layout, or the screenshot/conversion fails.
   */
  async renderPreview(dashboardId: number, profile: DeviceRenderProfile): Promise<Buffer | null> {
    const dashboard = await this.db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });
    if (!dashboard) {
      this.logger?.error(`Dashboard ${dashboardId} not found during preview render`);
      return null;
    }
    if (dashboard.layoutId === null) {
      this.logger?.error(`Dashboard ${dashboardId} has no layout; cannot preview`);
      return null;
    }

    // Refresh due widget data so the preview reflects current content.
    await this.refreshDueWidgets(dashboardId);

    // Size the render document via explicit dimensions (no `?device=` lookup).
    const renderUrl =
      `${this.internalRenderBaseUrl}/internal/render/${dashboardId}` +
      `?w=${profile.resolutionWidth}&h=${profile.resolutionHeight}`;

    let screenshot: Buffer;
    try {
      screenshot = await this.fetcher(renderUrl, profile.resolutionWidth, profile.resolutionHeight);
    } catch (err) {
      this.logger?.error(`Preview screenshot fetch failed for dashboard ${dashboardId}: ${err}`);
      return null;
    }

    // Convert + encode directly; the preview is never persisted to render_cache
    // (avoids the devices.id FK for the synthetic profile and never clobbers a
    // real device's cached image).
    try {
      const converted = await applyConversionPipeline(
        screenshot,
        profile.resolutionWidth,
        profile.resolutionHeight,
        profile.colorModel,
        profile.conversionAlgorithm,
        profile.conversionThreshold,
      );
      return await encodeImage(converted, profile.imageFormat);
    } catch (err) {
      this.logger?.error(`Preview conversion failed for dashboard ${dashboardId}: ${err}`);
      return null;
    }
  }

  /** Composite in-flight key for a (dashboard, device) render. */
  private inFlightKey(dashboardId: number, deviceId: number): string {
    return `${dashboardId}:${deviceId}`;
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

  /**
   * Builds a secret-free label for a device by id, including its name when
   * available: `id <id> (<name>)`, falling back to `id <id>` when the device
   * can't be resolved. Used only for trace descriptions.
   */
  private async describeDevice(deviceId: number): Promise<string> {
    try {
      const d = await this.db.query.devices.findFirst({
        where: eq(schema.devices.id, deviceId),
        columns: { name: true },
      });
      return d?.name ? `id ${deviceId} (${d.name})` : `id ${deviceId}`;
    } catch {
      return `id ${deviceId}`;
    }
  }

  /**
   * Combines dashboard and device labels into a single secret-free description
   * for render trace events, e.g. `dashboard id 1 (Kitchen) → device id 2 (E1001)`.
   */
  private async describeRenderTarget(dashboardId: number, deviceId: number): Promise<string> {
    const [dashboardLabel, deviceLabel] = await Promise.all([
      this.describeDashboard(dashboardId),
      this.describeDevice(deviceId),
    ]);
    return `dashboard ${dashboardLabel} → device ${deviceLabel}`;
  }

  /** True if a render for this (dashboardId, deviceId) is currently in progress. */
  isInFlight(dashboardId: number, deviceId: number): boolean {
    return this.inFlight.has(this.inFlightKey(dashboardId, deviceId));
  }

  // ----------------------------------------------------------------
  // Private implementation
  // ----------------------------------------------------------------

  private async doRender(dashboardId: number, deviceId: number): Promise<Buffer | null> {
    // 1. Load dashboard
    const dashboard = await this.db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });

    if (!dashboard) {
      this.logger?.error(`Dashboard ${dashboardId} not found during render`);
      return null;
    }

    // 1b. Load device — the Device_Profile drives resolution and conversion.
    // Dashboards no longer carry resolution/color; those live on the device.
    const device = await this.db.query.devices.findFirst({
      where: eq(schema.devices.id, deviceId),
    });

    if (!device) {
      this.logger?.error(`Device ${deviceId} not found during render`);
      return null;
    }

    // 2–4. Refresh any due widget data for this dashboard (Req 10.1–10.3).
    await this.refreshDueWidgets(dashboardId);

    // 5. Always perform the screenshot-and-conversion step (Req 11.1, 11.2).
    // The render HTML is sized to the device via the `?device=` query param
    // (the render service consumes this — GET /internal/render/:dashboardId?device=:deviceId).
    const renderUrl = `${this.internalRenderBaseUrl}/internal/render/${dashboardId}?device=${deviceId}`;

    // Resolution comes from the Device_Profile, not the dashboard.
    let screenshot: Buffer;
    try {
      screenshot = await this.fetcher(
        renderUrl,
        device.resolutionWidth,
        device.resolutionHeight,
      );
    } catch (err) {
      this.logger?.error(
        `Screenshot fetch failed for dashboard ${dashboardId}, device ${deviceId}: ${err}`,
      );
      return null;
    }

    // 6. Delegate conversion + persistence to the pipeline, driven by the
    // device's render profile and keyed by (dashboardId, deviceId).
    const deviceProfile: DeviceRenderProfile = {
      colorModel: device.colorModel,
      conversionAlgorithm: device.conversionAlgorithm as ConversionAlgorithm,
      conversionThreshold: device.conversionThreshold,
      imageFormat: device.imageFormat as ImageFormat,
      resolutionWidth: device.resolutionWidth,
      resolutionHeight: device.resolutionHeight,
      orientation: device.orientation,
    };

    const result = await processAndCacheRender(
      this.db,
      dashboardId,
      deviceId,
      deviceProfile,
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
   * Loads a dashboard's assigned widgets and fetches fresh data for the ones
   * whose staleness gate says they are due (Req 10.1–10.3). Shared by the real
   * render path and the ephemeral preview path so a preview reflects the same
   * data a real render would use.
   */
  private async refreshDueWidgets(dashboardId: number): Promise<void> {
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

    const ctx = await this.getProviderContext();
    const now = new Date();

    for (const widget of widgetRows) {
      if (!isWidgetDue(widget, now)) {
        // Not due — reuse cached lastDataJson (Req 10.3)
        continue;
      }
      await this.fetchWidgetData(widget, ctx, now);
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
