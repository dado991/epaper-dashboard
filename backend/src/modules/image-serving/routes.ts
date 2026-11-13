/**
 * Device image-serving endpoint (Requirements 1.3, 1.4, 6.1–6.5).
 *
 * `GET /image?device_token=...&page=<n>` on the LAN-only port. Resolves the
 * device by device token (constant-time hash comparison), resolves the
 * dashboard for the requested 0-based page (page omitted → page 0, Req 2.3.2),
 * reads the cached render for that `(dashboardId, deviceId)` pair, and serves
 * the image with conditional request support (ETag / If-None-Match /
 * Last-Modified / If-Modified-Since).
 *
 * The page is selected purely by the query parameter each request — no
 * server-side "current page" state (Req 2.3, 2.3.4). A page that does not
 * exist for the device resolves to null → HTTP 404 (Req 2.3.3).
 *
 * Render cadence (Phase 3, Req 7.1–7.4) is driven by the device's
 * `renderMode`. A `lazy` device keeps its cache fresh on fetch: it runs a
 * synchronous render check when there is no cache row, when the row is flagged
 * `stale` (an edit invalidated it — Req 7.2, re-rendered even within the
 * floor), or when the last check (`checked_at`, falling back to `generated_at`
 * when null — Req 6.6) is at least the device's `minRenderIntervalSeconds`
 * floor old (Req 7.1). Otherwise it serves the cache as-is without rendering
 * (Req 7.3). A `scheduled` device is pre-warmed by the periodic scheduler, so
 * the endpoint serves the cache and only renders synchronously on a cache miss
 * (so a device is never left with nothing before the first scheduled tick) —
 * stale/age cadence is the scheduler's job, not the endpoint's. If a lazy
 * refresh render fails but a (stale) cache row still exists, that image is
 * served rather than a 503; a true cache miss with no render returns 503
 * (Req 7.4). Concurrent (dashboard, device) renders are coalesced by the
 * renderer's in-flight guard, and the existing 30 s render timeout, restore
 * gate and 304 / If-None-Match / ETag handling are all preserved (Req 7.4).
 */

import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { findDeviceByToken } from '../devices/service.js';
import { recordEvent } from '../events/recorder.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import type { ImageFormat } from '../render/pipeline.js';
import { isStale, readRevision } from '../render/revisions.js';
import type { RestoreGateLike } from '../backup/routes.js';
import { resolveDashboardForPage } from '../scheduler/scheduleResolution.js';

/** Uniform 401 response body — identical regardless of failure reason (Req 1.4). */
const UNAUTHORIZED_RESPONSE = { error: 'Unauthorized' };

/**
 * Maps a device's configured `imageFormat` to the Content-Type served for its
 * image (Req 6.1). The render cache stores encoded bytes in the device's
 * format (task 3.1), so the served Content-Type must reflect that format
 * rather than being hardcoded to PNG.
 */
const CONTENT_TYPE_BY_FORMAT: Record<ImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  bmp24: 'image/bmp',
  bmp8: 'image/bmp',
};

export interface ImageServingOptions {
  db: DbClient;
  /**
   * The DashboardRenderer used to trigger on-demand renders when no cache exists.
   * If not provided, cache-miss renders will be skipped and a 503 returned.
   */
  renderer?: DashboardRenderer;
  /**
   * Timeout in milliseconds for a synchronous on-demand render (default: 30000).
   */
  renderTimeoutMs?: number;
  /**
   * Optional process-wide Restore_Gate. While active, the endpoint must never
   * trigger a fresh render (Req 9.3): it serves the last cached image if one
   * exists for the target, otherwise responds 503. When absent, the endpoint
   * behaves as before (gate inactive).
   */
  restoreGate?: RestoreGateLike;
}

