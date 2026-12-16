import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';

/**
 * The widget connection checks (Immich albums/ping, Home Assistant ping) take
 * an API key or token. They must be POST with a JSON body so the secret never
 * appears in a URL, and therefore never in a server or reverse-proxy log.
 */

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

function setupApp(): { app: FastifyInstance; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });
  return { app, cleanup };
}

async function authenticatedCookie(app: FastifyInstance): Promise<string> {
  await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: {
      username: 'admin',
      password: 'super-secret-password',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    },
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'admin', password: 'super-secret-password' },
  });
  const header = Array.isArray(login.headers['set-cookie'])
    ? login.headers['set-cookie'][0]
    : login.headers['set-cookie'];
  return header?.split(';')[0] ?? '';
}

function stubFetch(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  const fetchMock = vi.fn(async () => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.ok === false ? 'Unauthorized' : 'OK',
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('widget connection check routes', () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.unstubAllGlobals();
  });

  async function authed() {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    return { app, cookie: await authenticatedCookie(app) };
  }

  it.each([
    ['/api/widgets/immich/ping'],
    ['/api/widgets/immich/albums'],
    ['/api/widgets/home-assistant/ping'],
  ])('%s no longer answers GET (secrets must not travel in a query string)', async (url) => {
    const { app, cookie } = await authed();
    const res = await app.inject({
      method: 'GET',
      url: `${url}?serverUrl=https%3A%2F%2Fx.test&baseUrl=http%3A%2F%2Fx.test&apiKey=k&token=t`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });

  describe('POST /api/widgets/immich/ping', () => {
    it('requires serverUrl and apiKey in the body', async () => {
      const { app, cookie } = await authed();
      const noUrl = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { apiKey: 'k' },
      });
      expect(noUrl.statusCode).toBe(400);
      expect(noUrl.json()).toEqual({ error: 'serverUrl is required' });
      const noKey = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { serverUrl: 'https://immich.test' },
      });
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json()).toEqual({ error: 'apiKey is required' });
    });

    it('rejects an invalid or non-http URL', async () => {
      const { app, cookie } = await authed();
      const bad = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { serverUrl: 'not a url', apiKey: 'k' },
      });
      expect(bad.statusCode).toBe(400);
      const ftp = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { serverUrl: 'ftp://immich.test', apiKey: 'k' },
      });
      expect(ftp.statusCode).toBe(400);
    });

    it('sends the key to Immich as a header, never in the URL', async () => {
      const { app, cookie } = await authed();
      const fetchMock = stubFetch([]);
      const res = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { serverUrl: 'https://immich.test/', apiKey: 'SECRET-KEY' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        { headers: Record<string, string> },
      ];
      expect(calledUrl).toBe('https://immich.test/api/albums');
      expect(init.headers['x-api-key']).toBe('SECRET-KEY');
    });

    it('reports a rejected key as a structured failure', async () => {
      const { app, cookie } = await authed();
      stubFetch({}, { ok: false, status: 401 });
      const res = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/ping',
        headers: { cookie },
        payload: { serverUrl: 'https://immich.test', apiKey: 'wrong' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(false);
      expect(JSON.stringify(res.json())).not.toContain('wrong');
    });
  });

  describe('POST /api/widgets/immich/albums', () => {
    it('requires serverUrl and apiKey in the body', async () => {
      const { app, cookie } = await authed();
      const res = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/albums',
        headers: { cookie },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'serverUrl is required' });
    });

    it('returns the album summaries', async () => {
      const { app, cookie } = await authed();
      stubFetch([
        { id: 'a1', albumName: 'Holidays', assetCount: 12, ownerId: 'ignored' },
        { id: 'a2', albumName: 'Pets', assetCount: 3 },
      ]);
      const res = await app.inject({
        method: 'POST',
        url: '/api/widgets/immich/albums',
        headers: { cookie },
        payload: { serverUrl: 'https://immich.test', apiKey: 'k' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        albums: [
          { id: 'a1', albumName: 'Holidays', assetCount: 12 },
          { id: 'a2', albumName: 'Pets', assetCount: 3 },
        ],
      });
    });
  });

  describe('POST /api/widgets/home-assistant/ping', () => {
    it('requires baseUrl and token in the body', async () => {
      const { app, cookie } = await authed();
      const noUrl = await app.inject({
        method: 'POST',
        url: '/api/widgets/home-assistant/ping',
        headers: { cookie },
        payload: { token: 't' },
      });
      expect(noUrl.statusCode).toBe(400);
      expect(noUrl.json()).toEqual({ error: 'baseUrl is required' });
      const noToken = await app.inject({
        method: 'POST',
        url: '/api/widgets/home-assistant/ping',
        headers: { cookie },
        payload: { baseUrl: 'http://ha.test:8123' },
      });
      expect(noToken.statusCode).toBe(400);
      expect(noToken.json()).toEqual({ error: 'token is required' });
    });

    it('sends the token as a bearer header, never in the URL', async () => {
      const { app, cookie } = await authed();
      const fetchMock = stubFetch({ message: 'API running.' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/widgets/home-assistant/ping',
        headers: { cookie },
        payload: { baseUrl: 'http://ha.test:8123/', token: 'SECRET-TOKEN' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        { headers: Record<string, string> },
      ];
      expect(calledUrl).toBe('http://ha.test:8123/api/');
      expect(init.headers.Authorization).toBe('Bearer SECRET-TOKEN');
    });
  });

  it('requires a session', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    await authenticatedCookie(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/widgets/immich/ping',
      payload: { serverUrl: 'https://immich.test', apiKey: 'k' },
    });
    expect(res.statusCode).toBe(401);
  });
});
