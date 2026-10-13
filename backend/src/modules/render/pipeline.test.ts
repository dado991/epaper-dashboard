/**
 * Tests for the whole-screen conversion pipeline (Requirements 1.3, 1.4, 1.7, 1.9).
 *
 * Covers:
 * - `applyConversionPipeline`: whole-screen conversion for a few algorithms
 *   (`none` passes through; threshold/dither produce valid 1-bit rasters at the
 *   requested resolution).
 * - `encodeImage`: each output format (png returns input; jpeg/bmp/raw produce
 *   non-empty buffers; bmp starts with the 'BM' magic).
 * - `computeDataHash`: determinism + collision-avoidance basics.
 * - `persistRenderCache` / `processAndCacheRender`: per-device render cache keyed
 *   by the composite `(dashboardId, deviceId)`, including the property that two
 *   devices rendering the same dashboard produce two independent cache rows.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import sharp from 'sharp';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import {
  applyConversionPipeline,
  computeDataHash,
  convertForProfile,
  encodeImage,
  persistRenderCache,
  processAndCacheRender,
  COLOR_MODELS,
  CONVERSION_ALGORITHMS,
  PREVIEW_DEVICE_LARGE,
  PREVIEW_DEVICE_SMALL,
  type DeviceRenderProfile,
} from './pipeline.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Creates a synthetic single-channel grayscale PNG filled with a constant value.
 */
async function createSolidPng(width: number, height: number, grayValue: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height, grayValue);
  return sharp(raw, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
}

/**
 * Creates a synthetic horizontal grayscale gradient PNG (0..255 left to right).
 */
async function createGradientPng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw[y * width + x] = Math.round((x / (width - 1)) * 255);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
}

/**
 * Inserts a device row satisfying the schema's NOT-NULL profile columns
 * (`colorModel`, `conversionAlgorithm`). Returns the created device id.
 */
async function insertDevice(
  db: DbClient,
  overrides: Partial<typeof schema.devices.$inferInsert> = {},
): Promise<number> {
  const suffix = Math.random().toString(36).slice(2);
  const [device] = await db
    .insert(schema.devices)
    .values({
      name: `Device ${suffix}`,
      deviceTokenHash: `hash-${suffix}`,
      resolutionWidth: 100,
      resolutionHeight: 60,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      conversionThreshold: 128,
      imageFormat: 'png',
      ...overrides,
    })
    .returning();
  return device!.id;
}

/**
 * Inserts a dashboard row using the current schema (no resolution/colorMode).
 */
async function insertDashboard(db: DbClient): Promise<number> {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [dashboard] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutId: layout!.id,
      orientation: 'landscape',
    })
    .returning();
  return dashboard!.id;
}

function monoProfile(overrides: Partial<DeviceRenderProfile> = {}): DeviceRenderProfile {
  return {
    colorModel: '1bit-mono',
    conversionAlgorithm: 'threshold',
    conversionThreshold: 128,
    imageFormat: 'png',
    resolutionWidth: 100,
    resolutionHeight: 60,
    orientation: 'landscape',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// applyConversionPipeline — whole-screen conversion
// ---------------------------------------------------------------------------

describe('applyConversionPipeline', () => {
  const W = 100;
  const H = 60;

  it("passes the screenshot through unchanged for the 'none' algorithm", async () => {
    const screenshot = await createSolidPng(W, H, 128);
    const result = await applyConversionPipeline(screenshot, W, H, 'full-color', 'none');
    expect(result).toEqual(screenshot);
  });

  it('produces a valid 1-bit raster at the requested resolution for threshold', async () => {
    const screenshot = await createGradientPng(W, H);
    const result = await applyConversionPipeline(screenshot, W, H, '1bit-mono', 'threshold', 128);

    const { data, info } = await sharp(result)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Dimensions match the requested resolution.
    expect(info.width).toBe(W);
    expect(info.height).toBe(H);

    // Every output pixel is pure black or pure white.
    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
    }
  });

  it('produces a valid 1-bit raster for dither, with both black and white on a gradient', async () => {
    const screenshot = await createGradientPng(W, H);
    const result = await applyConversionPipeline(screenshot, W, H, '1bit-mono', 'dither');

    const { data, info } = await sharp(result)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    expect(info.width).toBe(W);
    expect(info.height).toBe(H);

    let blackCount = 0;
    let whiteCount = 0;
    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
      if (data[i] === 0) blackCount++;
      else whiteCount++;
    }

    // A full gradient must dither into a mix of black and white.
    expect(blackCount).toBeGreaterThan(0);
    expect(whiteCount).toBeGreaterThan(0);
    expect(blackCount + whiteCount).toBe(data.length);
  });

  it('resizes a mismatched screenshot to the requested resolution', async () => {
    // Screenshot is larger than the target resolution; pipeline should resize.
    const screenshot = await createSolidPng(200, 120, 200);
    const result = await applyConversionPipeline(screenshot, W, H, '1bit-mono', 'threshold', 128);

    const meta = await sharp(result).metadata();
    expect(meta.width).toBe(W);
    expect(meta.height).toBe(H);
  });
});

