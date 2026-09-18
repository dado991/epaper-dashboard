/**
 * Device image-serving endpoint (Requirements 1.3, 1.4, 6.1–6.5).
 *
 * `GET /image?device_token=...` on the LAN-only port. Resolves the device by
 * device token (constant-time hash comparison), reads the cached render for
 * the device's active dashboard, and serves the image with conditional
 * request support (ETag / If-None-Match / Last-Modified / If-Modified-Since).
 *
 * If no cached render exists, synchronously triggers a render (bounded by
 * a timeout) rather than returning an empty/error response (Requirement 6.2).
 */

import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { findDeviceByToken } from '../devices/service.js';
import { recordEvent } from '../events/recorder.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { resolveDashboardForDevice } from '../scheduler/scheduleResolution.js';

/** Uniform 401 response body — identical regardless of failure reason (Req 1.4). */
const UNAUTHORIZED_RESPONSE = { error: 'Unauthorized' };

/**
 * Maps a device's configured `imageFormat` to the Content-Type served for its
 * image (Req 6.1). The render cache stores encoded bytes in the device's
 * format (task 3.1), so the served Content-Type must reflect that format
 * rather than being hardcoded to PNG.
 */
const CONTENT_TYPE_BY_FORMAT: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  bmp: 'image/bmp',
  raw: 'application/octet-stream',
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
}

export function registerImageServingRoutes(app: FastifyInstance, options: ImageServingOptions): void {
  const { db, renderer, renderTimeoutMs = 30_000 } = options;

  app.get<{ Querystring: { device_token?: string } }>('/image', async (request, reply) => {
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

    // Resolve which dashboard to serve via schedule-based resolution
    // (Requirement 7.2-7.4). Queries active schedules for the device,
    // falls back to activeDashboardId if no schedule matches.
    const dashboardId = await resolveDashboardForDevice(
      db,
      device.id,
      device.activeDashboardId,
      undefined,
      timezone,
    );

    if (!dashboardId) {
      // Device has no assigned dashboard — nothing to serve
      traceImageDownload(404, 'no dashboard', device.id, null);
      return reply.status(404).send({ error: 'No dashboard assigned to this device' });
    }

    // Read the render cache for this (dashboard, device) pair — render_cache is
    // keyed by the composite (dashboardId, deviceId).
    let cacheRow = await db.query.renderCache.findFirst({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, device.id),
      ),
    });

    // If no cached render exists, trigger a synchronous render (Req 6.2)
    if (!cacheRow && renderer) {
      try {
        // Race the render against a timeout
        const renderPromise = renderer.renderNow(dashboardId, device.id);

        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Render timeout')), renderTimeoutMs);
        });

        await Promise.race([renderPromise, timeoutPromise]);

        // Re-read the cache row (renderNow persists to render_cache internally)
        cacheRow = await db.query.renderCache.findFirst({
          where: and(
            eq(schema.renderCache.dashboardId, dashboardId),
            eq(schema.renderCache.deviceId, device.id),
          ),
        });
      } catch (err) {
        request.log.error(`On-demand render failed for dashboard ${dashboardId}: ${err}`);
        // Fall through — if we still have no cache, return 503 below
      }
    }

    if (!cacheRow) {
      traceImageDownload(503, 'image not available', device.id, dashboardId);
      return reply.status(503).send({ error: 'Image not yet available' });
    }

    // Set cache validators (Req 6.3)
    const etag = `"${cacheRow.dataHash}"`;
    const lastModified = new Date(cacheRow.generatedAt).toUTCString();

    // Check conditional request headers (Req 6.4)
    const ifNoneMatch = request.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === etag) {
      traceImageDownload(304, 'not modified', device.id, dashboardId);
      return reply.status(304).send();
    }

    const ifModifiedSince = request.headers['if-modified-since'];
    if (ifModifiedSince) {
      const clientDate = new Date(ifModifiedSince).getTime();
      const serverDate = new Date(cacheRow.generatedAt).getTime();
      if (!isNaN(clientDate) && !isNaN(serverDate) && clientDate >= serverDate) {
        traceImageDownload(304, 'not modified', device.id, dashboardId);
        return reply.status(304).send();
      }
    }

    // Serve the image (Req 6.1). Content-Type reflects the device's configured
    // image format; unknown formats fall back to a safe binary default.
    const contentType = CONTENT_TYPE_BY_FORMAT[device.imageFormat] ?? 'application/octet-stream';
    traceImageDownload(200, 'image served', device.id, dashboardId);
    return reply
      .status(200)
      .header('Content-Type', contentType)
      .header('ETag', etag)
      .header('Last-Modified', lastModified)
      .header('Cache-Control', 'no-cache')
      .send(cacheRow.imageData);
  });
}
