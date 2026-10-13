/**
 * Service-driven cache-invalidation matrix (Render & Refresh Consistency,
 * Phase 3 — Req 5.1, 5.2, 5.3, 5.4; Correctness Property 8).
 *
 * The focused helper tests in `cacheInvalidation.test.ts` prove each
 * `markStale*` helper scopes its UPDATE correctly in isolation. This file
 * covers the OTHER half of Property 8 — invalidation *precision* driven through
 * the real feature services — asserting that every editing entry point:
 *
 *   • marks EXACTLY the affected `render_cache` rows stale and nothing else
 *     (the name-only guard lives at each call site, so this verifies the guards
 *     actually fire — or don't — for the real services), and
 *   • leaves cached image bytes / ETag intact when it marks stale (Req 5.3),
 *     and
 *   • never marks stale for a render-time data fetch (Req 5.4) — the
 *     fingerprint, not an edit, detects fetched data.
 *
 * The matrix seeds render_cache rows across MULTIPLE dashboards and devices so
 * each assertion checks the exact set flipped to `stale = 1`.
 *
 * Each driven edit goes through the actual service (or, for the image-upload
 * path which marks stale inline in the route, through the HTTP route): the
 * dashboards service (`updateDashboard`, `assignWidgetToSlot`,
 * `removeWidgetFromSlot`), the layouts service (`updateLayout`), the widgets
 * service (`updateWidget`, `downloadWidgetImage`) + the upload route, the
 * devices service (`updateDevice`), and the settings service (`updateSettings`).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  assignWidgetToSlot,
  removeWidgetFromSlot,
  updateDashboard,
} from '../dashboards/service.js';
import { updateLayout } from '../layouts/service.js';
import { downloadWidgetImage, updateWidget } from '../widgets/service.js';
import { updateDevice } from '../devices/service.js';
import { updateSettings } from '../settings/service.js';

// ─── Seeding helpers ──────────────────────────────────────────────────────────

/** Inserts a custom (editable) layout and returns its id. */
async function seedLayout(
  db: DbClient,
  dividers = { columnSizes: [100], rowSizes: [100] },
): Promise<number> {
  const [row] = await db
    .insert(schema.layouts)
    .values({
      name: `L-${Math.random().toString(36).slice(2)}`,
      builtinKey: null,
      readOnly: 0,
      basePresetKey: 'single',
      dividerPercentages: JSON.stringify(dividers),
    })
    .returning();
  return row!.id;
}

async function seedDashboard(
  db: DbClient,
  layoutId: number,
  name = 'D',
  orientation: 'landscape' | 'portrait' = 'landscape',
): Promise<number> {
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name, orientation, layoutId })
    .returning();
  return row!.id;
}

async function seedDevice(
  db: DbClient,
  name: string,
  orientation: 'landscape' | 'portrait' = 'landscape',
): Promise<number> {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name,
      deviceTokenHash: `hash-${name}-${Math.random().toString(36).slice(2)}`,
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation,
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      conversionThreshold: 128,
      imageFormat: 'png',
    })
    .returning();
  return row!.id;
}

async function seedWidget(
  db: DbClient,
  type = 'static_text',
  config: Record<string, unknown> = { text: 'hi' },
): Promise<number> {
  const [row] = await db
    .insert(schema.widgets)
    .values({ name: 'W', type, config: JSON.stringify(config) })
    .returning();
  return row!.id;
}

async function placeWidget(
  db: DbClient,
  dashboardId: number,
  widgetId: number,
  slotIndex = 0,
): Promise<void> {
  await db.insert(schema.dashboardWidgets).values({ dashboardId, widgetId, slotIndex });
}

const SEED_IMAGE = Buffer.from([1, 2, 3, 4]);

/** Inserts a non-stale cache row with known image bytes + ETag so we can prove it survives. */
async function seedCacheRow(db: DbClient, dashboardId: number, deviceId: number): Promise<void> {
  await db.insert(schema.renderCache).values({
    dashboardId,
    deviceId,
    imageData: SEED_IMAGE,
    dataHash: `etag-${dashboardId}-${deviceId}`,
    generatedAt: new Date().toISOString(),
    stale: 0,
  });
}

/**
 * Returns the set of `${dashboardId}:${deviceId}` keys whose cache row is
 * currently stale (`stale = 1`), so a test can assert the EXACT flipped set.
 */