// ---------------------------------------------------------------------------
// encodeImage — output formats
// ---------------------------------------------------------------------------

describe('encodeImage', () => {
  const W = 40;
  const H = 20;

  async function makeRaster(): Promise<Buffer> {
    // A converted 1-bit raster (black/white) encoded as PNG, as the pipeline
    // would hand it to encodeImage.
    return applyConversionPipeline(
      await createGradientPng(W, H),
      W,
      H,
      '1bit-mono',
      'threshold',
      128,
    );
  }

  it('returns the input unchanged for png', async () => {
    const raster = await makeRaster();
    const encoded = await encodeImage(raster, 'png');
    expect(encoded).toBe(raster);
  });

  it('produces a non-empty JPEG buffer with the JPEG magic', async () => {
    const raster = await makeRaster();
    const encoded = await encodeImage(raster, 'jpeg');
    expect(encoded.length).toBeGreaterThan(0);
    // JPEG SOI marker.
    expect(encoded[0]).toBe(0xff);
    expect(encoded[1]).toBe(0xd8);
  });

  it("produces a non-empty BMP buffer starting with 'BM'", async () => {
    const raster = await makeRaster();
    const encoded = await encodeImage(raster, 'bmp');
    expect(encoded.length).toBeGreaterThan(0);
    expect(encoded.toString('ascii', 0, 2)).toBe('BM');
  });

  it('produces a non-empty raw RGB buffer sized width*height*3', async () => {
    const raster = await makeRaster();
    const encoded = await encodeImage(raster, 'raw');
    expect(encoded.length).toBe(W * H * 3);
  });
});

// ---------------------------------------------------------------------------
// Preview devices (Req 9.3, 9.5)
// ---------------------------------------------------------------------------

describe('PREVIEW_DEVICE_SMALL / PREVIEW_DEVICE_LARGE', () => {
  it('PREVIEW_DEVICE_SMALL is a 400×300 full-color / none / png landscape profile', () => {
    expect(PREVIEW_DEVICE_SMALL).toEqual({
      colorModel: 'full-color',
      conversionAlgorithm: 'none',
      conversionThreshold: 128,
      imageFormat: 'png',
      resolutionWidth: 400,
      resolutionHeight: 300,
      orientation: 'landscape',
    });
  });

  it('PREVIEW_DEVICE_LARGE is an 800×480 full-color / none / png landscape profile', () => {
    expect(PREVIEW_DEVICE_LARGE).toEqual({
      colorModel: 'full-color',
      conversionAlgorithm: 'none',
      conversionThreshold: 128,
      imageFormat: 'png',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
    });
  });

  it('both preview devices apply no conversion (full-color pass-through)', () => {
    for (const profile of [PREVIEW_DEVICE_SMALL, PREVIEW_DEVICE_LARGE]) {
      expect(profile.colorModel).toBe('full-color');
      expect(profile.conversionAlgorithm).toBe('none');
      expect(profile.imageFormat).toBe('png');
    }
  });
});

// ---------------------------------------------------------------------------
// Unified conversion-algorithm / color-model value sets (Req 9.6)
// ---------------------------------------------------------------------------

