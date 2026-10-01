import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { createTestDb } from './db/testHelpers.js';
import type { RestoreGateLike } from './modules/backup/routes.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

describe('buildApp', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('exposes GET /health on the admin listener', async () => {
    const { db, cleanup: dbCleanup } = createTestDb();
    cleanup = dbCleanup;
    const app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; listener: string };
    expect(body.status).toBe('ok');
    expect(body.listener).toBe('admin');

    await app.close();
  });

  it('exposes GET /health on the image listener', async () => {
    const { db, cleanup: dbCleanup } = createTestDb();
    cleanup = dbCleanup;
    const app = buildApp({ listener: 'image', db });
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; listener: string };
    expect(body.status).toBe('ok');
    expect(body.listener).toBe('image');

    await app.close();
  });
});

/**
 * Restore_Gate admin write guard (Feature: backup-restore, Task 5.3).
 *
 * Part of the gate property: *While the Restore_Gate is active, every
 * administrative write is rejected with a service-unavailable response.* The
 * guard is an `onRequest` hook registered on the admin listener BEFORE the auth
 * hook (see `app.ts`), so it fires pre-routing. We disable auth here
 * (`disableAuth: true`) so these tests isolate the gate guard rather than the
 * session auth hook.
 *
 * Assertions:
 *   - mutating methods (POST/PUT/PATCH/DELETE) are rejected with 503 while active
 *   - reads (GET) pass through the guard (notably the restore-status GET path)
 *   - `POST /api/restore` is NOT blocked by the guard (the restore must be
 *     startable; the backup routes enforce the second-restore 503 themselves)
 *   - with an inactive gate, mutating methods pass through the guard
 */
describe('admin Restore_Gate write guard (Req 9.2, 15.1)', () => {
  let app: FastifyInstance | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  /** Builds the admin app with the given gate and auth disabled. */
  function buildAdmin(restoreGate: RestoreGateLike): FastifyInstance {
    const { db, cleanup: dbCleanup } = createTestDb();
    cleanup = dbCleanup;
    const built = buildApp({
      listener: 'admin',
      db,
      sessionSecret: SESSION_SECRET,
      disableAuth: true,
      restoreGate,
    });
    app = built;
    return built;
  }

  const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

  for (const method of MUTATING_METHODS) {
    it(`rejects ${method} on an admin route with 503 while the gate is active`, async () => {
      const admin = buildAdmin({ isActive: true });
      // The guard runs pre-routing, so the exact route need not exist — the
      // 503 is produced by the onRequest hook before the router is consulted.
      const resp = await admin.inject({ method, url: '/api/devices' });

      expect(resp.statusCode).toBe(503);
      expect(resp.json()).toEqual({ error: 'A restore is in progress' });
    });
  }

  it('lets a GET pass through the guard while the gate is active', async () => {
    const admin = buildAdmin({ isActive: true });
    // `GET /api/me` is a real admin route; with auth disabled it returns 200.
    const resp = await admin.inject({ method: 'GET', url: '/api/me' });

    expect(resp.statusCode).toBe(200);
  });

  it('does not block POST /api/restore while the gate is active', async () => {
    const admin = buildAdmin({ isActive: true });
    // The guard must let the restore-start route through. `POST /api/restore`
    // is not registered by the current admin app, so passing the guard means
    // the request reaches routing/fallback — crucially NOT the guard's 503.
    // (A 503 here would mean the guard wrongly blocked it.)
    const resp = await admin.inject({ method: 'POST', url: '/api/restore' });

    expect(resp.statusCode).not.toBe(503);
  });

  it('lets mutating methods through the guard when the gate is inactive', async () => {
    const admin = buildAdmin({ isActive: false });
    // With the gate inactive the guard is a no-op, so a POST to an unknown API
    // route reaches the router and 404s rather than being blocked with 503.
    const resp = await admin.inject({ method: 'POST', url: '/api/does-not-exist' });

    expect(resp.statusCode).not.toBe(503);
  });
});
