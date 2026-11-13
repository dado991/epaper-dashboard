/**
 * Tests for the post-restore preview regeneration pass (`regenerateAllPreviews`).
 *
 * The pass refills the regenerable preview caches a restore wipes:
 *   - every widget → `widget_previews` (Small generic preview device),
 *   - every dashboard → `dashboard_previews` (Large generic preview device).
 *
 * Both the widget-preview render (via the injected fetcher) and the dashboard
 * render (via the injected renderer's `renderPreview`) are stubbed, so these
 * tests exercise the pass's orchestration — enumeration, upsert, per-item error
 * containment — without a real render service.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import type { DeviceRenderProfile } from '../render/pipeline.js';
import { _clearDashboardPreviewInFlight } from '../dashboards/service.js';
import { regenerateAllPreviews } from './regeneratePreviews.js';

/** A 1×1-ish PNG stand-in; the pass only stores whatever bytes it is handed. */
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('regenerateAllPreviews (post-restore pass)', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  async function builtinLayoutId(key: string): Promise<number> {
    const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.builtinKey, key) });
    if (!row) throw new Error(`no seeded built-in for '${key}'`);
    return row.id;
  }

  async function seedWidget(name: string, type = 'static_text', config: unknown = { text: name }) {
    const [w] = await db
      .insert(schema.widgets)
      .values({ name, type, config: JSON.stringify(config) })
      .returning();
    return w!.id;
  }

  async function seedDashboard(name: string) {
    const [d] = await db
      .insert(schema.dashboards)
      .values({ name, orientation: 'landscape', layoutId: await builtinLayoutId('single') })
      .returning();
    return d!.id;
  }

  /** A renderer stub whose `renderPreview` always yields FAKE_PNG. */
  function stubRenderer(): { renderer: DashboardRenderer; dashboardCalls: number[] } {
    const dashboardCalls: number[] = [];
    const renderer = {
      renderPreview: async (dashboardId: number, _profile: DeviceRenderProfile) => {
        dashboardCalls.push(dashboardId);
        return FAKE_PNG;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, dashboardCalls };
  }

  /**
   * A widget-preview options stub: the fetcher returns FAKE_PNG for any URL, so
   * `regenerateWidgetPreviewNow` renders + upserts without a render service.
   * `static_text` widgets take no download path, keeping the fetch count 1:1
   * with the widget count.
   */
  function widgetPreviewOptions() {
    const fetcher = vi.fn(async () => FAKE_PNG);
    return { options: { internalRenderBaseUrl: 'http://localhost:8082', fetcher }, fetcher };
  }

  it('regenerates a persisted preview for every widget and every dashboard', async () => {
    const w1 = await seedWidget('W1');
    const w2 = await seedWidget('W2');
    const d1 = await seedDashboard('D1');
    const d2 = await seedDashboard('D2');

    const { renderer, dashboardCalls } = stubRenderer();
    const { options } = widgetPreviewOptions();

    const result = await regenerateAllPreviews(db, {
      widgetPreviewOptions: options,
      renderer,
      concurrency: 2,
    });

    expect(result).toEqual({ widgets: 2, dashboards: 2 });

    // Every widget now has a widget_previews row.
    const widgetPreviews = await db.query.widgetPreviews.findMany();
    expect(widgetPreviews.map((r) => r.widgetId).sort((a, b) => a - b)).toEqual(
      [w1, w2].sort((a, b) => a - b),
    );

    // Every dashboard now has a dashboard_previews row, rendered via the renderer.
    const dashPreviews = await db.query.dashboardPreviews.findMany();
    expect(dashPreviews.map((r) => r.dashboardId).sort((a, b) => a - b)).toEqual(
      [d1, d2].sort((a, b) => a - b),
    );
    expect(dashboardCalls.sort((a, b) => a - b)).toEqual([d1, d2].sort((a, b) => a - b));
  });

  it('is a no-op (0 counts) on an empty installation', async () => {
    const { renderer } = stubRenderer();
    const { options } = widgetPreviewOptions();

    const result = await regenerateAllPreviews(db, { widgetPreviewOptions: options, renderer });

    expect(result).toEqual({ widgets: 0, dashboards: 0 });
    expect(await db.query.widgetPreviews.findMany()).toHaveLength(0);
    expect(await db.query.dashboardPreviews.findMany()).toHaveLength(0);
  });

  it('contains a per-dashboard render failure and still processes the others (best-effort)', async () => {
    const dOk = await seedDashboard('OK');
    const dBad = await seedDashboard('BAD');

    // Renderer throws for the BAD dashboard, succeeds for the OK one.
    const renderer = {
      renderPreview: async (dashboardId: number) => {
        if (dashboardId === dBad) throw new Error('boom');
        return FAKE_PNG;
      },
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    const { options } = widgetPreviewOptions();

    // The pass resolves (never throws) and reports both dashboards as attempted.
    const result = await regenerateAllPreviews(db, { widgetPreviewOptions: options, renderer });
    expect(result.dashboards).toBe(2);

    // The OK dashboard got a preview; the BAD one did not — but the pass survived.
    const previews = await db.query.dashboardPreviews.findMany();
    expect(previews.map((r) => r.dashboardId)).toEqual([dOk]);
  });
});