export function registerImageServingRoutes(
  app: FastifyInstance,
  options: ImageServingOptions,
): void {
  const { db, renderer, renderTimeoutMs = 30_000, restoreGate } = options;

  app.get<{ Querystring: { device_token?: string; page?: string } }>(
    '/image',
    async (request, reply) => {
      /**
       * Records one `image-download` trace event per terminal response
       * (Req 2.1–2.5). The HTTP status is the first integer in the description
       * (formatted `HTTP <code> ...`) so the recorder's log-mirror gate can parse
       * it and mirror only error statuses (401/404/503). `deviceId`/`dashboardId`
       * are passed as resolved at the call site (null before resolution).
       * Fire-and-forget: recording never blocks or breaks the response.
       */
      const traceImageDownload = (
        statusCode: number,
        summary: string,
        deviceId: number | null,
        dashboardId: number | null,
      ): void => {
        recordEvent(db, {
          type: 'image-download',
          description: `HTTP ${statusCode} ${summary}`,
          deviceId,
          dashboardId,
        });
      };

      const deviceToken = request.query.device_token;

      // Missing or empty device_token → uniform 401 (Req 1.4)
      if (!deviceToken) {
        traceImageDownload(401, 'unauthorized', null, null);
        return reply.status(401).send(UNAUTHORIZED_RESPONSE);
      }

      // Resolve the requested page (Req 2.3). The page is selected purely by the
      // optional 0-based `page` query parameter — no server-side page state
      // (Req 2.3.4). Omitted → page 0 (Req 2.3.2). If provided it must be a
      // non-negative integer; a negative or non-integer value is a bad request.
      const rawPage = request.query.page;
      let pageOrder = 0;
      if (rawPage !== undefined) {
        // Number('') and Number('  ') coerce to 0, so reject empty/blank input
        // explicitly rather than silently treating it as page 0.
        const parsed = rawPage.trim() === '' ? NaN : Number(rawPage);
        if (!Number.isInteger(parsed) || parsed < 0) {
          traceImageDownload(400, `invalid page '${rawPage}'`, null, null);
          return reply.status(400).send({ error: 'Invalid page parameter' });
        }
        pageOrder = parsed;
      }

      // Look up device by token (constant-time hash comparison)
      const device = await findDeviceByToken(db, deviceToken);

      if (!device) {
        // Invalid/unknown token → same uniform 401 (Req 1.4, property 2)
        traceImageDownload(401, 'unauthorized', null, null);
        return reply.status(401).send(UNAUTHORIZED_RESPONSE);
      }

      // Read user-configured timezone for schedule resolution
      const settingsRow = await db.query.settings.findFirst();
      const timezone = settingsRow?.timezone ?? 'UTC';

      // Resolve which dashboard to serve for the requested page (Req 2.3, 2.4).
      // Matches the page's active schedules and falls back to the page's NOT NULL
      // default dashboard. Returns null only when the page does not exist for
      // this device (Req 2.3.3) — an existing page always resolves (Req 2.2.4).
      const dashboardId = await resolveDashboardForPage(
        db,
        device.id,
        pageOrder,
        undefined,
        timezone,
      );

      if (dashboardId === null) {
        // Page out of range — the device has no page at this order (Req 2.3.3).
        traceImageDownload(404, `page ${pageOrder} not found`, device.id, null);
        return reply.status(404).send({ error: 'Page not found' });
      }

      // Read the render cache for this (dashboard, device) pair — render_cache is
      // keyed by the composite (dashboardId, deviceId).
      const readCacheRow = () =>
        db.query.renderCache.findFirst({
          where: and(
            eq(schema.renderCache.dashboardId, dashboardId),
            eq(schema.renderCache.deviceId, device.id),
          ),
        });

      let cacheRow = await readCacheRow();

      // ─── Render-cadence decision (Phase 3, Req 7.1–7.4) ─────────────────────
      //
      // The device's `renderMode` governs whether serving an image may trigger a
      // fresh render check:
      //
      //   • LAZY ('lazy') — the image endpoint keeps the cache fresh on demand.
      //     It runs a synchronous render check when ANY of these hold:
      //       1. No cache row                     → render, then serve (Req 7.1).
      //       2. The row is stale (its revision stamp differs from the current
      //          dashboard revision) → render even within the
      //          floor (an edit invalidated the cache — Req 7.2).
      //       3. The last check is floor-old       → render, then serve (Req 7.1).
      //          (now − (checkedAt ?? generatedAt) >= minRenderIntervalSeconds)
      //     Otherwise it serves the existing cache as-is, no render (Req 7.3) —
      //     the floor suppresses render churn.
      //
      //   • SCHEDULED ('scheduled') — the periodic scheduler (task 3.5) pre-warms
      //     the cache, so the endpoint SERVES THE CACHE and does NOT apply the
      //     stale/age cadence here. Only a cache MISS (no row yet, e.g. before
      //     the first scheduled tick) triggers a synchronous render so the device
      //     isn't left with nothing. Staleness and interval are the scheduler's
      //     job, not the endpoint's.
      //     Consequence (decided, kept): after an edit a scheduled device's request
      //     still gets the pre-edit image until the next scheduler tick re-renders
      //     the row that is now behind the revision. Only lazy devices (and
      //     direct renderNow callers) are coherent at the moment of the request.
      //
      // In-flight coalescing is preserved: `renderer.renderNow(dashboardId,
      // device.id)` coalesces concurrent (dashboard, device) renders via its
      // internal in-flight guard, so concurrent lazy requests share one render
      // (Req 7.4).

      const isScheduled = device.renderMode === 'scheduled';

      // Lazy cadence predicate (Req 7.1–7.3):
      //   !row || stale(row) || age(row.checkedAt ?? row.generatedAt) >= floor
      //
      // Age is measured from `checked_at` (the last render check — full or skip),
      // falling back to `generated_at` when `checked_at` is null (Req 6.6). An
      // invalid/unparseable timestamp is treated as past the floor (safer to
      // re-render than to serve against a bad timestamp).
      const lazyShouldRender = (): boolean => {
        if (!cacheRow) return true;
        if (isStale(cacheRow, readRevision(db, dashboardId))) return true;
        const referenceTs = cacheRow.checkedAt ?? cacheRow.generatedAt;
        const referenceMs = new Date(referenceTs).getTime();
        if (Number.isNaN(referenceMs)) return true;
        return Date.now() - referenceMs >= device.minRenderIntervalSeconds * 1000;
      };

      // Scheduled devices render only on a cache miss; lazy devices render on a
      // miss, on a stale row, or when the last check is past the floor.
      //
      // While the Restore_Gate is active, the endpoint must NEVER produce a fresh
      // device image (Req 9.3): it serves the last cached image if one exists for
      // this (dashboard, device) pair and otherwise 503s below. Suppress the
      // render decision entirely so no `renderNow` is triggered during a restore.
      const shouldRender = restoreGate?.isActive
        ? false
        : isScheduled
          ? !cacheRow
          : lazyShouldRender();

      // Where the served bytes came from, exposed as `X-Render-Source` so
      // observers (e.g. the soak harness) can attribute each response exactly:
      //   cache          → served from render_cache, no render check triggered
      //   rendered       → this request triggered a full render (new image)
      //   render-skipped → this request triggered a render check, but the
      //                    fingerprint matched so no screenshot was taken
      //   cache-fallback → a render was attempted but failed; stale cache served
      let renderSource: 'cache' | 'rendered' | 'render-skipped' | 'cache-fallback' = 'cache';
      const generatedAtBefore = cacheRow?.generatedAt ?? null;

      if (shouldRender && renderer) {
        let timer: NodeJS.Timeout | undefined;
        try {
          // Race the (coalesced) render against the configured timeout. The bound
          // covers the running render plus, if an edit happened since it started,
          // the follow-up render this request waits for.
          const renderPromise = renderer.renderNow(dashboardId, device.id);
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Render timeout')), renderTimeoutMs);
          });
          const renderResult = await Promise.race([renderPromise, timeoutPromise]);

          // Re-read the cache row (renderNow persists to render_cache internally).
          cacheRow = await readCacheRow();
          // renderNow resolves null (rather than rejecting) on most failures.
          renderSource =
            renderResult === null
              ? 'cache-fallback'
              : cacheRow?.generatedAt !== generatedAtBefore
                ? 'rendered'
                : 'render-skipped';
        } catch (err) {
          renderSource = 'cache-fallback';
          request.log.error(`On-demand render failed for dashboard ${dashboardId}: ${err}`);
          // A render that finished right at the boundary may have persisted a
          // newer row; serve that rather than the one read before the render.
          cacheRow = await readCacheRow();
          // Fall through. If a (stale) cache row still exists, we prefer serving
          // it over a 503 below — a stale image beats no image when a refresh
          // render fails. If there is no cache at all, the guard below returns
          // 503.
        } finally {
          clearTimeout(timer);
        }
      }

      if (!cacheRow) {
        // Either no renderer was wired, or the render failed and left no cache.
        traceImageDownload(503, `image not available (page ${pageOrder})`, device.id, dashboardId);
        return reply.status(503).send({ error: 'Image not yet available' });
      }

      // Set cache validators (Req 6.3)
      const etag = `"${cacheRow.dataHash}"`;
      const lastModified = new Date(cacheRow.generatedAt).toUTCString();

      // Check conditional request headers (Req 6.4)
      const ifNoneMatch = request.headers['if-none-match'];
      if (ifNoneMatch && ifNoneMatch === etag) {
        traceImageDownload(304, `not modified (page ${pageOrder})`, device.id, dashboardId);
        return reply.status(304).header('X-Render-Source', renderSource).send();
      }

      const ifModifiedSince = request.headers['if-modified-since'];
      if (ifModifiedSince) {
        const clientDate = new Date(ifModifiedSince).getTime();
        const serverDate = new Date(cacheRow.generatedAt).getTime();
        if (!isNaN(clientDate) && !isNaN(serverDate) && clientDate >= serverDate) {
          traceImageDownload(304, `not modified (page ${pageOrder})`, device.id, dashboardId);
          return reply.status(304).header('X-Render-Source', renderSource).send();
        }
      }

      // Serve the image (Req 6.1). Content-Type reflects the device's configured
      // image format; unknown formats fall back to a safe binary default.
      const contentType =
        CONTENT_TYPE_BY_FORMAT[device.imageFormat as ImageFormat] ?? 'application/octet-stream';
      traceImageDownload(200, `image served (page ${pageOrder})`, device.id, dashboardId);
      return reply
        .status(200)
        .header('Content-Type', contentType)
        .header('ETag', etag)
        .header('Last-Modified', lastModified)
        .header('Cache-Control', 'no-cache')
        .header('X-Render-Source', renderSource)
        .send(cacheRow.imageData);
    },
  );
}
