import { test, expect, type APIRequestContext } from '@playwright/test';
import { ensureAuthenticated } from './helpers';

/**
 * Dashboard list thumbnail invalidation: editing a placed widget flags the
 * dashboard's persisted thumbnail stale (no render on the edit path); opening
 * the dashboards list requests preview.png, which regenerates it server-side,
 * and the card ends up non-stale with the "Updating…" overlay gone.
 *
 * Setup goes through the admin API (the browser context shares the session).
 */

interface ListedDashboard {
  id: number;
  previewStale: boolean;
  previewGeneratedAt?: string | null;
}

async function listDashboardsApi(request: APIRequestContext): Promise<ListedDashboard[]> {
  const res = await request.get('/api/dashboards');
  expect(res.status()).toBe(200);
  return (await res.json()) as ListedDashboard[];
}

test.describe('Admin GUI - Dashboard thumbnail staleness', () => {
  test('editing a placed widget makes the thumbnail stale, then the list refreshes it', async ({
    page,
  }) => {
    await ensureAuthenticated(page);
    const api = page.request;

    // --- 1. Arrange: widget placed on a dashboard with a generated thumbnail ---
    const layouts = (await (await api.get('/api/layouts')).json()) as {
      id: number;
      builtinKey: string | null;
    }[];
    const single = layouts.find((l) => l.builtinKey === 'single');
    expect(single).toBeTruthy();

    const widgetRes = await api.post('/api/widgets', {
      data: { name: 'Stale Thumb Widget', type: 'static_text', config: { text: 'Before' } },
    });
    expect(widgetRes.status()).toBe(201);
    const widget = (await widgetRes.json()) as { id: number };

    const dashRes = await api.post('/api/dashboards', {
      data: { name: 'Stale Thumb Dashboard', layoutId: single!.id, orientation: 'landscape' },
    });
    expect(dashRes.status()).toBe(201);
    const dashboard = (await dashRes.json()) as { id: number };

    const assignRes = await api.put(`/api/dashboards/${dashboard.id}/widgets/0`, {
      data: { widgetId: widget.id },
    });
    expect(assignRes.ok()).toBe(true);

    // Slot assignment regenerates the thumbnail eagerly (in the background).
    await expect
      .poll(
        async () => {
          const d = (await listDashboardsApi(api)).find((x) => x.id === dashboard.id);
          return Boolean(d?.previewGeneratedAt) && d?.previewStale === false;
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    // --- 2. Edit the placed widget: the thumbnail is flagged stale ---
    const patchRes = await api.patch(`/api/widgets/${widget.id}`, {
      data: { config: { text: 'After' } },
    });
    expect(patchRes.ok()).toBe(true);
    const afterEdit = (await listDashboardsApi(api)).find((x) => x.id === dashboard.id);
    expect(afterEdit?.previewStale).toBe(true);

    // --- 3. Open the list: the preview.png GET regenerates it ---
    const previewResponse = page.waitForResponse(
      (r) => r.url().includes(`/api/dashboards/${dashboard.id}/preview.png`),
      { timeout: 60_000 },
    );
    await page.goto('/dashboards');
    const card = page.getByTestId(`dashboard-row-${dashboard.id}`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    expect((await previewResponse).status()).toBe(200);

    const img = card.locator('img');
    await expect
      .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), {
        timeout: 60_000,
      })
      .toBeGreaterThan(0);

    // Overlay/blur dropped locally, and the server flag is cleared.
    await expect(page.getByTestId(`dashboard-preview-updating-${dashboard.id}`)).toHaveCount(0);
    await expect(img).not.toHaveClass(/preview-img--updating/);
    const afterView = (await listDashboardsApi(api)).find((x) => x.id === dashboard.id);
    expect(afterView?.previewStale).toBe(false);
  });
});
