import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import { findDeviceByApiKey } from './service.js';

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
    app = buildApp({ listener: 'admin', logger: false, db, sessionSecret: SESSION_SECRET });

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
    it('creates a device and returns it with the API key shown once', async () => {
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
      // The API key is returned exactly once at creation time (Req 1.2)
      expect(body.apiKey).toBeTypeOf('string');
      expect(body.apiKey).toHaveLength(64);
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

    it('never exposes the API key or its hash in list responses (Req 1.5)', async () => {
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
        expect(device).not.toHaveProperty('apiKey');
        expect(device).not.toHaveProperty('apiKeyHash');
      }
    });
  });

  describe('GET /api/devices/:id', () => {
    it('returns a single device without the key', async () => {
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
      expect(body).not.toHaveProperty('apiKey');
      expect(body).not.toHaveProperty('apiKeyHash');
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
    it('returns a new API key and invalidates the old one (Req 1.6)', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id, apiKey: originalKey } = createResp.json();

      const regenResp = await app.inject({
        method: 'POST',
        url: `/api/devices/${id}/regenerate-key`,
        headers: { cookie: sessionCookie },
      });
      expect(regenResp.statusCode).toBe(200);
      const { apiKey: newKey } = regenResp.json();
      expect(newKey).toBeTypeOf('string');
      expect(newKey).toHaveLength(64);
      expect(newKey).not.toBe(originalKey);

      // New key resolves to the device
      const foundWithNew = await findDeviceByApiKey(db, newKey);
      expect(foundWithNew).not.toBeNull();
      expect(foundWithNew!.id).toBe(id);

      // Old key no longer resolves (Req 1.6, property 3)
      const foundWithOld = await findDeviceByApiKey(db, originalKey);
      expect(foundWithOld).toBeNull();
    });
  });

  describe('findDeviceByApiKey (lookup)', () => {
    it('resolves a valid key to the correct device', async () => {
      const createResp = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });
      const { id, apiKey } = createResp.json();

      const found = await findDeviceByApiKey(db, apiKey);
      expect(found).not.toBeNull();
      expect(found!.id).toBe(id);
      expect(found!.name).toBe(VALID_DEVICE.name);
    });

    it('returns null for an invalid/unknown key (uniform error, Req 1.4)', async () => {
      // Create a device so there's at least one in the DB
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: sessionCookie },
        payload: VALID_DEVICE,
      });

      const found = await findDeviceByApiKey(db, 'totally-invalid-key-that-does-not-exist');
      expect(found).toBeNull();
    });

    it('returns null for an empty key', async () => {
      const found = await findDeviceByApiKey(db, '');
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

      const { id: id1, apiKey: key1 } = resp1.json();
      const { id: id2, apiKey: key2 } = resp2.json();

      const found1 = await findDeviceByApiKey(db, key1);
      const found2 = await findDeviceByApiKey(db, key2);

      expect(found1!.id).toBe(id1);
      expect(found2!.id).toBe(id2);
    });
  });
});
