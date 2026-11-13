/**
 * Render pipeline integration test (Render & Refresh Consistency).
 *
 * Runs against the isolated integration stack (scheduler tick 5 s) and checks
 * the render behaviour end to end:
 *
 * 1. Widget Save regenerates the persisted preview; Generate Preview renders
 *    unsaved config (Small/Large) without persisting; static widgets refuse a
 *    fetch interval.
 * 2. Dashboard Save regenerates the persisted list thumbnail.
 * 3. Lazy device: first poll renders; within the floor the cache is served;
 *    past the floor an unchanged dashboard only re-checks (fingerprint match:
 *    same image/ETag/generated_at, newer checked_at); an edit marks the cache
 *    stale and the next poll serves a new image even within the floor.
 * 4. Scheduled device: the endpoint only renders on a cache miss; after an
 *    edit the scheduler re-renders within a tick.
 * 5. Manual dashboard refresh renders for every device that shows it.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { IMAGE_BASE, SCHEDULER_INTERVAL_MS, sqlInBackend } from './composeHarness.js';
import { AdminClient, expectPng, fetchImage, waitFor } from './adminClient.js';

interface CacheRow {
  data_hash: string;
  generated_at: string;
  checked_at: string | null;
  stale: number;
  fingerprint: string | null;
}

async function cacheRow(dashboardId: number, deviceId: number): Promise<CacheRow | undefined> {
  const rows = await sqlInBackend<CacheRow>(
    // `stale` is computed from the revision stamp (there is no stored flag).
    `SELECT rc.data_hash, rc.generated_at, rc.checked_at, rc.fingerprint,
       (rc.dashboard_rev != da.revision) AS stale
     FROM render_cache rc
     JOIN dashboards da ON da.id = rc.dashboard_id
     WHERE rc.dashboard_id = ? AND rc.device_id = ?`,
    [dashboardId, deviceId],
  );
  return rows[0];
}

describe('render pipeline', () => {
  const api = new AdminClient();
  let widgetId: number;
  let dashboardId: number;
  let lazyDevice: { id: number; token: string };
  let scheduledDevice: { id: number; token: string };

  /** Change the widget text: a rendering-relevant edit that makes caches stale (bumps the dashboard revision). */
  async function editWidgetText(text: string): Promise<void> {
    await api.json('PATCH', `/api/widgets/${widgetId}`, { config: { text } }, 200);
  }

  async function createDevice(
    name: string,
    renderMode: 'lazy' | 'scheduled',
  ): Promise<{ id: number; token: string }> {
    const d = await api.json<{ id: number; deviceToken: string }>(
      'POST',
      '/api/devices',
      {
        name,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        renderMode,
        // Long floor: anything that renders inside it is due to staleness, not age.
        minRenderIntervalSeconds: 3600,
        defaultDashboardId: dashboardId,
      },
      201,
    );
    return { id: d.id, token: d.deviceToken };
  }

  beforeAll(async () => {
    await api.ensureAuthenticated();
  });

  // ─── 1. Widget previews ──────────────────────────────────────────────────

  it('widget Save regenerates the persisted preview', async () => {
    const data = await api.json<{ id: number; dataSource: string }>(
      'POST',
      '/api/widgets',
      { name: 'Render Pipeline Widget', type: 'static_text', config: { text: 'Original text' } },
      201,
    );
    expect(data.dataSource).toBe('static');
    widgetId = data.id;

    // Regeneration is fire-and-forget from Save.
    await waitFor(
      async () => (await api.fetch('GET', `/api/widgets/${widgetId}/preview.png`)).status === 200,
      { maxWaitMs: 60_000, intervalMs: 1_000, what: 'widget preview' },
    );
    const res = await api.fetch('GET', `/api/widgets/${widgetId}/preview.png`);
    expect(res.headers.get('content-type')).toBe('image/png');
    expectPng(Buffer.from(await res.arrayBuffer()));
  }, 90_000);

  it('static widgets refuse a minimum fetch interval', async () => {
    const res = await api.fetch('PATCH', `/api/widgets/${widgetId}`, {
      minFetchIntervalMinutes: 15,
    });
    expect(res.status).toBe(400);
  });

  it('Generate Preview renders unsaved config at both sizes without persisting', async () => {
    const before = Buffer.from(
      await (await api.fetch('GET', `/api/widgets/${widgetId}/preview.png`)).arrayBuffer(),
    );

    for (const previewSize of ['small', 'large'] as const) {
      const res = await api.fetch('POST', `/api/widgets/${widgetId}/generate-preview`, {
        config: { text: 'Unsaved override text' },
        previewSize,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expectPng(Buffer.from(await res.arrayBuffer()));
    }

    const bad = await api.fetch('POST', `/api/widgets/${widgetId}/generate-preview`, {
      config: { text: 'x' },
      previewSize: 'huge',
    });
    expect(bad.status).toBe(400);

    // The persisted preview is untouched by Generate Preview.
    const after = Buffer.from(
      await (await api.fetch('GET', `/api/widgets/${widgetId}/preview.png`)).arrayBuffer(),
    );
    expect(after.equals(before)).toBe(true);
  }, 90_000);

  // ─── 2. Dashboard + thumbnail ────────────────────────────────────────────

  it('creates a dashboard and regenerates its list thumbnail on save', async () => {
    const created = await api.json<{ id: number; refreshIntervalMinutes: number }>(
      'POST',
      '/api/dashboards',
      {
        name: 'Render Pipeline Dashboard',
        layoutId: await api.builtinLayoutId('single'),
        orientation: 'landscape',
        refreshIntervalMinutes: 15,
      },
      201,
    );
    expect(created.refreshIntervalMinutes).toBe(15);
    dashboardId = created.id;

    const res = await api.fetch('PUT', `/api/dashboards/${dashboardId}/widgets/0`, { widgetId });
    expect(res.status).toBe(204);

    await waitFor(
      async () => {
        const d = await api.json<{ previewGeneratedAt: string | null }>(
          'GET',
          `/api/dashboards/${dashboardId}`,
          undefined,
          200,
        );
        return d.previewGeneratedAt != null;
      },
      { maxWaitMs: 60_000, intervalMs: 1_000, what: 'dashboard thumbnail' },
    );
    const thumb = await api.fetch('GET', `/api/dashboards/${dashboardId}/preview.png`);
    expect(thumb.status).toBe(200);
    expectPng(Buffer.from(await thumb.arrayBuffer()));
  }, 90_000);

  it('live preview renders on the generic device without a device assignment', async () => {
    const res = await api.fetch(
      'GET',
      `/api/dashboards/${dashboardId}/preview-live.png?device=generic`,
    );
    expect(res.status).toBe(200);
    expectPng(Buffer.from(await res.arrayBuffer()));
  }, 60_000);

  // ─── 3. Lazy device cadence ──────────────────────────────────────────────

  it('lazy: the first poll renders and writes fingerprint + checked_at', async () => {
    lazyDevice = await createDevice('Lazy Render Device', 'lazy');

    const res = await fetchImage(IMAGE_BASE, lazyDevice.token);
    expect(res.status).toBe(200);
    expectPng(Buffer.from(await res.arrayBuffer()));

    const row = await cacheRow(dashboardId, lazyDevice.id);
    expect(row).toBeDefined();
    expect(row!.fingerprint).toBeTruthy();
    expect(row!.checked_at).toBeTruthy();
    expect(row!.stale).toBe(0);
    expect(res.headers.get('etag')).toBe(`"${row!.data_hash}"`);
  }, 60_000);

  it('lazy: within the floor the cached image is served without a check', async () => {
    const before = await cacheRow(dashboardId, lazyDevice.id);
    const res = await fetchImage(IMAGE_BASE, lazyDevice.token);
    expect(res.status).toBe(200);
    const after = await cacheRow(dashboardId, lazyDevice.id);
    expect(after).toEqual(before);
  });

  it('lazy: past the floor an unchanged dashboard is re-checked but not re-rendered', async () => {
    const before = await cacheRow(dashboardId, lazyDevice.id);
    // Pretend the last check was long ago, past the 1 h floor.
    const old = '2000-01-01T00:00:00.000Z';
    await sqlInBackend(
      'UPDATE render_cache SET checked_at = ? WHERE dashboard_id = ? AND device_id = ?',
      [old, dashboardId, lazyDevice.id],
    );

    const res = await fetchImage(IMAGE_BASE, lazyDevice.token);
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe(`"${before!.data_hash}"`);

    const after = await cacheRow(dashboardId, lazyDevice.id);
    // Fingerprint match → skip path: only checked_at moves.
    expect(after!.fingerprint).toBe(before!.fingerprint);
    expect(after!.data_hash).toBe(before!.data_hash);
    expect(after!.generated_at).toBe(before!.generated_at);
    expect(after!.checked_at).not.toBe(old);
    expect(new Date(after!.checked_at!).getTime()).toBeGreaterThan(Date.now() - 60_000);
  }, 60_000);

  it('lazy: an edit makes the cache stale and the next poll serves the new image', async () => {
    const before = await cacheRow(dashboardId, lazyDevice.id);

    await editWidgetText('Edited text, lazy');
    expect((await cacheRow(dashboardId, lazyDevice.id))!.stale).toBe(1);

    // Still within the 1 h floor, but stale forces a render.
    const res = await fetchImage(IMAGE_BASE, lazyDevice.token);
    expect(res.status).toBe(200);
    const after = await cacheRow(dashboardId, lazyDevice.id);
    expect(after!.stale).toBe(0);
    expect(after!.fingerprint).not.toBe(before!.fingerprint);
    expect(after!.data_hash).not.toBe(before!.data_hash);
    expect(res.headers.get('etag')).toBe(`"${after!.data_hash}"`);
  }, 60_000);

  // ─── 4. Scheduled device cadence ─────────────────────────────────────────

  it('scheduled: a cache miss renders on demand', async () => {
    scheduledDevice = await createDevice('Scheduled Render Device', 'scheduled');

    // The scheduler may pre-warm the cache before our first poll; either way the
    // endpoint must end up serving an image.
    const res = await fetchImage(IMAGE_BASE, scheduledDevice.token);
    expect(res.status).toBe(200);
    expectPng(Buffer.from(await res.arrayBuffer()));
    expect(await cacheRow(dashboardId, scheduledDevice.id)).toBeDefined();
  }, 60_000);

  it('scheduled: after an edit the scheduler re-renders within a tick', async () => {
    const before = await cacheRow(dashboardId, scheduledDevice.id);

    await editWidgetText('Edited text, scheduled');

    // Polling the image endpoint never renders a scheduled device with a cache
    // row, so a changed ETag proves the scheduler did it.
    let etag = '';
    await waitFor(
      async () => {
        const res = await fetchImage(IMAGE_BASE, scheduledDevice.token);
        etag = res.headers.get('etag') ?? '';
        return res.status === 200 && etag !== `"${before!.data_hash}"`;
      },
      { maxWaitMs: SCHEDULER_INTERVAL_MS * 6, intervalMs: 1_000, what: 'scheduled re-render' },
    );

    const after = await cacheRow(dashboardId, scheduledDevice.id);
    expect(after!.stale).toBe(0);
    expect(etag).toBe(`"${after!.data_hash}"`);
  }, 90_000);

  // ─── 5. Manual refresh ───────────────────────────────────────────────────

  it('manual refresh renders the dashboard for every device that shows it', async () => {
    const data = await api.json<{ id: number; name: string; renderedAt: string }>(
      'POST',
      `/api/dashboards/${dashboardId}/refresh`,
      undefined,
      200,
    );
    expect(data.id).toBe(dashboardId);
    expect(data.name).toBe('Render Pipeline Dashboard');
    expect(data.renderedAt).toBeTruthy();

    for (const device of [lazyDevice, scheduledDevice]) {
      const row = await cacheRow(dashboardId, device.id);
      expect(row!.stale).toBe(0);
      expect(new Date(row!.checked_at!).getTime()).toBeGreaterThan(Date.now() - 60_000);
    }
  }, 90_000);
});
