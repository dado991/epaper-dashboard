/**
 * Dashboard render primitive (Requirements 8.1, 8.3, 10.1–10.3, 11.1).
 *
 * The single code path for producing a fresh dashboard screenshot. Three
 * triggers call `renderNow`: manual refresh, the periodic dashboard scheduler,
 * and the image-serving cache-miss fallback. Renders are device-scoped: an
 * in-flight `Map<string, Promise>` guard keyed by `${dashboardId}:${deviceId}`
 * ensures concurrent calls for the same (dashboard, device) pair coalesce
 * rather than starting duplicate renders, unless an edit happened since the
 * running render started: then the caller waits for one shared follow-up render
 * (rerun-if-outdated, see `singleFlight.ts`). Different devices rendering the
 * same dashboard do NOT coalesce — they produce independent cache rows.
 *
 * Every render reads the dashboard revision FIRST, before any data, and
 * stamps it on the cache row it persists, so an edit
 * that lands mid-render leaves the row stale (see `revisions.ts`).
 *
 * Widget data is only re-fetched when the per-widget staleness gate says so;
 * the screenshot-and-conversion step always runs unconditionally (no content
 * hash gating — Requirement 11.1, 11.2).
 */

import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { RestoreGenerationGate } from '../backup/restoreGate.js';
import { recordEvent } from '../events/recorder.js';
import { refreshDueWidgets } from '../widgets/fetchService.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import { computeRenderFingerprint } from './fingerprint.js';
import {
  convertForProfile,
  processAndCacheRender,
  type ConversionAlgorithm,
  type DeviceRenderProfile,
  type ImageFormat,
} from './pipeline.js';
import { buildRenderSnapshot, registerSnapshot } from './renderSnapshot.js';
import { isStale, readRevision, sameRevision } from './revisions.js';
import { RerunSingleFlight } from './singleFlight.js';
/**
 * Render fetcher function shape; injected for testability
 * so unit tests can supply a fake without hitting the real render service.
 */
export type RenderFetcher = (url: string, width: number, height: number) => Promise<Buffer>;

export interface DashboardRendererOptions {
  db: DbClient;
  /** Base URL for internal render-target endpoints, e.g. `http://localhost:8082`. */
  internalRenderBaseUrl: string;
  /** Injectable screenshot fetcher; defaults to an HTTP call to the render service. */
  fetcher: RenderFetcher;
  logger?: Logger;
  /**
   * Optional restore gate. While a restore is active no new device render
   * starts, and a render that began before a restore never persists its result
   * (its revision stamp would belong to the pre-restore installation).
   */
  restoreGate?: RestoreGenerationGate;
}

export class DashboardRenderer {
  private readonly db: DbClient;
  private readonly internalRenderBaseUrl: string;
  private readonly fetcher: RenderFetcher;
  private readonly logger?: Logger;
  private readonly restoreGate?: RestoreGenerationGate;

  /**
   * Single-flight with rerun-if-outdated, keyed by the composite string
   * `${dashboardId}:${deviceId}` so renders of the same dashboard for different
   * devices run independently and never coalesce (Requirement 8.3).
   */
  private readonly flight = new RerunSingleFlight<Buffer | null, number>(sameRevision);

  constructor(options: DashboardRendererOptions) {
    this.db = options.db;
    this.internalRenderBaseUrl = options.internalRenderBaseUrl;
    this.fetcher = options.fetcher;
    this.logger = options.logger;
    this.restoreGate = options.restoreGate;
  }

  /**
   * Captures the current restore generation and returns a synchronous guard
   * that is true while persisting is still safe: no restore has begun since the
   * capture (and, unless `allowWhileActive`, none is running right now).
   * `allowWhileActive` is for the post-restore preview pass, which starts after
   * `begin()` and runs under the gate. Always true without a gate.
   */
  restoreGuard(allowWhileActive = false): () => boolean {
    const gate = this.restoreGate;
    if (!gate) return () => true;
    const generation = gate.generation;
    return () => gate.generation === generation && (allowWhileActive || !gate.isActive);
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
    // No new work while a restore is applying live data.
    if (this.restoreGate?.isActive) {
      return Promise.resolve(null);
    }
    return this.flight.run(
      this.inFlightKey(dashboardId, deviceId),
      // Synchronous read: no task can run between it and the join/start decision.
      () => readRevision(this.db, dashboardId),
      (revision) => this.renderAndRecord(dashboardId, deviceId, revision),
    );
  }

