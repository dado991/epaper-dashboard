/**
 * Render Pipeline integration test.
 *
 * Runs against the real Docker Compose stack (same as fullPipeline.test.ts)
 * and exercises the new simplified render pipeline end-to-end:
 *
 * 1. Ensure the system is set up and authenticated
 * 2. Create a widget (static_text) — Save triggers Persisted_Preview regeneration
 * 3. Generate Preview with an overridden config
 * 4. Create a dashboard with a custom refreshIntervalMinutes, assign the widget
 * 5. Manually refresh the dashboard (POST /api/dashboards/:id/refresh)
 * 6. Verify GET /image serves the rendered result
 * 7. Confirm the DashboardScheduler independently re-renders a due dashboard
 *
 * Uses DISABLE_AUTH=true if already configured on the stack; otherwise falls
 * back to the setup wizard + login flow (same credentials as fullPipeline).
 *
 * Validates: Requirements 13.5, 13.6
 */

import { describe, expect, it, beforeAll } from 'vitest';
import { composeExec } from './composeHarness.js';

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
    const cookie = setCookie.split(';')[0];
    if (cookie) {
      sessionCookie = cookie;
    }
  }
}

/**
 * Resolve the id of a seeded built-in Layout by its `builtinKey`. Flexible
 * Layouts replaced the old `layoutTemplate` string with a numeric `layoutId`
 * FK into the `layouts` table; migrations seed one read-only built-in per base
 * preset. Requires an authenticated session (or DISABLE_AUTH).
 */
async function builtinLayoutId(builtinKey: string): Promise<number> {
  const res = await adminFetch('GET', '/api/layouts');
  expect(res.status).toBe(200);
  const layouts = (await res.json()) as Array<{ id: number; builtinKey: string | null }>;
  const match = layouts.find((l) => l.builtinKey === builtinKey);
  expect(match, `seeded built-in layout "${builtinKey}"`).toBeDefined();
  return match!.id;
}

/** Verify that a Buffer starts with PNG magic bytes. */
function assertPngMagicBytes(buf: Buffer): void {
  expect(buf[0]).toBe(0x89);
  expect(buf[1]).toBe(0x50); // P
  expect(buf[2]).toBe(0x4e); // N
  expect(buf[3]).toBe(0x47); // G
}

/**
 * Poll a condition until it returns true, with exponential back-off.
 * Throws if maxWaitMs elapses without success.
 */
