/**
 * Unit tests for the DashboardRenderer (Requirements 8.3, 8.4, 10.1–10.3,
 * 11.1, 11.2).
 *
 * Tests cover:
 * - Property 1: Dashboard render in-flight coalescing (Req 8.3, 8.4)
 * - Property 2: Widget staleness gate — not due, reuse cached data (Req 10.1, 10.3)
 * - Property 3: Widget staleness gate — due, fetch provider data (Req 10.1, 10.2)
 * - Property 4: Always render when due — unconditional screenshot (Req 11.1, 11.2)
 * - Fetch failure preserves prior widget data (Req 10.2)
 * - Screenshot failure leaves render_cache untouched
 * - Independent dashboardIds render concurrently without blocking each other
 * - In-flight guard keyed by (dashboardId, deviceId): same dashboard on
 *   different devices renders concurrently and produces independent cache rows
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { DashboardRenderer, type RenderFetcher } from './dashboardRenderer.js';
import { getProvider } from '../widgets/providers/index.js';
import { PREVIEW_DEVICE_LARGE, type DeviceRenderProfile } from './pipeline.js';
import { bumpRevisionForDashboards } from './cacheInvalidation.js';
import { isStale, readRevision } from './revisions.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a tiny valid 4x4 PNG so processAndCacheRender won't choke. */
async function fakePng(): Promise<Buffer> {
  return sharp(Buffer.alloc(4 * 4, 200), {
    raw: { width: 4, height: 4, channels: 1 },
  })
    .png()
    .toBuffer();
}

/**
 * Inserts a minimal dashboard and returns its row. Dashboards no longer carry
 * resolution/color — those live on the device profile (Req 1.7).
 */
async function seedDashboard(
  db: DbClient,
  overrides: Partial<typeof schema.dashboards.$inferInsert> = {},
) {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutId: layout!.id,
      orientation: 'landscape',
      ...overrides,
    })
    .returning();
  return row!;
}

/**
 * Inserts a device carrying the Device_Profile fields the render pipeline
 * needs (resolution/orientation drive the screenshot size; colorModel /
 * conversionAlgorithm drive the whole-screen conversion). Defaults to a 4x4
 * mono screen matching {@link fakePng}; override resolution for the URL test.
 */
async function seedDevice(
  db: DbClient,
  overrides: Partial<typeof schema.devices.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name: 'Test Device',
      deviceTokenHash: `hash-${Math.random().toString(36).slice(2)}`,
      resolutionWidth: 4,
      resolutionHeight: 4,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      conversionThreshold: 128,
      imageFormat: 'png',
      ...overrides,
    })
    .returning();
  return row!;
}

/** Reads the render_cache row for a (dashboardId, deviceId) pair. */
async function findCache(db: DbClient, dashboardId: number, deviceId: number) {
  return db.query.renderCache.findFirst({
    where: and(
      eq(schema.renderCache.dashboardId, dashboardId),
      eq(schema.renderCache.deviceId, deviceId),
    ),
  });
}

/** Inserts a minimal widget and returns its id. */
async function seedWidget(
  db: DbClient,
  overrides: Partial<typeof schema.widgets.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'Test Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'hello' }),
      minFetchIntervalSeconds: 3600,
      ...overrides,
    })
    .returning();
  return row!;
}

/** Assigns a widget to a dashboard slot. */
async function assignWidget(db: DbClient, dashboardId: number, widgetId: number, slotIndex = 0) {
  await db.insert(schema.dashboardWidgets).values({ dashboardId, widgetId, slotIndex });
}

/** Seeds the settings table so getProviderContext() can read timezone/unitSystem. */
async function seedSettings(db: DbClient) {
  await db.insert(schema.settings).values({
    adminUsername: 'admin',
    adminPasswordHash: 'fakehash',
    timezone: 'UTC',
    unitSystem: 'metric',
  });
}

// ---------------------------------------------------------------------------
// DashboardRenderer
// ---------------------------------------------------------------------------

