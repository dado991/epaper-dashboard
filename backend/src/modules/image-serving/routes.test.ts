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
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createDevice } from '../devices/service.js';
import type { ImageFormat } from '../devices/service.js';
import { DashboardRenderer, type RenderFetcher } from '../render/dashboardRenderer.js';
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
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name,
        layoutTemplate: 'single',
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

      // A fresh render was triggered for the fresh device specifically.
      expect(mockFetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/render/${dashboardId}?device=${freshDevice.id}`,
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
      { format: 'bmp', contentType: 'image/bmp' },
      { format: 'raw', contentType: 'application/octet-stream' },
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
      const { deviceToken, deviceId, dashboardId } = await seedDeviceWithDashboard({
        skipCache: true,
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // The mock fetcher should have been called with the device-scoped URL.
      expect(mockFetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/render/${dashboardId}?device=${deviceId}`,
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
