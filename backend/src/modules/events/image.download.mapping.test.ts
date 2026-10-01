/**
 * Property + example tests for image-download event capture on the LAN image
 * endpoint (`GET /image?device_token=...`), driven through the real Fastify
 * image listener via `inject`.
 *
 * Feature: event-tracing, Property 5: For any device image fetch producing an
 * HTTP status in {200, 304, 401, 404, 503}, exactly one image-download event is
 * recorded whose description contains that status, with device/dashboard
 * references set when resolved.
 *
 * Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5
 *
 * The image producer records one `image-download` event per terminal response
 * with description `HTTP <code> ...` and `deviceId`/`dashboardId` set once
 * resolved (both null for the pre-auth 401). Recording is fire-and-forget
 * (`setImmediate`), so after each `inject` we flush the microtask + a short
 * macrotask before querying `schema.events`. The events table is cleared
 * between cases (and `createDevice` itself records a `device-created` event, so
 * assertions filter to `eventType = 'image-download'`).
 */

import type { FastifyInstance } from 'fastify';
import fc from 'fast-check';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createDevice } from '../devices/service.js';
import { DashboardRenderer, type RenderFetcher } from '../render/dashboardRenderer.js';

/** Creates a minimal valid PNG buffer for seeding the render cache. */
async function createTestPng(width = 800, height = 480): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 128, g: 128, b: 128 },
    },
  })
    .png()
    .toBuffer();
}

/**
 * Flushes the fire-and-forget recorder: `recordEvent` schedules the insert on
 * `setImmediate`, so we wait one immediate tick, then a short timeout to let the
 * awaited DB write settle before we query the events table.
 */
async function flushRecorder(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 5));
}

/** Reads all image-download events currently stored. */
async function imageDownloadEvents(db: DbClient) {
  return db.query.events.findMany({
    where: eq(schema.events.eventType, 'image-download'),
  });
}

/** Removes every stored event so each case/iteration is isolated. */
async function clearEvents(db: DbClient): Promise<void> {
  await db.delete(schema.events);
}

