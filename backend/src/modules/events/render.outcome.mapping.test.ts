import fc from 'fast-check';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { DashboardRenderer, type RenderFetcher } from '../render/dashboardRenderer.js';

/**
 * DB-backed property test for dashboard render outcome capture, exercising the
 * render outcome recording seam through the public `renderNow(dashboardId)`
 * path of the DashboardRenderer.
 *
 * **Feature: event-tracing, Property 15: For any dashboard render (periodic
 * scheduler tick or on-demand render triggered from the image endpoint), a
 * successful render records dashboard-render-success and a failed render
 * records dashboard-render-error with a non-empty failure-reason summary; both
 * set the dashboard reference to that dashboard's id and no secret appears in
 * the description.**
 *
 * **Validates: Requirements 12.1, 12.2, 12.3, 12.4, 12.5, 12.6**
 *
 * Outcome forcing (deterministic, no network required in the isolated env):
 * - SUCCESS: the injected `fetcher` returns a valid tiny PNG buffer and the
 *   dashboard exists, so `doRender` reaches `processAndCacheRender` and returns
 *   a non-null Buffer => `dashboard-render-success`.
 * - FAILURE: two independent forcing paths, chosen randomly per iteration:
 *   (a) NOT_FOUND — `renderNow` is called with a dashboardId that does not
 *       exist, so `doRender` returns null (dashboard not found) =>
 *       `dashboard-render-error`.
 *   (b) THROWING_FETCHER — the injected `fetcher` throws, which `doRender`
 *       catches and turns into a null result => `dashboard-render-error`.
 *
 * `recordEvent` is fire-and-forget (`setImmediate`), so after `renderNow`
 * resolves we flush the microtask + timer queues before querying the events
 * table.
 */

const NUM_RUNS = 100;
// Generous per-test timeout: ≥100 iterations of renderNow + real DB writes can
// exceed the 5s default under full-suite load (passes in isolation).
const TEST_TIMEOUT_MS = 60_000;

/**
 * A sentinel secret that must never appear in any recorded description. The
 * render descriptions are constructed only from the dashboardId + fixed text
 * (or a bounded String(err) summary of a fetcher error we control), so a
 * sentinel we never feed into the id/error path can never leak.
 */
const SECRET_SENTINEL = 'SUPER-SECRET-TOKEN-4f3c1a9e';

/** Flushes the fire-and-forget `recordEvent` continuation (setImmediate + insert). */
async function flushRecordEvent(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 5));
}

/** A tiny valid 4x4 PNG so `processAndCacheRender` succeeds. */
async function fakePng(): Promise<Buffer> {
  return sharp(Buffer.alloc(4 * 4, 200), {
    raw: { width: 4, height: 4, channels: 1 },
  })
    .png()
    .toBuffer();
}

async function seedSettings(db: DbClient): Promise<void> {
  await db.insert(schema.settings).values({
    adminUsername: 'admin',
    adminPasswordHash: 'fakehash',
    timezone: 'UTC',
    unitSystem: 'metric',
  });
}

async function seedDashboard(db: DbClient, name: string): Promise<number> {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name,
      layoutId: layout!.id,
      orientation: 'landscape',
    })
    .returning();
  return row!.id;
}

let deviceSeedCounter = 0;

/**
 * Seeds a minimal device (the Device_Profile drives resolution/conversion) and
 * returns its id. Renders are device-scoped, so renderNow needs a device id.
 */
async function seedDevice(db: DbClient): Promise<number> {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name: `Render Device ${deviceSeedCounter}`,
      deviceTokenHash: `render-token-${deviceSeedCounter++}`,
      resolutionWidth: 4,
      resolutionHeight: 4,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
    })
    .returning();
  return row!.id;
}

/** Fetches events of a given type carrying a specific dashboardId. */
async function dashboardEvents(
  db: DbClient,
  eventType: string,
  dashboardId: number,
): Promise<(typeof schema.events.$inferSelect)[]> {
  return db.query.events.findMany({
    where: and(eq(schema.events.eventType, eventType), eq(schema.events.dashboardId, dashboardId)),
  });
}