describe('conversion-algorithm and color-model value sets', () => {
  it('COLOR_MODELS covers the full device color-model set', () => {
    expect([...COLOR_MODELS]).toEqual([
      '1bit-mono',
      'gray-4',
      'gray-16',
      '7-color',
      'full-color',
    ]);
  });

  it('CONVERSION_ALGORITHMS covers the full device algorithm set', () => {
    expect([...CONVERSION_ALGORITHMS]).toEqual([
      'none',
      'threshold',
      'dither',
      'grayscale4',
      'dither4',
      'grayscale16',
      'dither16',
      'palette7',
    ]);
  });

  it('applyConversionPipeline handles every algorithm in the authoritative set', async () => {
    const W = 24;
    const H = 16;
    const screenshot = await createGradientPng(W, H);
    for (const algo of CONVERSION_ALGORITHMS) {
      const result = await applyConversionPipeline(screenshot, W, H, 'full-color', algo);
      expect(result.length).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// convertForProfile (Req 9.4, 9.5) — single convert-and-encode helper
// ---------------------------------------------------------------------------

describe('convertForProfile', () => {
  it('matches applyConversionPipeline + encodeImage for a mono/png profile', async () => {
    const screenshot = await createGradientPng(100, 60);
    const profile = monoProfile();

    const viaHelper = await convertForProfile(screenshot, profile);
    const converted = await applyConversionPipeline(
      screenshot,
      profile.resolutionWidth,
      profile.resolutionHeight,
      profile.colorModel,
      profile.conversionAlgorithm,
      profile.conversionThreshold,
    );
    const viaManual = await encodeImage(converted, profile.imageFormat);

    expect(viaHelper).toEqual(viaManual);
  });

  it('passes a full-color screenshot through unchanged for a preview profile', async () => {
    // PREVIEW_DEVICE_SMALL is full-color / none / png, so the screenshot is
    // returned unchanged (no quantization, no re-encode).
    const screenshot = await createSolidPng(
      PREVIEW_DEVICE_SMALL.resolutionWidth,
      PREVIEW_DEVICE_SMALL.resolutionHeight,
      128,
    );
    const result = await convertForProfile(screenshot, PREVIEW_DEVICE_SMALL);
    expect(result).toEqual(screenshot);
  });

  it('returns the screenshot byte-identical for BOTH preview devices on a real colour raster (Req 9.3, 9.4)', async () => {
    // A genuine multi-colour RGB PNG (not just a solid grey) proves the preview
    // path applies NO monochrome/palette quantization: because both preview
    // devices are full-colour / 'none' / png, convertForProfile is a pure
    // pass-through and the persisted preview bytes equal the screenshot bytes.
    async function colourGradientPng(width: number, height: number): Promise<Buffer> {
      const channels = 3;
      const raw = Buffer.alloc(width * height * channels);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * channels;
          raw[idx] = Math.round((x / (width - 1)) * 255); // R ramps across
          raw[idx + 1] = Math.round((y / (height - 1)) * 255); // G ramps down
          raw[idx + 2] = 128; // constant B
        }
      }
      return sharp(raw, { raw: { width, height, channels } })
        .png()
        .toBuffer();
    }

    for (const profile of [PREVIEW_DEVICE_SMALL, PREVIEW_DEVICE_LARGE]) {
      // Build the screenshot at a smaller size than the device so we also prove
      // 'none' does not even resize (true pass-through).
      const screenshot = await colourGradientPng(32, 24);
      const result = await convertForProfile(screenshot, profile);
      expect(result).toEqual(screenshot);

      // The bytes still decode as a colour (3-channel) PNG — no grayscale step.
      const meta = await sharp(result).metadata();
      expect(meta.channels).toBeGreaterThanOrEqual(3);
    }
  });

  it('encodes to the profile image format (jpeg)', async () => {
    const screenshot = await createGradientPng(40, 20);
    const result = await convertForProfile(screenshot, monoProfile({ imageFormat: 'jpeg' }));
    // JPEG SOI marker.
    expect(result[0]).toBe(0xff);
    expect(result[1]).toBe(0xd8);
  });
});

// ---------------------------------------------------------------------------
// computeDataHash
// ---------------------------------------------------------------------------

describe('computeDataHash', () => {
  it('produces a consistent hash for the same input', () => {
    const data = Buffer.from('test image data');
    expect(computeDataHash(data)).toBe(computeDataHash(data));
  });

  it('produces different hashes for different input', () => {
    expect(computeDataHash(Buffer.from('image A'))).not.toBe(
      computeDataHash(Buffer.from('image B')),
    );
  });

  it('returns a 64-character hex string (SHA-256)', () => {
    expect(computeDataHash(Buffer.from('test'))).toMatch(/^[a-f0-9]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// persistRenderCache — per (dashboardId, deviceId)
// ---------------------------------------------------------------------------

describe('persistRenderCache', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('inserts a new cache row keyed by (dashboardId, deviceId)', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboardId = await insertDashboard(db);
    const deviceId = await insertDevice(db);

    const imageData = Buffer.from('fake png data');
    const dataHash = computeDataHash(imageData);

    const ok = await persistRenderCache(db, dashboardId, deviceId, imageData, dataHash, 'fp-1');
    expect(ok).toBe(true);

    const cached = await db.query.renderCache.findFirst({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, deviceId),
      ),
    });
    expect(cached).toBeTruthy();
    expect(cached!.dataHash).toBe(dataHash);
    expect(cached!.imageData).toEqual(imageData);
    expect(cached!.generatedAt).toBeTruthy();
    // Full persist also records the fingerprint, sets checked_at, clears stale.
    expect(cached!.fingerprint).toBe('fp-1');
    expect(cached!.checkedAt).toBeTruthy();
    expect(cached!.stale).toBe(0);
  });

  it('updates the existing row for the same (dashboardId, deviceId) pair', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboardId = await insertDashboard(db);
    const deviceId = await insertDevice(db);

    const img1 = Buffer.from('image v1');
    await persistRenderCache(db, dashboardId, deviceId, img1, computeDataHash(img1), 'fp-1');

    const img2 = Buffer.from('image v2');
    const hash2 = computeDataHash(img2);
    const ok = await persistRenderCache(db, dashboardId, deviceId, img2, hash2, 'fp-2');
    expect(ok).toBe(true);

    const rows = await db.query.renderCache.findMany({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, deviceId),
      ),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.imageData).toEqual(img2);
    expect(rows[0]!.dataHash).toBe(hash2);
    expect(rows[0]!.fingerprint).toBe('fp-2');
  });
});

// ---------------------------------------------------------------------------
// processAndCacheRender — end-to-end + per-device independence
// ---------------------------------------------------------------------------

describe('processAndCacheRender (end-to-end)', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('converts, encodes, and caches the result keyed by (dashboardId, deviceId)', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboardId = await insertDashboard(db);
    const deviceId = await insertDevice(db);
    const screenshot = await createSolidPng(100, 60, 100);

    const result = await processAndCacheRender(
      db,
      dashboardId,
      deviceId,
      monoProfile(),
      screenshot,
      'fp-e2e',
    );

    expect(result).not.toBeNull();
    expect(result!.length).toBeGreaterThan(0);

    const cached = await db.query.renderCache.findFirst({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, deviceId),
      ),
    });
    expect(cached).toBeTruthy();
    expect(cached!.imageData).toEqual(result);
    expect(cached!.dataHash).toBe(computeDataHash(result!));

    // Output is a valid PNG at the device resolution with a 1-bit raster.
    const meta = await sharp(result!).metadata();
    expect(meta.width).toBe(100);
    expect(meta.height).toBe(60);
    const { data } = await sharp(result!).grayscale().raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < data.length; i++) {
      expect(data[i] === 0 || data[i] === 255).toBe(true);
    }
  });

  it('returns null and writes nothing when persistence fails (non-existent device FK)', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboardId = await insertDashboard(db);
    const screenshot = await createSolidPng(100, 60, 128);

    // deviceId 9999 does not exist → the FK insert fails, persistRenderCache
    // returns false, and processAndCacheRender returns null.
    const result = await processAndCacheRender(
      db,
      dashboardId,
      9999,
      monoProfile(),
      screenshot,
      'fp-fk',
    );

    expect(result).toBeNull();
    const rows = await db.query.renderCache.findMany();
    expect(rows).toHaveLength(0);
  });

  it('returns null on a malformed screenshot without touching an existing cache row', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const dashboardId = await insertDashboard(db);
    const deviceId = await insertDevice(db);

    // Pre-existing valid cache row.
    const existingImage = Buffer.from('existing cached image');
    await db.insert(schema.renderCache).values({
      dashboardId,
      deviceId,
      imageData: existingImage,
      dataHash: 'existing-hash',
      generatedAt: '2024-01-01T00:00:00.000Z',
    });

    const result = await processAndCacheRender(
      db,
      dashboardId,
      deviceId,
      monoProfile(),
      Buffer.from('not a png'),
      'fp-malformed',
    );

    expect(result).toBeNull();

    const cached = await db.query.renderCache.findFirst({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, deviceId),
      ),
    });
    expect(cached!.imageData).toEqual(existingImage);
    expect(cached!.dataHash).toBe('existing-hash');
    expect(cached!.generatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  // Property (Requirements 1.7.1, 1.7.2): two devices rendering the same
  // dashboard produce two independent cache rows keyed by (dashboardId,
  // deviceId), each with its own imageData/dataHash.
  it('produces two independent cache rows for two devices on the same dashboard', async () => {
    await fc.assert(
      fc.asyncProperty(
        // Two different device profiles produce different conversions of the
        // same screenshot, so the two rows must differ in their cached bytes.
        fc.constantFrom<DeviceRenderProfile['conversionAlgorithm']>('threshold', 'dither'),
        fc.constantFrom<DeviceRenderProfile['imageFormat']>('png', 'bmp', 'raw'),
        async (algoA, formatB) => {
          const { db, cleanup: c } = createTestDb();
          try {
            const dashboardId = await insertDashboard(db);

            // Device A: mono, algoA, png.
            const deviceA = await insertDevice(db, {
              colorModel: '1bit-mono',
              conversionAlgorithm: algoA,
              imageFormat: 'png',
            });
            // Device B: full-color pass-through, format B — a clearly different
            // profile so the encoded bytes differ from device A's.
            const deviceB = await insertDevice(db, {
              colorModel: 'full-color',
              conversionAlgorithm: 'none',
              imageFormat: formatB,
            });

            const screenshot = await createGradientPng(100, 60);

            const resultA = await processAndCacheRender(
              db,
              dashboardId,
              deviceA,
              monoProfile({ conversionAlgorithm: algoA, imageFormat: 'png' }),
              screenshot,
              'fp-a',
            );
            const resultB = await processAndCacheRender(
              db,
              dashboardId,
              deviceB,
              monoProfile({
                colorModel: 'full-color',
                conversionAlgorithm: 'none',
                imageFormat: formatB,
              }),
              screenshot,
              'fp-b',
            );

            expect(resultA).not.toBeNull();
            expect(resultB).not.toBeNull();

            // Exactly two rows for this dashboard, one per device.
            const rows = await db.query.renderCache.findMany({
              where: eq(schema.renderCache.dashboardId, dashboardId),
            });
            expect(rows).toHaveLength(2);

            const rowA = rows.find((r) => r.deviceId === deviceA);
            const rowB = rows.find((r) => r.deviceId === deviceB);
            expect(rowA).toBeTruthy();
            expect(rowB).toBeTruthy();

            // Each row carries its own image bytes + hash.
            expect(rowA!.imageData).toEqual(resultA);
            expect(rowB!.imageData).toEqual(resultB);
            expect(rowA!.dataHash).toBe(computeDataHash(resultA!));
            expect(rowB!.dataHash).toBe(computeDataHash(resultB!));

            // The two devices' cached renders are genuinely independent.
            expect(rowA!.imageData).not.toEqual(rowB!.imageData);
            expect(rowA!.dataHash).not.toBe(rowB!.dataHash);
          } finally {
            c();
          }
        },
      ),
      { numRuns: 6 },
    );
  });
});
