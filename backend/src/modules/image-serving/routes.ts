/**
 * Device image-serving endpoint (Requirements 1.3, 1.4, 6.1–6.5).
 *
 * `GET /image?api_key=...` on the LAN-only port. Resolves the device by
 * API key (constant-time hash comparison), reads the cached render for
 * the device's active dashboard, and serves the image with conditional
 * request support (ETag / If-None-Match / Last-Modified / If-Modified-Since).
 *
 * If no cached render exists, synchronously triggers a render (bounded by
 * a timeout) rather than returning an empty/error response (Requirement 6.2).
 */

import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { findDeviceByApiKey } from '../devices/service.js';
import type { RenderQueue } from '../render/renderQueue.js';
import { processAndCacheRender } from '../render/pipeline.js';
import { resolveDashboardForDevice } from '../scheduler/scheduleResolution.js';

/** Uniform 401 response body — identical regardless of failure reason (Req 1.4). */
const UNAUTHORIZED_RESPONSE = { error: 'Unauthorized' };

export interface ImageServingOptions {
  db: DbClient;
  /**
   * The render queue used to trigger on-demand renders when no cache exists.
   * If not provided, cache-miss renders will be skipped and a 503 returned.
   */
  renderQueue?: RenderQueue;
  /**
   * Base URL template for the internal render endpoint.
   * e.g. 'http://localhost:8082' — the route appends `/internal/render/:dashboardId`.
   */
  internalRenderBaseUrl?: string;
  /**
   * Timeout in milliseconds for a synchronous on-demand render (default: 30000).
   */
  renderTimeoutMs?: number;
}

export function registerImageServingRoutes(app: FastifyInstance, options: ImageServingOptions): void {
  const { db, renderQueue, internalRenderBaseUrl, renderTimeoutMs = 30_000 } = options;

  app.get<{ Querystring: { api_key?: string } }>('/image', async (request, reply) => {
    const apiKey = request.query.api_key;

    // Missing or empty api_key → uniform 401 (Req 1.4)
    if (!apiKey) {
      return reply.status(401).send(UNAUTHORIZED_RESPONSE);
    }

    // Look up device by API key (constant-time hash comparison)
    const device = await findDeviceByApiKey(db, apiKey);

    if (!device) {
      // Invalid/unknown key → same uniform 401 (Req 1.4, property 2)
      return reply.status(401).send(UNAUTHORIZED_RESPONSE);
    }

    // Resolve which dashboard to serve via schedule-based resolution
    // (Requirement 7.2-7.4). Queries active schedules for the device,
    // falls back to activeDashboardId if no schedule matches.
    const dashboardId = await resolveDashboardForDevice(
      db,
      device.id,
      device.activeDashboardId,
    );

    if (!dashboardId) {
      // Device has no assigned dashboard — nothing to serve
      return reply.status(404).send({ error: 'No dashboard assigned to this device' });
    }

    // Read the render cache for this dashboard
    let cacheRow = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboardId),
    });

    // If no cached render exists, trigger a synchronous render (Req 6.2)
    if (!cacheRow && renderQueue && internalRenderBaseUrl) {
      // Get dashboard dimensions for the render request
      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });

      if (dashboard) {
        const renderUrl = `${internalRenderBaseUrl}/internal/render/${dashboardId}`;

        try {
          // Race the render against a timeout
          const renderPromise = renderQueue.enqueue({
            dashboardId,
            url: renderUrl,
            width: dashboard.resolutionWidth,
            height: dashboard.resolutionHeight,
          });

          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('Render timeout')), renderTimeoutMs);
          });

          const result = await Promise.race([renderPromise, timeoutPromise]);

          // Process and cache the render result
          await processAndCacheRender(db, dashboardId, result.screenshot, request.log);

          // Re-read the cache row
          cacheRow = await db.query.renderCache.findFirst({
            where: eq(schema.renderCache.dashboardId, dashboardId),
          });
        } catch (err) {
          request.log.error(`On-demand render failed for dashboard ${dashboardId}: ${err}`);
          // Fall through — if we still have no cache, return 503 below
        }
      }
    }

    if (!cacheRow) {
      return reply.status(503).send({ error: 'Image not yet available' });
    }

    // Set cache validators (Req 6.3)
    const etag = `"${cacheRow.dataHash}"`;
    const lastModified = new Date(cacheRow.generatedAt).toUTCString();

    // Check conditional request headers (Req 6.4)
    const ifNoneMatch = request.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === etag) {
      return reply.status(304).send();
    }

    const ifModifiedSince = request.headers['if-modified-since'];
    if (ifModifiedSince) {
      const clientDate = new Date(ifModifiedSince).getTime();
      const serverDate = new Date(cacheRow.generatedAt).getTime();
      if (!isNaN(clientDate) && !isNaN(serverDate) && clientDate >= serverDate) {
        return reply.status(304).send();
      }
    }

    // Serve the image (Req 6.1)
    return reply
      .status(200)
      .header('Content-Type', 'image/png')
      .header('ETag', etag)
      .header('Last-Modified', lastModified)
      .header('Cache-Control', 'no-cache')
      .send(cacheRow.imageData);
  });
}