  /**
   * Runs one render and records its outcome exactly once, regardless of trigger
   * (scheduler tick, manual refresh, or image-endpoint cache-miss fallback).
   * Recording is fire-and-forget and never alters control flow (Req 12.1–12.6).
   * The elapsed wall time covers the whole render (widget refresh + snapshot +
   * screenshot incl. any queue wait in the render service + conversion +
   * persist) and is appended to the outcome events as `(<n> ms)`.
   */
  private async renderAndRecord(
    dashboardId: number,
    deviceId: number,
    revision: number,
  ): Promise<Buffer | null> {
    const startedAt = Date.now();
    const unaffectedByRestore = this.restoreGuard();
    try {
      const result = await this.doRender(dashboardId, deviceId, revision);
      // A render dropped because a restore began is not an error: record nothing.
      if (!result && !unaffectedByRestore()) {
        return null;
      }
      const elapsedMs = Date.now() - startedAt;
      const label = await this.describeRenderTarget(dashboardId, deviceId);
      recordEvent(
        this.db,
        result
          ? {
              type: 'dashboard-render-success',
              description: `Dashboard rendered: ${label} (${elapsedMs} ms)`,
              dashboardId,
              deviceId,
            }
          : {
              type: 'dashboard-render-error',
              description: `Dashboard render failed: ${label} (${elapsedMs} ms)`,
              dashboardId,
              deviceId,
            },
      );
      return result;
    } catch (err: unknown) {
      const elapsedMs = Date.now() - startedAt;
      const label = await this.describeRenderTarget(dashboardId, deviceId);
      recordEvent(this.db, {
        type: 'dashboard-render-error',
        description: `Dashboard render failed: ${label} (${elapsedMs} ms) — ${String(err).slice(0, 200)}`,
        dashboardId,
        deviceId,
      });
      throw err;
    }
  }

