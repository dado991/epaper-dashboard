import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import { findDeviceByToken } from './service.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

const VALID_DEVICE = {
  name: 'reTerminal E1001',
  resolutionWidth: 800,
  resolutionHeight: 480,
  orientation: 'landscape',
  colorMode: 'monochrome',
};

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!header) throw new Error('Expected Set-Cookie header');
  return header.split(';')[0] ?? header;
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
      expect(body.colorMode).toBe('monochrome');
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

    it('requires authentication', async () => {
      const resp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        payload: VALID_DEVICE,
      });
      expect(resp.statusCode).toBe(401);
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
        payload: { name: 'Updated Name', colorMode: 'color' },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json();
      expect(body.name).toBe('Updated Name');
      expect(body.colorMode).toBe('color');
      // Other fields remain unchanged
      expect(body.resolutionWidth).toBe(800);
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
