/**
 * Unit tests for the reworked widget preview pipeline (Task 7.3).
 *
 * Covers:
 * - Property 7: Widget preview in-flight coalescing (Req 4.5)
 * - Property 8: Widget preview pathway independence (Req 4.6)
 * - Property 9: Sequential download-then-preview ordering (Req 4.4)
 * - Property 10: Generate Preview never persists (Req 3.5)
 * - Preview still runs when no download is needed
 * - After the preview render, widget_previews is upserted for regenerateWidgetPreview
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { RenderFetcher } from '../render/dashboardRenderer.js';
import {
  regenerateWidgetPreview,
  generateWidgetPreview,
  _clearRegenerateInFlight,
  _clearGeneratePreviewInFlight,
  _getRegenerateInFlight,
  type WidgetPreviewRendererOptions,
} from './service.js';
import { PREVIEW_DEVICE_SMALL, PREVIEW_DEVICE_LARGE } from '../render/pipeline.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FAKE_PNG = Buffer.from('fake-screenshot-png');

/** Inserts a widget into the test DB and returns the row. */
async function seedWidget(
  db: DbClient,
  overrides: Partial<typeof schema.widgets.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'Preview Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'hello' }),
      minFetchIntervalSeconds: 3600,
      ...overrides,
    })
    .returning();
  return row!;
}

/** Creates WidgetPreviewRendererOptions with a controllable fetcher. */
function makeOptions(fetcher: RenderFetcher): WidgetPreviewRendererOptions {
  return {
    internalRenderBaseUrl: 'http://localhost:8082',
    fetcher,
  };
}

/**
 * Creates a deferred fetcher that blocks until manually resolved, and
 * exposes a promise that resolves when the fetcher is first invoked.
 * Useful for testing concurrency/ordering.
 */