describe('image-download event capture (GET /image) — Property 5', () => {
  let db: DbClient;
  let cleanup: () => void;

  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  /** Builds an image listener; omit `renderer` to force a cache-miss 503. */
  function buildImageApp(opts?: { withRenderer?: boolean }): FastifyInstance {
    let renderer: DashboardRenderer | undefined;
    if (opts?.withRenderer) {
      const fetcher: RenderFetcher = async (_url, width, height) => createTestPng(width, height);
      renderer = new DashboardRenderer({
        db,
        internalRenderBaseUrl: 'http://localhost:8082',
        fetcher,
      });
    }
    return buildApp({ listener: 'image', db, renderer, renderTimeoutMs: 5000 });
  }

  /** Creates a device with a random name and returns its token + id. */
  async function makeDevice(name: string): Promise<{ token: string; id: number }> {
    const device = await createDevice(db, {
      name,
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
    });
    return { token: device.deviceToken, id: device.id };
  }

  /** Creates a dashboard and returns its id. */
  async function makeDashboard(name: string): Promise<number> {
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name,
        layoutTemplate: 'single',
        orientation: 'landscape',
      })
      .returning();
    return dashboard!.id;
  }

  /**
   * Assigns a dashboard to a device via the Phase 2 page model: inserts page 0
   * for the device with `defaultDashboardId = dashboardId`, so the image
   * endpoint resolves page 0 to that dashboard (the former
   * `devices.activeDashboardId` was removed).
   */
  async function assignDashboard(deviceId: number, dashboardId: number): Promise<void> {
    await db.insert(schema.devicePages).values({
      deviceId,
      pageOrder: 0,
      defaultDashboardId: dashboardId,
    });
  }

  /**
   * Asserts exactly one image-download event exists, its description contains
   * the expected status substring, and its refs match. Assumes the events table
   * held no image-download events before the request that produced it.
   */
  async function expectSingleImageDownload(
    status: number,
    expectedDeviceId: number | null,
    expectedDashboardId: number | null,
    expectedPage?: number,
  ): Promise<void> {
    const events = await imageDownloadEvents(db);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event!.description).toContain(String(status));
    expect(event!.deviceId).toBe(expectedDeviceId);
    expect(event!.dashboardId).toBe(expectedDashboardId);
    // Req 3.5.2 / 3.5.3: once a device + page are resolved, the description
    // includes the page the device fetched (e.g. `page 0`).
    if (expectedPage !== undefined) {
      expect(event!.description).toContain(`page ${expectedPage}`);
    }
  }

  // ---- Example tests: the five concrete status outcomes (Req 2.1–2.5) ----

  it('401 (missing token): records one event, status 401, null refs', async () => {
    const app = buildImageApp();
    try {
      await clearEvents(db);
      const resp = await app.inject({ method: 'GET', url: '/image' });
      expect(resp.statusCode).toBe(401);
      await flushRecorder();
      await expectSingleImageDownload(401, null, null);
    } finally {
      await app.close();
    }
  });

  it('401 (invalid token): records one event, status 401, null refs', async () => {
    const app = buildImageApp();
    try {
      await clearEvents(db);
      const resp = await app.inject({
        method: 'GET',
        url: '/image?device_token=bogus-token-does-not-exist',
      });
      expect(resp.statusCode).toBe(401);
      await flushRecorder();
      await expectSingleImageDownload(401, null, null);
    } finally {
      await app.close();
    }
  });

  it('404 (device with no dashboard): status 404, deviceId set, dashboardId null', async () => {
    const app = buildImageApp();
    try {
      const { token, id } = await makeDevice('No-Dashboard Device');
      await clearEvents(db); // drop the device-created event from createDevice
      const resp = await app.inject({ method: 'GET', url: `/image?device_token=${token}` });
      expect(resp.statusCode).toBe(404);
      await flushRecorder();
      // Out-of-range page 404 is recorded with the page number (Req 3.5.3).
      await expectSingleImageDownload(404, id, null, 0);
    } finally {
      await app.close();
    }
  });

  it('503 (dashboard assigned, no cache, no renderer): status 503, both refs set', async () => {
    const app = buildImageApp(); // no renderer → cache miss cannot be filled
    try {
      const { token, id: deviceId } = await makeDevice('Dashboard Device');
      const dashboardId = await makeDashboard('Assigned Dashboard');
      await assignDashboard(deviceId, dashboardId);
      await clearEvents(db);

      const resp = await app.inject({ method: 'GET', url: `/image?device_token=${token}` });
      expect(resp.statusCode).toBe(503);
      await flushRecorder();
      await expectSingleImageDownload(503, deviceId, dashboardId, 0);
    } finally {
      await app.close();
    }
  });

  it('200 then 304 (cached image + conditional): both refs set, statuses captured', async () => {
    const app = buildImageApp();
    try {
      const { token, id: deviceId } = await makeDevice('Cached Device');
      const dashboardId = await makeDashboard('Cached Dashboard');
      await assignDashboard(deviceId, dashboardId);

      const dataHash = 'cached-hash-200';
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId,
        imageData: await createTestPng(),
        dataHash,
        generatedAt: new Date().toISOString(),
      });

      // 200: cached image served
      await clearEvents(db);
      const okResp = await app.inject({ method: 'GET', url: `/image?device_token=${token}` });
      expect(okResp.statusCode).toBe(200);
      await flushRecorder();
      await expectSingleImageDownload(200, deviceId, dashboardId, 0);

      // 304: conditional request with the matching ETag
      await clearEvents(db);
      const notModifiedResp = await app.inject({
        method: 'GET',
        url: `/image?device_token=${token}`,
        headers: { 'if-none-match': `"${dataHash}"` },
      });
      expect(notModifiedResp.statusCode).toBe(304);
      await flushRecorder();
      await expectSingleImageDownload(304, deviceId, dashboardId, 0);
    } finally {
      await app.close();
    }
  });

  // ---- Property test: randomized inputs across the five status outcomes ----

  // **Feature: event-tracing, Property 5: For any device image fetch producing
  // an HTTP status in {200, 304, 401, 404, 503}, exactly one image-download
  // event is recorded whose description contains that status, with
  // device/dashboard references set when resolved.**
  //
  // **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5**
  it('records exactly one image-download event per fetch, capturing the status and resolved refs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'200' | '304' | '401-missing' | '401-invalid' | '404' | '503'>(
          '200',
          '304',
          '401-missing',
          '401-invalid',
          '404',
          '503',
        ),
        // Randomized, non-empty device/dashboard names (kept free of control
        // chars so they are valid identifiers/labels).
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 1, maxLength: 30 }),
        async (scenario, deviceName, bogusToken) => {
          // A fresh app per iteration keeps the renderer/route state isolated;
          // the 503 case needs an app built without a renderer.
          const needsRenderer = scenario === '200' || scenario === '304';
          const app = buildImageApp({ withRenderer: needsRenderer });
          try {
            let expectedStatus: number;
            let expectedDeviceId: number | null = null;
            let expectedDashboardId: number | null = null;
            // Page is only resolved once a device is resolved; the 401 scenarios
            // never reach page context (Req 3.5.2/3.5.3). All resolved cases use
            // the default page 0 (no `page=` query param in this property).
            let expectedPage: number | undefined;
            let url = '/image';
            let headers: Record<string, string> | undefined;

            if (scenario === '401-missing') {
              expectedStatus = 401;
              url = '/image';
            } else if (scenario === '401-invalid') {
              expectedStatus = 401;
              // Ensure the bogus token cannot collide with a real device token
              // (there are none created in this branch anyway).
              url = `/image?device_token=${encodeURIComponent(`bogus-${bogusToken}`)}`;
            } else if (scenario === '404') {
              const { token, id } = await makeDevice(deviceName);
              expectedStatus = 404;
              expectedDeviceId = id;
              expectedPage = 0;
              url = `/image?device_token=${token}`;
            } else if (scenario === '503') {
              const { token, id } = await makeDevice(deviceName);
              const dashboardId = await makeDashboard(`${deviceName}-dash`);
              await assignDashboard(id, dashboardId);
              expectedStatus = 503;
              expectedDeviceId = id;
              expectedDashboardId = dashboardId;
              expectedPage = 0;
              url = `/image?device_token=${token}`;
            } else {
              // 200 or 304: seed a cached image.
              const { token, id } = await makeDevice(deviceName);
              const dashboardId = await makeDashboard(`${deviceName}-dash`);
              await assignDashboard(id, dashboardId);
              const dataHash = `hash-${Math.random().toString(36).slice(2)}`;
              await db.insert(schema.renderCache).values({
                dashboardId,
                deviceId: id,
                imageData: await createTestPng(),
                dataHash,
                generatedAt: new Date().toISOString(),
              });
              expectedDeviceId = id;
              expectedDashboardId = dashboardId;
              expectedPage = 0;
              url = `/image?device_token=${token}`;
              if (scenario === '304') {
                expectedStatus = 304;
                headers = { 'if-none-match': `"${dataHash}"` };
              } else {
                expectedStatus = 200;
              }
            }

            // Clear any setup events (e.g. device-created) right before the
            // request so only this fetch's image-download event is asserted.
            await clearEvents(db);

            const resp = await app.inject({ method: 'GET', url, headers });
            expect(resp.statusCode).toBe(expectedStatus);

            await flushRecorder();
            await expectSingleImageDownload(
              expectedStatus,
              expectedDeviceId,
              expectedDashboardId,
              expectedPage,
            );
          } finally {
            await app.close();
            // Reset all state so the next iteration starts clean. device_pages
            // must go before devices/dashboards (it FKs both).
            await db.delete(schema.events);
            await db.delete(schema.renderCache);
            await db.delete(schema.devicePages);
            await db.delete(schema.devices);
            await db.delete(schema.dashboards);
          }
        },
      ),
      { numRuns: 100 },
    );
  }, 60_000);
});
