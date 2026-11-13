/**
 * Integration tests for the device image-serving endpoint.
 *
 * Tests cover:
 * - Valid token returns image with correct headers (Req 6.1, 6.3)
 * - Invalid/missing token returns uniform 401/403 (Req 1.3, 1.4)
 * - Cache-miss triggers a render (Req 6.2)
 * - Per-device render cache: independent (dashboardId, deviceId) rows (Req 1.7)
 * - Content-Type derived from the device's imageFormat (Req 1.4, 6.1)
 * - Conditional request returns 304 when unchanged (Req 6.4)
 * - Image endpoint is only on the LAN port, not admin (Req 6.5)
 * - Page selection via the optional 0-based `?page=` query parameter: omitted →
 *   page 0 (Req 2.3.2); explicit pages resolve independently; out-of-range →
 *   404; invalid param → 400 (Req 2.3.2, 2.3.3)
 */

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createDevice } from '../devices/service.js';
import type { ImageFormat } from '../devices/service.js';
import { DashboardRenderer, type RenderFetcher } from '../render/dashboardRenderer.js';
import { bumpRevisionForDashboards } from '../render/cacheInvalidation.js';
import { isStale, readRevision } from '../render/revisions.js';
import sharp from 'sharp';

/**
 * Creates a minimal valid PNG buffer for testing.
 */
async function createTestPng(width = 800, height = 480): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 128, g: 128, b: 128 },
    },
  })
    .png()
    .toBuffer();
}