function createDeferredFetcher() {
  let resolve!: (buf: Buffer) => void;
  let reject!: (err: Error) => void;
  let onInvoked!: () => void;
  const invokedPromise = new Promise<void>((r) => {
    onInvoked = r;
  });
  const resultPromise = new Promise<Buffer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const fetcher: RenderFetcher = vi.fn(() => {
    onInvoked();
    return resultPromise;
  });
  return { fetcher, resolve, reject, invokedPromise };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Widget preview pipeline', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    _clearRegenerateInFlight();
    _clearGeneratePreviewInFlight();
    cleanup();
  });

  // -----------------------------------------------------------------------
  // Property 7: Widget preview in-flight coalescing
  // Validates: Requirement 4.5
  // -----------------------------------------------------------------------

  describe('Property 7: Widget preview in-flight coalescing', () => {
    /**
     * **Validates: Requirements 4.5**
     *
     * For any widgetId W and any two concurrent calls into the same
     * preview-generation pathway, the second SHALL join the first's
     * in-progress operation rather than starting a duplicate render.
     */

    it('two concurrent regenerateWidgetPreview calls for the same widgetId coalesce', async () => {
      const widget = await seedWidget(db);
      const { fetcher, resolve, invokedPromise } = createDeferredFetcher();
      const options = makeOptions(fetcher);

      // Fire two regenerate calls (fire-and-forget shape: returns void)
      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);

      // Wait for the fetcher to be invoked once
      await invokedPromise;

      // Resolve the single in-flight render
      resolve(FAKE_PNG);

      // Allow microtasks to flush (the promise chain inside regenerate)
      await new Promise((r) => setTimeout(r, 50));

      // The fetcher should have been called exactly once (coalesced)
      expect(fetcher).toHaveBeenCalledTimes(1);

      // The preview should still be persisted
      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).not.toBeNull();
      expect(preview!.imageData).toEqual(FAKE_PNG);
    });

    it('two concurrent generateWidgetPreview calls for the same widgetId coalesce', async () => {
      const widget = await seedWidget(db);
      const { fetcher, resolve, invokedPromise } = createDeferredFetcher();
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      // Fire two generate calls — both return promises
      const p1 = generateWidgetPreview(widget.id, 'static_text', { text: 'a' }, ctx, options);
      const p2 = generateWidgetPreview(widget.id, 'static_text', { text: 'a' }, ctx, options);

      await invokedPromise;
      resolve(FAKE_PNG);

      const [r1, r2] = await Promise.all([p1, p2]);

      // Same result buffer returned to both callers
      expect(r1).toEqual(r2);

      // Fetcher invoked only once
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('after a regenerateWidgetPreview completes, a new call starts a fresh render', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);

      // `regenerateWidgetPreview` is fire-and-forget (returns void) and clears
      // its in-flight guard in a `.finally()` once the render resolves. Rather
      // than racing a fixed sleep, deterministically await the in-flight
      // promise the call registers, which guarantees the render has completed
      // and the guard has been cleared before we assert / call again.
      const settleInFlight = async (): Promise<void> => {
        const inFlight = _getRegenerateInFlight(widget.id);
        if (inFlight) {
          await inFlight;
        }
        // The guard is deleted in a `.finally()` continuation that runs as a
        // microtask after the promise settles; flush it so the next call is
        // seen as fresh rather than coalesced.
        await Promise.resolve();
      };

      // First call
      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await settleInFlight();
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Second call after completion — should start a fresh render
      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await settleInFlight();
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Property 8: Widget preview pathway independence
  // Validates: Requirement 4.6
  // -----------------------------------------------------------------------

  describe('Property 8: Widget preview pathway independence', () => {
    /**
     * **Validates: Requirements 4.6**
     *
     * An in-progress regenerateWidgetPreview and an in-progress
     * generateWidgetPreview for the same widgetId SHALL NOT block,
     * coalesce with, or cancel one another.
     */

    it('regenerate and generate for the same widgetId run independently', async () => {
      const widget = await seedWidget(db);

      // Create separate deferred fetchers for each pathway
      const regen = createDeferredFetcher();
      const gen = createDeferredFetcher();

      // We need a fetcher that routes calls to the right deferred handler
      // based on whether the URL has a config query param or not
      let regenFetcherCalled = false;
      const routingFetcher: RenderFetcher = vi.fn((url: string, w: number, h: number) => {
        if (url.includes('?config=')) {
          return gen.fetcher(url, w, h);
        }
        regenFetcherCalled = true;
        return regen.fetcher(url, w, h);
      });

      const regenOptions = makeOptions(routingFetcher);
      const genOptions = makeOptions(routingFetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      // Start regenerate (fire-and-forget)
      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, regenOptions);
      await regen.invokedPromise;

      // Start generate while regenerate is still in-flight
      const genPromise = generateWidgetPreview(
        widget.id,
        'static_text',
        { text: 'override' },
        ctx,
        genOptions,
      );
      await gen.invokedPromise;

      // Both fetchers are now in-flight simultaneously
      // Resolve generate first
      gen.resolve(Buffer.from('gen-result'));
      const genResult = await genPromise;
      expect(genResult).toEqual(Buffer.from('gen-result'));

      // Regenerate is still in-flight — it wasn't blocked/cancelled by generate
      expect(regenFetcherCalled).toBe(true);

      // Resolve regenerate
      regen.resolve(FAKE_PNG);
      await new Promise((r) => setTimeout(r, 50));

      // Regenerate persisted its result to widget_previews
      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).not.toBeNull();
      expect(preview!.imageData).toEqual(FAKE_PNG);

      // Both pathways invoked the fetcher — two calls total via the routing fetcher
      expect(routingFetcher).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Property 9: Sequential download-then-preview ordering
  // Validates: Requirement 4.4
  // -----------------------------------------------------------------------

  describe('Property 9: Sequential download-then-preview ordering', () => {
    /**
     * **Validates: Requirements 4.4**
     *
     * For a static_image widget in url Image_Source_Mode, the image
     * download-validate-store step SHALL fully complete before the
     * Persisted_Preview render's provider-fetch step begins.
     */

    it('download completes before the preview render begins for static_image/url widgets', async () => {
      const widget = await seedWidget(db, {
        type: 'static_image',
        config: JSON.stringify({
          imageSourceMode: 'url',
          sourceUrl: 'http://example.com/image.png',
        }),
      });

      const callOrder: string[] = [];

      // Mock global fetch (used by downloadWidgetImage) to track ordering
      const mockGlobalFetch = vi.fn(async () => {
        callOrder.push('download-start');
        // Simulate some async work
        await new Promise((r) => setTimeout(r, 20));
        callOrder.push('download-end');
        // Return a minimal valid PNG response
        // 1×1 white PNG
        const pngBytes = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
          'base64',
        );
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      });
      vi.stubGlobal('fetch', mockGlobalFetch);

      // The render fetcher is called AFTER the download step
      const renderFetcher: RenderFetcher = vi.fn(async () => {
        callOrder.push('render-start');
        return FAKE_PNG;
      });

      const options = makeOptions(renderFetcher);

      regenerateWidgetPreview(
        db,
        widget.id,
        'static_image',
        {
          imageSourceMode: 'url',
          sourceUrl: 'http://example.com/image.png',
        },
        options,
      );

      // Wait for the full pipeline to complete by awaiting the in-flight promise
      const inFlightPromise = _getRegenerateInFlight(widget.id);
      expect(inFlightPromise).toBeDefined();
      await inFlightPromise;

      // Verify ordering: download fully completes before render starts
      const downloadEndIdx = callOrder.indexOf('download-end');
      const renderStartIdx = callOrder.indexOf('render-start');

      expect(downloadEndIdx).toBeGreaterThanOrEqual(0);
      expect(renderStartIdx).toBeGreaterThanOrEqual(0);
      expect(downloadEndIdx).toBeLessThan(renderStartIdx);

      vi.unstubAllGlobals();
    });
  });

  // -----------------------------------------------------------------------
  // Property 10: Generate Preview never persists
  // Validates: Requirement 3.5
  // -----------------------------------------------------------------------

  describe('Property 10: Generate Preview never persists', () => {
    /**
     * **Validates: Requirements 3.5**
     *
     * For any call to generateWidgetPreview, no row in widget_previews
     * SHALL be inserted or updated as a result of that call.
     */

    it('generateWidgetPreview does not write to widget_previews', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      const result = await generateWidgetPreview(
        widget.id,
        'static_text',
        { text: 'unsaved-change' },
        ctx,
        options,
      );

      // Returns the screenshot bytes
      expect(result).toEqual(FAKE_PNG);

      // widget_previews table should have NO rows for this widget
      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).toBeUndefined();
    });

    it('generateWidgetPreview does not overwrite an existing persisted preview', async () => {
      const widget = await seedWidget(db);

      // Seed an existing persisted preview
      const originalPng = Buffer.from('original-persisted-preview');
      await db.insert(schema.widgetPreviews).values({
        widgetId: widget.id,
        imageData: originalPng,
        generatedAt: '2024-01-01T00:00:00.000Z',
      });

      const fetcher: RenderFetcher = vi.fn(async () => Buffer.from('ephemeral-result'));
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      await generateWidgetPreview(widget.id, 'static_text', { text: 'unsaved' }, ctx, options);

      // The persisted preview should be UNCHANGED
      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview!.imageData).toEqual(originalPng);
      expect(preview!.generatedAt).toBe('2024-01-01T00:00:00.000Z');
    });
  });

  // -----------------------------------------------------------------------
  // Additional: regenerateWidgetPreview upserts widget_previews
  // -----------------------------------------------------------------------

  describe('regenerateWidgetPreview persists previews', () => {
    it('upserts widget_previews after a successful render (non-static_image)', async () => {
      const widget = await seedWidget(db, {
        type: 'static_text',
        config: JSON.stringify({ text: 'hello' }),
      });
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);

      // Wait for the async pipeline to complete
      await new Promise((r) => setTimeout(r, 50));

      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).not.toBeNull();
      expect(preview!.imageData).toEqual(FAKE_PNG);
      expect(preview!.generatedAt).toBeTruthy();
    });

    it('updates an existing widget_previews row on subsequent regeneration', async () => {
      const widget = await seedWidget(db);

      // Seed existing preview
      await db.insert(schema.widgetPreviews).values({
        widgetId: widget.id,
        imageData: Buffer.from('old'),
        generatedAt: '2024-01-01T00:00:00.000Z',
      });

      const newPng = Buffer.from('updated-screenshot');
      const fetcher: RenderFetcher = vi.fn(async () => newPng);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await new Promise((r) => setTimeout(r, 50));

      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview!.imageData).toEqual(newPng);
      expect(preview!.generatedAt).not.toBe('2024-01-01T00:00:00.000Z');
    });
  });

  // -----------------------------------------------------------------------
  // Additional: Preview runs when no download is needed
  // -----------------------------------------------------------------------

  describe('preview without download', () => {
    it('regenerateWidgetPreview skips download for non-static_image widgets', async () => {
      const widget = await seedWidget(db, {
        type: 'static_text',
        config: JSON.stringify({ text: 'hello' }),
      });

      // Mock global fetch to ensure it's NOT called for the download step
      const mockGlobalFetch = vi.fn();
      vi.stubGlobal('fetch', mockGlobalFetch);

      const renderFetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(renderFetcher);

      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await new Promise((r) => setTimeout(r, 50));

      // Global fetch (download) was NOT called
      expect(mockGlobalFetch).not.toHaveBeenCalled();

      // But the render fetcher WAS called (preview rendered)
      expect(renderFetcher).toHaveBeenCalledTimes(1);

      // And the preview was persisted
      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).not.toBeNull();

      vi.unstubAllGlobals();
    });

    it('regenerateWidgetPreview skips download for static_image/upload widgets', async () => {
      const widget = await seedWidget(db, {
        type: 'static_image',
        config: JSON.stringify({ imageSourceMode: 'upload', src: '/some/path.png' }),
      });

      const mockGlobalFetch = vi.fn();
      vi.stubGlobal('fetch', mockGlobalFetch);

      const renderFetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(renderFetcher);

      regenerateWidgetPreview(
        db,
        widget.id,
        'static_image',
        {
          imageSourceMode: 'upload',
          src: '/some/path.png',
        },
        options,
      );
      await new Promise((r) => setTimeout(r, 50));

      // No download
      expect(mockGlobalFetch).not.toHaveBeenCalled();
      // Preview was rendered
      expect(renderFetcher).toHaveBeenCalledTimes(1);

      vi.unstubAllGlobals();
    });
  });

  // -----------------------------------------------------------------------
  // URL construction
  // -----------------------------------------------------------------------

  describe('URL construction', () => {
    it('regenerateWidgetPreview calls the fetcher with the correct URL (no config override)', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await new Promise((r) => setTimeout(r, 50));

      expect(fetcher).toHaveBeenCalledWith(
        `http://localhost:8082/internal/widget-preview/${widget.id}?w=400&h=300`,
        400,
        300,
      );
    });

    it('generateWidgetPreview calls the fetcher with a config query param', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };
      const overrideConfig = { text: 'unsaved value' };

      await generateWidgetPreview(widget.id, 'static_text', overrideConfig, ctx, options);

      expect(fetcher).toHaveBeenCalledWith(
        expect.stringContaining(`/internal/widget-preview/${widget.id}?config=`),
        400,
        300,
      );

      // Verify the config is properly encoded in the URL
      const calledUrl = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      const configParam = new URL(calledUrl).searchParams.get('config');
      expect(JSON.parse(configParam!)).toEqual(overrideConfig);
    });
  });

  // -----------------------------------------------------------------------
  // Preview size: persisted = Small; generate-preview honours previewSize.
  // No per-widget-type size override (Req 9.4).
  // -----------------------------------------------------------------------

  describe('preview size selection', () => {
    it('regenerateWidgetPreview always renders the persisted preview at Small (400×300)', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(db, widget.id, 'static_text', { text: 'hello' }, options);
      await new Promise((r) => setTimeout(r, 50));

      const [url, w, h] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(w).toBe(PREVIEW_DEVICE_SMALL.resolutionWidth);
      expect(h).toBe(PREVIEW_DEVICE_SMALL.resolutionHeight);
      const parsed = new URL(url as string);
      expect(parsed.searchParams.get('w')).toBe(String(PREVIEW_DEVICE_SMALL.resolutionWidth));
      expect(parsed.searchParams.get('h')).toBe(String(PREVIEW_DEVICE_SMALL.resolutionHeight));
    });

    it('regenerateWidgetPreview ignores the widget type/config for sizing (weather detailed-panel still Small)', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(
        db,
        widget.id,
        'weather',
        { provider: 'metno', lat: 0, lon: 0, layoutStyle: 'detailed-panel' },
        options,
      );
      await new Promise((r) => setTimeout(r, 50));

      const [, w, h] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(w).toBe(PREVIEW_DEVICE_SMALL.resolutionWidth);
      expect(h).toBe(PREVIEW_DEVICE_SMALL.resolutionHeight);
    });

    it('generateWidgetPreview defaults to the Small preview device', async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      await generateWidgetPreview(widget.id, 'static_text', { text: 'x' }, ctx, options);

      const [url, w, h] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(w).toBe(PREVIEW_DEVICE_SMALL.resolutionWidth);
      expect(h).toBe(PREVIEW_DEVICE_SMALL.resolutionHeight);
      const parsed = new URL(url as string);
      expect(parsed.searchParams.get('w')).toBe(String(PREVIEW_DEVICE_SMALL.resolutionWidth));
      expect(parsed.searchParams.get('h')).toBe(String(PREVIEW_DEVICE_SMALL.resolutionHeight));
    });

    it("generateWidgetPreview renders at the Large preview device when previewSize is 'large'", async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      await generateWidgetPreview(widget.id, 'static_text', { text: 'x' }, ctx, options, 'large');

      const [url, w, h] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(w).toBe(PREVIEW_DEVICE_LARGE.resolutionWidth);
      expect(h).toBe(PREVIEW_DEVICE_LARGE.resolutionHeight);
      const parsed = new URL(url as string);
      expect(parsed.searchParams.get('w')).toBe(String(PREVIEW_DEVICE_LARGE.resolutionWidth));
      expect(parsed.searchParams.get('h')).toBe(String(PREVIEW_DEVICE_LARGE.resolutionHeight));
    });

    it("generateWidgetPreview renders at the Small preview device when previewSize is 'small'", async () => {
      const widget = await seedWidget(db);
      const fetcher: RenderFetcher = vi.fn(async () => FAKE_PNG);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      await generateWidgetPreview(widget.id, 'static_text', { text: 'x' }, ctx, options, 'small');

      const [, w, h] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(w).toBe(PREVIEW_DEVICE_SMALL.resolutionWidth);
      expect(h).toBe(PREVIEW_DEVICE_SMALL.resolutionHeight);
    });
  });

  // -----------------------------------------------------------------------
  // Previews are full-colour: both the persisted (Small) and generated
  // previews run through the Device_Pipeline on a full-colour preview device
  // with no conversion, so the screenshot bytes pass through unchanged (Req 9.4).
  // -----------------------------------------------------------------------

  describe('previews are full-colour (no per-widget conversion)', () => {
    /** A real 16x16 grayscale-gradient PNG the pipeline can decode. */
    async function gradientPng(): Promise<Buffer> {
      const w = 16;
      const h = 16;
      const channels = 3;
      const raw = Buffer.alloc(w * h * channels);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = Math.round((x / (w - 1)) * 255);
          const idx = (y * w + x) * channels;
          raw[idx] = v;
          raw[idx + 1] = v;
          raw[idx + 2] = v;
        }
      }
      return sharp(raw, { raw: { width: w, height: h, channels } })
        .png()
        .toBuffer();
    }

    it('regenerateWidgetPreview stores the screenshot unconverted (full-colour)', async () => {
      const png = await gradientPng();
      const widget = await seedWidget(db, {
        type: 'static_image',
        config: JSON.stringify({ imageSourceMode: 'upload', src: '/x.png' }),
      });
      const fetcher: RenderFetcher = vi.fn(async () => png);
      const options = makeOptions(fetcher);

      regenerateWidgetPreview(
        db,
        widget.id,
        'static_image',
        { imageSourceMode: 'upload', src: '/x.png' },
        options,
      );
      await new Promise((r) => setTimeout(r, 50));

      const preview = await db.query.widgetPreviews.findFirst({
        where: eq(schema.widgetPreviews.widgetId, widget.id),
      });
      expect(preview).toBeTruthy();
      // Small is full-colour with no conversion → bytes unchanged.
      expect(Buffer.from(preview!.imageData)).toEqual(png);
    });

    it('generateWidgetPreview returns the screenshot unconverted (full-colour)', async () => {
      const png = await gradientPng();
      const widget = await seedWidget(db, { type: 'static_image' });
      const fetcher: RenderFetcher = vi.fn(async () => png);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      const result = await generateWidgetPreview(
        widget.id,
        'static_image',
        { imageSourceMode: 'upload', src: '/x.png' },
        ctx,
        options,
      );

      expect(result).toEqual(png);
    });

    it('generateWidgetPreview returns full-colour output at the Large preview device too', async () => {
      const png = await gradientPng();
      const widget = await seedWidget(db, { type: 'static_image' });
      const fetcher: RenderFetcher = vi.fn(async () => png);
      const options = makeOptions(fetcher);
      const ctx = {
        timezone: 'UTC',
        unitSystem: 'metric' as const,
        language: 'en' as const,
        locale: 'en' as const,
      };

      const result = await generateWidgetPreview(
        widget.id,
        'static_image',
        { imageSourceMode: 'upload', src: '/x.png' },
        ctx,
        options,
        'large',
      );

      expect(result).toEqual(png);
    });
  });
});
