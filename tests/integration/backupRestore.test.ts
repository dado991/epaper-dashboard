/**
 * Backup & Restore end-to-end integration test.
 *
 * Runs against the real Docker Compose stack and exercises the full round-trip:
 * 1. First-run setup (or login if the shared stack is already configured).
 * 2. Create baseline state: a device (with a default dashboard on page 0), a
 *    widget, a dashboard, and the widget assigned to a slot.
 * 3. Download a Backup_Archive via `GET /api/backup` (the ZIP bytes).
 * 4. Mutate state after the backup: create an extra, clearly observable
 *    dashboard.
 * 5. Restore the downloaded archive via `POST /api/restore` (multipart), then
 *    poll `GET /api/restore/:jobId` until the job reaches a terminal state;
 *    assert `completed`.
 * 6. A successful restore invalidates the admin session (Req 11.1), so re-login
 *    with the credentials captured in the backup (the pre-mutation creds).
 * 7. Assert the state reverted: the post-backup mutation is gone and the
 *    pre-backup entities (device/dashboard/widget) are present again with their
 *    original ids preserved (Req 10.1, 10.6).
 * 8. Assert the device image endpoint serves consistent data after restore: the
 *    device token still resolves and `GET /image` yields a usable PNG, so there
 *    is no half-restored fetch (Req 9.3).
 *
 * Validates: Requirements 9.3, 10.1, 10.6, 11.3
 */

import { describe, expect, it } from 'vitest';

const ADMIN_BASE = 'http://localhost:8080';
const IMAGE_BASE = 'http://localhost:8081';

/** Credentials used by this suite. These become the restored credentials too. */
const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = 'IntegrationTest123!';

/** Stores the session cookie across requests. */
let sessionCookie = '';