  /**
   * Renders an ephemeral preview of a dashboard against an explicit render
   * profile, WITHOUT touching `render_cache`. Used by the admin preview UI so a
   * dashboard can be previewed even when no device is assigned (via the
   * synthetic {@link PREVIEW_DEVICE_LARGE}) or against a chosen real device's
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

    // The preview path does NOT fetch (remote widgets render from their stored
    // data). Build a device-less snapshot sized to the preview profile, then
    // hand the render service a single-use token (Req 2.3). Building a snapshot
    // keeps previews on the one rendering code path shared with device renders.
    const ctx = await this.getProviderContext();
    const built = await buildRenderSnapshot(
      this.db,
      dashboardId,
      { width: profile.resolutionWidth, height: profile.resolutionHeight },
      ctx,
      null,
      { logger: this.logger },
    );
    if (built.snapshot === null) {
      this.logger?.error(
        `Could not build render snapshot for dashboard ${dashboardId} preview (${built.reason})`,
      );
      return null;
    }

    const token = registerSnapshot(built.snapshot);
    const renderUrl = `${this.internalRenderBaseUrl}/internal/render/${dashboardId}?snapshot=${token}`;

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
      return await convertForProfile(screenshot, profile);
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
    return this.flight.isInFlight(this.inFlightKey(dashboardId, deviceId));
  }

  // ----------------------------------------------------------------
  // Private implementation
  // ----------------------------------------------------------------

  /**
   * @param revision Dashboard revision read synchronously before this render
   *   started (so before any of the data reads below); stamped on the persisted row.
   */
  private async doRender(
    dashboardId: number,
    deviceId: number,
    revision: number,
  ): Promise<Buffer | null> {
    // A follow-up (`next`) render can start after a restore began; do nothing then.
    if (this.restoreGate?.isActive) {
      return null;
    }
    // Captured together with the revision (no await since the revision read).
    // The guard is checked right before each write with no await in between; the
    // "no persist across a restore" guarantee relies on better-sqlite3 being
    // synchronous.
    const canPersist = this.restoreGuard();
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

    // 2–4. Refresh any due widget data for this dashboard FIRST (Req 4.1), so a
    // remote widget's stored `lastDataJson` is current before the snapshot
    // reads it. The due-check + fetch step is owned by the widgets module
    // (`fetchService.refreshDueWidgets`); the renderer only decides WHEN to run
    // it (before building the snapshot) and supplies the provider context.
    const ctx = await this.getProviderContext();
    const assignments = await this.db.query.dashboardWidgets.findMany({
      where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
    });
    await refreshDueWidgets(
      this.db,
      assignments.map((a) => a.widgetId),
      ctx,
      { logger: this.logger },
    );

    // 5. Build the per-render snapshot (Req 2.3): gather the layout, box style,
    // language and fully-resolved slot data once, in the backend, so the
    // screenshot reflects exactly these values. Computed widgets are calculated
    // in memory now; remote widgets read the stored data just refreshed above.
    const built = await buildRenderSnapshot(
      this.db,
      dashboardId,
      { width: device.resolutionWidth, height: device.resolutionHeight },
      ctx,
      deviceId,
      { logger: this.logger },
    );
    if (built.snapshot === null) {
      this.logger?.error(
        `Could not build render snapshot for dashboard ${dashboardId}, device ${deviceId} (${built.reason})`,
      );
      return null;
    }

    // 6. Compute the Render_Fingerprint over the snapshot + device profile
    // BEFORE screenshotting (Req 6.2). The device's render profile drives
    // resolution and conversion and is part of the fingerprint.
    const deviceProfile: DeviceRenderProfile = {
      colorModel: device.colorModel,
      conversionAlgorithm: device.conversionAlgorithm as ConversionAlgorithm,
      conversionThreshold: device.conversionThreshold,
      imageFormat: device.imageFormat as ImageFormat,
      jpegQuality: device.jpegQuality,
      resolutionWidth: device.resolutionWidth,
      resolutionHeight: device.resolutionHeight,
      orientation: device.orientation,
    };

    // If fingerprinting throws, treat the render as "changed" and fall through
    // to a full render — never skip on error (design "Error handling").
    let fingerprint: string | null = null;
    try {
      fingerprint = computeRenderFingerprint(built.snapshot, deviceProfile);
    } catch (err) {
      this.logger?.error(
        `Fingerprint computation failed for dashboard ${dashboardId}, device ${deviceId}; forcing full render: ${err}`,
      );
    }

    // 6b. Skip path (Req 6.3): a cache row exists, its revision stamp matches the
    // revision this render started with, and its stored fingerprint matches →
    // the rendered output is unchanged. If the revisions differ the fingerprint
    // alone is not trusted (it does not cover everything, e.g. a replaced image
    // file), so a full render follows. Skip the
    // screenshot entirely, touch only `checked_at`, and return the cached
    // image. image, ETag (`data_hash`) and `generated_at` stay unchanged.
    if (fingerprint !== null) {
      const existing = await this.db.query.renderCache.findFirst({
        where: and(
          eq(schema.renderCache.dashboardId, dashboardId),
          eq(schema.renderCache.deviceId, deviceId),
        ),
      });

      if (existing && !isStale(existing, revision) && existing.fingerprint === fingerprint) {
        if (!canPersist()) {
          return null;
        }
        const now = new Date().toISOString();
        await this.db
          .update(schema.renderCache)
          .set({ checkedAt: now })
          .where(
            and(
              eq(schema.renderCache.dashboardId, dashboardId),
              eq(schema.renderCache.deviceId, deviceId),
            ),
          );
        return existing.imageData;
      }
    }

    // 7. Full path (Req 6.4): perform the screenshot-and-conversion step.
    // Register the snapshot and point the render service at the single-use
    // token — GET /internal/render/:dashboardId?snapshot=:token. The token only
    // travels the internal Docker network.
    const token = registerSnapshot(built.snapshot);
    const renderUrl = `${this.internalRenderBaseUrl}/internal/render/${dashboardId}?snapshot=${token}`;

    // Resolution comes from the Device_Profile, not the dashboard.
    let screenshot: Buffer;
    try {
      screenshot = await this.fetcher(renderUrl, device.resolutionWidth, device.resolutionHeight);
    } catch (err) {
      this.logger?.error(
        `Screenshot fetch failed for dashboard ${dashboardId}, device ${deviceId}: ${err}`,
      );
      return null;
    }

    // Delegate conversion + persistence to the pipeline, driven by the device's
    // render profile and keyed by (dashboardId, deviceId). The full persist
    // writes image, data_hash, fingerprint, generated_at = checked_at = now and
    // the revision stamps (Req 6.4, 6.5, 6.6). When fingerprinting failed above we
    // persist an empty-string fingerprint so the next render re-evaluates
    // instead of matching by accident.
    const result = await processAndCacheRender(
      this.db,
      dashboardId,
      deviceId,
      deviceProfile,
      screenshot,
      fingerprint ?? '',
      revision,
      this.logger,
      canPersist,
    );

    return result;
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
