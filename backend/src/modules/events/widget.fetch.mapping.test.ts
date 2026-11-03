import fc from 'fast-check';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { DashboardRenderer, type RenderFetcher } from '../render/dashboardRenderer.js';

/**
 * DB-backed property test for widget data-fetch outcome capture, exercising the
 * private `fetchWidgetData` seam through the public `renderNow(dashboardId)`
 * path of the DashboardRenderer.
 *
 * **Feature: event-tracing, Property 6: For any widget data fetch, success
 * records widget-fetch-success and failure records widget-fetch-error with a
 * non-empty failure-reason summary; both set the widget reference to that
 * widget's id.**
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
 *
 * Provider choices (deterministic, no network required in the isolated env).
 * Only `remote` widgets are fetched now (Phase 1): static widgets carry no
 * refreshable data and computed widgets are derived in memory at render time —
 * neither emits widget-fetch events (Req 2.2). Both branches therefore use the
 * `google_calendar` remote provider:
 * - SUCCESS: `google_calendar` pointed at an inline `data:` ICS URL. Node's
 *   `fetch` resolves `data:` URLs without any network, so the provider parses
 *   a valid (empty) calendar and the fetch succeeds deterministically offline.
 *   The widget is made "due" by seeding a positive `minFetchIntervalSeconds`
 *   with `lastFetchedAt = null`.
 * - FAILURE: `google_calendar` with the required `icsUrl` absent — its `fetch`
 *   throws immediately from its own validation, deterministic and offline.
 *
 * `recordEvent` is fire-and-forget (`setImmediate`), so after `renderNow`
 * resolves we flush the microtask + timer queues before querying the events
 * table.
 */

const NUM_RUNS = 100;
// Generous per-test timeout: ≥100 iterations of renderNow + real DB writes can
// exceed the 5s default under full-suite load (passes in isolation).
const TEST_TIMEOUT_MS = 60_000;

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
      name: `Fetch Device ${deviceSeedCounter}`,
      deviceTokenHash: `fetch-token-${deviceSeedCounter++}`,
      resolutionWidth: 4,
      resolutionHeight: 4,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
    })
    .returning();
  return row!.id;
}

async function seedWidget(
  db: DbClient,
  overrides: Partial<typeof schema.widgets.$inferInsert>,
): Promise<number> {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'hello' }),
      // Positive interval + null lastFetchedAt => widget is "due" (isWidgetDue).
      minFetchIntervalSeconds: 3600,
      lastFetchedAt: null,
      ...overrides,
    })
    .returning();
  return row!.id;
}

async function assignWidget(db: DbClient, dashboardId: number, widgetId: number): Promise<void> {
  await db.insert(schema.dashboardWidgets).values({ dashboardId, widgetId, slotIndex: 0 });
}

/** Counts events of a given type carrying a specific widgetId. */
async function widgetEvents(
  db: DbClient,
  eventType: string,
  widgetId: number,
): Promise<(typeof schema.events.$inferSelect)[]> {
  return db.query.events.findMany({
    where: and(eq(schema.events.eventType, eventType), eq(schema.events.widgetId, widgetId)),
  });
}

