/**
 * Full production pipeline integration test.
 *
 * Runs against the real Docker Compose stack and exercises the complete flow:
 * 1. First-run setup wizard
 * 2. Login + session authentication
 * 3. Create a device, receive device token
 * 4. Create a static_text widget
 * 5. Create a dashboard and assign the widget to a slot
 * 6. Assign the dashboard to the device
 * 7. Fetch the rendered image from the LAN-only port (full pipeline: HTML → Puppeteer → conversion → PNG)
 * 8. Verify conditional requests (If-None-Match → 304)
 * 9. Verify invalid device token returns uniform 401
 */

import { describe, expect, it } from 'vitest';

const ADMIN_BASE = 'http://localhost:8080';
const IMAGE_BASE = 'http://localhost:8081';

/** Stores session cookie across requests. */
let sessionCookie = '';

/** Helper: make an authenticated admin API request. */
async function adminFetch(
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const opts: RequestInit = {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(sessionCookie ? { Cookie: sessionCookie } : {}),
    },
    redirect: 'manual',
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  return fetch(`${ADMIN_BASE}${path}`, opts);
}

/** Extract and store the set-cookie header for session persistence. */
function saveCookie(response: Response): void {
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) {
    // Extract just the cookie key=value part (before any ; attributes)
    const cookie = setCookie.split(';')[0];
    if (cookie) {
      sessionCookie = cookie;
    }
  }
}

describe('full production pipeline', () => {
  let deviceToken: string;
  let deviceId: number;
  let widgetId: number;
  let dashboardId: number;

  // --- 1. Setup wizard ---
  it('setup wizard: system is not yet configured', async () => {
    const res = await adminFetch('GET', '/api/setup/status');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { setupComplete: boolean };
    // On a fresh stack it should be false (or the endpoint returns configured: false)
    // Accept either field name since the implementation may vary
    expect(data.setupComplete === false || (data as { configured?: boolean }).configured === false).toBe(
      true,
    );
  });

  it('setup wizard: creates admin account', async () => {
    const res = await adminFetch('POST', '/api/setup', {
      username: 'admin',
      password: 'IntegrationTest123!',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });
    expect(res.status).toBe(201);
    saveCookie(res);
  });

  it('setup wizard: rejects second setup attempt with 409', async () => {
    const res = await adminFetch('POST', '/api/setup', {
      username: 'admin2',
      password: 'Another123!',
      timezone: 'UTC',
      unitSystem: 'imperial',
    });
    expect(res.status).toBe(409);
  });

  // --- 2. Login ---
  it('login: authenticates with valid credentials', async () => {
    const res = await adminFetch('POST', '/api/login', {
      username: 'admin',
      password: 'IntegrationTest123!',
    });
    expect(res.status).toBe(200);
    saveCookie(res);
  });

  it('login: rejects invalid credentials', async () => {
    const res = await fetch(`${ADMIN_BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    expect(res.status).toBe(401);
  });

  // --- 3. Protected routes ---
  it('protected routes: unauthenticated request returns 401', async () => {
    const res = await fetch(`${ADMIN_BASE}/api/devices`, {
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(401);
  });

  // --- 4. Create device ---
  it('device: creates a device and returns device token', async () => {
    const res = await adminFetch('POST', '/api/devices', {
      name: 'Integration Test Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { id: number; deviceToken: string };
    expect(data.deviceToken).toBeDefined();
    expect(data.deviceToken.length).toBeGreaterThan(10);
    expect(data.id).toBeGreaterThan(0);
    deviceToken = data.deviceToken;
    deviceId = data.id;
  });

  it('device: device token is not shown in device list', async () => {
    const res = await adminFetch('GET', '/api/devices');
    expect(res.status).toBe(200);
    const devices = (await res.json()) as Array<{ deviceToken?: string }>;
    for (const d of devices) {
      expect(d.deviceToken).toBeUndefined();
    }
  });

  // --- 5. Create widget ---
  it('widget: creates a static_text widget', async () => {
    const res = await adminFetch('POST', '/api/widgets', {
      name: 'Pipeline Test Widget',
      type: 'static_text',
      config: { text: 'Hello from integration test!', conversionMode: 'threshold' },
      refreshIntervalSeconds: 3600,
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { id: number };
    expect(data.id).toBeGreaterThan(0);
    widgetId = data.id;
  });

  // --- 6. Create dashboard and assign widget ---
  it('dashboard: creates a dashboard', async () => {
    const res = await adminFetch('POST', '/api/dashboards', {
      name: 'Pipeline Test Dashboard',
      layoutTemplate: 'single',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { id: number };
    expect(data.id).toBeGreaterThan(0);
    dashboardId = data.id;
  });

  it('dashboard: assigns widget to slot 0', async () => {
    const res = await adminFetch('PUT', `/api/dashboards/${dashboardId}/widgets/0`, {
      widgetId,
    });
    expect(res.status).toBe(204);
  });

  // --- 7. Assign dashboard to device ---
  it('device: assigns dashboard to device', async () => {
    const res = await adminFetch('POST', `/api/devices/${deviceId}/assign-dashboard`, {
      dashboardId,
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { success: boolean };
    expect(data.success).toBe(true);
  });

  // --- 8. Fetch image (full render pipeline) ---
  it('image endpoint: fetches rendered PNG image with valid device token', async () => {
    const res = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);

    // The full pipeline: HTML render → Puppeteer screenshot → monochrome conversion → cached → served
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('etag')).toBeTruthy();
    expect(res.headers.get('last-modified')).toBeTruthy();

    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBeGreaterThan(100);

    // Verify PNG magic bytes
    expect(body[0]).toBe(0x89);
    expect(body[1]).toBe(0x50); // P
    expect(body[2]).toBe(0x4e); // N
    expect(body[3]).toBe(0x47); // G
  }, 60_000); // Allow extra time for first render (Chromium cold start)

  // --- 9. Conditional request (304) ---
  it('image endpoint: conditional request returns 304 when unchanged', async () => {
    // First, get the current ETag
    const firstRes = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);
    expect(firstRes.status).toBe(200);
    const etag = firstRes.headers.get('etag');
    expect(etag).toBeTruthy();

    // Second request with If-None-Match
    const secondRes = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`, {
      headers: { 'If-None-Match': etag! },
    });
    expect(secondRes.status).toBe(304);
  });

  // --- 10. Invalid device token ---
  it('image endpoint: invalid device token returns uniform 401', async () => {
    const res = await fetch(`${IMAGE_BASE}/image?device_token=completely-invalid-token`);
    expect(res.status).toBe(401);
    const data = (await res.json()) as { error: string };
    expect(data.error).toBe('Unauthorized');
  });

  it('image endpoint: missing device token returns uniform 401', async () => {
    const res = await fetch(`${IMAGE_BASE}/image`);
    expect(res.status).toBe(401);
    const data = (await res.json()) as { error: string };
    expect(data.error).toBe('Unauthorized');
  });

  it('image endpoint: responses for missing and invalid tokens are identical', async () => {
    const missingRes = await fetch(`${IMAGE_BASE}/image`);
    const invalidRes = await fetch(`${IMAGE_BASE}/image?device_token=fake`);

    expect(missingRes.status).toBe(invalidRes.status);
    const missingBody = await missingRes.text();
    const invalidBody = await invalidRes.text();
    expect(missingBody).toBe(invalidBody);
  });
});