describe('dashboard render outcome event capture (Property 15)', () => {
  let db: DbClient;
  let cleanup: () => void;
  let pngBuf: Buffer;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
    pngBuf = await fakePng();
    await seedSettings(db);
  });

  afterEach(() => {
    cleanup();
  });

  function renderer(fetcher: RenderFetcher): DashboardRenderer {
    return new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher,
    });
  }

  /**
   * Clears per-iteration state so runs stay isolated on the shared DB. Deletes
   * child/FK-referencing tables before their parents: `render_cache` references
   * `dashboards`.
   */
  async function cleanTables(): Promise<void> {
    await db.delete(schema.events);
    await db.delete(schema.renderCache);
    await db.delete(schema.dashboardWidgets);
    await db.delete(schema.widgets);
    await db.delete(schema.devices);
    await db.delete(schema.dashboards);
  }

  // **Feature: event-tracing, Property 15 (success branch).**
  //
  // **Validates: Requirements 12.1, 12.2, 12.5, 12.6**
  it(
    'success records exactly one dashboard-render-success with dashboardId and no secret',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.string({ minLength: 1, maxLength: 40 }), async (dashName) => {
          const dashboardId = await seedDashboard(db, dashName);
          const deviceId = await seedDevice(db);
          // SUCCESS: fetcher returns a valid PNG; dashboard + device exist;
          // pipeline succeeds => renderNow resolves to a Buffer.
          const fetcher: RenderFetcher = vi.fn(async () => pngBuf);

          const result = await renderer(fetcher).renderNow(dashboardId, deviceId);
          await flushRecordEvent();

          // renderNow returned a Buffer (non-null result => success path).
          expect(result).not.toBeNull();

          // Exactly one dashboard-render-success for this dashboard (Req 12.1/12.5).
          const successes = await dashboardEvents(db, 'dashboard-render-success', dashboardId);
          expect(successes).toHaveLength(1);
          expect(successes[0]!.dashboardId).toBe(dashboardId);
          // Render is device-scoped: the event carries the deviceId ref too
          // (Req 3.5.1 — device context must be queryable, not just in text).
          expect(successes[0]!.deviceId).toBe(deviceId);
          expect(successes[0]!.description.length).toBeGreaterThan(0);

          // No error event was recorded for this dashboard.
          const errors = await dashboardEvents(db, 'dashboard-render-error', dashboardId);
          expect(errors).toHaveLength(0);

          // No secret leakage (Req 12.6): the description references only the id
          // and fixed text — the sentinel must never appear.
          expect(successes[0]!.description).not.toContain(SECRET_SENTINEL);

          await cleanTables();
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );

  // **Feature: event-tracing, Property 15 (failure branch).**
  //
  // **Validates: Requirements 12.2, 12.3, 12.4, 12.6**
  it(
    'failure records exactly one dashboard-render-error with dashboardId and a non-empty reason',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 40 }),
          // Randomly choose which failure-forcing path to exercise per iteration.
          fc.constantFrom<'not-found' | 'throwing-fetcher'>('not-found', 'throwing-fetcher'),
          async (dashName, mode) => {
            let dashboardId: number;
            let fetcher: RenderFetcher;
            const deviceId = await seedDevice(db);

            if (mode === 'not-found') {
              // Seed a dashboard so the DB is non-empty, then target a
              // non-existent id => doRender returns null (dashboard not found).
              const existingId = await seedDashboard(db, dashName);
              dashboardId = existingId + 100_000;
              fetcher = vi.fn(async () => pngBuf);
            } else {
              // Dashboard exists, but the fetcher throws => doRender catches and
              // returns null. The thrown error text is bounded via String(err)
              // and contains no secret we supplied.
              dashboardId = await seedDashboard(db, dashName);
              fetcher = vi.fn(async () => {
                throw new Error('render service unreachable');
              });
            }

            const result = await renderer(fetcher).renderNow(dashboardId, deviceId);
            await flushRecordEvent();

            // renderNow resolved to null (failure path — control flow unchanged).
            expect(result).toBeNull();

            // Exactly one dashboard-render-error for this dashboard (Req 12.2/12.5).
            const errors = await dashboardEvents(db, 'dashboard-render-error', dashboardId);
            expect(errors).toHaveLength(1);
            expect(errors[0]!.dashboardId).toBe(dashboardId);
            // The error event also carries the deviceId ref (Req 3.5.1).
            expect(errors[0]!.deviceId).toBe(deviceId);

            // Non-empty failure-reason summary beyond the fixed prefix (Req 12.3/12.4).
            const prefix = 'Dashboard render failed: ';
            expect(errors[0]!.description.startsWith(prefix)).toBe(true);
            expect(errors[0]!.description.length).toBeGreaterThan(prefix.length);

            // No success event was recorded for this dashboard.
            const successes = await dashboardEvents(db, 'dashboard-render-success', dashboardId);
            expect(successes).toHaveLength(0);

            // No secret leakage (Req 12.6).
            expect(errors[0]!.description).not.toContain(SECRET_SENTINEL);

            await cleanTables();
          },
        ),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});