async function staleKeys(db: DbClient): Promise<string[]> {
  const rows = await db.query.renderCache.findMany();
  return rows
    .filter((r) => r.stale === 1)
    .map((r) => `${r.dashboardId}:${r.deviceId}`)
    .sort();
}

/** Reads one cache row for assertions on bytes / ETag survival. */
async function readRow(db: DbClient, dashboardId: number, deviceId: number) {
  return db.query.renderCache.findFirst({
    where: and(
      eq(schema.renderCache.dashboardId, dashboardId),
      eq(schema.renderCache.deviceId, deviceId),
    ),
  });
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('cache invalidation matrix (service-driven, Req 5.2–5.4)', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    ({ db, cleanup } = createTestDb());
  });

  afterEach(() => {
    cleanup();
  });

  // ── dashboards service ──────────────────────────────────────────────────

  describe('dashboards service', () => {
    it('updateDashboard with a rendering-relevant change marks only that dashboard, across all its devices', async () => {
      const layoutId = await seedLayout(db);
      const dashA = await seedDashboard(db, layoutId, 'A');
      const dashB = await seedDashboard(db, layoutId, 'B');
      const dev1 = await seedDevice(db, 'd1');
      const dev2 = await seedDevice(db, 'd2');
      // dashA cached on two devices; dashB on one — only dashA's rows must flip.
      await seedCacheRow(db, dashA, dev1);
      await seedCacheRow(db, dashA, dev2);
      await seedCacheRow(db, dashB, dev1);

      await updateDashboard(db, dashA, { boxBackground: '#000000' });

      expect(await staleKeys(db)).toEqual([`${dashA}:${dev1}`, `${dashA}:${dev2}`].sort());
    });

    it('updateDashboard name-only is a NO-OP (marks nothing) (Req 5.4)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId, 'Original');
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateDashboard(db, dash, { name: 'Renamed' });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateDashboard refresh-interval-only is a NO-OP (scheduled cadence only, not the image)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateDashboard(db, dash, { refreshIntervalSeconds: 1234 });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('assignWidgetToSlot marks only the edited dashboard', async () => {
      const layoutId = await seedLayout(db);
      const dashA = await seedDashboard(db, layoutId, 'A');
      const dashB = await seedDashboard(db, layoutId, 'B');
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dashA, dev);
      await seedCacheRow(db, dashB, dev);
      const widget = await seedWidget(db);

      await assignWidgetToSlot(db, dashA, 0, widget);

      expect(await staleKeys(db)).toEqual([`${dashA}:${dev}`]);
    });

    it('removeWidgetFromSlot marks the dashboard on a real removal, nothing on an empty slot (Req 5.4)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db);
      await placeWidget(db, dash, widget, 0);
      await seedCacheRow(db, dash, dev);

      // Removing an EMPTY slot (index 1) changes nothing → no mark.
      await removeWidgetFromSlot(db, dash, 1);
      expect(await staleKeys(db)).toEqual([]);

      // Removing the real assignment (index 0) changes the image → marks it.
      await removeWidgetFromSlot(db, dash, 0);
      expect(await staleKeys(db)).toEqual([`${dash}:${dev}`]);
    });
  });

  // ── layouts service ───────────────────────────────────────────────────────

  describe('layouts service', () => {
    it('updateLayout dividers marks every dashboard using the layout, nothing else', async () => {
      // A 2x1 base preset so the dividers have two columns to change.
      const [layoutRow] = await db
        .insert(schema.layouts)
        .values({
          name: 'two-col',
          builtinKey: null,
          readOnly: 0,
          basePresetKey: '2x1',
          dividerPercentages: JSON.stringify({ columnSizes: [50, 50], rowSizes: [100] }),
        })
        .returning();
      const layoutUsed = layoutRow!.id;
      const layoutOther = await seedLayout(db);

      const dashA = await seedDashboard(db, layoutUsed, 'A');
      const dashB = await seedDashboard(db, layoutUsed, 'B');
      const dashOther = await seedDashboard(db, layoutOther, 'Other');
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dashA, dev);
      await seedCacheRow(db, dashB, dev);
      await seedCacheRow(db, dashOther, dev);

      await updateLayout(db, layoutUsed, {
        dividerPercentages: { columnSizes: [70, 30], rowSizes: [100] },
      });

      expect(await staleKeys(db)).toEqual([`${dashA}:${dev}`, `${dashB}:${dev}`].sort());
    });

    it('updateLayout name-only is a NO-OP (Req 5.4)', async () => {
      const layoutUsed = await seedLayout(db);
      const dash = await seedDashboard(db, layoutUsed);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateLayout(db, layoutUsed, { name: 'Renamed layout' });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateLayout with identical dividers (no-op resave) marks nothing', async () => {
      const layoutUsed = await seedLayout(db, { columnSizes: [100], rowSizes: [100] });
      const dash = await seedDashboard(db, layoutUsed);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateLayout(db, layoutUsed, {
        dividerPercentages: { columnSizes: [100], rowSizes: [100] },
      });

      expect(await staleKeys(db)).toEqual([]);
    });
  });

  // ── widgets service ───────────────────────────────────────────────────────

  describe('widgets service', () => {
    it('updateWidget config change marks every dashboard containing the widget, nothing else', async () => {
      const layoutId = await seedLayout(db);
      const dashWith1 = await seedDashboard(db, layoutId, 'with1');
      const dashWith2 = await seedDashboard(db, layoutId, 'with2');
      const dashWithout = await seedDashboard(db, layoutId, 'without');
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db, 'static_text', { text: 'before' });
      await placeWidget(db, dashWith1, widget, 0);
      await placeWidget(db, dashWith2, widget, 0);
      await seedCacheRow(db, dashWith1, dev);
      await seedCacheRow(db, dashWith2, dev);
      await seedCacheRow(db, dashWithout, dev);

      await updateWidget(db, widget, { config: { text: 'after' } });

      expect(await staleKeys(db)).toEqual([`${dashWith1}:${dev}`, `${dashWith2}:${dev}`].sort());
    });

    it('updateWidget name-only is a NO-OP (Req 5.4)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db, 'static_text', { text: 'keep' });
      await placeWidget(db, dash, widget, 0);
      await seedCacheRow(db, dash, dev);

      await updateWidget(db, widget, { name: 'Renamed widget' });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateWidget interval-only is a NO-OP (does not alter the image)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      // A remote widget so the interval is actually stored (static forces 0).
      const widget = await seedWidget(db, 'weather', {
        provider: 'metno',
        lat: 1,
        lon: 2,
      });
      await placeWidget(db, dash, widget, 0);
      await seedCacheRow(db, dash, dev);

      await updateWidget(db, widget, { minFetchIntervalSeconds: 1800 });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateWidget on an UNPLACED widget marks nothing (no dashboard contains it)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db, 'static_text', { text: 'before' });
      // Not placed anywhere.
      await seedCacheRow(db, dash, dev);

      await updateWidget(db, widget, { config: { text: 'after' } });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('downloadWidgetImage (url-mode success) marks the dashboards containing the widget (Req 5.2)', async () => {
      const imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-matrix-img-'));
      const prev = process.env.WIDGET_IMAGE_DIR;
      process.env.WIDGET_IMAGE_DIR = imageDir;
      const png = await sharp({
        create: { width: 1, height: 1, channels: 3, background: { r: 1, g: 2, b: 3 } },
      })
        .png()
        .toBuffer();
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
        ),
      );
      try {
        const layoutId = await seedLayout(db);
        const dashWith = await seedDashboard(db, layoutId, 'with');
        const dashWithout = await seedDashboard(db, layoutId, 'without');
        const dev = await seedDevice(db, 'd1');
        const widget = await seedWidget(db, 'static_image', {
          imageSourceMode: 'url',
          sourceUrl: 'http://example.com/a.png',
          alt: 'pic',
        });
        await placeWidget(db, dashWith, widget, 0);
        await seedCacheRow(db, dashWith, dev);
        await seedCacheRow(db, dashWithout, dev);

        await downloadWidgetImage(db, widget, 'http://example.com/a.png');

        expect(await staleKeys(db)).toEqual([`${dashWith}:${dev}`]);
      } finally {
        vi.unstubAllGlobals();
        if (prev === undefined) delete process.env.WIDGET_IMAGE_DIR;
        else process.env.WIDGET_IMAGE_DIR = prev;
        rmSync(imageDir, { recursive: true, force: true });
      }
    });
  });

  // ── widget image-upload route (marks stale inline, Req 5.2) ─────────────────

  describe('widget image-upload route', () => {
    let app: FastifyInstance;
    let imageDir: string;
    let prevImageDir: string | undefined;
    let cookie: string;

    beforeEach(async () => {
      imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-matrix-upload-'));
      prevImageDir = process.env.WIDGET_IMAGE_DIR;
      process.env.WIDGET_IMAGE_DIR = imageDir;
      app = buildApp({
        listener: 'admin',
        db,
        sessionSecret: 'test-secret-at-least-32-characters-long',
      });
      await app.inject({
        method: 'POST',
        url: '/api/setup',
        payload: {
          username: 'admin',
          password: 'super-secret-password',
          timezone: 'UTC',
          unitSystem: 'metric',
        },
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/login',
        payload: { username: 'admin', password: 'super-secret-password' },
      });
      const header = Array.isArray(login.headers['set-cookie'])
        ? login.headers['set-cookie'][0]
        : login.headers['set-cookie'];
      cookie = header?.split(';')[0] ?? '';
    });

    afterEach(async () => {
      await app.close();
      if (prevImageDir === undefined) delete process.env.WIDGET_IMAGE_DIR;
      else process.env.WIDGET_IMAGE_DIR = prevImageDir;
      rmSync(imageDir, { recursive: true, force: true });
    });

    /** Builds a multipart/form-data body carrying a single PNG file part. */
    function pngUpload(png: Buffer): { payload: Buffer; headers: Record<string, string> } {
      const boundary = `----matrix${Math.random().toString(36).slice(2)}`;
      const head = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="pic.png"\r\n` +
          `Content-Type: image/png\r\n\r\n`,
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      return {
        payload: Buffer.concat([head, png, tail]),
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      };
    }

    it('upload-image marks the dashboards containing the widget, nothing else (Req 5.2)', async () => {
      const png = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 9, g: 9, b: 9 } },
      })
        .png()
        .toBuffer();

      const layoutId = await seedLayout(db);
      const dashWith = await seedDashboard(db, layoutId, 'with');
      const dashWithout = await seedDashboard(db, layoutId, 'without');
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db, 'static_image', {
        imageSourceMode: 'upload',
        alt: 'pic',
      });
      await placeWidget(db, dashWith, widget, 0);
      await seedCacheRow(db, dashWith, dev);
      await seedCacheRow(db, dashWithout, dev);

      const { payload, headers } = pngUpload(png);
      const resp = await app.inject({
        method: 'POST',
        url: `/api/widgets/${widget}/upload-image`,
        headers: { ...headers, cookie },
        payload,
      });
      expect(resp.statusCode).toBe(200);

      expect(await staleKeys(db)).toEqual([`${dashWith}:${dev}`]);
    });
  });

  // ── devices service ───────────────────────────────────────────────────────

  describe('devices service', () => {
    it('updateDevice render-profile change marks only that device, across its dashboards', async () => {
      const layoutId = await seedLayout(db);
      const dashA = await seedDashboard(db, layoutId, 'A');
      const dashB = await seedDashboard(db, layoutId, 'B');
      const target = await seedDevice(db, 'target');
      const other = await seedDevice(db, 'other');
      await seedCacheRow(db, dashA, target);
      await seedCacheRow(db, dashB, target);
      await seedCacheRow(db, dashA, other);

      await updateDevice(db, target, { conversionAlgorithm: 'dither' });

      expect(await staleKeys(db)).toEqual([`${dashA}:${target}`, `${dashB}:${target}`].sort());
    });

    it('updateDevice name-only is a NO-OP (Req 5.4)', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'original');
      await seedCacheRow(db, dash, dev);

      await updateDevice(db, dev, { name: 'renamed' });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateDevice render-cadence-only (renderMode / floor) is a NO-OP — does not alter the image', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateDevice(db, dev, { renderMode: 'scheduled', minRenderIntervalSeconds: 600 });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateDevice resolution change marks the device', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateDevice(db, dev, { resolutionWidth: 640 });

      expect(await staleKeys(db)).toEqual([`${dash}:${dev}`]);
    });
  });

  // ── settings service ──────────────────────────────────────────────────────

  describe('settings service', () => {
    /** Seeds the single settings row so updateSettings has a prior row to diff. */
    async function seedSettings(): Promise<void> {
      await db.insert(schema.settings).values({
        id: 1,
        adminUsername: 'admin',
        adminPasswordHash: 'x',
        timezone: 'UTC',
        unitSystem: 'metric',
        language: 'en',
        locale: 'en',
        theme: 'light',
        eventRetentionHours: 72,
      });
    }

    it('updateSettings timezone change marks ALL cache rows (Req 5.2)', async () => {
      await seedSettings();
      const layoutId = await seedLayout(db);
      const dashA = await seedDashboard(db, layoutId, 'A');
      const dashB = await seedDashboard(db, layoutId, 'B');
      const dev1 = await seedDevice(db, 'd1');
      const dev2 = await seedDevice(db, 'd2');
      await seedCacheRow(db, dashA, dev1);
      await seedCacheRow(db, dashB, dev2);

      await updateSettings(db, { timezone: 'Europe/Rome' });

      expect(await staleKeys(db)).toEqual([`${dashA}:${dev1}`, `${dashB}:${dev2}`].sort());
    });

    it.each([['language', { language: 'it' as const }], ['locale', { locale: 'it' as const }], ['unitSystem', { unitSystem: 'imperial' as const }]])(
      'updateSettings %s change marks ALL cache rows',
      async (_field, update) => {
        await seedSettings();
        const layoutId = await seedLayout(db);
        const dash = await seedDashboard(db, layoutId);
        const dev = await seedDevice(db, 'd1');
        await seedCacheRow(db, dash, dev);

        await updateSettings(db, update);

        expect(await staleKeys(db)).toEqual([`${dash}:${dev}`]);
      },
    );

    it('updateSettings theme-only is a NO-OP (admin UI only) (Req 5.4)', async () => {
      await seedSettings();
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateSettings(db, { theme: 'dark' });

      expect(await staleKeys(db)).toEqual([]);
    });

    it('updateSettings eventRetentionHours-only is a NO-OP (never affects a render) (Req 5.4)', async () => {
      await seedSettings();
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateSettings(db, { eventRetentionHours: 240 });

      expect(await staleKeys(db)).toEqual([]);
    });
  });

  // ── Req 5.3: marking stale never deletes the cached image ───────────────────

  describe('marking stale preserves the cached image + ETag (Req 5.3)', () => {
    it('a stale-marking edit keeps image bytes and data_hash byte/value identical', async () => {
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      await seedCacheRow(db, dash, dev);

      await updateDashboard(db, dash, { boxBackground: '#123456' });

      const row = await readRow(db, dash, dev);
      expect(row).toBeDefined();
      expect(row!.stale).toBe(1);
      // The image + ETag survive the stale mark so a stale image is still served
      // if the subsequent re-render fails (Req 5.3).
      expect(Buffer.from(row!.imageData).equals(SEED_IMAGE)).toBe(true);
      expect(row!.dataHash).toBe(`etag-${dash}-${dev}`);
    });
  });

  // ── Req 5.4: the render-time fetch path never marks stale ───────────────────

  describe('render-time data fetch does not mark stale (Req 5.4)', () => {
    it('writing fetched widget data directly (no edit) leaves cache rows unstale', async () => {
      // The render-time fetch step persists lastDataJson / fetch bookkeeping on
      // the widget row WITHOUT routing through the invalidation helpers — the
      // fingerprint detects changed data on its own. Simulate that write and
      // assert nothing flips to stale.
      const layoutId = await seedLayout(db);
      const dash = await seedDashboard(db, layoutId);
      const dev = await seedDevice(db, 'd1');
      const widget = await seedWidget(db, 'weather', { provider: 'metno', lat: 1, lon: 2 });
      await placeWidget(db, dash, widget, 0);
      await seedCacheRow(db, dash, dev);

      await db
        .update(schema.widgets)
        .set({
          lastDataJson: JSON.stringify({ temp: 21 }),
          lastFetchStatus: 'ok',
          lastFetchedAt: new Date().toISOString(),
          lastSuccessAt: new Date().toISOString(),
        })
        .where(eq(schema.widgets.id, widget));

      expect(await staleKeys(db)).toEqual([]);
    });
  });
});