/** Make an authenticated admin API request with JSON body handling. */
async function adminFetch(method: string, path: string, body?: unknown): Promise<Response> {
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

/** Log in with the suite credentials and persist the session cookie. */
async function login(): Promise<void> {
  const res = await adminFetch('POST', '/api/login', {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
  });
  expect(res.status).toBe(200);
  saveCookie(res);
}

/**
 * Resolve the id of a seeded built-in Layout by its `builtinKey`. Flexible
 * Layouts replaced the old `layoutTemplate` string with a numeric `layoutId`
 * FK into the `layouts` table; migrations seed one read-only built-in per base
 * preset. Requires an authenticated session.
 */
async function builtinLayoutId(builtinKey: string): Promise<number> {
  const res = await adminFetch('GET', '/api/layouts');
  expect(res.status).toBe(200);
  const layouts = (await res.json()) as Array<{ id: number; builtinKey: string | null }>;
  const match = layouts.find((l) => l.builtinKey === builtinKey);
  expect(match, `seeded built-in layout "${builtinKey}"`).toBeDefined();
  return match!.id;
}

/**
 * Ensure the shared stack is set up and this suite holds an authenticated
 * session. The integration suite runs files serially (fileParallelism: false)
 * but in an unspecified order, so another file may already have completed
 * first-run setup with the same credentials. Try setup; on 409 (already
 * configured) fall back to login.
 */
async function ensureAuthenticated(): Promise<void> {
  const setupRes = await adminFetch('POST', '/api/setup', {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    timezone: 'Europe/Rome',
    unitSystem: 'metric',
  });

  if (setupRes.status === 201) {
    saveCookie(setupRes);
    // Setup leaves no authenticated session; log in to obtain one.
    await login();
    return;
  }

  // 409 → setup already completed by another suite; just log in.
  expect(setupRes.status).toBe(409);
  await login();
}

/**
 * Build a multipart/form-data body by hand containing the backup archive as a
 * file part plus a `lenientAssets` text field. `fullPipeline.test.ts` never
 * uploads files, so there is no shared helper for this.
 */
function buildRestoreMultipart(
  archive: Buffer,
  lenientAssets: boolean,
): { body: Buffer; contentType: string } {
  const boundary = `----epaperBackupRestore${Date.now().toString(16)}`;
  const CRLF = '\r\n';

  const filePartHeader = Buffer.from(
    `--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="archive"; filename="backup.zip"${CRLF}` +
      `Content-Type: application/zip${CRLF}${CRLF}`,
    'utf8',
  );

  const fieldPart = Buffer.from(
    `${CRLF}--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="lenientAssets"${CRLF}${CRLF}` +
      `${lenientAssets ? 'true' : 'false'}${CRLF}`,
    'utf8',
  );

  const closing = Buffer.from(`--${boundary}--${CRLF}`, 'utf8');

  const body = Buffer.concat([filePartHeader, archive, fieldPart, closing]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

interface RestoreStep {
  phase: string;
  status: string;
}

interface RestoreJobRecord {
  jobId: string;
  status: string;
  steps: RestoreStep[];
  liveDataChanged?: boolean;
  failingPhase?: string;
}

/**
 * Poll the restore job until it reaches a terminal state (`completed` or
 * `failed`), or the deadline elapses. Restores perform a safety snapshot plus a
 * full transactional apply, so allow a generous window.
 */
async function pollRestoreUntilTerminal(
  jobId: string,
  timeoutMs = 90_000,
): Promise<RestoreJobRecord> {
  const start = Date.now();
  // A successful restore invalidates the admin session as it commits the apply
  // transaction (Req 11.1), so a poll that straddles that moment can come back
  // 401. The status endpoint is deliberately not gated on the restore gate, so
  // once we re-authenticate with the restored (pre-mutation) credentials the
  // poll resumes and observes the terminal state. Treat a mid-poll 401 as
  // "the session was invalidated" and re-login rather than a hard failure.
  let reloggedIn = false;
  for (;;) {
    const res = await adminFetch('GET', `/api/restore/${jobId}`);
    if (res.status === 401 && !reloggedIn) {
      reloggedIn = true;
      sessionCookie = '';
      await login();
      continue;
    }
    expect(res.status).toBe(200);
    const job = (await res.json()) as RestoreJobRecord;
    if (job.status === 'completed' || job.status === 'failed') {
      return job;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out waiting for restore job ${jobId} to reach a terminal state (last status: ${job.status})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

describe('backup & restore round-trip', () => {
  let deviceToken: string;
  let deviceId: number;
  let widgetId: number;
  let dashboardId: number;
  let backupArchive: Buffer;
  let mutationDashboardId: number;

  // --- 1. Setup / login ---
  it('authenticates against the shared stack (setup or login)', async () => {
    await ensureAuthenticated();
    // Confirm the session works by hitting a protected route.
    const res = await adminFetch('GET', '/api/devices');
    expect(res.status).toBe(200);
  });

  // --- 2. Create baseline state ---
  it('creates a dashboard, widget, and device as baseline state', async () => {
    // Dashboard first so the device can reference it as its page-0 default.
    const dashRes = await adminFetch('POST', '/api/dashboards', {
      name: 'Backup Baseline Dashboard',
      layoutId: await builtinLayoutId('single'),
      orientation: 'landscape',
    });
    expect(dashRes.status).toBe(201);
    const dashboard = (await dashRes.json()) as { id: number };
    expect(dashboard.id).toBeGreaterThan(0);
    dashboardId = dashboard.id;

    const widgetRes = await adminFetch('POST', '/api/widgets', {
      name: 'Backup Baseline Widget',
      type: 'static_text',
      config: { text: 'Hello from backup/restore test!', conversionMode: 'threshold' },
      refreshIntervalMinutes: 60,
    });
    expect(widgetRes.status).toBe(201);
    const widget = (await widgetRes.json()) as { id: number };
    expect(widget.id).toBeGreaterThan(0);
    widgetId = widget.id;

    // Assign the widget to slot 0 of the single-slot dashboard.
    const assignRes = await adminFetch('PUT', `/api/dashboards/${dashboardId}/widgets/0`, {
      widgetId,
    });
    expect(assignRes.status).toBe(204);

    // Create the device with page 0 defaulting to the baseline dashboard. This
    // uses the current Device_Profile model (colorModel / conversionAlgorithm)
    // and the page-0 defaultDashboardId contract — not the old assign-dashboard
    // endpoint.
    const deviceRes = await adminFetch('POST', '/api/devices', {
      name: 'Backup Baseline Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      defaultDashboardId: dashboardId,
    });
    expect(deviceRes.status).toBe(201);
    const device = (await deviceRes.json()) as { id: number; deviceToken: string };
    expect(device.id).toBeGreaterThan(0);
    expect(device.deviceToken).toBeTruthy();
    deviceId = device.id;
    deviceToken = device.deviceToken;
  });

  // --- 3. Download a backup ---
  it('downloads a backup archive (ZIP bytes)', async () => {
    const res = await fetch(`${ADMIN_BASE}/api/backup`, {
      headers: { Cookie: sessionCookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');

    backupArchive = Buffer.from(await res.arrayBuffer());
    expect(backupArchive.length).toBeGreaterThan(0);
    // ZIP local-file-header magic bytes: "PK\x03\x04".
    expect(backupArchive[0]).toBe(0x50); // P
    expect(backupArchive[1]).toBe(0x4b); // K
  });

  // --- 4. Mutate state after the backup ---
  it('mutates state after the backup (an extra dashboard)', async () => {
    const res = await adminFetch('POST', '/api/dashboards', {
      name: 'Post-Backup Mutation Dashboard',
      layoutId: await builtinLayoutId('single'),
      orientation: 'landscape',
    });
    expect(res.status).toBe(201);
    const dashboard = (await res.json()) as { id: number };
    expect(dashboard.id).toBeGreaterThan(0);
    mutationDashboardId = dashboard.id;

    // Confirm the mutation is observable before the restore.
    const listRes = await adminFetch('GET', '/api/dashboards');
    expect(listRes.status).toBe(200);
    const dashboards = (await listRes.json()) as Array<{ id: number }>;
    expect(dashboards.some((d) => d.id === mutationDashboardId)).toBe(true);
  });

  // --- 5. Restore the downloaded backup ---
  it('restores the backup and the job reaches completed', async () => {
    const { body, contentType } = buildRestoreMultipart(backupArchive, false);

    const startRes = await fetch(`${ADMIN_BASE}/api/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        Cookie: sessionCookie,
      },
      body: new Uint8Array(body),
    });
    expect(startRes.status).toBe(202);
    const { jobId } = (await startRes.json()) as { jobId: string };
    expect(jobId).toBeTruthy();

    const job = await pollRestoreUntilTerminal(jobId);
    expect(job.status).toBe('completed');
  }, 120_000);

  // --- 6. Re-login (restore invalidates the admin session, Req 11.1) ---
  it('re-logs in with the restored (pre-mutation) credentials', async () => {
    // The old session cookie is dead after a successful restore; the restored
    // credentials are the ones captured in the backup, which match this suite's
    // ADMIN_USERNAME/ADMIN_PASSWORD since the backup was taken while logged in
    // with them.
    sessionCookie = '';
    await login();

    const res = await adminFetch('GET', '/api/devices');
    expect(res.status).toBe(200);
  });

  // --- 7. Assert state reverted (ids preserved, mutation gone) ---
  it('reverts to the pre-backup state with ids preserved', async () => {
    // The post-backup mutation dashboard must be gone (Req 10.1 full replace).
    const dashRes = await adminFetch('GET', '/api/dashboards');
    expect(dashRes.status).toBe(200);
    const dashboards = (await dashRes.json()) as Array<{ id: number; name: string }>;
    expect(dashboards.some((d) => d.id === mutationDashboardId)).toBe(false);

    // The baseline dashboard must be present again with its original id.
    const baseline = dashboards.find((d) => d.id === dashboardId);
    expect(baseline).toBeDefined();
    expect(baseline?.name).toBe('Backup Baseline Dashboard');

    // The baseline widget must be present again with its original id.
    const widgetRes = await adminFetch('GET', '/api/widgets');
    expect(widgetRes.status).toBe(200);
    const widgets = (await widgetRes.json()) as Array<{ id: number; name: string }>;
    const widget = widgets.find((w) => w.id === widgetId);
    expect(widget).toBeDefined();
    expect(widget?.name).toBe('Backup Baseline Widget');

    // The baseline device must be present again with its original id, and its
    // page-0 default dashboard must still point at the baseline dashboard
    // (Req 10.6 — restored references resolve).
    const deviceRes = await adminFetch('GET', `/api/devices/${deviceId}`);
    expect(deviceRes.status).toBe(200);
    const device = (await deviceRes.json()) as { id: number; name: string };
    expect(device.id).toBe(deviceId);
    expect(device.name).toBe('Backup Baseline Device');

    const pagesRes = await adminFetch('GET', `/api/devices/${deviceId}/pages`);
    expect(pagesRes.status).toBe(200);
    const pages = (await pagesRes.json()) as Array<{
      pageOrder: number;
      defaultDashboardId: number;
    }>;
    const page0 = pages.find((p) => p.pageOrder === 0);
    expect(page0).toBeDefined();
    expect(page0?.defaultDashboardId).toBe(dashboardId);
  });

  // --- 8. Device image endpoint serves consistent data after restore ---
  it('serves a consistent device image after restore (no half-restored fetch)', async () => {
    // The device token (preserved by the restore) must still resolve, and the
    // image endpoint must serve a usable PNG once renders resume — proving the
    // restore left a coherent, fully-applied state rather than a half-restored
    // one (Req 9.3). Allow a window for the first post-restore render, since the
    // gate suppresses renders while a restore is in progress.
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await fetch(
        `${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`,
      );
      if (res.status === 200) {
        expect(res.headers.get('content-type')).toBe('image/png');
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.length).toBeGreaterThan(100);
        // Verify PNG magic bytes — a complete, servable image.
        expect(body[0]).toBe(0x89);
        expect(body[1]).toBe(0x50); // P
        expect(body[2]).toBe(0x4e); // N
        expect(body[3]).toBe(0x47); // G
        return;
      }
      // 503 is acceptable transiently while a fresh render is still pending; any
      // other status (e.g. 401) would mean the restore left the token
      // unresolved — a half-restored state.
      expect(res.status).toBe(503);
      if (Date.now() > deadline) {
        throw new Error(
          `Device image endpoint never served a 200 after restore (last status: ${res.status})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }, 90_000);
});
