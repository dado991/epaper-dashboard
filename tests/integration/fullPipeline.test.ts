/**
 * Full production pipeline integration test.
 *
 * Runs against the isolated integration stack (see composeHarness.ts) and
 * exercises the complete flow with session auth enabled:
 * 1. First-run setup wizard (or the already-configured path)
 * 2. Login + session authentication, protected routes
 * 3. Create a device, receive its token once
 * 4. Create a static_text widget (classified as static, no fetch interval)
 * 5. Create a dashboard and assign the widget to a slot
 * 6. Bind the dashboard to the device's page 0
 * 7. Fetch the rendered image from the LAN-only port
 *    (snapshot → HTML → Puppeteer → device-profile conversion → PNG)
 * 8. Conditional requests (If-None-Match → 304)
 * 9. Uniform 401 for missing/invalid device tokens
 */

import { describe, expect, it } from 'vitest';
import { ADMIN_BASE, IMAGE_BASE } from './composeHarness.js';
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  AdminClient,
  expectPng,
  fetchImage,
} from './adminClient.js';

describe('full production pipeline', () => {
  const api = new AdminClient();
  let deviceToken: string;
  let deviceId: number;
  let widgetId: number;
  let dashboardId: number;
  // Another file may already have completed first-run setup on the shared stack.
  let alreadyConfigured = false;

  // --- 1. Setup wizard ---
  it('setup wizard: reports setup status', async () => {
    const data = await api.json<{ setupComplete?: boolean; configured?: boolean }>(
      'GET',
      '/api/setup/status',
      undefined,
      200,
    );
    const configured = data.setupComplete ?? data.configured;
    expect(typeof configured).toBe('boolean');
    alreadyConfigured = configured === true;
  });

  it('setup wizard: creates the admin account (or it already exists)', async () => {
    const res = await api.fetch('POST', '/api/setup', {
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });
    expect(res.status).toBe(alreadyConfigured ? 409 : 201);
  });

  it('setup wizard: rejects a second setup attempt with 409', async () => {
    const res = await api.fetch('POST', '/api/setup', {
      username: 'admin2',
      password: 'Another123!',
      timezone: 'UTC',
      unitSystem: 'imperial',
    });
    expect(res.status).toBe(409);
  });

  // --- 2. Login / protected routes ---
  it('login: authenticates with valid credentials', async () => {
    await api.login();
    const res = await api.fetch('GET', '/api/devices');
    expect(res.status).toBe(200);
  });

  it('login: rejects invalid credentials', async () => {
    const res = await fetch(`${ADMIN_BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN_USERNAME, password: 'wrong' }),
    });
    expect(res.status).toBe(401);
  });

  it('protected routes: unauthenticated request returns 401', async () => {
    const res = await fetch(`${ADMIN_BASE}/api/devices`);
    expect(res.status).toBe(401);
  });

  it('unknown /api route returns a JSON 404, not the SPA shell', async () => {
    const res = await api.fetch('GET', '/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  // --- 3. Create device ---
  it('device: creates a device and returns its token once', async () => {
    const data = await api.json<{ id: number; deviceToken: string; renderMode: string }>(
      'POST',
      '/api/devices',
      {
        name: 'Integration Test Device',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      },
      201,
    );
    expect(data.id).toBeGreaterThan(0);
    expect(data.deviceToken.length).toBeGreaterThan(10);
    expect(data.renderMode).toBe('lazy');
    deviceToken = data.deviceToken;
    deviceId = data.id;
  });

  it('device: the token is not exposed in the device list', async () => {
    const devices = await api.json<Array<{ deviceToken?: string }>>(
      'GET',
      '/api/devices',
      undefined,
      200,
    );
    for (const d of devices) {
      expect(d.deviceToken).toBeUndefined();
    }
  });

  // --- 4. Create widget ---
  it('widget: creates a static_text widget classified as static', async () => {
    const data = await api.json<{
      id: number;
      dataSource: string;
      minFetchIntervalMinutes: number;
    }>(
      'POST',
      '/api/widgets',
      {
        name: 'Pipeline Test Widget',
        type: 'static_text',
        config: { text: 'Hello from integration test!' },
      },
      201,
    );
    expect(data.id).toBeGreaterThan(0);
    expect(data.dataSource).toBe('static');
    expect(data.minFetchIntervalMinutes).toBe(0);
    widgetId = data.id;
  });

  // --- 5. Create dashboard and assign widget ---
  it('dashboard: creates a dashboard on the built-in single layout', async () => {
    const data = await api.json<{ id: number }>(
      'POST',
      '/api/dashboards',
      {
        name: 'Pipeline Test Dashboard',
        layoutId: await api.builtinLayoutId('single'),
        orientation: 'landscape',
      },
      201,
    );
    expect(data.id).toBeGreaterThan(0);
    dashboardId = data.id;
  });

  it('dashboard: assigns the widget to slot 0', async () => {
    const res = await api.fetch('PUT', `/api/dashboards/${dashboardId}/widgets/0`, { widgetId });
    expect(res.status).toBe(204);
  });

  // --- 6. Bind dashboard to the device's page 0 ---
  it('device: sets the dashboard as the page-0 default', async () => {
    const page = await api.json<{ pageOrder: number; defaultDashboardId: number }>(
      'PUT',
      `/api/devices/${deviceId}/pages/0/default`,
      { dashboardId },
      200,
    );
    expect(page.pageOrder).toBe(0);
    expect(page.defaultDashboardId).toBe(dashboardId);
  });

  // --- 7. Fetch image (full render pipeline) ---
  it('image endpoint: serves the rendered PNG for a valid device token', async () => {
    const res = await fetchImage(IMAGE_BASE, deviceToken);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('etag')).toBeTruthy();
    expect(res.headers.get('last-modified')).toBeTruthy();
    expectPng(Buffer.from(await res.arrayBuffer()));
  }, 60_000); // first render includes the Chromium cold start

  // --- 8. Conditional request ---
  it('image endpoint: If-None-Match with the current ETag returns 304', async () => {
    const first = await fetchImage(IMAGE_BASE, deviceToken);
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();

    const second = await fetchImage(IMAGE_BASE, deviceToken, etag!);
    expect(second.status).toBe(304);
  });

  // --- 9. Uniform 401 ---
  it('image endpoint: invalid device token returns uniform 401', async () => {
    const res = await fetch(`${IMAGE_BASE}/image?device_token=completely-invalid-token`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('Unauthorized');
  });

  it('image endpoint: missing device token returns uniform 401', async () => {
    const res = await fetch(`${IMAGE_BASE}/image`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('Unauthorized');
  });

  it('image endpoint: responses for missing and invalid tokens are identical', async () => {
    const missing = await fetch(`${IMAGE_BASE}/image`);
    const invalid = await fetch(`${IMAGE_BASE}/image?device_token=fake`);
    expect(missing.status).toBe(invalid.status);
    expect(await missing.text()).toBe(await invalid.text());
  });
});
