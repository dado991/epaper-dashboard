/**
 * Integration tests for the monochrome conversion pipeline.
 *
 * Tests the full flow: creating a synthetic PNG screenshot, running it through
 * the region-based conversion with mixed per-widget conversion modes, and
 * verifying that the correct mode was applied per region and that the render
 * cache is persisted correctly.
 */

import { describe, expect, it, afterEach } from 'vitest';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import {
  applyConversionPipeline,
  computeDataHash,
  computeSlotBounds,
  persistRenderCache,
  processAndCacheRender,
  type SlotConversionConfig,
} from './pipeline.js';

describe('computeSlotBounds', () => {
  it('computes correct bounds for a single-slot layout', () => {
    const bounds = computeSlotBounds(
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      1, // columns
      1, // rows
      800,
      480,
    );

    expect(bounds).toEqual({ left: 0, top: 0, width: 800, height: 480 });
  });

  it('computes correct bounds for a 2x1 layout (two columns)', () => {
    // Left slot
    const left = computeSlotBounds(
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      2,
      1,
      800,
      480,
    );
    expect(left).toEqual({ left: 0, top: 0, width: 400, height: 480 });

    // Right slot
    const right = computeSlotBounds(
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      2,
      1,
      800,
      480,
    );
    expect(right).toEqual({ left: 400, top: 0, width: 400, height: 480 });
  });

  it('computes correct bounds for a 2x2 layout', () => {
    // Top-left
    const topLeft = computeSlotBounds(
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      2,
      2,
      800,
      480,
    );
    expect(topLeft).toEqual({ left: 0, top: 0, width: 400, height: 240 });

    // Bottom-right
    const bottomRight = computeSlotBounds(
      { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 },
      2,
      2,
      800,
      480,
    );
    expect(bottomRight).toEqual({ left: 400, top: 240, width: 400, height: 240 });
  });

  it('computes correct bounds for 1large2small layout (spanning rows)', () => {
    // Large slot spans both rows in col 1
    const large = computeSlotBounds(
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 3 },
      2,
      2,
      800,
      480,
    );
    expect(large).toEqual({ left: 0, top: 0, width: 400, height: 480 });
  });
});

describe('applyConversionPipeline', () => {
  // Use smaller images (100x60) for fast tests while still exercising the logic.
  const W = 100;
  const H = 60;

  /**
   * Creates a synthetic PNG with a left half gray (128) and right half
   * white (255). Uses a '2x1' layout so each half is one slot.
   */
  async function createTestScreenshot(): Promise<Buffer> {
    const raw = Buffer.alloc(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        raw[y * W + x] = x < W / 2 ? 128 : 255;
      }
    }
    return sharp(raw, { raw: { width: W, height: H, channels: 1 } })
      .png()
      .toBuffer();
  }

  it('passes screenshot through unchanged for color dashboards', async () => {
    const screenshot = await createTestScreenshot();
    const result = await applyConversionPipeline(
      screenshot,
      '2x1',
      W,
      H,
      'color',
      [{ slotIndex: 0, conversionMode: 'threshold' }],
    );

    // For color mode, output should be identical to input
    expect(result).toEqual(screenshot);
  });

  it('applies threshold conversion to monochrome dashboard', async () => {
    const screenshot = await createTestScreenshot();
    const slotConfigs: SlotConversionConfig[] = [
      { slotIndex: 0, conversionMode: 'threshold', thresholdValue: 128 },
      { slotIndex: 1, conversionMode: 'threshold', thresholdValue: 128 },
    ];

    const result = await applyConversionPipeline(
      screenshot,
      '2x1',
      W,
      H,
      'monochrome',
      slotConfigs,
    );

    // Decode the result and check that all pixels are 0 or 255
    const { data, info } = await sharp(result).grayscale().raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(W);
    expect(info.height).toBe(H);

    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
    }
  });

  it('applies mixed conversion modes (threshold on slot 0, dither on slot 1)', async () => {
    const screenshot = await createTestScreenshot();
    const halfW = W / 2;
    const slotConfigs: SlotConversionConfig[] = [
      { slotIndex: 0, conversionMode: 'threshold', thresholdValue: 128 },
      { slotIndex: 1, conversionMode: 'dither' },
    ];

    const result = await applyConversionPipeline(
      screenshot,
      '2x1',
      W,
      H,
      'monochrome',
      slotConfigs,
    );

    // Decode the result
    const { data } = await sharp(result).grayscale().raw().toBuffer({ resolveWithObject: true });

    // Left region (slot 0, threshold, 128 gray input with cutoff 128):
    // 128 >= 128 -> all white (255)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < halfW; x++) {
        expect(data[y * W + x]).toBe(255);
      }
    }

    // Right region (slot 1, dither, 255 white input):
    // All-white input through dithering should remain all-white
    for (let y = 0; y < H; y++) {
      for (let x = halfW; x < W; x++) {
        expect(data[y * W + x]).toBe(255);
      }
    }

    // All output pixels should be 0 or 255
    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
    }
  });

  it('dither produces non-uniform output for a gradient input', async () => {
    const width = 100;
    const height = 50;
    const raw = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        raw[y * width + x] = Math.round((x / (width - 1)) * 255);
      }
    }
    const screenshot = await sharp(raw, { raw: { width, height, channels: 1 } })
      .png()
      .toBuffer();

    const result = await applyConversionPipeline(
      screenshot,
      'single',
      width,
      height,
      'monochrome',
      [{ slotIndex: 0, conversionMode: 'dither' }],
    );

    // The output should have a mix of 0 and 255 (not all one value)
    const { data } = await sharp(result).grayscale().raw().toBuffer({ resolveWithObject: true });
    let blackCount = 0;
    let whiteCount = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] === 0) blackCount++;
      else if (data[i] === 255) whiteCount++;
    }

    // Both black and white should be present in a gradient
    expect(blackCount).toBeGreaterThan(0);
    expect(whiteCount).toBeGreaterThan(0);
    // All pixels should be 0 or 255
    expect(blackCount + whiteCount).toBe(data.length);
  });
});

