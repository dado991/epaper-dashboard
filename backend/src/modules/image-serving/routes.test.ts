/**
 * Integration tests for the device image-serving endpoint (Task 10).
 *
 * Tests cover:
 * - Valid token returns image with correct headers (Req 6.1, 6.3)
 * - Invalid/missing token returns uniform 401/403 (Req 1.3, 1.4)
 * - Cache-miss triggers a render (Req 6.2)
 * - Conditional request returns 304 when unchanged (Req 6.4)
 * - Image endpoint is only on the LAN port, not admin (Req 6.5)
 */

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createDevice } from '../devices/service.js';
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
    mockFetcher = vi.fn(async (url: string, width: number, height: number) => {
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
   * Helper: creates a device and a dashboard, assigns the dashboard to the device,
   * and optionally populates the render cache.
   */
  async function seedDeviceWithDashboard(opts?: {
    skipCache?: boolean;
  }): Promise<{ deviceToken: string; deviceId: number; dashboardId: number }> {
    // Create a dashboard
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Test Dashboard',
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    // Create a device
    const device = await createDevice(db, {
      name: 'Test Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    });

    // Assign dashboard to device
    await db
      .update(schema.devices)
      .set({ activeDashboardId: dashboard!.id })
      .where(eq(schema.devices.id, device.id));

    // Populate render cache unless skipped
    if (!opts?.skipCache) {
      const testImage = await createTestPng();
      await db.insert(schema.renderCache).values({
        dashboardId: dashboard!.id,
        imageData: testImage,
        dataHash: 'abc123hash',
        generatedAt: new Date().toISOString(),
      });
    }

    return { deviceToken: device.deviceToken, deviceId: device.id, dashboardId: dashboard!.id };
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

    it('returns 404 when device has no assigned dashboard', async () => {
      // Create a device without a dashboard assignment
      const device = await createDevice(db, {
        name: 'Unassigned Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${device.deviceToken}`,
      });

      expect(resp.statusCode).toBe(404);
      expect(resp.json()).toEqual({ error: 'No dashboard assigned to this device' });
    });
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
      const { deviceToken, dashboardId } = await seedDeviceWithDashboard({ skipCache: true });

      const resp = await imageApp.inject({
        method: 'GET',
        url: `/image?device_token=${deviceToken}`,
      });

      // The mock fetcher should have been called
      expect(mockFetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/render/${dashboardId}`,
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