describe('DashboardRenderer', () => {
  let db: DbClient;
  let cleanup: () => void;
  let mockFetcher: RenderFetcher;
  let pngBuf: Buffer;

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
    pngBuf = await fakePng();
    mockFetcher = vi.fn(async () => pngBuf);
    await seedSettings(db);
  });

  afterEach(() => {
    cleanup();
  });

  function createRenderer(fetcherOverride?: RenderFetcher) {
    return new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher: fetcherOverride ?? mockFetcher,
    });
  }

  // -----------------------------------------------------------------------
  // Property 1: Dashboard render in-flight coalescing
  // Validates: Requirements 8.3, 8.4
  // -----------------------------------------------------------------------

  describe('Property 1: Dashboard render in-flight coalescing', () => {
    /**
     * **Validates: Requirements 8.3, 8.4**
     *
     * For any dashboardId D and any two calls to renderNow(D) issued while the
     * first has not yet resolved, the second call returns the same promise/result
     * and the render fetcher is invoked at most once.
     */

    it('two concurrent renderNow(sameId, sameDevice) calls coalesce into one fetch', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();

      // Issue two calls for the SAME (dashboard, device) without awaiting the first
      const p1 = renderer.renderNow(dashboard.id, device.id);
      const p2 = renderer.renderNow(dashboard.id, device.id);

      const [r1, r2] = await Promise.all([p1, p2]);

      // Same result buffer returned
      expect(r1).toEqual(r2);

      // The fetcher was called exactly once
      expect(mockFetcher).toHaveBeenCalledTimes(1);
    });

    it('same dashboard, different devices do NOT coalesce (device-keyed guard)', async () => {
      // Key new property (Req 8.3): the in-flight guard is keyed by
      // (dashboardId, deviceId), so two devices rendering the SAME dashboard
      // run concurrently — both fetchers fire, both are in-flight at once, and
      // two independent render_cache rows are produced.
      const dashboard = await seedDashboard(db);
      const devA = await seedDevice(db, { name: 'Device A' });
      const devB = await seedDevice(db, { name: 'Device B' });

      // Both renders now point the fetcher at an opaque `?snapshot=<token>`
      // URL, so the two concurrent calls can no longer be told apart by the
      // URL. Instead, hand out resolvers in fetcher-invocation order: the first
      // invocation gets `resolveA`, the second `resolveB`. Which device is
      // "first" is irrelevant to the property under test — we only need both
      // fetchers to fire, both renders to be in-flight at once, and two
      // independent cache rows to result.
      const resolvers: Array<(buf: Buffer) => void> = [];
      let resolveA!: (buf: Buffer) => void;
      let resolveB!: (buf: Buffer) => void;
      let fetcherAInvoked!: () => void;
      let fetcherBInvoked!: () => void;
      const fetcherACalledPromise = new Promise<void>((r) => {
        fetcherAInvoked = r;
      });
      const fetcherBCalledPromise = new Promise<void>((r) => {
        fetcherBInvoked = r;
      });

      const controlledFetcher: RenderFetcher = vi.fn(() => {
        return new Promise<Buffer>((resolve) => {
          resolvers.push(resolve);
          if (resolvers.length === 1) {
            resolveA = resolve;
            fetcherAInvoked();
          } else {
            resolveB = resolve;
            fetcherBInvoked();
          }
        });
      });

      const renderer = createRenderer(controlledFetcher);

      const pA = renderer.renderNow(dashboard.id, devA.id);
      const pB = renderer.renderNow(dashboard.id, devB.id);

      // Both fetchers invoked — the renders did NOT coalesce
      await Promise.all([fetcherACalledPromise, fetcherBCalledPromise]);

      // Both in-flight simultaneously for the same dashboard, distinct devices
      expect(renderer.isInFlight(dashboard.id, devA.id)).toBe(true);
      expect(renderer.isInFlight(dashboard.id, devB.id)).toBe(true);

      resolveB(pngBuf);
      resolveA(pngBuf);

      const [rA, rB] = await Promise.all([pA, pB]);
      expect(rA).not.toBeNull();
      expect(rB).not.toBeNull();

      // Two independent fetches, one per device
      expect(controlledFetcher).toHaveBeenCalledTimes(2);

      // Two independent render_cache rows, one per (dashboard, device)
      const cacheA = await findCache(db, dashboard.id, devA.id);
      const cacheB = await findCache(db, dashboard.id, devB.id);
      expect(cacheA).not.toBeNull();
      expect(cacheB).not.toBeNull();
    });

    it('isInFlight reports true while a render is in progress', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);

      let resolveFetch!: (buf: Buffer) => void;
      let fetcherInvoked!: () => void;
      const fetcherCalledPromise = new Promise<void>((r) => {
        fetcherInvoked = r;
      });

      const slowFetcher: RenderFetcher = vi.fn(() => {
        fetcherInvoked();
        return new Promise<Buffer>((resolve) => {
          resolveFetch = resolve;
        });
      });
      const renderer = createRenderer(slowFetcher);

      const promise = renderer.renderNow(dashboard.id, device.id);

      // Wait for the fetcher to actually be invoked (after internal DB queries)
      await fetcherCalledPromise;
      expect(renderer.isInFlight(dashboard.id, device.id)).toBe(true);

      resolveFetch(pngBuf);
      await promise;
      expect(renderer.isInFlight(dashboard.id, device.id)).toBe(false);
    });

    it('after the first render resolves, a new call starts a fresh render', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Assign a widget so we can change an input between renders; otherwise the
      // unchanged second render would take the fingerprint skip path (covered
      // separately) and never re-invoke the fetcher.
      const widget = await seedWidget(db, {
        type: 'static_text',
        config: JSON.stringify({ text: 'before' }),
      });
      await assignWidget(db, dashboard.id, widget.id);
      const renderer = createRenderer();

      await renderer.renderNow(dashboard.id, device.id);
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      // Change an input so the fingerprint differs → the second call is not
      // coalesced into the first's (now-cleared) in-flight promise AND does not
      // skip; it starts a fresh render.
      await db
        .update(schema.widgets)
        .set({ config: JSON.stringify({ text: 'after' }) })
        .where(eq(schema.widgets.id, widget.id));

      await renderer.renderNow(dashboard.id, device.id);
      expect(mockFetcher).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Property 2: Widget staleness gate — not due (Req 10.1, 10.3)
  // -----------------------------------------------------------------------

  describe('Property 2: Widget staleness gate during dashboard render (not due)', () => {
    /**
     * **Validates: Requirements 10.1, 10.3**
     *
     * For any widget W whose elapsed time since lastFetchedAt is less than
     * minFetchIntervalSeconds, renderDashboardNow SHALL NOT invoke W's
     * provider fetch() and SHALL use W.lastDataJson unchanged.
     */

    it('does not re-fetch a remote widget that recently succeeded (within the floor)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // A remote widget that succeeded a moment ago is not due again until its
      // floor elapses — the due-check keys off lastSuccessAt (Req 3.3). Spy on
      // the provider so a (non-)fetch is observable without a real network call.
      const provider = getProvider('weather')!;
      const fetchSpy = vi.spyOn(provider, 'fetch').mockResolvedValue({ ok: true });
      try {
        const recent = new Date().toISOString();
        const widget = await seedWidget(db, {
          type: 'weather',
          config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
          minFetchIntervalSeconds: 3600,
          lastFetchedAt: recent,
          lastSuccessAt: recent,
          lastDataJson: JSON.stringify({ text: 'cached' }),
          lastFetchStatus: 'ok',
        });
        await assignWidget(db, dashboard.id, widget.id);

        const renderer = createRenderer();
        await renderer.renderNow(dashboard.id, device.id);

        // Provider not called; cached data and timestamps untouched (Req 3.3).
        expect(fetchSpy).not.toHaveBeenCalled();
        const after = await db.query.widgets.findFirst({
          where: eq(schema.widgets.id, widget.id),
        });
        expect(after!.lastDataJson).toBe(JSON.stringify({ text: 'cached' }));
        expect(after!.lastSuccessAt).toBe(recent);
        expect(after!.lastFetchedAt).toBe(recent);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  // -----------------------------------------------------------------------
  // Property 3: Widget staleness gate — due, triggers fetch (Req 10.1, 10.2)
  // -----------------------------------------------------------------------

  describe('Property 3: Widget staleness gate triggers fetch when due', () => {
    /**
     * **Validates: Requirements 10.1, 10.2**
     *
     * For any widget W whose lastFetchedAt is null OR elapsed >= minFetchIntervalSeconds,
     * renderDashboardNow SHALL invoke W's provider fetch() exactly once, and on success
     * SHALL update lastDataJson, lastFetchedAt, lastFetchStatus.
     */

    it('fetches a widget that has never been fetched (null lastFetchedAt)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Only remote widgets are fetched by the renderer; static (config-only)
      // and computed (in-memory) widgets are never due. Use a remote type
      // (weather) and spy on its fetch so no real network call is made.
      const provider = getProvider('weather')!;
      const fetchSpy = vi.spyOn(provider, 'fetch').mockResolvedValue({ ok: true });
      try {
        const widget = await seedWidget(db, {
          type: 'weather',
          config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
          minFetchIntervalSeconds: 3600,
          lastFetchedAt: null,
          lastDataJson: null,
          lastFetchStatus: 'pending',
        });
        await assignWidget(db, dashboard.id, widget.id);

        const renderer = createRenderer();
        await renderer.renderNow(dashboard.id, device.id);

        const after = await db.query.widgets.findFirst({
          where: eq(schema.widgets.id, widget.id),
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(after!.lastFetchedAt).not.toBeNull();
        expect(after!.lastFetchStatus).toBe('ok');
        // The remote provider resolved and cached some data.
        expect(after!.lastDataJson).not.toBeNull();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('fetches a widget whose last success is stale (elapsed > interval)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      // Remote type (weather) with a mocked fetch — static/computed widgets are
      // never fetched by the renderer, so staleness only applies to remote.
      const provider = getProvider('weather')!;
      const fetchSpy = vi.spyOn(provider, 'fetch').mockResolvedValue({ ok: true });
      try {
        const widget = await seedWidget(db, {
          type: 'weather',
          config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
          minFetchIntervalSeconds: 3600,
          lastFetchedAt: staleTime,
          lastSuccessAt: staleTime,
          lastDataJson: JSON.stringify({ old: true }),
          lastFetchStatus: 'ok',
        });
        await assignWidget(db, dashboard.id, widget.id);

        const renderer = createRenderer();
        await renderer.renderNow(dashboard.id, device.id);

        const after = await db.query.widgets.findFirst({
          where: eq(schema.widgets.id, widget.id),
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // Success bookkeeping (Req 4.4): lastSuccessAt + lastFetchedAt advance.
        expect(new Date(after!.lastSuccessAt!).getTime()).toBeGreaterThan(
          new Date(staleTime).getTime(),
        );
        expect(new Date(after!.lastFetchedAt!).getTime()).toBeGreaterThan(
          new Date(staleTime).getTime(),
        );
        expect(after!.lastFetchStatus).toBe('ok');
        expect(after!.fetchErrorCount).toBe(0);
        expect(after!.nextRetryAt).toBeNull();
        expect(after!.lastDataJson).not.toBeNull();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('preserves lastDataJson on fetch failure but updates status/timestamp (Req 10.2)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Use a widget type whose provider will throw (google_calendar with invalid URL)
      const widget = await seedWidget(db, {
        type: 'google_calendar',
        config: JSON.stringify({ icsUrl: 'http://fail.test/cal.ics' }),
        minFetchIntervalSeconds: 60,
        lastFetchedAt: null,
        lastDataJson: JSON.stringify({ events: ['preserved'] }),
        lastFetchStatus: 'ok',
      });
      await assignWidget(db, dashboard.id, widget.id);

      const renderer = createRenderer();
      await renderer.renderNow(dashboard.id, device.id);

      const after = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widget.id),
      });
      // Prior data and last success preserved (Req 4.5)
      expect(after!.lastDataJson).toBe(JSON.stringify({ events: ['preserved'] }));
      expect(after!.lastSuccessAt).toBeNull();
      // Status updated to error, last-attempt timestamp set
      expect(after!.lastFetchStatus).toBe('error');
      expect(after!.lastFetchedAt).not.toBeNull();
      // Backoff bookkeeping: first failure → count 1, retry scheduled 60 s out.
      expect(after!.fetchErrorCount).toBe(1);
      expect(after!.nextRetryAt).not.toBeNull();
    });

    it('skips fetching when widget type has no registered provider', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const widget = await seedWidget(db, {
        type: 'nonexistent_provider',
        config: '{}',
        minFetchIntervalSeconds: 60,
        lastFetchedAt: null,
        lastDataJson: JSON.stringify({ old: true }),
        lastFetchStatus: 'pending',
      });
      await assignWidget(db, dashboard.id, widget.id);

      const renderer = createRenderer();
      // Should not throw — the renderer logs a warning and skips
      await renderer.renderNow(dashboard.id, device.id);

      const after = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widget.id),
      });
      // Data untouched — no provider to fetch from
      expect(after!.lastDataJson).toBe(JSON.stringify({ old: true }));
      expect(after!.lastFetchStatus).toBe('pending');
    });
  });

  // -----------------------------------------------------------------------
  // Property 4: Always render when due (Req 11.1, 11.2)
  // -----------------------------------------------------------------------

  describe('Property 4: Always-render-when-due', () => {
    /**
     * **Validates: Requirements 11.1, 11.2**
     *
     * When renderDashboardNow runs, it SHALL unconditionally perform the
     * screenshot-and-conversion step and persist to render_cache, regardless
     * of whether any widget data changed.
     */

    it('runs the screenshot even when no widget data changed', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Widget whose data is fresh (not due) — won't be re-fetched
      const widget = await seedWidget(db, {
        minFetchIntervalSeconds: 3600,
        lastFetchedAt: new Date().toISOString(),
        lastDataJson: JSON.stringify({ text: 'hello' }),
        lastFetchStatus: 'ok',
      });
      await assignWidget(db, dashboard.id, widget.id);

      const renderer = createRenderer();
      const result = await renderer.renderNow(dashboard.id, device.id);

      // Screenshot was taken despite no widget data change
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(result).not.toBeNull();

      // render_cache was populated for this (dashboard, device)
      const cached = await findCache(db, dashboard.id, device.id);
      expect(cached).not.toBeNull();
      expect(cached!.imageData).not.toBeNull();
    });

    it('runs the screenshot even when dashboard has no assigned widgets', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();
      const result = await renderer.renderNow(dashboard.id, device.id);

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(result).not.toBeNull();
    });

    it('persists image, fingerprint, checked_at and revision stamps on the first render', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();

      await renderer.renderNow(dashboard.id, device.id);
      const cached = await findCache(db, dashboard.id, device.id);
      expect(cached).not.toBeNull();
      // Full render path (Req 6.4): image + fingerprint + checked_at written,
      // revision stamps written, generated_at === checked_at on this first write.
      expect(cached!.imageData).not.toBeNull();
      expect(cached!.fingerprint).toBeTruthy();
      expect(cached!.checkedAt).toBeTruthy();
      expect(isStale(cached!, readRevision(db, dashboard.id))).toBe(false);
      expect(cached!.generatedAt).toBe(cached!.checkedAt);
    });
  });

  // -----------------------------------------------------------------------
  // Fingerprint skip / full paths (Req 6.3, 6.4, 6.5, 6.6)
  // -----------------------------------------------------------------------

  describe('fingerprint skip / full render paths', () => {
    it('skip path: an unchanged second render preserves image/ETag/generated_at and updates only checked_at', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();

      // First render — full path, writes the fingerprint.
      await renderer.renderNow(dashboard.id, device.id);
      const first = await findCache(db, dashboard.id, device.id);
      expect(first).not.toBeNull();
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      // Tiny delay so a new checked_at timestamp would differ.
      await new Promise((r) => setTimeout(r, 10));

      // Second render — nothing changed, so the fingerprint matches a non-stale
      // row → skip the screenshot (fetcher NOT called again), return the cached
      // image, and update only checked_at.
      const result = await renderer.renderNow(dashboard.id, device.id);
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(result).toEqual(first!.imageData);

      const second = await findCache(db, dashboard.id, device.id);
      expect(second!.imageData).toEqual(first!.imageData);
      expect(second!.dataHash).toBe(first!.dataHash); // ETag unchanged
      expect(second!.generatedAt).toBe(first!.generatedAt); // Last-Modified unchanged
      expect(second!.fingerprint).toBe(first!.fingerprint);
      expect(second!.checkedAt).not.toBe(first!.checkedAt); // only checked_at advances
    });

    it('full path: a stale row forces a re-render that restamps it and refreshes generated_at', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();

      // First render writes the fingerprint.
      await renderer.renderNow(dashboard.id, device.id);
      const first = await findCache(db, dashboard.id, device.id);
      expect(isStale(first!, readRevision(db, dashboard.id))).toBe(false);
      // Bump the dashboard revision (as a cache-invalidation edit would) — even
      // though the fingerprint is unchanged, a stale row must NOT skip (Req 6.3).
      bumpRevisionForDashboards(db, [dashboard.id]);
      expect(isStale(first!, readRevision(db, dashboard.id))).toBe(true);

      await new Promise((r) => setTimeout(r, 10));

      await renderer.renderNow(dashboard.id, device.id);
      // The screenshot ran again (full path), not skipped.
      expect(mockFetcher).toHaveBeenCalledTimes(2);

      const second = await findCache(db, dashboard.id, device.id);
      // restamped by the full render (Req 6.4)
      expect(isStale(second!, readRevision(db, dashboard.id))).toBe(false);
      expect(second!.generatedAt).not.toBe(first!.generatedAt);
      expect(second!.fingerprint).toBe(first!.fingerprint); // same inputs → same fingerprint
    });

    it('full path: a changed input re-renders and writes the new fingerprint', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const widget = await seedWidget(db, {
        type: 'static_text',
        config: JSON.stringify({ text: 'before' }),
      });
      await assignWidget(db, dashboard.id, widget.id);
      const renderer = createRenderer();

      await renderer.renderNow(dashboard.id, device.id);
      const first = await findCache(db, dashboard.id, device.id);

      // Change the widget config → a different snapshot → a different fingerprint.
      await db
        .update(schema.widgets)
        .set({ config: JSON.stringify({ text: 'after' }) })
        .where(eq(schema.widgets.id, widget.id));

      await new Promise((r) => setTimeout(r, 10));

      await renderer.renderNow(dashboard.id, device.id);
      expect(mockFetcher).toHaveBeenCalledTimes(2); // not skipped

      const second = await findCache(db, dashboard.id, device.id);
      expect(second!.fingerprint).not.toBe(first!.fingerprint);
      expect(second!.generatedAt).not.toBe(first!.generatedAt);
    });
  });

  // -----------------------------------------------------------------------
  // Screenshot failure leaves render_cache untouched
  // -----------------------------------------------------------------------

  describe('screenshot failure handling', () => {
    it('returns null and does not touch render_cache on screenshot failure', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);

      // Seed an existing cache entry keyed by (dashboard, device)
      await db.insert(schema.renderCache).values({
        dashboardId: dashboard.id,
        deviceId: device.id,
        imageData: Buffer.from('existing'),
        dataHash: 'existing-hash',
        generatedAt: '2024-01-01T00:00:00.000Z',
      });

      const failingFetcher: RenderFetcher = vi.fn(async () => {
        throw new Error('render service unreachable');
      });
      const renderer = createRenderer(failingFetcher);
      const result = await renderer.renderNow(dashboard.id, device.id);

      expect(result).toBeNull();

      // Existing cache entry is untouched
      const cached = await findCache(db, dashboard.id, device.id);
      expect(cached!.imageData).toEqual(Buffer.from('existing'));
      expect(cached!.dataHash).toBe('existing-hash');
      expect(cached!.generatedAt).toBe('2024-01-01T00:00:00.000Z');
    });

    it('returns null for a non-existent dashboard', async () => {
      const device = await seedDevice(db);
      const renderer = createRenderer();
      const result = await renderer.renderNow(9999, device.id);
      expect(result).toBeNull();
      expect(mockFetcher).not.toHaveBeenCalled();
    });

    it('returns null for a non-existent device', async () => {
      const dashboard = await seedDashboard(db);
      const renderer = createRenderer();
      const result = await renderer.renderNow(dashboard.id, 9999);
      expect(result).toBeNull();
      expect(mockFetcher).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Independent dashboardIds render concurrently
  // -----------------------------------------------------------------------

  describe('independent dashboard concurrency', () => {
    it('different dashboardIds render concurrently without blocking each other', async () => {
      const dashA = await seedDashboard(db, { name: 'Dashboard A' });
      const dashB = await seedDashboard(db, { name: 'Dashboard B' });
      const device = await seedDevice(db);

      let resolveA!: (buf: Buffer) => void;
      let resolveB!: (buf: Buffer) => void;
      let fetcherAInvoked!: () => void;
      let fetcherBInvoked!: () => void;
      const fetcherACalledPromise = new Promise<void>((r) => {
        fetcherAInvoked = r;
      });
      const fetcherBCalledPromise = new Promise<void>((r) => {
        fetcherBInvoked = r;
      });

      const controlledFetcher: RenderFetcher = vi.fn((url: string) => {
        if (url.includes(`/internal/render/${dashA.id}?`)) {
          fetcherAInvoked();
          return new Promise<Buffer>((resolve) => {
            resolveA = resolve;
          });
        }
        fetcherBInvoked();
        return new Promise<Buffer>((resolve) => {
          resolveB = resolve;
        });
      });

      const renderer = createRenderer(controlledFetcher);

      const pA = renderer.renderNow(dashA.id, device.id);
      const pB = renderer.renderNow(dashB.id, device.id);

      // Wait for both fetchers to be invoked (both started concurrently)
      await Promise.all([fetcherACalledPromise, fetcherBCalledPromise]);

      // Both should be in-flight simultaneously
      expect(renderer.isInFlight(dashA.id, device.id)).toBe(true);
      expect(renderer.isInFlight(dashB.id, device.id)).toBe(true);

      // Resolve them
      resolveB(pngBuf);
      resolveA(pngBuf);

      const [rA, rB] = await Promise.all([pA, pB]);
      expect(rA).not.toBeNull();
      expect(rB).not.toBeNull();
      expect(controlledFetcher).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Fetcher URL correctness
  // -----------------------------------------------------------------------

  describe('render URL construction', () => {
    it('calls the fetcher with the correct internal render URL and device resolution', async () => {
      const dashboard = await seedDashboard(db);
      // Resolution now comes from the DEVICE profile, not the dashboard.
      const device = await seedDevice(db, {
        resolutionWidth: 800,
        resolutionHeight: 480,
      });

      // We need a valid PNG at that resolution for processAndCacheRender
      const largePng = await sharp(Buffer.alloc(800 * 480, 200), {
        raw: { width: 800, height: 480, channels: 1 },
      })
        .png()
        .toBuffer();

      const exactFetcher: RenderFetcher = vi.fn(async () => largePng);
      const renderer = createRenderer(exactFetcher);

      await renderer.renderNow(dashboard.id, device.id);

      // The render service is pointed at a single-use snapshot token (Req 2.3),
      // not the device/dimensions directly. The URL carries the dashboard path
      // segment and a `?snapshot=<token>` query; resolution is still passed to
      // the fetcher as explicit width/height.
      expect(exactFetcher).toHaveBeenCalledTimes(1);
      const [calledUrl, calledW, calledH] = (exactFetcher as unknown as import('vitest').Mock).mock
        .calls[0]!;
      expect(calledUrl).toMatch(
        new RegExp(`^http://localhost:8082/internal/render/${dashboard.id}\\?snapshot=.+$`),
      );
      expect(calledW).toBe(800);
      expect(calledH).toBe(480);
    });
  });

  // -----------------------------------------------------------------------
  // renderPreview — ephemeral, device-less, never cached
  // -----------------------------------------------------------------------

  describe('renderPreview', () => {
    it('renders a dashboard with NO device assigned and never writes render_cache', async () => {
      const dashboard = await seedDashboard(db);
      // Note: no device seeded, and no device_pages — nothing references it.
      const exactFetcher: RenderFetcher = vi.fn(async () => pngBuf);
      const renderer = createRenderer(exactFetcher);

      const image = await renderer.renderPreview(dashboard.id, PREVIEW_DEVICE_LARGE);

      expect(image).toBeInstanceOf(Buffer);
      // The preview renders from a device-less snapshot token (Req 2.3), sized
      // to the generic 800×480 profile. The URL carries `?snapshot=<token>`;
      // resolution is passed to the fetcher explicitly.
      expect(exactFetcher).toHaveBeenCalledTimes(1);
      const [calledUrl, calledW, calledH] = (exactFetcher as unknown as import('vitest').Mock).mock
        .calls[0]!;
      expect(calledUrl).toMatch(
        new RegExp(`^http://localhost:8082/internal/render/${dashboard.id}\\?snapshot=.+$`),
      );
      expect(calledW).toBe(800);
      expect(calledH).toBe(480);
      // The preview must not create any render_cache rows.
      const anyCache = await db.query.renderCache.findMany();
      expect(anyCache).toHaveLength(0);
    });

    it('does not overwrite an existing real (dashboard, device) cache row', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);

      // Seed a real cached render for (dashboard, device).
      const sentinel = Buffer.from('REAL-CACHED-IMAGE');
      await db.insert(schema.renderCache).values({
        dashboardId: dashboard.id,
        deviceId: device.id,
        imageData: sentinel,
        dataHash: 'sentinel-hash',
        generatedAt: new Date().toISOString(),
      });

      // Preview against the SAME device's profile (as the live endpoint does
      // for a real-device pick) — it must not touch the cached row.
      const profile: DeviceRenderProfile = {
        colorModel: device.colorModel,
        conversionAlgorithm: 'threshold',
        conversionThreshold: 128,
        imageFormat: 'png',
        jpegQuality: 80,
        resolutionWidth: device.resolutionWidth,
        resolutionHeight: device.resolutionHeight,
        orientation: device.orientation,
      };
      const renderer = createRenderer();
      const image = await renderer.renderPreview(dashboard.id, profile);
      expect(image).toBeInstanceOf(Buffer);

      const cache = await findCache(db, dashboard.id, device.id);
      expect(cache?.imageData.equals(sentinel)).toBe(true);
      expect(cache?.dataHash).toBe('sentinel-hash');
    });

    it('returns null when the dashboard does not exist', async () => {
      const renderer = createRenderer();
      const image = await renderer.renderPreview(999999, PREVIEW_DEVICE_LARGE);
      expect(image).toBeNull();
    });

    it('returns null when the screenshot fetch fails', async () => {
      const dashboard = await seedDashboard(db);
      const failingFetcher: RenderFetcher = vi.fn(async () => {
        throw new Error('render service unreachable');
      });
      const renderer = createRenderer(failingFetcher);
      const image = await renderer.renderPreview(dashboard.id, PREVIEW_DEVICE_LARGE);
      expect(image).toBeNull();
    });
  });
});
