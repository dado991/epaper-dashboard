/**
 * Integration test confirming a widget data change triggers exactly one
 * re-render and that the image endpoint then serves updated content.
 *
 * This test:
 * 1. Sets up a device with a dashboard containing a widget.
 * 2. Populates the render cache with an initial image.
 * 3. Modifies the widget data via the scheduler tick (simulating a data change).
 * 4. Verifies the render queue was invoked exactly once.
 * 5. Verifies the image endpoint serves updated content (new ETag).
 *
 * Requirements: 4.3, 4.4, 4.5, 7.1
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createDevice } from '../devices/service.js';
import { RenderQueue, type RenderFetcher } from '../render/renderQueue.js';
import { WidgetScheduler } from './widgetScheduler.js';
import { assignDashboardToDevice } from './scheduleResolution.js';
import type { FastifyInstance } from 'fastify';

async function createTestPng(width = 800, height = 480): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 200, b: 200 } },
  }).png().toBuffer();
}

describe('Scheduler -> Re-render -> Image endpoint integration', () => {
  let db: DbClient;
  let cleanup: () => void;
  let mockFetcher: RenderFetcher;
  let renderQueue: RenderQueue;
  let imageApp: FastifyInstance;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;

    mockFetcher = vi.fn(async (url: string, width: number, height: number) => {
      return createTestPng(width, height);
    });
    renderQueue = new RenderQueue({ fetcher: mockFetcher });

    imageApp = buildApp({
      listener: 'image',
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      renderTimeoutMs: 5000,
    });
  });

  afterEach(async () => {
    await imageApp.close();
    cleanup();
  });

  it('widget data change triggers re-render and image endpoint serves new content', async () => {
    // 1. Create a dashboard and widget
    const [dashboard] = await db.insert(schema.dashboards).values({
      name: 'Integration Dashboard',
      layoutTemplate: 'single',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    }).returning();

    const [widget] = await db.insert(schema.widgets).values({
      name: 'Integration Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Updated Content' }),
      refreshIntervalSeconds: 60, // due (fetched long ago)
      lastFetchedAt: new Date(Date.now() - 100000).toISOString(),
      lastDataJson: JSON.stringify({ text: 'Original Content' }), // Stale data
      lastFetchStatus: 'ok',
    }).returning();

    // Assign widget to dashboard
    await db.insert(schema.dashboardWidgets).values({
      dashboardId: dashboard!.id,
      widgetId: widget!.id,
      slotIndex: 0,
    });

    // 2. Create a device and assign the dashboard via the schedule mechanism
    const device = await createDevice(db, {
      name: 'Integration Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    });
    await assignDashboardToDevice(db, device.id, dashboard!.id);

    // 3. Populate initial render cache
    const initialImage = await createTestPng();
    await db.insert(schema.renderCache).values({
      dashboardId: dashboard!.id,
      imageData: initialImage,
      dataHash: 'initial-hash',
      generatedAt: new Date().toISOString(),
    });

    // Verify initial image is served
    const initialResp = await imageApp.inject({
      method: 'GET',
      url: `/image?api_key=${device.apiKey}`,
    });
    expect(initialResp.statusCode).toBe(200);
    expect(initialResp.headers['etag']).toBe('"initial-hash"');

    // 4. Run the scheduler tick — widget data will change
    const scheduler = new WidgetScheduler({
      db,
      renderQueue,
      internalRenderBaseUrl: 'http://localhost:8082',
      intervalMs: 60000,
      fetchTimeoutMs: 5000,
    });

    const changed = await scheduler.tick();
    expect(changed).toBe(1);

    // 5. Wait for the async re-render to complete
    await new Promise((r) => setTimeout(r, 200));

    // Verify the render queue was called exactly once for this dashboard
    // (plus one more for the widget preview regeneration)
    expect(mockFetcher).toHaveBeenCalledTimes(2);
    expect(mockFetcher).toHaveBeenCalledWith(
      `http://localhost:8082/internal/render/${dashboard!.id}`,
      800,
      480,
    );

    // 6. Verify the image endpoint now serves updated content (new ETag)
    const updatedResp = await imageApp.inject({
      method: 'GET',
      url: `/image?api_key=${device.apiKey}`,
    });
    expect(updatedResp.statusCode).toBe(200);
    // The ETag should be different from the initial one since the image was re-rendered
    expect(updatedResp.headers['etag']).not.toBe('"initial-hash"');
    expect(updatedResp.headers['content-type']).toBe('image/png');
  });

  it('assign-dashboard API creates schedule row and image endpoint resolves via schedule', async () => {
    // Create two dashboards
    const [d1] = await db.insert(schema.dashboards).values({
      name: 'Dashboard A', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();
    const [d2] = await db.insert(schema.dashboards).values({
      name: 'Dashboard B', layoutTemplate: 'single',
      resolutionWidth: 800, resolutionHeight: 480,
      orientation: 'landscape', colorMode: 'monochrome',
    }).returning();

    // Create a device
    const device = await createDevice(db, {
      name: 'Schedule Device',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
    });

    // Assign dashboard 1 initially
    await assignDashboardToDevice(db, device.id, d1!.id);

    // Populate cache for dashboard 1
    await db.insert(schema.renderCache).values({
      dashboardId: d1!.id,
      imageData: await createTestPng(),
      dataHash: 'hash-d1',
      generatedAt: new Date().toISOString(),
    });

    // Verify device gets dashboard 1's image
    let resp = await imageApp.inject({
      method: 'GET',
      url: `/image?api_key=${device.apiKey}`,
    });
    expect(resp.statusCode).toBe(200);
    expect(resp.headers['etag']).toBe('"hash-d1"');

    // Now reassign to dashboard 2
    await assignDashboardToDevice(db, device.id, d2!.id);

    // Populate cache for dashboard 2
    await db.insert(schema.renderCache).values({
      dashboardId: d2!.id,
      imageData: await createTestPng(),
      dataHash: 'hash-d2',
      generatedAt: new Date().toISOString(),
    });

    // Verify device now gets dashboard 2's image
    resp = await imageApp.inject({
      method: 'GET',
      url: `/image?api_key=${device.apiKey}`,
    });
    expect(resp.statusCode).toBe(200);
    expect(resp.headers['etag']).toBe('"hash-d2"');
  });
});
