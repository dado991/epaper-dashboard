/**
 * DB-backed property test for the ProviderContext built by DashboardRenderer
 * (Feature: widget-dashboard-localization).
 *
 * Property 5: Provider context mirrors stored settings
 * Validates: Requirements 4.2, 4.3, 4.4
 *
 * `getProviderContext()` is a PRIVATE method on `DashboardRenderer`, so it
 * cannot be called directly. Instead we observe the context it builds through
 * the only public path that exercises it: `renderNow()` calls
 * `provider.fetch(config, ctx)` for every widget that is due for a re-fetch.
 * Only `'remote'` widgets are fetched by the renderer, so we seed a `weather`
 * widget and spy on the registered `weather` provider's `fetch` (mocked, no
 * network) to capture the exact `ProviderContext` the renderer assembled from
 * the stored settings row.
 *
 * We seed the single `settings` row with various `language`/`locale` values
 * (all supported combinations) and assert the captured context mirrors them
 * exactly. The edge cases — no stored settings row, and a row whose
 * `language`/`locale` columns are NULL — exercise the `?? 'en'` defaults in
 * `getProviderContext`. Those NULL/absent states cannot be produced through
 * the ORM (the columns are `NOT NULL DEFAULT 'en'`), so we use the raw
 * `better-sqlite3` handle to delete the row or force NULL columns.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import fc from 'fast-check';
import sharp from 'sharp';
import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider } from '../widgets/providers/index.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import { DashboardRenderer, type RenderFetcher } from './dashboardRenderer.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NUM_RUNS = 100;
const TEST_TIMEOUT_MS = 60_000;

/** A tiny valid 4x4 PNG so processAndCacheRender won't choke. */
async function fakePng(): Promise<Buffer> {
  return sharp(Buffer.alloc(4 * 4, 200), {
    raw: { width: 4, height: 4, channels: 1 },
  })
    .png()
    .toBuffer();
}

/** Inserts a minimal 4x4 dashboard and returns it. */
async function seedDashboard(db: DbClient) {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Ctx Dashboard',
      layoutId: layout!.id,
      orientation: 'landscape',
    })
    .returning();
  return row!;
}

/**
 * Inserts a minimal 4x4 device and returns it. Renders are device-scoped now
 * (the Device_Profile drives resolution and conversion), so `renderNow` needs
 * a device id.
 */
async function seedDevice(db: DbClient) {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name: 'Ctx Device',
      deviceTokenHash: 'ctx-token',
      resolutionWidth: 4,
      resolutionHeight: 4,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
    })
    .returning();
  return row!;
}

/**
 * Inserts a `weather` widget that is due for a fetch (null lastFetchedAt), so
 * `renderNow` invokes `provider.fetch(config, ctx)` and the spy observes the
 * context. Only `'remote'` widgets are fetched by the renderer (static carry
 * no data; computed are derived in memory), so a remote type is required to
 * reach the fetch path. The provider's `fetch` is mocked (see `fetchSpy`) so
 * no real network call is made.
 */
async function seedDueWidget(db: DbClient) {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'Ctx Widget',
      type: 'weather',
      config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
      minFetchIntervalSeconds: 3600,
      lastFetchedAt: null,
      lastDataJson: null,
      lastFetchStatus: 'pending',
    })
    .returning();
  return row!;
}

async function assignWidget(db: DbClient, dashboardId: number, widgetId: number) {
  await db
    .insert(schema.dashboardWidgets)
    .values({ dashboardId, widgetId, slotIndex: 0 });
}

/** Deletes any existing settings row, then inserts one with the given values. */
async function seedSettings(
  db: DbClient,
  values: { language: string; locale: string },
): Promise<void> {
  await db.delete(schema.settings);
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: 'seed-hash',
    timezone: 'UTC',
    unitSystem: 'metric',
    language: values.language,
    locale: values.locale,
  });
}

