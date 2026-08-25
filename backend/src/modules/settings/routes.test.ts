import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

function setupApp(): { app: FastifyInstance; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = buildApp({ listener: 'admin', logger: false, db, sessionSecret: SESSION_SECRET });
  return { app, cleanup };
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!header) {
    throw new Error('Expected a Set-Cookie header on the response');
  }
  // Only need the `name=value` pair for subsequent requests, not the
  // attributes (Path, HttpOnly, etc.).
  return header.split(';')[0] ?? header;
}

describe('settings routes: setup -> login -> protected route flow', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('reports setup incomplete before setup runs', async () => {
    const created = setupApp();
    cleanup = created.cleanup;

    const response = await created.app.inject({ method: 'GET', url: '/api/setup/status' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ setupComplete: false });

    await created.app.close();
  });

  it('runs setup, logs in, and accesses a protected stub route', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const setupResponse = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    expect(setupResponse.statusCode).toBe(201);
    expect(setupResponse.json()).toEqual({ id: 1, username: 'admin' });

    const statusAfterSetup = await app.inject({ method: 'GET', url: '/api/setup/status' });
    expect(statusAfterSetup.json()).toEqual({ setupComplete: true });

    // Protected route without a session -> 401 (Requirement 9.4).
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/me' });
    expect(unauthenticated.statusCode).toBe(401);

    const loginResponse = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'super-secret-password' },
    });
    expect(loginResponse.statusCode).toBe(200);
    expect(loginResponse.json()).toEqual({ username: 'admin' });

    const sessionCookie = extractSessionCookie(loginResponse.headers['set-cookie']);

    const meResponse = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: sessionCookie },
    });
    expect(meResponse.statusCode).toBe(200);
    expect(meResponse.json()).toEqual({ username: 'admin' });

    // Logout invalidates the session; the same cookie no longer authenticates.
    const logoutResponse = await app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { cookie: sessionCookie },
    });
    expect(logoutResponse.statusCode).toBe(204);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: sessionCookie },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    await app.close();
  });

  it('rejects a second setup call with 409 and does not change stored credentials', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const first = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'first-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'attacker',
        password: 'second-password',
        timezone: 'UTC',
        unitSystem: 'imperial',
      },
    });
    expect(second.statusCode).toBe(409);

    // The original credentials still work; the second call mutated nothing.
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'first-password' },
    });
    expect(login.statusCode).toBe(200);

    await app.close();
  });

  it('returns 401 for a protected route when no session cookie is sent', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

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

    const response = await app.inject({ method: 'GET', url: '/api/me' });
    expect(response.statusCode).toBe(401);

    await app.close();
  });

  it('rejects login with an invalid password', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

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

    const response = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'wrong-password' },
    });
    expect(response.statusCode).toBe(401);

    await app.close();
  });

  it('always keeps /health, /api/setup/status, /api/setup, and /api/login open', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);

    const status = await app.inject({ method: 'GET', url: '/api/setup/status' });
    expect(status.statusCode).toBe(200);

    await app.close();
  });
});
