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
import {
  DashboardRenderer,
  isWidgetDue,
  type RenderFetcher,
} from './dashboardRenderer.js';
import { GENERIC_PREVIEW_PROFILE, type DeviceRenderProfile } from './pipeline.js';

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
async function seedDashboard(db: DbClient, overrides: Partial<typeof schema.dashboards.$inferInsert> = {}) {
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
async function seedDevice(db: DbClient, overrides: Partial<typeof schema.devices.$inferInsert> = {}) {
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
      refreshIntervalSeconds: 3600,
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
// isWidgetDue (pure function)
// ---------------------------------------------------------------------------

describe('isWidgetDue', () => {
  // A representative live widget; only lastFetchedAt/interval vary per case.
  const live = (lastFetchedAt: string | null, refreshIntervalSeconds: number) => ({
    type: 'weather',
    config: '{}',
    lastFetchedAt,
    refreshIntervalSeconds,
  });

  it('returns true when lastFetchedAt is null', () => {
    expect(isWidgetDue(live(null, 3600))).toBe(true);
  });

  it('returns true when lastFetchedAt is an invalid date string', () => {
    expect(isWidgetDue(live('not-a-date', 3600))).toBe(true);
  });

  it('returns true when elapsed time >= interval', () => {
    const now = new Date();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    expect(isWidgetDue(live(twoHoursAgo, 3600), now)).toBe(true);
  });

  it('returns true at exactly the interval boundary', () => {
    const now = new Date();
    const exactlyOneHourAgo = new Date(now.getTime() - 3600 * 1000).toISOString();
    expect(isWidgetDue(live(exactlyOneHourAgo, 3600), now)).toBe(true);
  });

  it('returns false when elapsed time < interval', () => {
    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    expect(isWidgetDue(live(fiveMinAgo, 3600), now)).toBe(false);
  });

  it('returns false for live widgets with a zero interval', () => {
    expect(isWidgetDue(live(null, 0))).toBe(false);
  });

  it('returns false for static widgets regardless of interval or lastFetchedAt', () => {
    // Static by classification (static_text) — never due even with a positive
    // interval and a null lastFetchedAt that would otherwise be "due".
    expect(
      isWidgetDue({
        type: 'static_text',
        config: '{}',
        lastFetchedAt: null,
        refreshIntervalSeconds: 3600,
      }),
    ).toBe(false);
    // Upload-mode static_image is also static.
    expect(
      isWidgetDue({
        type: 'static_image',
        config: JSON.stringify({ imageSourceMode: 'upload' }),
        lastFetchedAt: null,
        refreshIntervalSeconds: 3600,
      }),
    ).toBe(false);
  });
});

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

      let resolveA!: (buf: Buffer) => void;
      let resolveB!: (buf: Buffer) => void;
      let fetcherAInvoked!: () => void;
      let fetcherBInvoked!: () => void;
      const fetcherACalledPromise = new Promise<void>((r) => { fetcherAInvoked = r; });
      const fetcherBCalledPromise = new Promise<void>((r) => { fetcherBInvoked = r; });

      // Both devices share the same dashboardId, so distinguish by the
      // `?device=` query param rather than the dashboard path segment.
      const controlledFetcher: RenderFetcher = vi.fn((url: string) => {
        if (url.includes(`device=${devA.id}`)) {
          fetcherAInvoked();
          return new Promise<Buffer>((resolve) => { resolveA = resolve; });
        }
        fetcherBInvoked();
        return new Promise<Buffer>((resolve) => { resolveB = resolve; });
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
      const fetcherCalledPromise = new Promise<void>((r) => { fetcherInvoked = r; });

      const slowFetcher: RenderFetcher = vi.fn(() => {
        fetcherInvoked();
        return new Promise<Buffer>((resolve) => { resolveFetch = resolve; });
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
      const renderer = createRenderer();

      await renderer.renderNow(dashboard.id, device.id);
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      // A second call after completion should start a new render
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
     * refreshIntervalSeconds, renderDashboardNow SHALL NOT invoke W's
     * provider fetch() and SHALL use W.lastDataJson unchanged.
     */

    it('does not re-fetch a widget that was recently fetched', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const widget = await seedWidget(db, {
        refreshIntervalSeconds: 3600,
        lastFetchedAt: new Date().toISOString(),
        lastDataJson: JSON.stringify({ text: 'cached' }),
        lastFetchStatus: 'ok',
      });
      await assignWidget(db, dashboard.id, widget.id);

      const renderer = createRenderer();
      await renderer.renderNow(dashboard.id, device.id);

      // Verify widget data was NOT updated (lastDataJson unchanged)
      const after = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widget.id),
      });
      expect(after!.lastDataJson).toBe(JSON.stringify({ text: 'cached' }));
      // The widget's lastFetchedAt should not have been touched either
      expect(after!.lastFetchedAt).toBe(widget.lastFetchedAt);
    });
  });

  // -----------------------------------------------------------------------
  // Property 3: Widget staleness gate — due, triggers fetch (Req 10.1, 10.2)
  // -----------------------------------------------------------------------

  describe('Property 3: Widget staleness gate triggers fetch when due', () => {
    /**
     * **Validates: Requirements 10.1, 10.2**
     *
     * For any widget W whose lastFetchedAt is null OR elapsed >= refreshIntervalSeconds,
     * renderDashboardNow SHALL invoke W's provider fetch() exactly once, and on success
     * SHALL update lastDataJson, lastFetchedAt, lastFetchStatus.
     */

    it('fetches a widget that has never been fetched (null lastFetchedAt)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Use a *live* widget type (datetime): static widgets are never fetched.
      const widget = await seedWidget(db, {
        type: 'datetime',
        config: JSON.stringify({}),
        refreshIntervalSeconds: 3600,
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
      expect(after!.lastFetchedAt).not.toBeNull();
      expect(after!.lastFetchStatus).toBe('ok');
      // The datetime provider resolved and cached some data.
      expect(after!.lastDataJson).not.toBeNull();
    });

    it('fetches a widget whose data is stale (elapsed > interval)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      // Use a *live* widget type (datetime): static widgets are never fetched.
      const widget = await seedWidget(db, {
        type: 'datetime',
        config: JSON.stringify({}),
        refreshIntervalSeconds: 3600,
        lastFetchedAt: staleTime,
        lastDataJson: JSON.stringify({ old: true }),
        lastFetchStatus: 'ok',
      });
      await assignWidget(db, dashboard.id, widget.id);

      const renderer = createRenderer();
      await renderer.renderNow(dashboard.id, device.id);

      const after = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widget.id),
      });
      // lastFetchedAt should be updated to a more recent time
      expect(new Date(after!.lastFetchedAt!).getTime()).toBeGreaterThan(new Date(staleTime).getTime());
      expect(after!.lastFetchStatus).toBe('ok');
      expect(after!.lastDataJson).not.toBeNull();
    });

    it('preserves lastDataJson on fetch failure but updates status/timestamp (Req 10.2)', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      // Use a widget type whose provider will throw (google_calendar with invalid URL)
      const widget = await seedWidget(db, {
        type: 'google_calendar',
        config: JSON.stringify({ icsUrl: 'http://fail.test/cal.ics' }),
        refreshIntervalSeconds: 60,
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
      // Prior data preserved
      expect(after!.lastDataJson).toBe(JSON.stringify({ events: ['preserved'] }));
      // Status updated to error
      expect(after!.lastFetchStatus).toBe('error');
      // Timestamp updated
      expect(after!.lastFetchedAt).not.toBeNull();
    });

    it('skips fetching when widget type has no registered provider', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const widget = await seedWidget(db, {
        type: 'nonexistent_provider',
        config: '{}',
        refreshIntervalSeconds: 60,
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
        refreshIntervalSeconds: 3600,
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

    it('persists to render_cache after every successful render', async () => {
      const dashboard = await seedDashboard(db);
      const device = await seedDevice(db);
      const renderer = createRenderer();

      // First render
      await renderer.renderNow(dashboard.id, device.id);
      const cached1 = await findCache(db, dashboard.id, device.id);
      expect(cached1).not.toBeNull();
      const generatedAt1 = cached1!.generatedAt;

      // Tiny delay so timestamps differ
      await new Promise((r) => setTimeout(r, 10));

      // Second render
      await renderer.renderNow(dashboard.id, device.id);
      const cached2 = await findCache(db, dashboard.id, device.id);
      expect(cached2).not.toBeNull();
      // generatedAt should have been updated (second render persists a new row)
      expect(cached2!.generatedAt).not.toBe(generatedAt1);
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
      const fetcherACalledPromise = new Promise<void>((r) => { fetcherAInvoked = r; });
      const fetcherBCalledPromise = new Promise<void>((r) => { fetcherBInvoked = r; });

      const controlledFetcher: RenderFetcher = vi.fn((url: string) => {
        if (url.includes(`/internal/render/${dashA.id}?`)) {
          fetcherAInvoked();
          return new Promise<Buffer>((resolve) => { resolveA = resolve; });
        }
        fetcherBInvoked();
        return new Promise<Buffer>((resolve) => { resolveB = resolve; });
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
      }).png().toBuffer();

      const exactFetcher: RenderFetcher = vi.fn(async () => largePng);
      const renderer = createRenderer(exactFetcher);

      await renderer.renderNow(dashboard.id, device.id);

      expect(exactFetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/render/${dashboard.id}?device=${device.id}`,
        800,
        480,
      );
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

      const image = await renderer.renderPreview(dashboard.id, GENERIC_PREVIEW_PROFILE);

      expect(image).toBeInstanceOf(Buffer);
      // Sized via explicit ?w=&h= (no ?device= lookup) at the generic 800×480.
      expect(exactFetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/render/${dashboard.id}?w=800&h=480`,
        800,
        480,
      );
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
      const image = await renderer.renderPreview(999999, GENERIC_PREVIEW_PROFILE);
      expect(image).toBeNull();
    });

    it('returns null when the screenshot fetch fails', async () => {
      const dashboard = await seedDashboard(db);
      const failingFetcher: RenderFetcher = vi.fn(async () => {
        throw new Error('render service unreachable');
      });
      const renderer = createRenderer(failingFetcher);
      const image = await renderer.renderPreview(dashboard.id, GENERIC_PREVIEW_PROFILE);
      expect(image).toBeNull();
    });
  });
});
