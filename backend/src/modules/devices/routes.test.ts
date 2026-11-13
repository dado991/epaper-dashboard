import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { findDeviceByToken } from './service.js';
import { isStale, readRevision } from '../render/revisions.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

// A landscape device with an explicit Device_Profile. The Device_Profile fields
// (colorModel / conversionAlgorithm / conversionThreshold / imageFormat /
// screenType) replace the old coarse colorMode.
const VALID_DEVICE = {
  name: 'reTerminal E1001',
  resolutionWidth: 800,
  resolutionHeight: 480,
  orientation: 'landscape',
  colorModel: '1bit-mono',
  conversionAlgorithm: 'dither',
  conversionThreshold: 128,
  imageFormat: 'png',
};

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!header) throw new Error('Expected Set-Cookie header');
  return header.split(';')[0] ?? header;
}

/**
 * Inserts a dashboard fixture directly via the db client. Dashboards no longer
 * carry resolution/colorMode — only orientation matters for device assignment
 * (Requirement 1.6), so the fixture only sets the fields the current schema has.
 */
async function insertDashboard(
  db: DbClient,
  orientation: 'landscape' | 'portrait',
  name = 'Fixture Dashboard',
): Promise<number> {
  const [row] = await db.insert(schema.dashboards).values({ name, orientation }).returning();
  return row!.id;
}