describe('image-serving endpoint (GET /image)', () => {
  let imageApp: FastifyInstance;
  let adminApp: FastifyInstance;
  let db: DbClient;
  let cleanup: () => void;
  let mockFetcher: RenderFetcher;
  let renderer: DashboardRenderer;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;

    // Mock fetcher that returns a valid PNG screenshot
    mockFetcher = vi.fn(async (_url: string, width: number, height: number) => {
      return createTestPng(width, height);
    });
    renderer = new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher: mockFetcher,
    });

    imageApp = buildApp({
      listener: 'image',
      db,
      renderer,
      renderTimeoutMs: 5000,
    });

    adminApp = buildApp({
      listener: 'admin',
      db,
      sessionSecret: 'test-secret-at-least-32-characters-long',
    });
  });

  afterEach(async () => {
    await imageApp.close();
    await adminApp.close();
    cleanup();
  });

  /**
   * Helper: inserts a dashboard row with the current schema (screen-specific
   * fields now live on the device, so dashboards only carry name / layout /
   * orientation).
   */
  async function seedDashboard(name = 'Test Dashboard'): Promise<number> {
    const layout = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name,
        layoutId: layout!.id,
        orientation: 'landscape',
      })
      .returning();
    return dashboard!.id;
  }

  /**
   * Helper: inserts a `device_pages` row for the device at the given 0-based
   * page order with the given default dashboard. This is how a dashboard is
   * assigned to a device page in the Phase 2 model (the former
   * `devices.activeDashboardId` was removed — the per-device default now lives
   * on page 0's `device_pages.defaultDashboardId`).
   */
  async function seedDevicePage(
    deviceId: number,
    pageOrder: number,
    defaultDashboardId: number,
  ): Promise<void> {
    await db.insert(schema.devicePages).values({ deviceId, pageOrder, defaultDashboardId });
  }

  /**
   * Helper: inserts a render_cache row for the (dashboardId, deviceId) pair.
   */
  async function seedRenderCache(
    dashboardId: number,
    deviceId: number,
    imageData: Buffer,
    dataHash: string,
  ): Promise<void> {
    await db.insert(schema.renderCache).values({
      dashboardId,
      deviceId,
      imageData,
      dataHash,
      generatedAt: new Date().toISOString(),
      dashboardRev: 0,
    });
  }

  /**
   * Helper: creates a dashboard and a device (with a Device_Profile), assigns
   * the dashboard to the device's page 0 via a `device_pages` row, and
   * optionally seeds the per-device render cache keyed by (dashboardId,
   * deviceId).
   *
   * `imageFormat` lets content-type tests create devices with a specific format;
   * the served Content-Type derives from the device's imageFormat, so the
   * seeded bytes need not match the format.
   */
  async function seedDeviceWithDashboard(opts?: {
    skipCache?: boolean;
    imageFormat?: ImageFormat;
    dataHash?: string;
  }): Promise<{ deviceToken: string; deviceId: number; dashboardId: number }> {
    const dashboardId = await seedDashboard();

    // Create a device with the new Device_Profile fields.
    const device = await createDevice(db, {
      name: 'Test Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'dither',
      imageFormat: opts?.imageFormat ?? 'png',
    });

    // Assign the dashboard to the device's page 0 (Phase 2 model).
    await seedDevicePage(device.id, 0, dashboardId);

    // Populate the per-device render cache unless skipped
    if (!opts?.skipCache) {
      const testImage = await createTestPng();
      await seedRenderCache(dashboardId, device.id, testImage, opts?.dataHash ?? 'abc123hash');
    }

    return { deviceToken: device.deviceToken, deviceId: device.id, dashboardId };
  }

  describe('authentication (Req 1.3, 1.4)', () => {
    it('returns uniform 401 when device_token is missing', async () => {
      const resp = await imageApp.inject({
        method: 'GET',
        url: '/image',
      });
      expect(resp.statusCode).toBe(401);
      expect(resp.json()).toEqual({ error: 'Unauthorized' });
    });

    it('returns uniform 401 when device_token is empty', async () => {
      const resp = await imageApp.inject({
        method: 'GET',
        url: '/image?device_token=',
      });
      expect(resp.statusCode).toBe(401);
      expect(resp.json()).toEqual({ error: 'Unauthorized' });
    });

    it('returns uniform 401 when device_token is invalid/unknown', async () => {
      await seedDeviceWithDashboard();

      const resp = await imageApp.inject({
        method: 'GET',
        url: '/image?device_token=totally-invalid-token-that-does-not-exist',
      });
      expect(resp.statusCode).toBe(401);
      expect(resp.json()).toEqual({ error: 'Unauthorized' });
    });

    it('returns identical response body for missing vs invalid tokens (property 2)', async () => {
      await seedDeviceWithDashboard();

      const missingResp = await imageApp.inject({
        method: 'GET',
        url: '/image',
      });
      const invalidResp = await imageApp.inject({
        method: 'GET',
        url: '/image?device_token=invalid-token',
      });

      expect(missingResp.statusCode).toBe(invalidResp.statusCode);
      expect(missingResp.body).toBe(invalidResp.body);
    });
  });

  describe('serving cached image (Req 6.1, 6.3)', () => {
    it('returns the cached image with correct headers for a valid token', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(resp.statusCode).toBe(200);
      expect(resp.headers['content-type']).toBe('image/png');
      expect(resp.headers['etag']).toBe('"abc123hash"');
      expect(resp.headers['last-modified']).toBeDefined();
      expect(resp.headers['cache-control']).toBe('no-cache');
      // Verify it's actually PNG data
      expect(resp.rawPayload.length).toBeGreaterThan(0);
    });

    it('returns 404 when the device has no pages (page 0 does not exist)', async () => {
      // Create a device with no device_pages rows at all. Resolving page 0 for
      // such a device returns null → 404 'Page not found' (Req 2.3.3).
      const device = await createDevice(db, {
        name: 'Unassigned Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${device.deviceToken}`,
      });

      expect(resp.statusCode).toBe(404);
      expect(resp.json()).toEqual({ error: 'Page not found' });
    });
  });

  describe('per-device render cache (Req 1.7)', () => {
    /**
     * Two devices assigned to the same dashboard each have their own
     * (dashboardId, deviceId) cache row. A GET for each device must serve
     * ITS OWN cached image — never the other device's row.
     */
    it('serves each device its own cached image for the same dashboard', async () => {
      // Create a single shared dashboard.
      const dashboardId = await seedDashboard('Shared Dashboard');

      // Two devices assigned to it, each with a distinct cached image + hash.
      const deviceA = await createDevice(db, {
        name: 'Device A',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });
      const deviceB = await createDevice(db, {
        name: 'Device B',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });

      await seedDevicePage(deviceA.id, 0, dashboardId);
      await seedDevicePage(deviceB.id, 0, dashboardId);

      const imageA = await sharp({
        create: { width: 800, height: 480, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();
      const imageB = await sharp({
        create: { width: 800, height: 480, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .png()
        .toBuffer();

      await seedRenderCache(dashboardId, deviceA.id, imageA, 'hash-device-a');
      await seedRenderCache(dashboardId, deviceB.id, imageB, 'hash-device-b');

      const respA = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceA.deviceToken}`,
      });
      const respB = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceB.deviceToken}`,
      });

      expect(respA.statusCode).toBe(200);
      expect(respB.statusCode).toBe(200);

      // Each device gets its own row (distinct ETag + distinct bytes).
      expect(respA.headers['etag']).toBe('"hash-device-a"');
      expect(respB.headers['etag']).toBe('"hash-device-b"');
      expect(Buffer.from(respA.rawPayload).equals(imageA)).toBe(true);
      expect(Buffer.from(respB.rawPayload).equals(imageB)).toBe(true);
      expect(Buffer.from(respA.rawPayload).equals(Buffer.from(respB.rawPayload))).toBe(false);
    });

    /**
     * A device with no cache row for a dashboard that another device HAS
     * cached must trigger a fresh render for itself — never serve the other
     * device's cached image.
     */
    it("renders fresh for a device with no cache row rather than serving another device's image", async () => {
      const dashboardId = await seedDashboard('Shared Dashboard');

      const cachedDevice = await createDevice(db, {
        name: 'Cached Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });
      const freshDevice = await createDevice(db, {
        name: 'Fresh Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });

      await seedDevicePage(cachedDevice.id, 0, dashboardId);
      await seedDevicePage(freshDevice.id, 0, dashboardId);

      const cachedImage = await sharp({
        create: { width: 800, height: 480, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();

      // Only the cached device has a render_cache row.
      await seedRenderCache(dashboardId, cachedDevice.id, cachedImage, 'cached-device-hash');

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${freshDevice.deviceToken}`,
      });

      // A fresh render was triggered for the fresh device specifically. The
      // render pipeline now hands the render target a single-use snapshot token
      // (?snapshot=<uuid>) rather than the old ?device= query.
      expect(mockFetcher).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/internal/render/${dashboardId}\\?snapshot=[0-9a-f-]+$`)),
        800,
        480,
      );

      expect(resp.statusCode).toBe(200);
      // It must NOT be served the other device's cached row.
      expect(resp.headers['etag']).not.toBe('"cached-device-hash"');
    });

    it('returns 503 for a device with no cache row when the renderer is disabled', async () => {
      // App without a renderer — cache-miss cannot be filled.
      const noRenderApp = buildApp({ listener: 'image', db });

      const dashboardId = await seedDashboard('Shared Dashboard');

      const device = await createDevice(db, {
        name: 'No-Cache Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });
      await seedDevicePage(device.id, 0, dashboardId);

      try {
        const resp = await noRenderApp.inject({
          method: 'GET',
          url: `/image?device_token=${device.deviceToken}`,
        });

        expect(resp.statusCode).toBe(503);
        expect(resp.json()).toEqual({ error: 'Image not yet available' });
      } finally {
        await noRenderApp.close();
      }
    });
  });

  describe('content-type derives from device imageFormat (Req 1.4, 6.1)', () => {
    const cases: Array<{ format: ImageFormat; contentType: string }> = [
      { format: 'png', contentType: 'image/png' },
      { format: 'jpeg', contentType: 'image/jpeg' },
      { format: 'bmp24', contentType: 'image/bmp' },
      { format: 'bmp8', contentType: 'image/bmp' },
    ];

    for (const { format, contentType } of cases) {
      it(`serves Content-Type ${contentType} for imageFormat '${format}'`, async () => {
        const { deviceToken } = await seedDeviceWithDashboard({ imageFormat: format });

        const resp = await imageApp.inject({
          method: 'GET',
          url: `/image?device_token=${deviceToken}`,
        });

        expect(resp.statusCode).toBe(200);
        expect(resp.headers['content-type']).toBe(contentType);
      });
    }
  });

  describe('conditional requests (Req 6.4)', () => {
    it('returns 304 when If-None-Match matches the ETag', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
        headers: {
          'if-none-match': '"abc123hash"',
        },
      });

      expect(resp.statusCode).toBe(304);
      expect(resp.body).toBe('');
      expect(resp.headers['x-render-source']).toBe('cache');
    });

    it('returns 200 when If-None-Match does not match', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
        headers: {
          'if-none-match': '"stale-hash"',
        },
      });

      expect(resp.statusCode).toBe(200);
      expect(resp.headers['content-type']).toBe('image/png');
    });

    it('returns 304 when If-Modified-Since is at or after generatedAt', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      // Use a date far in the future to guarantee it's >= generatedAt
      const futureDate = new Date(Date.now() + 86400000).toUTCString();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
        headers: {
          'if-modified-since': futureDate,
        },
      });

      expect(resp.statusCode).toBe(304);
      expect(resp.body).toBe('');
    });

    it('returns 200 when If-Modified-Since is before generatedAt', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      // Use a date far in the past
      const pastDate = new Date('2020-01-01T00:00:00Z').toUTCString();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
        headers: {
          'if-modified-since': pastDate,
        },
      });

      expect(resp.statusCode).toBe(200);
      expect(resp.headers['content-type']).toBe('image/png');
    });
  });

  describe('cache-miss triggers render (Req 6.2)', () => {
    it('triggers a render when no cache exists and returns the image', async () => {
      const { deviceToken, dashboardId } = await seedDeviceWithDashboard({
        skipCache: true,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // The mock fetcher should have been called with the single-use snapshot
      // render URL (?snapshot=<uuid>), not the old device-scoped ?device= query.
      expect(mockFetcher).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/internal/render/${dashboardId}\\?snapshot=[0-9a-f-]+$`)),
        800,
        480,
      );

      expect(resp.statusCode).toBe(200);
      expect(resp.headers['content-type']).toBe('image/png');
      expect(resp.headers['etag']).toBeDefined();
      expect(resp.headers['last-modified']).toBeDefined();
    });

    it('returns 503 when render fails and no previous cache exists', async () => {
      // Override the mock fetcher to throw an error
      (mockFetcher as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('Render container unreachable'),
      );

      const { deviceToken } = await seedDeviceWithDashboard({ skipCache: true });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(resp.statusCode).toBe(503);
      expect(resp.json()).toEqual({ error: 'Image not yet available' });
    });
  });

  describe('Restore_Gate quiesce (Req 9.3)', () => {
    /**
     * **Validates: Requirements 9.3**
     *
     * Part of the gate property: *While the Restore_Gate is active, no fresh
     * device image is produced.* The image endpoint must never trigger a fresh
     * render while a restore is applying live data (Req 9.3):
     *   - a cache HIT is served as-is (even past the device's render floor),
     *     and the renderer's `renderNow` is NOT called
     *   - a cache MISS 503s rather than rendering — again `renderNow` is never
     *     called
     *
     * Builds a dedicated image app wired with an active gate; `mockFetcher`
     * (the renderer's screenshot fetcher) standing in as the render spy — if it
     * is never called, no fresh render occurred.
     */

    /** Builds an image app wired with the given gate; shares the test db. */
    function buildGatedImageApp(restoreGate: { isActive: boolean }): FastifyInstance {
      return buildApp({
        listener: 'image',
        db,
        renderer,
        renderTimeoutMs: 5000,
        restoreGate,
      });
    }

    it('serves a cached image without rendering while active (even past the floor)', async () => {
      // A device whose cache is well past its render floor — a lazy device
      // would normally re-render, but the active gate must suppress that.
      const dashboardId = await seedDashboard('Gated Dashboard');
      const device = await createDevice(db, {
        name: 'Gated Cached Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });
      await seedDevicePage(device.id, 0, dashboardId);
      await db
        .update(schema.devices)
        .set({ renderMode: 'lazy', minRenderIntervalSeconds: 300 })
        .where(eq(schema.devices.id, device.id));

      // Cache aged 20 minutes → well past the 300s floor.
      const cachedImage = await createTestPng();
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId: device.id,
        imageData: cachedImage,
        dataHash: 'gated-cache-hash',
        generatedAt: new Date(Date.now() - 1200 * 1000).toISOString(),
        dashboardRev: 0,
      });

      const gatedApp = buildGatedImageApp({ isActive: true });
      try {
        const resp = await gatedApp.inject({
          method: 'GET',
          url: `/image?device_token=${device.deviceToken}`,
        });

        // Served the cached image as-is.
        expect(resp.statusCode).toBe(200);
        expect(resp.headers['etag']).toBe('"gated-cache-hash"');
        expect(Buffer.from(resp.rawPayload).equals(cachedImage)).toBe(true);
        // No fresh render was produced during the restore (Req 9.3).
        expect(mockFetcher).not.toHaveBeenCalled();
      } finally {
        await gatedApp.close();
      }
    });

    it('503s on a cache miss without rendering while active', async () => {
      // A device with NO cache row — normally this triggers a render, but the
      // active gate must 503 instead of producing a fresh image.
      const { deviceToken } = await seedDeviceWithDashboard({ skipCache: true });

      const gatedApp = buildGatedImageApp({ isActive: true });
      try {
        const resp = await gatedApp.inject({
          method: 'GET',
          url: `/image?device_token=${deviceToken}`,
        });

        expect(resp.statusCode).toBe(503);
        expect(resp.json()).toEqual({ error: 'Image not yet available' });
        // No render was triggered on the cache miss during the restore (Req 9.3).
        expect(mockFetcher).not.toHaveBeenCalled();
      } finally {
        await gatedApp.close();
      }
    });

    it('renders on a cache miss when the gate is inactive (gate off = normal behavior)', async () => {
      const { deviceToken } = await seedDeviceWithDashboard({ skipCache: true });

      const gatedApp = buildGatedImageApp({ isActive: false });
      try {
        const resp = await gatedApp.inject({
          method: 'GET',
          url: `/image?device_token=${deviceToken}`,
        });

        // With the gate inactive, the cache miss triggers a normal render.
        expect(resp.statusCode).toBe(200);
        expect(mockFetcher).toHaveBeenCalledTimes(1);
      } finally {
        await gatedApp.close();
      }
    });
  });

  describe('render cadence by renderMode (Req 3.2.2, 3.2.3, 3.2.4)', () => {
    /**
     * Sets a device's render cadence directly on the row. `createDevice` does
     * not yet accept these fields (the GUI wiring is task 20), so tests drive
     * them via a direct update — the reliable path per the task notes.
     */
    async function setRenderCadence(
      deviceId: number,
      renderMode: 'lazy' | 'scheduled',
      minRenderIntervalSeconds: number,
    ): Promise<void> {
      await db
        .update(schema.devices)
        .set({ renderMode, minRenderIntervalSeconds })
        .where(eq(schema.devices.id, deviceId));
    }

    /**
     * Seeds a render_cache row for (dashboardId, deviceId) with a `generatedAt`
     * aged `ageSeconds` into the past, so the floor comparison is deterministic.
     */
    async function seedAgedCache(
      dashboardId: number,
      deviceId: number,
      imageData: Buffer,
      dataHash: string,
      ageSeconds: number,
      opts?: { stale?: boolean; checkedAtAgeSeconds?: number | null },
    ): Promise<void> {
      // `generatedAt` is aged by `ageSeconds`. `checkedAt` defaults to null (so
      // the cadence falls back to `generatedAt` — Req 6.6) unless an explicit
      // `checkedAtAgeSeconds` is given; passing `null` keeps it null explicitly.
      const checkedAt =
        opts?.checkedAtAgeSeconds === undefined || opts.checkedAtAgeSeconds === null
          ? null
          : new Date(Date.now() - opts.checkedAtAgeSeconds * 1000).toISOString();
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId,
        imageData,
        dataHash,
        generatedAt: new Date(Date.now() - ageSeconds * 1000).toISOString(),
        checkedAt,
        // Fresh rows carry the current revision (0 in a new test DB); a
        // stale row keeps the schema default stamps (-1), which never match.
        ...(opts?.stale ? {} : { dashboardRev: 0 }),
      });
    }

    /**
     * Creates a dashboard + device assigned to page 0, with no cache row seeded.
     * The caller controls cadence and cache state.
     */
    async function seedCadenceDevice(
      renderMode: 'lazy' | 'scheduled',
      minRenderIntervalSeconds: number,
    ): Promise<{ deviceToken: string; deviceId: number; dashboardId: number }> {
      const dashboardId = await seedDashboard();
      const device = await createDevice(db, {
        name: 'Cadence Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });
      await seedDevicePage(device.id, 0, dashboardId);
      await setRenderCadence(device.id, renderMode, minRenderIntervalSeconds);
      return { deviceToken: device.deviceToken, deviceId: device.id, dashboardId };
    }

    it('lazy, no cache → renders synchronously then serves (Req 3.2.4)', async () => {
      const { deviceToken, dashboardId } = await seedCadenceDevice('lazy', 300);

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      // Rendered via a single-use snapshot token (?snapshot=<uuid>).
      expect(mockFetcher).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/internal/render/${dashboardId}\\?snapshot=[0-9a-f-]+$`)),
        800,
        480,
      );
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['content-type']).toBe('image/png');
      expect(resp.headers['x-render-source']).toBe('rendered');
    });

    it('lazy, cache older than floor → renders fresh and serves the new render (Req 3.2.2)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // Cache generated 10 minutes ago → past the 300s floor.
      const staleImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, staleImage, 'stale-hash', 600);

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // A fresh render happened for this (dashboard, device).
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(resp.statusCode).toBe(200);
      // Served the NEW render, not the stale cache row's ETag.
      expect(resp.headers['etag']).not.toBe('"stale-hash"');
    });

    it('lazy, cache within floor → serves cache without rendering (Req 3.2.3)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // Cache generated 10 seconds ago → inside the 300s floor.
      const freshImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, freshImage, 'within-floor-hash', 10);

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // No render — the floor suppresses the refresh.
      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"within-floor-hash"');
      expect(resp.headers['x-render-source']).toBe('cache');
      expect(Buffer.from(resp.rawPayload).equals(freshImage)).toBe(true);
    });

    it('scheduled, cache older than floor → serves cache without rendering', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('scheduled', 300);
      // Cache well past the floor — a lazy device would re-render, but a
      // scheduled device must serve the cache (the scheduler owns freshness).
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'scheduled-stale-hash', 1200);

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"scheduled-stale-hash"');
    });

    it('scheduled, no cache → renders once then serves (serve-on-miss)', async () => {
      const { deviceToken, dashboardId } = await seedCadenceDevice('scheduled', 300);

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      // Rendered via a single-use snapshot token (?snapshot=<uuid>).
      expect(mockFetcher).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/internal/render/${dashboardId}\\?snapshot=[0-9a-f-]+$`)),
        800,
        480,
      );
      expect(resp.statusCode).toBe(200);
    });

    it('lazy, past floor, render fails → serves the stale cache (not 503)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      const staleImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, staleImage, 'stale-fallback-hash', 600);

      // The refresh render fails.
      (mockFetcher as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('Render container unreachable'),
      );

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // A render was attempted, but the stale cache is served rather than 503.
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"stale-fallback-hash"');
      expect(resp.headers['x-render-source']).toBe('cache-fallback');
      expect(Buffer.from(resp.rawPayload).equals(staleImage)).toBe(true);
    });

    // ─── Render revisions: a request after an edit waits for the follow-up ────
    it('lazy: a request after an edit during an in-flight render gets the follow-up render', async () => {
      const { deviceToken, dashboardId } = await seedCadenceDevice('lazy', 300);
      let release!: () => void;
      const gate = new Promise<void>((res) => (release = res));
      let enteredFirst!: () => void;
      const entered = new Promise<void>((res) => (enteredFirst = res));
      const light = await createTestPng(800, 480);
      vi.mocked(mockFetcher).mockImplementationOnce(async () => {
        enteredFirst();
        await gate;
        return light;
      });
      const first = imageApp.inject({ method: 'GET', url: `/image?device_token=${deviceToken}` });
      await entered;
      // An edit lands while the first render is inside the screenshot step.
      bumpRevisionForDashboards(db, [dashboardId]);
      const second = imageApp.inject({ method: 'GET', url: `/image?device_token=${deviceToken}` });
      // The second request must not be answered by the pre-edit render.
      await new Promise((r) => setTimeout(r, 20));
      release();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(mockFetcher).toHaveBeenCalledTimes(2);
      const row = await db.query.renderCache.findFirst();
      expect(r2.headers['etag']).toBe(`"${row!.dataHash}"`);
      expect(isStale(row!, readRevision(db, dashboardId))).toBe(false);
    });
    it('lazy: when waiting for the render exceeds the timeout, the pre-edit cache is served as cache-fallback', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      const oldImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, oldImage, 'pre-edit-hash', 10);
      bumpRevisionForDashboards(db, [dashboardId]); // the cached row is now behind
      vi.mocked(mockFetcher).mockImplementationOnce(() => new Promise<Buffer>(() => {})); // never finishes
      const shortApp = buildApp({ listener: 'image', db, renderer, renderTimeoutMs: 50 });
      try {
        const resp = await shortApp.inject({
          method: 'GET',
          url: `/image?device_token=${deviceToken}`,
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.headers['x-render-source']).toBe('cache-fallback');
        expect(resp.headers['etag']).toBe('"pre-edit-hash"');
      } finally {
        await shortApp.close();
      }
    });
    it('scheduled: a present-but-behind row is served as is (the scheduler re-renders it)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('scheduled', 300);
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'scheduled-behind-hash', 10);
      bumpRevisionForDashboards(db, [dashboardId]);
      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });
      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.headers['etag']).toBe('"scheduled-behind-hash"');
    });
    // ─── Phase 3 cadence: stale flag + checked_at age (Req 7.1, 7.2, 7.3) ────

    it('lazy, row flagged stale within the floor → renders (Req 7.2)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // Cache is only 10s old (well within the 300s floor) but flagged stale by
      // an edit — a stale row re-renders even inside the floor.
      const staleFlaggedImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, staleFlaggedImage, 'stale-flag-hash', 10, {
        stale: true,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // The stale flag forces a render despite being within the floor.
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).not.toBe('"stale-flag-hash"');
    });

    it('lazy, not stale and fresh within the floor → serves cache (no render) (Req 7.3)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // Fresh (10s), not stale, checked_at also fresh → serve the cache.
      const freshImage = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, freshImage, 'fresh-not-stale-hash', 10, {
        stale: false,
        checkedAtAgeSeconds: 10,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"fresh-not-stale-hash"');
      expect(Buffer.from(resp.rawPayload).equals(freshImage)).toBe(true);
    });

    it('lazy, checked_at age ≥ floor → renders (even when generated_at is fresh) (Req 7.1)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // generated_at is fresh (10s), but checked_at is old (600s ≥ 300s floor).
      // The age uses checked_at, so this must re-render — proving checked_at
      // (not generated_at) drives the lazy age decision.
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'checkedat-old-hash', 10, {
        checkedAtAgeSeconds: 600,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).not.toBe('"checkedat-old-hash"');
    });

    it('lazy, checked_at fresh but generated_at old → serves cache (checked_at wins) (Req 7.3)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // generated_at is old (600s) but checked_at is fresh (10s). The last check
      // governs the floor, so this stays within the floor and serves the cache.
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'checkedat-fresh-hash', 600, {
        checkedAtAgeSeconds: 10,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"checkedat-fresh-hash"');
    });

    it('lazy, checked_at null → falls back to generated_at age (Req 6.6)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('lazy', 300);
      // checked_at null and generated_at past the floor → renders via the
      // generated_at fallback.
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'null-checkedat-hash', 600, {
        checkedAtAgeSeconds: null,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).not.toBe('"null-checkedat-hash"');
    });

    it('scheduled ignores stale + checked_at age → serves cache (renders only on miss)', async () => {
      const { deviceToken, deviceId, dashboardId } = await seedCadenceDevice('scheduled', 300);
      // A scheduled device with a stale row whose checked_at is well past the
      // floor must STILL serve the cache — the endpoint does not apply the
      // stale/age cadence to scheduled devices (that is the scheduler's job).
      const image = await createTestPng();
      await seedAgedCache(dashboardId, deviceId, image, 'scheduled-stale-flag-hash', 1200, {
        stale: true,
        checkedAtAgeSeconds: 1200,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(resp.statusCode).toBe(200);
      expect(resp.headers['etag']).toBe('"scheduled-stale-flag-hash"');
    });
  });

  // ─── Property: floor semantics for a lazy device ───────────────────────────
  //
  // **Validates: Requirements 3.2.2, 3.2.3, 3.2.4**
  //
  // For a lazy device with a cache row aged `ageSeconds` and a floor of
  // `minRenderIntervalSeconds`:
  //   • ageSeconds <  floor  ⇒ served from cache, NO render (fetcher not called)
  //   • ageSeconds >= floor  ⇒ re-rendered (fetcher called once)
  // The boundary uses the same `>=` comparison as the implementation, so an age
  // exactly at the floor is treated as "render".
  describe('lazy floor semantics — property (Req 3.2.2, 3.2.3, 3.2.4)', () => {
    let propDb: DbClient;
    let propCleanup: () => void;

    beforeEach(() => {
      const testDb = createTestDb();
      propDb = testDb.db;
      propCleanup = testDb.cleanup;
    });

    afterEach(() => {
      propCleanup();
    });

    it('within the floor serves cache (no render); at/past the floor re-renders', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 60, max: 3600 }), // minRenderIntervalSeconds (floor)
          fc.integer({ min: 0, max: 7200 }), // cache age in seconds
          async (floorSeconds, ageSeconds) => {
            // Fresh mock fetcher per run so call counts are isolated.
            const propFetcher = vi.fn(async (_url: string, width: number, height: number) =>
              createTestPng(width, height),
            );
            const propRenderer = new DashboardRenderer({
              db: propDb,
              internalRenderBaseUrl: 'http://localhost:8082',
              fetcher: propFetcher,
            });
            const propApp = buildApp({
              listener: 'image',
              db: propDb,
              renderer: propRenderer,
              renderTimeoutMs: 5000,
            });

            try {
              // Seed a lazy device + page 0 + an aged cache row.
              const propLayout = await propDb.query.layouts.findFirst({
                where: eq(schema.layouts.builtinKey, 'single'),
              });
              const [dashboard] = await propDb
                .insert(schema.dashboards)
                .values({ name: 'Prop Dash', layoutId: propLayout!.id, orientation: 'landscape' })
                .returning();
              const dashboardId = dashboard!.id;

              const device = await createDevice(propDb, {
                name: 'Prop Cadence Device',
                resolutionWidth: 800,
                resolutionHeight: 480,
                orientation: 'landscape',
                colorModel: '1bit-mono',
                conversionAlgorithm: 'dither',
                imageFormat: 'png',
              });
              await propDb
                .insert(schema.devicePages)
                .values({ deviceId: device.id, pageOrder: 0, defaultDashboardId: dashboardId });
              await propDb
                .update(schema.devices)
                .set({ renderMode: 'lazy', minRenderIntervalSeconds: floorSeconds })
                .where(eq(schema.devices.id, device.id));

              const seededImage = await createTestPng();
              await propDb.insert(schema.renderCache).values({
                dashboardId,
                deviceId: device.id,
                imageData: seededImage,
                dataHash: 'prop-seeded-hash',
                generatedAt: new Date(Date.now() - ageSeconds * 1000).toISOString(),
                dashboardRev: 0,
              });

              const resp = await propApp.inject({
                method: 'GET',
                url: `/image?device_token=${device.deviceToken}`,
              });

              expect(resp.statusCode).toBe(200);

              // Same `>=` comparison as the implementation's floor check.
              if (ageSeconds >= floorSeconds) {
                // Past (or at) the floor → a fresh render occurred.
                expect(propFetcher).toHaveBeenCalledTimes(1);
              } else {
                // Within the floor → served from cache, no render.
                expect(propFetcher).not.toHaveBeenCalled();
                expect(resp.headers['etag']).toBe('"prop-seeded-hash"');
              }
            } finally {
              await propApp.close();
              // Isolate DB state between runs (same temp DB is reused).
              await propDb.delete(schema.renderCache);
              await propDb.delete(schema.devicePages);
              await propDb.delete(schema.devices);
              await propDb.delete(schema.dashboards);
            }
          },
        ),
        { numRuns: 50 },
      );
    }, 60_000);
  });

  describe('page selection via ?page= (Req 2.3.2, 2.3.3)', () => {
    /**
     * Seeds a device with two pages (0 and 1), each with its own default
     * dashboard and its own (dashboardId, deviceId) render_cache row.
     */
    async function seedTwoPageDevice(): Promise<{
      deviceToken: string;
      deviceId: number;
      page0Dashboard: number;
      page1Dashboard: number;
      page0Image: Buffer;
      page1Image: Buffer;
    }> {
      const page0Dashboard = await seedDashboard('Page 0 Dashboard');
      const page1Dashboard = await seedDashboard('Page 1 Dashboard');

      const device = await createDevice(db, {
        name: 'Two-Page Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        imageFormat: 'png',
      });

      await seedDevicePage(device.id, 0, page0Dashboard);
      await seedDevicePage(device.id, 1, page1Dashboard);

      // Distinct images so page 0 vs page 1 are distinguishable by bytes.
      const page0Image = await sharp({
        create: { width: 800, height: 480, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();
      const page1Image = await sharp({
        create: { width: 800, height: 480, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .png()
        .toBuffer();

      await seedRenderCache(page0Dashboard, device.id, page0Image, 'page-0-hash');
      await seedRenderCache(page1Dashboard, device.id, page1Image, 'page-1-hash');

      return {
        deviceToken: device.deviceToken,
        deviceId: device.id,
        page0Dashboard,
        page1Dashboard,
        page0Image,
        page1Image,
      };
    }

    it('omitted page serves page 0 — identical to explicitly requesting page 0 (Req 2.3.2)', async () => {
      const { deviceToken, page0Image } = await seedTwoPageDevice();

      const omitted = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });
      const explicit = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}&page=0`,
      });

      expect(omitted.statusCode).toBe(200);
      expect(explicit.statusCode).toBe(200);

      // Omitting the page is equivalent to requesting page 0: same ETag + bytes.
      expect(omitted.headers['etag']).toBe('"page-0-hash"');
      expect(omitted.headers['etag']).toBe(explicit.headers['etag']);
      expect(Buffer.from(omitted.rawPayload).equals(page0Image)).toBe(true);
      expect(Buffer.from(omitted.rawPayload).equals(Buffer.from(explicit.rawPayload))).toBe(true);
    });

    it('explicit ?page=0 and ?page=1 resolve independently to their own dashboards', async () => {
      const { deviceToken, page0Image, page1Image } = await seedTwoPageDevice();

      const page0 = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}&page=0`,
      });
      const page1 = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}&page=1`,
      });

      expect(page0.statusCode).toBe(200);
      expect(page1.statusCode).toBe(200);

      // Each page serves its own dashboard's cached image — distinct ETags/bytes.
      expect(page0.headers['etag']).toBe('"page-0-hash"');
      expect(page1.headers['etag']).toBe('"page-1-hash"');
      expect(Buffer.from(page0.rawPayload).equals(page0Image)).toBe(true);
      expect(Buffer.from(page1.rawPayload).equals(page1Image)).toBe(true);
      expect(Buffer.from(page0.rawPayload).equals(Buffer.from(page1.rawPayload))).toBe(false);
    });

    it('out-of-range ?page=N returns 404 when the device has no page at that order (Req 2.3.3)', async () => {
      // The two-page device has pages 0 and 1 only; page 2 does not exist.
      const { deviceToken } = await seedTwoPageDevice();

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}&page=2`,
      });

      expect(resp.statusCode).toBe(404);
      expect(resp.json()).toEqual({ error: 'Page not found' });
    });

    it('invalid page parameter returns 400', async () => {
      const { deviceToken } = await seedDeviceWithDashboard();

      for (const badPage of ['-1', 'abc', '']) {
        const resp = await imageApp.inject({
          method: 'GET',
          url: `/image?device_token=${deviceToken}&page=${badPage}`,
        });

        expect(resp.statusCode).toBe(400);
        expect(resp.json()).toEqual({ error: 'Invalid page parameter' });
      }
    });
  });

  describe('port isolation (Req 6.5)', () => {
    it('image endpoint is NOT available on the admin port', async () => {
      // The admin app does not register the /image route. A request to
      // /image on admin hits the auth hook first (401 without session) or
      // would 404 after auth. Either way, the image is never served from
      // the admin port. We verify by confirming the response is NOT a
      // successful image response.
      const resp = await adminApp.inject({
        method: 'GET',
        url: '/image?device_token=some-token',
      });

      // The admin app returns 401 because the auth hook catches it —
      // the /image route doesn't exist there regardless.
      expect(resp.statusCode).not.toBe(200);
      expect(resp.headers['content-type']).not.toContain('image/png');
    });

    it('admin routes are NOT available on the image port', async () => {
      const resp = await imageApp.inject({
        method: 'GET',
        url: '/api/devices',
      });

      // The image app does not register admin routes
      expect(resp.statusCode).toBe(404);
    });
  });
});