describe('computeDataHash', () => {
  it('produces a consistent hash for the same input', () => {
    const data = Buffer.from('test image data');
    expect(computeDataHash(data)).toBe(computeDataHash(data));
  });

  it('produces different hashes for different input', () => {
    const data1 = Buffer.from('image A');
    const data2 = Buffer.from('image B');
    expect(computeDataHash(data1)).not.toBe(computeDataHash(data2));
  });

  it('returns a 64-character hex string (SHA-256)', () => {
    const hash = computeDataHash(Buffer.from('test'));
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('persistRenderCache', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('inserts a new cache row when none exists', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    // Create a dashboard to reference
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Test',
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    const imageData = Buffer.from('fake png data');
    const dataHash = computeDataHash(imageData);

    const result = await persistRenderCache(db, dashboard!.id, imageData, dataHash);
    expect(result).toBe(true);

    // Verify the row was inserted
    const cached = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(cached).not.toBeNull();
    expect(cached!.dataHash).toBe(dataHash);
    expect(cached!.imageData).toEqual(imageData);
    expect(cached!.generatedAt).toBeTruthy();
  });

  it('updates an existing cache row (replacing prior)', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Test',
        layoutTemplate: 'single',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    // Insert initial cache
    const img1 = Buffer.from('image v1');
    await persistRenderCache(db, dashboard!.id, img1, computeDataHash(img1));

    // Update with new data
    const img2 = Buffer.from('image v2');
    const hash2 = computeDataHash(img2);
    const result = await persistRenderCache(db, dashboard!.id, img2, hash2);
    expect(result).toBe(true);

    // Verify only one row exists with the new data
    const cached = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(cached!.imageData).toEqual(img2);
    expect(cached!.dataHash).toBe(hash2);
  });
});

describe('processAndCacheRender (end-to-end)', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  async function createSyntheticPng(
    width: number,
    height: number,
    grayValue: number,
  ): Promise<Buffer> {
    const raw = Buffer.alloc(width * height, grayValue);
    return sharp(raw, { raw: { width, height, channels: 1 } })
      .png()
      .toBuffer();
  }

  async function seedDashboardWithWidgets(db: DbClient) {
    // Create a 2x1 dashboard (monochrome) with small resolution for fast tests
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Pipeline Test',
        layoutTemplate: '2x1',
        resolutionWidth: 100,
        resolutionHeight: 60,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    // Widget with threshold mode
    const [threshWidget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Threshold Widget',
        type: 'static_text',
        config: JSON.stringify({ text: 'Hello', conversionMode: 'threshold', thresholdValue: 128 }),
        lastDataJson: JSON.stringify({ text: 'Hello' }),
        lastFetchStatus: 'ok',
      })
      .returning();

    // Widget with dither mode
    const [ditherWidget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Dither Widget',
        type: 'static_text',
        config: JSON.stringify({ text: 'World', conversionMode: 'dither' }),
        lastDataJson: JSON.stringify({ text: 'World' }),
        lastFetchStatus: 'ok',
      })
      .returning();

    // Assign to slots
    await db.insert(schema.dashboardWidgets).values([
      { dashboardId: dashboard!.id, widgetId: threshWidget!.id, slotIndex: 0 },
      { dashboardId: dashboard!.id, widgetId: ditherWidget!.id, slotIndex: 1 },
    ]);

    return dashboard!;
  }

  it('processes a monochrome dashboard with mixed conversion modes and caches result', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboard = await seedDashboardWithWidgets(db);
    const screenshot = await createSyntheticPng(100, 60, 100); // mid-dark gray

    const result = await processAndCacheRender(db, dashboard.id, screenshot);

    expect(result).not.toBeNull();
    expect(result!.length).toBeGreaterThan(0);

    // Verify it was cached
    const cached = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard.id),
    });
    expect(cached).not.toBeNull();
    expect(cached!.imageData).toEqual(result);
    expect(cached!.dataHash).toBeTruthy();
    expect(cached!.generatedAt).toBeTruthy();

    // Verify output is valid PNG with correct dimensions
    const meta = await sharp(result!).metadata();
    expect(meta.width).toBe(100);
    expect(meta.height).toBe(60);

    // Verify all pixels are 0 or 255 (monochrome)
    const { data } = await sharp(result!).grayscale().raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
    }
  });

  it('passes through unchanged for a color dashboard', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    // Create a color dashboard
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Color Dashboard',
        layoutTemplate: 'single',
        resolutionWidth: 100,
        resolutionHeight: 60,
        orientation: 'landscape',
        colorMode: 'color',
      })
      .returning();

    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Color Widget',
        type: 'static_text',
        config: JSON.stringify({ text: 'Color' }),
        lastDataJson: JSON.stringify({ text: 'Color' }),
        lastFetchStatus: 'ok',
      })
      .returning();

    await db.insert(schema.dashboardWidgets).values({
      dashboardId: dashboard!.id,
      widgetId: widget!.id,
      slotIndex: 0,
    });

    const screenshot = await createSyntheticPng(100, 60, 128);
    const result = await processAndCacheRender(db, dashboard!.id, screenshot);

    expect(result).not.toBeNull();
    // For color mode, output should be the same as input
    expect(result).toEqual(screenshot);
  });

  it('leaves cache untouched on failure (non-existent dashboard)', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const screenshot = await createSyntheticPng(100, 60, 128);
    const result = await processAndCacheRender(db, 9999, screenshot);

    expect(result).toBeNull();
  });

  it('preserves existing cache on pipeline failure', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    // Create a dashboard with a valid cache entry
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Cached Dashboard',
        layoutTemplate: 'single',
        resolutionWidth: 100,
        resolutionHeight: 60,
        orientation: 'landscape',
        colorMode: 'monochrome',
      })
      .returning();

    // Insert a pre-existing cache
    const existingImage = Buffer.from('existing cached image');
    await db.insert(schema.renderCache).values({
      dashboardId: dashboard!.id,
      imageData: existingImage,
      dataHash: 'existing-hash',
      generatedAt: '2024-01-01T00:00:00.000Z',
    });

    // Try to process with invalid PNG data (should fail internally)
    const result = await processAndCacheRender(db, dashboard!.id, Buffer.from('not a png'));

    expect(result).toBeNull();

    // Verify the existing cache is untouched
    const cached = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboard!.id),
    });
    expect(cached!.imageData).toEqual(existingImage);
    expect(cached!.dataHash).toBe('existing-hash');
    expect(cached!.generatedAt).toBe('2024-01-01T00:00:00.000Z');
  });
});