describe('device management routes', () => {
  let app: FastifyInstance;
  let db: DbClient;
  let cleanup: () => void;
  let sessionCookie: string;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
    app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });

    // Complete setup and login to get an authenticated session
    await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'test-password-123',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });

    const loginResp = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'test-password-123' },
    });
    sessionCookie = extractSessionCookie(loginResp.headers['set-cookie']);
  });

  afterEach(async () => {
    await app.close();
    cleanup();
  });

  describe('POST /api/devices (create)', () => {
    it('creates a device and returns it with the device token shown once', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });

      expect(resp.statusCode).toBe(201);
      const body = resp.json();
      expect(body.name).toBe(VALID_DEVICE.name);
      expect(body.resolutionWidth).toBe(800);
      expect(body.resolutionHeight).toBe(480);
      expect(body.orientation).toBe('landscape');
      // Device_Profile fields round-trip on the create response
      expect(body.colorModel).toBe('1bit-mono');
      expect(body.conversionAlgorithm).toBe('dither');
      expect(body.conversionThreshold).toBe(128);
      expect(body.imageFormat).toBe('png');
      expect(body.id).toBeTypeOf('number');
      expect(body.createdAt).toBeTypeOf('string');
      // The device token is returned exactly once at creation time (Req 1.2)
      expect(body.deviceToken).toBeTypeOf('string');
      expect(body.deviceToken).toHaveLength(64);
    });

    it('rejects creation with missing name', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, name: '' },
      });
      expect(resp.statusCode).toBe(400);
    });

    it('rejects creation with invalid orientation', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, orientation: 'diagonal' },
      });
      expect(resp.statusCode).toBe(400);
    });

    it('rejects creation with invalid colorModel', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, colorModel: 'sepia' },
      });
      expect(resp.statusCode).toBe(400);
    });

    it('requires authentication', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        payload: VALID_DEVICE,
      });
      expect(resp.statusCode).toBe(401);
    });
  });

  describe('POST /api/devices — Screen_Type_Preset fill (Req 1.5)', () => {
    it("applies the 'eink' preset to unprovided Device_Profile fields", async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: {
          name: 'E-ink device',
          resolutionWidth: 800,
          resolutionHeight: 480,
          orientation: 'landscape',
          screenType: 'eink',
        },
      });

      expect(resp.statusCode).toBe(201);
      const body = resp.json();
      // eink → gray-16 / dither16 / png
      expect(body.screenType).toBe('eink');
      expect(body.colorModel).toBe('gray-16');
      expect(body.conversionAlgorithm).toBe('dither16');
      expect(body.imageFormat).toBe('png');
      // threshold defaults to 128 when not provided
      expect(body.conversionThreshold).toBe(128);
    });

    it('lets an explicit field override the preset default', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: {
          name: 'E-ink device with override',
          resolutionWidth: 800,
          resolutionHeight: 480,
          orientation: 'landscape',
          screenType: 'eink',
          // Override just the conversion algorithm; the rest come from the preset
          conversionAlgorithm: 'grayscale16',
        },
      });

      expect(resp.statusCode).toBe(201);
      const body = resp.json();
      expect(body.screenType).toBe('eink');
      // preset fills colorModel/imageFormat...
      expect(body.colorModel).toBe('gray-16');
      expect(body.imageFormat).toBe('png');
      // ...but the explicit conversionAlgorithm wins over the preset's dither16
      expect(body.conversionAlgorithm).toBe('grayscale16');
    });

    it('falls back to the epaper defaults when no screenType or fields are given', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: {
          name: 'Bare device',
          resolutionWidth: 800,
          resolutionHeight: 480,
          orientation: 'landscape',
        },
      });

      expect(resp.statusCode).toBe(201);
      const body = resp.json();
      // epaper fallback → 1bit-mono / dither / png
      expect(body.colorModel).toBe('1bit-mono');
      expect(body.conversionAlgorithm).toBe('dither');
      expect(body.imageFormat).toBe('png');
      expect(body.screenType).toBeNull();
    });
  });

  describe('render cadence — renderMode + minRenderIntervalSeconds (Phase 3, Req 3.1/3.2.1)', () => {
    it('defaults to lazy / 300s when the cadence fields are omitted on create', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      expect(resp.statusCode).toBe(201);
      const body = resp.json();
      expect(body.renderMode).toBe('lazy');
      expect(body.minRenderIntervalSeconds).toBe(300);
    });

    it('accepts + persists an explicit renderMode and minRenderIntervalSeconds on create', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, renderMode: 'scheduled', minRenderIntervalSeconds: 600 },
      });
      expect(createResp.statusCode).toBe(201);
      const created = createResp.json();
      expect(created.renderMode).toBe('scheduled');
      expect(created.minRenderIntervalSeconds).toBe(600);

      // GET returns the persisted cadence fields.
      const getResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${created.id}`,
        headers: { cookie: sessionCookie },
      });
      expect(getResp.statusCode).toBe(200);
      const fetched = getResp.json();
      expect(fetched.renderMode).toBe('scheduled');
      expect(fetched.minRenderIntervalSeconds).toBe(600);
    });

    it('rejects an invalid renderMode on create (400)', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, renderMode: 'eager' },
      });
      expect(resp.statusCode).toBe(400);
      expect(resp.json().error).toMatch(/renderMode/);
    });

    it('rejects an out-of-range minRenderIntervalSeconds on create (400)', async () => {
      const tooLow = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, minRenderIntervalSeconds: 5 },
      });
      expect(tooLow.statusCode).toBe(400);
      expect(tooLow.json().error).toMatch(/minRenderIntervalSeconds/);

      const tooHigh = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, minRenderIntervalSeconds: 999999 },
      });
      expect(tooHigh.statusCode).toBe(400);

      const nonInteger = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, minRenderIntervalSeconds: 42.5 },
      });
      expect(nonInteger.statusCode).toBe(400);
    });

    it('updates renderMode + minRenderIntervalSeconds via PATCH', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      const patchResp = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { renderMode: 'scheduled', minRenderIntervalSeconds: 1200 },
      });
      expect(patchResp.statusCode).toBe(200);
      const body = patchResp.json();
      expect(body.renderMode).toBe('scheduled');
      expect(body.minRenderIntervalSeconds).toBe(1200);
    });

    it('rejects an invalid renderMode / out-of-range interval via PATCH (400)', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      const badMode = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { renderMode: 'turbo' },
      });
      expect(badMode.statusCode).toBe(400);

      const badInterval = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { minRenderIntervalSeconds: 1 },
      });
      expect(badInterval.statusCode).toBe(400);
    });
  });

  describe('GET /api/devices (list)', () => {
    it('returns an empty list when no devices exist', async () => {
      const resp = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
      });
      expect(resp.statusCode).toBe(200);
      expect(resp.json()).toEqual([]);
    });

    it('never exposes the device token or its hash in list responses (Req 1.5)', async () => {
      // Create two devices
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, name: 'Device 2' },
      });

      const resp = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
      });
      expect(resp.statusCode).toBe(200);
      const devices = resp.json();
      expect(devices).toHaveLength(2);

      for (const device of devices) {
        expect(device).not.toHaveProperty('deviceToken');
        expect(device).not.toHaveProperty('deviceTokenHash');
      }
    });
  });

  describe('GET /api/devices/:id', () => {
    it('returns a single device without the token', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      const resp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json();
      expect(body.id).toBe(id);
      expect(body.name).toBe(VALID_DEVICE.name);
      expect(body).not.toHaveProperty('deviceToken');
      expect(body).not.toHaveProperty('deviceTokenHash');
    });

    it('returns 404 for non-existent device', async () => {
      const resp = await app.inject({
        method: 'GET',
        url: '/api/devices/999',
        headers: { cookie: sessionCookie },
      });
      expect(resp.statusCode).toBe(404);
    });

    it('round-trips all Device_Profile fields and never leaks the token hash (Req 1.5, 1.6)', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: {
          name: 'Full profile device',
          resolutionWidth: 600,
          resolutionHeight: 448,
          orientation: 'portrait',
          colorModel: '7-color',
          conversionAlgorithm: 'palette7',
          conversionThreshold: 200,
          imageFormat: 'jpeg',
          jpegQuality: 65,
          screenType: 'lcd',
        },
      });
      expect(createResp.statusCode).toBe(201);
      const { id } = createResp.json();

      const resp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json();

      // Every Device_Profile field persists and is returned verbatim. The
      // explicit fields win over the lcd preset's defaults.
      expect(body.resolutionWidth).toBe(600);
      expect(body.resolutionHeight).toBe(448);
      expect(body.orientation).toBe('portrait');
      expect(body.colorModel).toBe('7-color');
      expect(body.conversionAlgorithm).toBe('palette7');
      expect(body.conversionThreshold).toBe(200);
      expect(body.imageFormat).toBe('jpeg');
      expect(body.jpegQuality).toBe(65);
      expect(body.screenType).toBe('lcd');

      // The token hash never leaks through the public record.
      expect(body).not.toHaveProperty('deviceToken');
      expect(body).not.toHaveProperty('deviceTokenHash');
    });
  });

  describe('image formats and JPEG quality', () => {
    async function create(extra: Record<string, unknown>) {
      return app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, ...extra },
      });
    }

    it('accepts every standard format on any color model', async () => {
      for (const imageFormat of ['png', 'jpeg', 'bmp24', 'bmp8']) {
        const resp = await create({ imageFormat, colorModel: '1bit-mono' });
        expect(resp.statusCode, imageFormat).toBe(201);
        expect(resp.json().imageFormat).toBe(imageFormat);
      }
    });

    it("rejects the removed formats 'bmp' and 'raw'", async () => {
      for (const imageFormat of ['bmp', 'raw']) {
        const resp = await create({ imageFormat });
        expect(resp.statusCode, imageFormat).toBe(400);
        expect(resp.json().error).toContain('bmp24');
      }
    });

    it('defaults jpegQuality to 80', async () => {
      const resp = await create({});
      expect(resp.statusCode).toBe(201);
      expect(resp.json().jpegQuality).toBe(80);
    });

    it('rejects a jpegQuality outside 1-100 or not an integer', async () => {
      for (const jpegQuality of [0, 101, 50.5, '80']) {
        const resp = await create({ jpegQuality });
        expect(resp.statusCode, String(jpegQuality)).toBe(400);
      }
    });

    it('updates jpegQuality and leaves the cached images non-stale (picked up via fingerprint)', async () => {
      const created = await create({ imageFormat: 'jpeg', jpegQuality: 80 });
      const { id } = created.json();
      const dashboardId = await insertDashboard(db, 'landscape');
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId: id,
        imageData: Buffer.from([1]),
        dataHash: 'h',
        generatedAt: new Date().toISOString(),
        // Built from the current revision (0 for a new dashboard).
        dashboardRev: 0,
      });
      const bad = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { jpegQuality: 0 },
      });
      expect(bad.statusCode).toBe(400);
      const resp = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { jpegQuality: 40 },
      });
      expect(resp.statusCode).toBe(200);
      expect(resp.json().jpegQuality).toBe(40);
      const row = await db.query.renderCache.findFirst();
      // A device profile edit bumps nothing; the fingerprint covers the profile.
      const revision = readRevision(db, dashboardId);
      expect(revision).toBe(0);
      expect(isStale(row!, revision)).toBe(false);
    });
  });

  describe('PATCH /api/devices/:id', () => {
    it('updates device fields', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      const resp = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { name: 'Updated Name', colorModel: 'full-color' },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json();
      expect(body.name).toBe('Updated Name');
      expect(body.colorModel).toBe('full-color');
      // Other fields remain unchanged
      expect(body.resolutionWidth).toBe(800);
    });

    it('applies preset defaults to unprovided fields on update', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      // Switching the screenType to eink fills the profile fields not sent here.
      const resp = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
        payload: { screenType: 'eink' },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json();
      expect(body.screenType).toBe('eink');
      expect(body.colorModel).toBe('gray-16');
      expect(body.conversionAlgorithm).toBe('dither16');
    });
  });

  describe('DELETE /api/devices/:id', () => {
    it('deletes a device and it no longer appears in list', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id } = createResp.json();

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(204);

      const getResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      expect(getResp.statusCode).toBe(404);
    });
  });

  describe('POST /api/devices/:id/regenerate-key', () => {
    it('returns a new device token and invalidates the old one (Req 1.6)', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id, deviceToken: originalToken } = createResp.json();

      const regenResp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/regenerate-key`,
        headers: { cookie: sessionCookie },
      });
      expect(regenResp.statusCode).toBe(200);
      const { deviceToken: newToken } = regenResp.json();
      expect(newToken).toBeTypeOf('string');
      expect(newToken).toHaveLength(64);
      expect(newToken).not.toBe(originalToken);

      // New token resolves to the device
      const foundWithNew = await findDeviceByToken(db, newToken);
      expect(foundWithNew).not.toBeNull();
      expect(foundWithNew!.id).toBe(id);

      // Old token no longer resolves (Req 1.6, property 3)
      const foundWithOld = await findDeviceByToken(db, originalToken);
      expect(foundWithOld).toBeNull();
    });
  });

  async function createLandscapeDevice(): Promise<number> {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: sessionCookie },
      payload: VALID_DEVICE,
    });
    return resp.json().id;
  }

  // ─── Device page management (Phase 2, Req 2.1 / 2.2 / 1.6) ──────────────

  describe('page-0 contract on create (Req 2.1.2, 2.2.3)', () => {
    it('creates page 0 with the given default when defaultDashboardId is provided', async () => {
      const landscapeDashboardId = await insertDashboard(db, 'landscape', 'Default board');

      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, defaultDashboardId: landscapeDashboardId },
      });
      expect(createResp.statusCode).toBe(201);
      const { id } = createResp.json();

      const pagesResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
      });
      expect(pagesResp.statusCode).toBe(200);
      const pages = pagesResp.json();
      expect(pages).toHaveLength(1);
      expect(pages[0].pageOrder).toBe(0);
      expect(pages[0].defaultDashboardId).toBe(landscapeDashboardId);
      // A freshly-materialized page has no schedules yet.
      expect(pages[0].schedules).toEqual([]);
    });

    it('creates NO pages when defaultDashboardId is omitted', async () => {
      const id = await createLandscapeDevice();

      const pagesResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
      });
      expect(pagesResp.statusCode).toBe(200);
      expect(pagesResp.json()).toEqual([]);
    });

    it('rejects create with a mismatched-orientation default dashboard (Req 1.6)', async () => {
      const portraitDashboardId = await insertDashboard(db, 'portrait', 'Portrait default');

      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, defaultDashboardId: portraitDashboardId },
      });
      expect(createResp.statusCode).toBe(400);
      expect(createResp.json().error).toMatch(/orientation/i);
    });

    it('rejects create with a non-existent default dashboard (404)', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, defaultDashboardId: 9999 },
      });
      expect(createResp.statusCode).toBe(404);
    });
  });

  describe('PUT /api/devices/:id/pages/:pageOrder/default — materialize + validate', () => {
    it('materializes page 0 on the first default assignment (Req 2.1.2)', async () => {
      const id = await createLandscapeDevice();
      const landscapeDashboardId = await insertDashboard(db, 'landscape', 'First default');

      const putResp = await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: landscapeDashboardId },
      });
      expect(putResp.statusCode).toBe(200);
      const page = putResp.json();
      expect(page.pageOrder).toBe(0);
      expect(page.defaultDashboardId).toBe(landscapeDashboardId);

      // The page now exists.
      const pagesResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
      });
      expect(pagesResp.json()).toHaveLength(1);
    });

    it('updates an existing page default (Req 2.2)', async () => {
      const id = await createLandscapeDevice();
      const firstDashboardId = await insertDashboard(db, 'landscape', 'First');
      const secondDashboardId = await insertDashboard(db, 'landscape', 'Second');

      await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: firstDashboardId },
      });

      const putResp = await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: secondDashboardId },
      });
      expect(putResp.statusCode).toBe(200);
      expect(putResp.json().defaultDashboardId).toBe(secondDashboardId);
    });

    it('rejects a mismatched-orientation default (400, Req 1.6)', async () => {
      const id = await createLandscapeDevice();
      const portraitDashboardId = await insertDashboard(db, 'portrait', 'Portrait default');

      const putResp = await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: portraitDashboardId },
      });
      expect(putResp.statusCode).toBe(400);
      expect(putResp.json().error).toMatch(/orientation/i);
    });

    it('rejects a non-existent default dashboard (404, Req 2.2)', async () => {
      const id = await createLandscapeDevice();

      const putResp = await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: 9999 },
      });
      expect(putResp.statusCode).toBe(404);
    });

    it('rejects materializing a non-contiguous page order (404)', async () => {
      const id = await createLandscapeDevice();
      const landscapeDashboardId = await insertDashboard(db, 'landscape', 'Board');

      // No page 0 yet, so order 5 is not the next contiguous order (0).
      const putResp = await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/5/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: landscapeDashboardId },
      });
      expect(putResp.statusCode).toBe(404);
    });
  });

  describe('POST /api/devices/:id/pages — append (Req 2.1)', () => {
    it('appends pages at the next order and lists them ordered', async () => {
      const id = await createLandscapeDevice();
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');
      const board2 = await insertDashboard(db, 'landscape', 'Board 2');

      const first = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board1 },
      });
      expect(first.statusCode).toBe(201);
      expect(first.json().pageOrder).toBe(0);

      const second = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board2 },
      });
      expect(second.statusCode).toBe(201);
      expect(second.json().pageOrder).toBe(1);

      const pagesResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
      });
      const pages = pagesResp.json();
      expect(pages.map((p: { pageOrder: number }) => p.pageOrder)).toEqual([0, 1]);
    });

    it('rejects appending a mismatched-orientation page (400, Req 1.6)', async () => {
      const id = await createLandscapeDevice();
      const portraitDashboardId = await insertDashboard(db, 'portrait', 'Portrait');

      const resp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: portraitDashboardId },
      });
      expect(resp.statusCode).toBe(400);
      expect(resp.json().error).toMatch(/orientation/i);
    });
  });

  describe('DELETE /api/devices/:id/pages/:pageOrder — last-page guard (Req 2.1.3)', () => {
    it('returns 409 when deleting the last remaining page', async () => {
      const id = await createLandscapeDevice();
      const board = await insertDashboard(db, 'landscape', 'Only board');
      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board },
      });

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/0`,
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(409);
    });

    it('deletes a non-last page (204) and re-normalizes remaining orders', async () => {
      const id = await createLandscapeDevice();
      const board0 = await insertDashboard(db, 'landscape', 'Board 0');
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');
      const board2 = await insertDashboard(db, 'landscape', 'Board 2');
      for (const b of [board0, board1, board2]) {
        await app.inject({
          method: 'POST',
          url: `/api/devices/${id}/pages`,
          headers: { cookie: sessionCookie },
          payload: { defaultDashboardId: b },
        });
      }

      // Delete the middle page (order 1).
      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/1`,
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(204);

      const pagesResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
      });
      const pages = pagesResp.json();
      // Remaining pages re-normalized to contiguous 0..n-1.
      expect(pages.map((p: { pageOrder: number }) => p.pageOrder)).toEqual([0, 1]);
      // The surviving pages keep board0 and board2 (board1's page was removed).
      expect(pages.map((p: { defaultDashboardId: number }) => p.defaultDashboardId)).toEqual([
        board0,
        board2,
      ]);
    });

    it('returns 404 when deleting a non-existent page', async () => {
      const id = await createLandscapeDevice();
      const board = await insertDashboard(db, 'landscape', 'Board');
      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board },
      });

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/9`,
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(404);
    });
  });

  describe('per-page schedule CRUD (Req 2.2.4, 1.6)', () => {
    /** Creates a landscape device with a materialized page 0 and returns its id. */
    async function deviceWithPage0(): Promise<number> {
      const id = await createLandscapeDevice();
      const board = await insertDashboard(db, 'landscape', 'Page 0 default');
      await app.inject({
        method: 'PUT',
        url: `/api/devices/${id}/pages/0/default`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: board },
      });
      return id;
    }

    it('creates, lists, updates, and deletes a schedule under a page', async () => {
      const id = await deviceWithPage0();
      const scheduleBoard = await insertDashboard(db, 'landscape', 'Schedule board');

      const createResp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: scheduleBoard, startTime: '08:00', endTime: '12:00' },
      });
      expect(createResp.statusCode).toBe(201);
      const scheduleId = createResp.json().id;

      const listResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
      });
      expect(listResp.statusCode).toBe(200);
      expect(listResp.json()).toHaveLength(1);

      const patchResp = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${id}/pages/0/schedules/${scheduleId}`,
        headers: { cookie: sessionCookie },
        payload: { endTime: '11:00' },
      });
      expect(patchResp.statusCode).toBe(200);
      expect(patchResp.json().endTime).toBe('11:00');

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/0/schedules/${scheduleId}`,
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(204);

      const afterResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
      });
      expect(afterResp.json()).toEqual([]);
    });

    it('rejects a schedule referencing a mismatched-orientation dashboard (400, Req 1.6)', async () => {
      const id = await deviceWithPage0();
      const portraitDashboardId = await insertDashboard(db, 'portrait', 'Portrait schedule');

      const resp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: portraitDashboardId, startTime: '08:00', endTime: '12:00' },
      });
      expect(resp.statusCode).toBe(400);
      expect(resp.json().error).toMatch(/orientation/i);
    });

    it('rejects an overlapping schedule (409)', async () => {
      const id = await deviceWithPage0();
      const board = await insertDashboard(db, 'landscape', 'Schedule board');

      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: board, startTime: '08:00', endTime: '12:00' },
      });

      const overlap = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: board, startTime: '10:00', endTime: '14:00' },
      });
      expect(overlap.statusCode).toBe(409);
    });

    it('returns 404 for a schedule on a non-existent page', async () => {
      const id = await deviceWithPage0();
      const board = await insertDashboard(db, 'landscape', 'Schedule board');

      const resp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/7/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: board, startTime: '08:00', endTime: '12:00' },
      });
      expect(resp.statusCode).toBe(404);
    });
  });

  // ─── Regression: empty-body application/json requests (Bug 1) ───────────
  //
  // Fastify's default application/json parser rejects a request that sets
  // `Content-Type: application/json` but sends no body with 400
  // FST_ERR_CTP_EMPTY_JSON_BODY. HTTP clients and device firmware routinely
  // send that header on body-less requests (DELETE pages, regenerate-key), so
  // app.ts installs a custom parser that treats an empty/whitespace body as
  // "no body" (handler runs) while still erroring on malformed JSON. These
  // cases reproduce the empty-body path by setting the json content-type header
  // and omitting `payload`; they fail (400) against the pre-fix code.
  describe('empty-body application/json requests reach their handler (Bug 1 regression)', () => {
    const JSON_CT = { 'content-type': 'application/json' } as const;

    /** Creates a landscape device and appends `count` pages, returning its id. */
    async function deviceWithPages(count: number): Promise<number> {
      const id = await createLandscapeDevice();
      for (let i = 0; i < count; i++) {
        const board = await insertDashboard(db, 'landscape', `Board ${i}`);
        await app.inject({
          method: 'POST',
          url: `/api/devices/${id}/pages`,
          headers: { cookie: sessionCookie },
          payload: { defaultDashboardId: board },
        });
      }
      return id;
    }

    it('DELETE last page with json content-type and no body → 409 (not 400)', async () => {
      const id = await deviceWithPages(1);

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/0`,
        headers: { cookie: sessionCookie, ...JSON_CT },
      });
      // The handler runs and hits the last-page guard; the empty body must NOT
      // be rejected as FST_ERR_CTP_EMPTY_JSON_BODY (400).
      expect(delResp.statusCode).toBe(409);
    });

    it('DELETE a non-last page with json content-type and no body → 204', async () => {
      const id = await deviceWithPages(2);

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}/pages/0`,
        headers: { cookie: sessionCookie, ...JSON_CT },
      });
      expect(delResp.statusCode).toBe(204);
    });

    it('POST regenerate-key with json content-type and no body → 200', async () => {
      const id = await createLandscapeDevice();

      const regenResp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/regenerate-key`,
        headers: { cookie: sessionCookie, ...JSON_CT },
      });
      expect(regenResp.statusCode).toBe(200);
      expect(regenResp.json().deviceToken).toBeTypeOf('string');
    });

    it('a present-but-malformed JSON body on a body-expecting POST still → 400', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/dashboards',
        headers: { cookie: sessionCookie, ...JSON_CT },
        payload: '{not json',
      });
      expect(resp.statusCode).toBe(400);
    });
  });

  // ─── Regression: DELETE device with dependents (Bug 2) ──────────────────
  //
  // Deleting a device that owns pages / schedules / render_cache rows used to
  // fail with a FOREIGN KEY constraint error (createTestDb opens the DB with
  // foreign_keys ON). deleteDevice now removes dependents in FK-safe order
  // inside a transaction. This route-level case asserts the 204; the full
  // orphan-row cascade is asserted at the service level in pages.test.ts.
  describe('DELETE /api/devices/:id with dependents (Bug 2 regression)', () => {
    it('deletes a device that owns a page + schedule + render_cache row → 204', async () => {
      const id = await createLandscapeDevice();
      const board = await insertDashboard(db, 'landscape', 'Dependent board');

      // Page 0 + an appended page.
      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board },
      });
      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages`,
        headers: { cookie: sessionCookie },
        payload: { defaultDashboardId: board },
      });

      // A schedule on page 0.
      await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/pages/0/schedules`,
        headers: { cookie: sessionCookie },
        payload: { dashboardId: board, startTime: '08:00', endTime: '12:00' },
      });

      // Seed a render_cache row directly (keyed by (dashboardId, deviceId)).
      await db.insert(schema.renderCache).values({
        dashboardId: board,
        deviceId: id,
        imageData: Buffer.from([0x1, 0x2, 0x3]),
        dataHash: 'seed-hash',
        generatedAt: new Date().toISOString(),
      });

      const delResp = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      // Pre-fix: this threw a FOREIGN KEY constraint error (→ 500).
      expect(delResp.statusCode).toBe(204);

      const getResp = await app.inject({
        method: 'GET',
        url: `/api/devices/${id}`,
        headers: { cookie: sessionCookie },
      });
      expect(getResp.statusCode).toBe(404);
    });

    it('deleting a non-existent device → 404', async () => {
      const delResp = await app.inject({
        method: 'DELETE',
        url: '/api/devices/9999',
        headers: { cookie: sessionCookie },
      });
      expect(delResp.statusCode).toBe(404);
    });
  });

  describe('findDeviceByToken (lookup)', () => {
    it('resolves a valid token to the correct device', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id, deviceToken } = createResp.json();

      const found = await findDeviceByToken(db, deviceToken);
      expect(found).not.toBeNull();
      expect(found!.id).toBe(id);
      expect(found!.name).toBe(VALID_DEVICE.name);
    });

    it('returns null for an invalid/unknown token (uniform error, Req 1.4)', async () => {
      // Create a device so there's at least one in the DB
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });

      const found = await findDeviceByToken(db, 'totally-invalid-token-that-does-not-exist');
      expect(found).toBeNull();
    });

    it('returns null for an empty token', async () => {
      const found = await findDeviceByToken(db, '');
      expect(found).toBeNull();
    });

    it('correctly distinguishes between multiple devices', async () => {
      const resp1 = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, name: 'Device 1' },
      });
      const resp2 = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: { ...VALID_DEVICE, name: 'Device 2' },
      });

      const { id: id1, deviceToken: token1 } = resp1.json();
      const { id: id2, deviceToken: token2 } = resp2.json();

      const found1 = await findDeviceByToken(db, token1);
      const found2 = await findDeviceByToken(db, token2);

      expect(found1!.id).toBe(id1);
      expect(found2!.id).toBe(id2);
    });
  });
});