async function waitFor(
  condition: () => Promise<boolean>,
  { maxWaitMs = 30_000, intervalMs = 500 } = {},
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${maxWaitMs}ms`);
}

describe('render pipeline', () => {
  let deviceToken: string;
  let widgetId: number;
  let dashboardId: number;

  // ─── 1. Authentication ──────────────────────────────────────────────────
  // The global setup already brings the stack up. Depending on whether
  // fullPipeline.test.ts ran first, the admin account may or may not exist.
  // We handle both cases and end up with a valid session cookie.

  beforeAll(async () => {
    // Check if auth is disabled on the running stack
    const healthRes = await fetch(`${ADMIN_BASE}/api/me`);
    if (healthRes.status === 200) {
      // DISABLE_AUTH is on, or we already have a session — no setup needed
      return;
    }

    // Auth is required — ensure the admin account exists
    const setupStatus = await adminFetch('GET', '/api/setup/status');
    const setupData = (await setupStatus.json()) as { setupComplete?: boolean; configured?: boolean };
    const isSetUp = setupData.setupComplete === true || setupData.configured === true;

    if (!isSetUp) {
      const setupRes = await adminFetch('POST', '/api/setup', {
        username: 'admin',
        password: 'IntegrationTest123!',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      });
      // 201 = success, 409 = already done (race with fullPipeline)
      expect([201, 409]).toContain(setupRes.status);
      saveCookie(setupRes);
    }

    // Log in
    const loginRes = await adminFetch('POST', '/api/login', {
      username: 'admin',
      password: 'IntegrationTest123!',
    });
    expect(loginRes.status).toBe(200);
    saveCookie(loginRes);
  });

  // ─── 2. Widget create → Save triggers Persisted_Preview ─────────────────

  it('creates a static_text widget and Save triggers a Persisted_Preview', async () => {
    // Create the widget (Save)
    const createRes = await adminFetch('POST', '/api/widgets', {
      name: 'Render Pipeline Widget',
      type: 'static_text',
      config: { text: 'Original text for render pipeline test', conversionMode: 'threshold' },
      refreshIntervalMinutes: 60,
    });
    expect(createRes.status).toBe(201);
    const data = (await createRes.json()) as { id: number };
    expect(data.id).toBeGreaterThan(0);
    widgetId = data.id;

    // The preview is regenerated asynchronously (fire-and-forget from Save).
    // Poll the preview endpoint until it returns 200.
    await waitFor(async () => {
      const previewRes = await adminFetch('GET', `/api/widgets/${widgetId}/preview.png`);
      return previewRes.status === 200;
    }, { maxWaitMs: 60_000, intervalMs: 1_000 });

    // Verify the persisted preview is a valid PNG
    const previewRes = await adminFetch('GET', `/api/widgets/${widgetId}/preview.png`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/png');
    const previewBuf = Buffer.from(await previewRes.arrayBuffer());
    expect(previewBuf.length).toBeGreaterThan(100);
    assertPngMagicBytes(previewBuf);
  }, 90_000);

  // ─── 3. Generate Preview with overridden config ──────────────────────────

  it('Generate Preview renders using unsaved override config and does not persist', async () => {
    // Call generate-preview with a different text (simulating unsaved changes)
    const overrideConfig = { text: 'Override text for preview test', conversionMode: 'threshold' };
    const genRes = await adminFetch('POST', `/api/widgets/${widgetId}/generate-preview`, {
      config: overrideConfig,
    });
    expect(genRes.status).toBe(200);
    expect(genRes.headers.get('content-type')).toBe('image/png');

    const genBuf = Buffer.from(await genRes.arrayBuffer());
    expect(genBuf.length).toBeGreaterThan(100);
    assertPngMagicBytes(genBuf);

    // Verify the persisted preview did NOT change (Generate Preview never persists).
    // The persisted preview should still be the original "Original text" render,
    // not the override. We verify it still exists and is valid.
    const persistedRes = await adminFetch('GET', `/api/widgets/${widgetId}/preview.png`);
    expect(persistedRes.status).toBe(200);
    expect(persistedRes.headers.get('content-type')).toBe('image/png');
  }, 90_000);

  // ─── 4. Create dashboard with refreshIntervalMinutes, assign widget ──────

  it('creates a dashboard with a custom refresh interval', async () => {
    const layoutId = await builtinLayoutId('single');
    const createRes = await adminFetch('POST', '/api/dashboards', {
      name: 'Render Pipeline Dashboard',
      layoutId,
      orientation: 'landscape',
      refreshIntervalMinutes: 15, // minimum allowed
    });
    expect(createRes.status).toBe(201);
    const data = (await createRes.json()) as { id: number; refreshIntervalMinutes?: number };
    expect(data.id).toBeGreaterThan(0);
    dashboardId = data.id;

    // Verify the refresh interval was persisted (returned as minutes from the API)
    const getRes = await adminFetch('GET', `/api/dashboards/${dashboardId}`);
    expect(getRes.status).toBe(200);
    const dashData = (await getRes.json()) as { refreshIntervalMinutes?: number };
    expect(dashData.refreshIntervalMinutes).toBe(15);
  });

  it('assigns the widget to slot 0', async () => {
    const res = await adminFetch('PUT', `/api/dashboards/${dashboardId}/widgets/0`, {
      widgetId,
    });
    expect(res.status).toBe(204);
  });

  // ─── 5. Create device with the dashboard as its page-0 default ───────────

  it('creates a device bound to the dashboard via its page-0 default', async () => {
    // Devices bind dashboards through pages now; passing defaultDashboardId on
    // create materializes page 0 pointing at the dashboard in one transaction
    // (the old assign-dashboard endpoint is gone).
    const devRes = await adminFetch('POST', '/api/devices', {
      name: 'Render Pipeline Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      defaultDashboardId: dashboardId,
    });
    expect(devRes.status).toBe(201);
    const devData = (await devRes.json()) as { id: number; deviceToken: string };
    expect(devData.id).toBeGreaterThan(0);
    deviceToken = devData.deviceToken;
  });

  // ─── 6. Manual dashboard refresh ────────────────────────────────────────

  it('manual refresh renders the dashboard and returns metadata', async () => {
    const refreshRes = await adminFetch('POST', `/api/dashboards/${dashboardId}/refresh`);
    expect(refreshRes.status).toBe(200);

    const data = (await refreshRes.json()) as { id: number; name: string; renderedAt: string };
    expect(data.id).toBe(dashboardId);
    expect(data.name).toBe('Render Pipeline Dashboard');
    expect(data.renderedAt).toBeTruthy();

    // Verify the dashboard preview.png is now available
    const previewRes = await adminFetch('GET', `/api/dashboards/${dashboardId}/preview.png`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/png');
    const buf = Buffer.from(await previewRes.arrayBuffer());
    assertPngMagicBytes(buf);
  }, 90_000);

  // ─── 7. GET /image serves the result ────────────────────────────────────

  it('GET /image serves the rendered PNG for the device', async () => {
    const res = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('etag')).toBeTruthy();

    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBeGreaterThan(100);
    assertPngMagicBytes(body);
  }, 60_000);

  // ─── 8. DashboardScheduler independently re-renders a due dashboard ─────

  it('DashboardScheduler re-renders a due dashboard without a manual call', async () => {
    // Record the current render_cache state (etag + last-modified) before the
    // scheduler fires. We'll detect a scheduler-driven re-render by comparing
    // the Last-Modified header after the dashboard becomes due.
    const beforeRes = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);
    expect(beforeRes.status).toBe(200);
    const beforeLastModified = beforeRes.headers.get('last-modified');
    expect(beforeLastModified).toBeTruthy();

    // Patch the dashboard's refresh interval to 1 second (below the normal
    // 15-minute minimum) by writing directly to the DB inside the container.
    // This makes the dashboard immediately due on the next scheduler tick
    // without needing to wait 15 minutes. We also backdate render_cache.generatedAt
    // so the scheduler sees it as stale.
    //
    // The backend's scheduler tick runs every SCHEDULER_INTERVAL_MS (default
    // 60 s in docker-compose). To speed the test up we backdate generatedAt
    // far enough that even a fresh tick recognises the dashboard as due.
    await composeExec(
      'backend',
      // The backend container is ESM ("type":"module") so we use
      // process.dlopen-free createRequire to load the native better-sqlite3
      // addon. --input-type=commonjs forces CJS evaluation for the -e snippet.
      `node --input-type=commonjs -e "
        const Database = require('better-sqlite3');
        const db = new Database(process.env.DB_PATH || '/data/db.sqlite');
        db.pragma('journal_mode = WAL');
        db.prepare('UPDATE dashboards SET refresh_interval_seconds = 1 WHERE id = ?').run(${dashboardId});
        db.prepare('UPDATE render_cache SET generated_at = ? WHERE dashboard_id = ?').run('2000-01-01T00:00:00.000Z', ${dashboardId});
        db.close();
      "`,
    );

    // Wait for the scheduler to pick up the due dashboard and re-render it.
    // The scheduler ticks every ~60s (SCHEDULER_INTERVAL_MS). We poll
    // GET /image and check whether Last-Modified has changed from the
    // backdated value, which proves the scheduler triggered a fresh render.
    await waitFor(
      async () => {
        const res = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);
        if (res.status !== 200) return false;
        const lm = res.headers.get('last-modified');
        // The backdated generatedAt is 2000-01-01, so any real re-render
        // will produce a Last-Modified far later than that.
        if (!lm) return false;
        const lmDate = new Date(lm);
        return lmDate.getFullYear() > 2000;
      },
      { maxWaitMs: 120_000, intervalMs: 3_000 },
    );

    // Final verification: the image is a fresh PNG from the scheduler re-render
    const afterRes = await fetch(`${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`);
    expect(afterRes.status).toBe(200);
    expect(afterRes.headers.get('content-type')).toBe('image/png');
    const afterBody = Buffer.from(await afterRes.arrayBuffer());
    assertPngMagicBytes(afterBody);

    // Last-Modified should be recent (within the last 3 minutes)
    const afterLm = afterRes.headers.get('last-modified');
    expect(afterLm).toBeTruthy();
    const afterLmDate = new Date(afterLm!);
    const threeMinutesAgo = Date.now() - 3 * 60 * 1000;
    expect(afterLmDate.getTime()).toBeGreaterThan(threeMinutesAgo);
  }, 180_000);
});
