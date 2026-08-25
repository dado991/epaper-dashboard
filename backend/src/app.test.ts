import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

describe('buildApp', () => {
  it('exposes GET /health on the admin listener', async () => {
    const app = buildApp({ listener: 'admin', logger: false });
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; listener: string };
    expect(body.status).toBe('ok');
    expect(body.listener).toBe('admin');

    await app.close();
  });

  it('exposes GET /health on the image listener', async () => {
    const app = buildApp({ listener: 'image', logger: false });
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; listener: string };
    expect(body.status).toBe('ok');
    expect(body.listener).toBe('image');

    await app.close();
  });
});