describe('DashboardRenderer provider context (DB-backed property)', () => {
  let db: DbClient;
  let sqlite: Database.Database;
  let cleanup: () => void;
  let mockFetcher: RenderFetcher;
  let pngBuf: Buffer;
  let dashboardId: number;
  let deviceId: number;
  let fetchSpy: MockInstance;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    sqlite = testDb.sqlite;
    cleanup = testDb.cleanup;
    pngBuf = await fakePng();
    mockFetcher = vi.fn(async () => pngBuf);

    const dashboard = await seedDashboard(db);
    dashboardId = dashboard.id;
    const device = await seedDevice(db);
    deviceId = device.id;
    const widget = await seedDueWidget(db);
    await assignWidget(db, dashboardId, widget.id);

    // Spy on the registered weather provider's fetch to capture the ctx the
    // renderer passes in. Mock the implementation (no network) while still
    // resolving data so the render proceeds normally.
    const provider = getProvider('weather')!;
    fetchSpy = vi.spyOn(provider, 'fetch').mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    cleanup();
  });

  function createRenderer() {
    return new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher: mockFetcher,
    });
  }

  /** Runs a render and returns the ProviderContext captured by the fetch spy. */
  async function captureContext(): Promise<ProviderContext> {
    fetchSpy.mockClear();
    // A prior render marks the widget successfully fetched; reset the fields
    // the due-check reads (lastSuccessAt / nextRetryAt / fetchErrorCount) so it
    // is due again and the renderer re-invokes provider.fetch (rebuilding ctx).
    await db.update(schema.widgets).set({
      lastFetchedAt: null,
      lastSuccessAt: null,
      nextRetryAt: null,
      fetchErrorCount: 0,
      lastFetchStatus: 'pending',
    });
    const renderer = createRenderer();
    await renderer.renderNow(dashboardId, deviceId);
    expect(fetchSpy).toHaveBeenCalled();
    // fetch(config, ctx) — the second arg is the ProviderContext.
    const ctx = fetchSpy.mock.calls[0]![1] as ProviderContext;
    return ctx;
  }

  // Feature: widget-dashboard-localization, Property 5: Provider context mirrors stored settings
  it(
    'Property 5: context mirrors stored language/locale exactly',
    async () => {
      const supported = fc.constantFrom<'en' | 'it'>('en', 'it');

      await fc.assert(
        fc.asyncProperty(supported, supported, async (language, locale) => {
          await seedSettings(db, { language, locale });

          const ctx = await captureContext();

          expect(ctx.language).toBe(language);
          expect(ctx.locale).toBe(locale);
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: widget-dashboard-localization, Property 5: Provider context mirrors stored settings
  // Edge case — no stored settings row at all → both fields default to 'en'
  // (Requirements 4.3, 4.4).
  it('Property 5 (edge): missing settings row defaults language/locale to en', async () => {
    await db.delete(schema.settings);

    const ctx = await captureContext();

    expect(ctx.language).toBe('en');
    expect(ctx.locale).toBe('en');
  });

  // Feature: widget-dashboard-localization, Property 5: Provider context mirrors stored settings
  // Edge case — a stored row whose language/locale columns are NULL → both
  // fields default to 'en' (Requirements 4.3, 4.4). The ORM cannot produce
  // NULL for these NOT NULL columns, so force it via raw SQL.
  it('Property 5 (edge): null language/locale columns default to en', async () => {
    // The real schema declares language/locale NOT NULL DEFAULT 'en', so a
    // genuine NULL cannot be written through normal SQL. To exercise the
    // `?? 'en'` fallback for a stored-but-null value, recreate the settings
    // table with those two columns nullable, then insert NULLs. This is a
    // test-only manipulation of the raw handle; the single-row CHECK is kept.
    sqlite.prepare('DROP TABLE settings').run();
    sqlite
      .prepare(
        `CREATE TABLE settings (
           id integer PRIMARY KEY DEFAULT 1,
           admin_username text NOT NULL,
           admin_password_hash text NOT NULL,
           timezone text NOT NULL,
           unit_system text NOT NULL,
           language text,
           locale text,
           theme text NOT NULL DEFAULT 'light',
           event_retention_hours integer NOT NULL DEFAULT 72,
           CONSTRAINT settings_single_row CHECK (id = 1)
         )`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system, language, locale)
         VALUES (1, 'admin', 'seed-hash', 'UTC', 'metric', NULL, NULL)`,
      )
      .run();

    const ctx = await captureContext();

    expect(ctx.language).toBe('en');
    expect(ctx.locale).toBe('en');
  });
});