describe('widget fetch outcome event capture (Property 6)', () => {
  let db: DbClient;
  let cleanup: () => void;
  let pngBuf: Buffer;
  let fetcher: RenderFetcher;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
    pngBuf = await fakePng();
    fetcher = vi.fn(async () => pngBuf);
    await seedSettings(db);
  });

  afterEach(() => {
    cleanup();
  });

  function renderer(): DashboardRenderer {
    return new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher,
    });
  }

  /**
   * Clears per-iteration state so runs stay isolated on the shared DB. Deletes
   * child/FK-referencing tables before their parents: `render_cache` references
   * `dashboards`, and `dashboard_widgets` references both dashboards + widgets.
   */
  async function cleanTables(): Promise<void> {
    await db.delete(schema.events);
    await db.delete(schema.renderCache);
    await db.delete(schema.dashboardWidgets);
    await db.delete(schema.widgets);
    await db.delete(schema.devices);
    await db.delete(schema.dashboards);
  }

  // **Feature: event-tracing, Property 6: For any widget data fetch, success
  // records widget-fetch-success and failure records widget-fetch-error with a
  // non-empty failure-reason summary; both set the widget reference to that
  // widget's id.**
  //
  // **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
  it(
    'success records widget-fetch-success with widgetId and no error event',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 40 }),
          // A distinctive payload marker: an unguessable token that could only
          // appear in the description if the fetched payload (or config) were
          // embedded.
          fc.uuid(),
          async (dashName, payloadMarker) => {
            const dashboardId = await seedDashboard(db, dashName);
            // Use a *remote* widget (google_calendar): only remote widgets are
            // fetched, so only they emit widget-fetch events (Req 2.2). Point it
            // at an inline `data:` ICS URL so the fetch succeeds offline with no
            // network — the calendar is a valid, empty VCALENDAR. The payload
            // marker is stashed in config to assert it never leaks into the event
            // description.
            const emptyIcs =
              'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nEND:VCALENDAR\r\n';
            const icsUrl = `data:text/calendar;base64,${Buffer.from(emptyIcs).toString('base64')}`;
            const widgetId = await seedWidget(db, {
              type: 'google_calendar',
              config: JSON.stringify({ icsUrl, marker: payloadMarker }),
            });
            await assignWidget(db, dashboardId, widgetId);
            const deviceId = await seedDevice(db);

            await renderer().renderNow(dashboardId, deviceId);
            await flushRecordEvent();

            // Success path (Req 3.1): exactly one widget-fetch-success for this widget.
            const successes = await widgetEvents(db, 'widget-fetch-success', widgetId);
            expect(successes).toHaveLength(1);
            expect(successes[0]!.widgetId).toBe(widgetId);

            // No failure event was recorded for this widget (Req 3.1 vs 3.3).
            const failures = await widgetEvents(db, 'widget-fetch-error', widgetId);
            expect(failures).toHaveLength(0);

            // The success description is a light/minimal indication that omits the
            // fetched-payload contents (Req 3.2): the unguessable payload marker
            // must not appear in it.
            expect(successes[0]!.description).not.toContain(payloadMarker);

            // Isolate iterations on the shared DB (render_cache FK-references the
            // dashboard, so it must be cleared before the dashboards row).
            await cleanTables();
          },
        ),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );

  // **Feature: event-tracing, Property 6 (failure branch).**
  //
  // **Validates: Requirements 3.3, 3.4**
  it(
    'failure records widget-fetch-error with widgetId and a non-empty failure reason',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 40 }),
          // Arbitrary extra config keys; the required `icsUrl` is deliberately
          // absent so the provider's own validation throws deterministically
          // *without any network call* (fast + offline-safe).
          fc.dictionary(fc.string(), fc.integer(), { maxKeys: 3 }),
          async (dashName, extraConfig) => {
            const dashboardId = await seedDashboard(db, dashName);
            const widgetId = await seedWidget(db, {
              type: 'google_calendar',
              // No `icsUrl` => googleCalendarProvider.fetch throws immediately.
              config: JSON.stringify({ ...extraConfig }),
              minFetchIntervalSeconds: 60,
            });
            await assignWidget(db, dashboardId, widgetId);
            const deviceId = await seedDevice(db);

            await renderer().renderNow(dashboardId, deviceId);
            await flushRecordEvent();

            // Failure path (Req 3.3): exactly one widget-fetch-error for this widget.
            const failures = await widgetEvents(db, 'widget-fetch-error', widgetId);
            expect(failures).toHaveLength(1);
            expect(failures[0]!.widgetId).toBe(widgetId);

            // The error description carries a non-empty failure-reason summary
            // beyond the fixed prefix (Req 3.4).
            const prefix = 'Widget fetch failed: ';
            expect(failures[0]!.description.startsWith(prefix)).toBe(true);
            expect(failures[0]!.description.length).toBeGreaterThan(prefix.length);

            // No success event was recorded for this widget.
            const successes = await widgetEvents(db, 'widget-fetch-success', widgetId);
            expect(successes).toHaveLength(0);

            await cleanTables();
          },
        ),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});
