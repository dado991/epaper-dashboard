import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createTestDb } from './db/testHelpers.js';

describe('buildApp', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('exposes GET /health on the admin listener', async () => {
    const { db, cleanup: dbCleanup } = createTestDb();
    cleanup = dbCleanup;
    const app = buildApp({ listener: 'admin', logger: false, db, sessionSecret: 'test-secret-at-least-32-characters-long' });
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
    const app = buildApp({ listener: 'image', logger: false, db });
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; listener: string };
    expect(body.status).toBe('ok');
    expect(body.listener).toBe('image');

    await app.close();
  });
});
