/**
 * Whole-screen conversion pipeline (Requirements 1.3, 1.4, 1.7, 1.9).
 *
 * Given a full-color PNG screenshot and a device's render profile, this module:
 * 1. Converts the whole raster once according to the device's conversion
 *    algorithm (no per-slot cropping — the device owns screen-specific
 *    rendering decisions, not individual widgets).
 * 2. Encodes the converted raster into the device's configured image format
 *    (png/jpeg via sharp; a small bmp/raw encoder for bmp/raw).
 * 3. Hashes the encoded bytes and persists the image, hash, and timestamp into
 *    render_cache, keyed by the composite `(dashboardId, deviceId)`.
 * 4. On failure, leaves any existing cache row untouched and logs the error.
 *
 * Layout geometry still lives in `dashboards/layoutTemplates.ts` for the HTML
 * template engine; it is no longer consulted during conversion.
 */

import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  applyFloydSteinbergDither,
  applyGrayscale4,
  applyGrayscale16,
  applyPalette7,
  applyThreshold,
} from './conversion.js';

/**
 * The single source of truth for the backend's whole-screen color models.
 *
 * This runtime array (and the {@link ColorModel} union derived from it) is the
 * authoritative definition of the device Color_Model value set. The devices
 * module imports these instead of re-declaring them, so the enum can never
 * drift between the conversion pipeline and the device CRUD/validation layer
 * (Req 9.6). `pipeline.ts` is a leaf conversion module — it imports no feature
 * module — so this import direction (devices → pipeline) introduces no cycle.
 */
export const COLOR_MODELS = ['1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color'] as const;

/** Device Color_Model, derived from {@link COLOR_MODELS}. Sourced from `devices.colorModel`. */
export type ColorModel = (typeof COLOR_MODELS)[number];

/**
 * The single source of truth for the backend's whole-screen conversion
 * algorithms. The {@link ConversionAlgorithm} union is derived from this
 * runtime array, and the devices module imports both instead of re-declaring
 * them (Req 9.6). Covers the full set devices use, including the grayscale-16
 * variants (`grayscale16` / `dither16`) and the 7-color palette (`palette7`),
 * each of which {@link applyConversionPipeline} implements below.
 */
export const CONVERSION_ALGORITHMS = [
  'none',
  'threshold',
  'dither',
  'grayscale4',
  'dither4',
  'grayscale16',
  'dither16',
  'palette7',
] as const;

/**
 * Whole-screen conversion algorithm applied to a device's screenshot. Sourced
 * from `devices.conversionAlgorithm`. Derived from {@link CONVERSION_ALGORITHMS}.
 */
export type ConversionAlgorithm = (typeof CONVERSION_ALGORITHMS)[number];

/** Output encoding for the converted raster. Sourced from `devices.imageFormat`. */
export type ImageFormat = 'png' | 'jpeg' | 'bmp' | 'raw';

/**
 * The subset of a device's profile the render pipeline needs to convert and
 * encode a screenshot for that device.
 */
export interface DeviceRenderProfile {
  /** '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color' */
  colorModel: string;
  conversionAlgorithm: ConversionAlgorithm;
  /** Cutoff used only when the algorithm is 'threshold'. */
  conversionThreshold: number;
  imageFormat: ImageFormat;
  resolutionWidth: number;
  resolutionHeight: number;
  /** 'landscape' | 'portrait' — recorded on the profile; not used for conversion. */
  orientation: string;
}

/**
 * Generic_Preview_Devices: the two synthetic profiles used for ad-hoc previews
 * that don't belong to a real `devices` row (dashboard previews with no device
 * chosen, and widget previews). Both are full-color surfaces with NO monochrome
 * conversion (`conversionAlgorithm: 'none'`) encoded as PNG, so a preview shows
 * the true colors. Their renders are never cached (Req 9.3).
 *
 * - {@link PREVIEW_DEVICE_SMALL}: 400×300, the persisted widget-preview size.
 * - {@link PREVIEW_DEVICE_LARGE}: 800×480, the default dashboard-preview surface
 *   (replaces the former `GENERIC_PREVIEW_PROFILE`, Req 9.5).
 */
export const PREVIEW_DEVICE_SMALL: DeviceRenderProfile = {
  colorModel: 'full-color',
  conversionAlgorithm: 'none',
  conversionThreshold: 128,
  imageFormat: 'png',
  resolutionWidth: 400,
  resolutionHeight: 300,
  orientation: 'landscape',
};

export const PREVIEW_DEVICE_LARGE: DeviceRenderProfile = {
  colorModel: 'full-color',
  conversionAlgorithm: 'none',
  conversionThreshold: 128,
  imageFormat: 'png',
  resolutionWidth: 800,
  resolutionHeight: 480,
  orientation: 'landscape',
};

/**
 * Applies the whole-screen conversion pipeline to a raw PNG screenshot.
 *
 * The entire raster is converted once according to the device's conversion
 * algorithm — there is no per-slot cropping and no dependency on the layout
 * template or widget assignments. Grayscale algorithms decode the screenshot to
 * a single-channel grayscale buffer; `palette7` decodes to a 3-channel RGB
 * buffer. `none` is a pass-through (used for full-color panels).
 *
 * The result is re-encoded as a PNG raster buffer. Format encoding to the
 * device's `imageFormat` is a separate step ({@link encodeImage}) so the hash
 * covers the final on-the-wire bytes.
 *
 * Algorithm mapping:
 * - `none`        → pass the screenshot through unchanged (full color).
 * - `threshold`   → grayscale, then fixed-cutoff 1-bit.
 * - `dither`      → grayscale, then Floyd-Steinberg 2-level.
 * - `grayscale4`  → grayscale, then nearest 4-level.
 * - `dither4`     → grayscale, then Floyd-Steinberg 4-level.
 * - `grayscale16` → grayscale, then nearest 16-level.
 * - `dither16`    → grayscale, then Floyd-Steinberg 16-level.
 * - `palette7`    → RGB, then nearest-color to the ACeP palette (dithered).
 *
 * @param screenshotPng - The raw full-color PNG buffer from the render container.
 * @param resolutionWidth - Device width in pixels.
 * @param resolutionHeight - Device height in pixels.
 * @param colorModel - The device's color model (informational; conversion is
 *   driven by `conversionAlgorithm`).
 * @param conversionAlgorithm - The whole-screen conversion algorithm.
 * @param conversionThreshold - Threshold cutoff (only used for 'threshold').
 * @returns A PNG raster buffer with the conversion applied.
 */
export async function applyConversionPipeline(
  screenshotPng: Buffer,
  resolutionWidth: number,
  resolutionHeight: number,
  colorModel: string,
  conversionAlgorithm: ConversionAlgorithm,
  conversionThreshold = 128,
): Promise<Buffer> {
  // 'none' → no quantization; pass the full-color screenshot through unchanged.
  if (conversionAlgorithm === 'none') {
    return screenshotPng;
  }

  const width = resolutionWidth;
  const height = resolutionHeight;

  // `palette7` is color-based: decode to a 3-channel RGB raw buffer, quantize
  // to the ACeP palette (palette-aware dithering), then re-encode as RGB PNG.
  if (conversionAlgorithm === 'palette7') {
    const rgbBuffer = await sharp(screenshotPng)
      .removeAlpha()
      .toColorspace('srgb')
      .resize(width, height, { fit: 'fill' })
      .raw()
      .toBuffer();

    const converted = applyPalette7(rgbBuffer, width, height, true);

    return sharp(converted, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
  }

  // All remaining algorithms operate on a single-channel grayscale buffer.
  const grayscaleBuffer = await sharp(screenshotPng)
    .grayscale()
    .resize(width, height, { fit: 'fill' })
    .raw()
    .toBuffer();

  let converted: Buffer;
  switch (conversionAlgorithm) {
    case 'dither':
      converted = applyFloydSteinbergDither(grayscaleBuffer, width, height, 2);
      break;
    case 'grayscale4':
      converted = applyGrayscale4(grayscaleBuffer, width, height);
      break;
    case 'dither4':
      converted = applyFloydSteinbergDither(grayscaleBuffer, width, height, 4);
      break;
    case 'grayscale16':
      converted = applyGrayscale16(grayscaleBuffer, width, height);
      break;
    case 'dither16':
      converted = applyFloydSteinbergDither(grayscaleBuffer, width, height, 16);
      break;
    case 'threshold':
    default:
      converted = applyThreshold(grayscaleBuffer, width, height, conversionThreshold);
      break;
  }

  // Re-encode the single-channel result as a grayscale PNG raster.
  return sharp(converted, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
}

/**
 * Encodes a PNG raster buffer into the device's configured image format.
 *
 * - `png`  → returned unchanged (the raster is already a PNG).
 * - `jpeg` → re-encoded via sharp.
 * - `bmp`  → a small uncompressed BMP encoder (BITMAPINFOHEADER, 24-bit BGR,
 *            bottom-up rows padded to 4-byte boundaries).
 * - `raw`  → the decoded raw pixel bytes (3-channel RGB, row-major, no header).
 *
 * @param pngRaster - The converted image as a PNG buffer.
 * @param format - The target image format from the device profile.
 * @returns The encoded image bytes in the requested format.
 */
export async function encodeImage(pngRaster: Buffer, format: ImageFormat): Promise<Buffer> {
  switch (format) {
    case 'png':
      return pngRaster;
    case 'jpeg':
      return sharp(pngRaster).jpeg().toBuffer();
    case 'bmp': {
      const { data, info } = await sharp(pngRaster)
        .removeAlpha()
        .toColorspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
      return encodeBmp(data, info.width, info.height);
    }
    case 'raw':
      return sharp(pngRaster).removeAlpha().toColorspace('srgb').raw().toBuffer();
    default:
      return pngRaster;
  }
}

/**
 * Encodes a row-major 3-channel RGB pixel buffer as an uncompressed 24-bit BMP.
 *
 * BMP stores rows bottom-up, pixels as BGR, and each row padded to a multiple
 * of 4 bytes. This is a minimal encoder (no palette, no compression) suitable
 * for panels/firmware that decode raw BMP.
 */
function encodeBmp(rgb: Buffer, width: number, height: number): Buffer {
  const rowStride = width * 3;
  const paddedRowStride = (rowStride + 3) & ~3; // round up to multiple of 4
  const pixelDataSize = paddedRowStride * height;
  const fileHeaderSize = 14;
  const infoHeaderSize = 40;
  const pixelDataOffset = fileHeaderSize + infoHeaderSize;
  const fileSize = pixelDataOffset + pixelDataSize;

  const buffer = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  buffer.write('BM', 0, 'ascii');
  buffer.writeUInt32LE(fileSize, 2);
  buffer.writeUInt32LE(0, 6); // reserved
  buffer.writeUInt32LE(pixelDataOffset, 10);

  // BITMAPINFOHEADER (40 bytes)
  buffer.writeUInt32LE(infoHeaderSize, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22); // positive → bottom-up
  buffer.writeUInt16LE(1, 26); // color planes
  buffer.writeUInt16LE(24, 28); // bits per pixel
  buffer.writeUInt32LE(0, 30); // BI_RGB, no compression
  buffer.writeUInt32LE(pixelDataSize, 34);
  buffer.writeInt32LE(2835, 38); // ~72 DPI horizontal (pixels/meter)
  buffer.writeInt32LE(2835, 42); // ~72 DPI vertical
  buffer.writeUInt32LE(0, 46); // palette colors
  buffer.writeUInt32LE(0, 50); // important colors

  // Pixel data: bottom-up rows, BGR order, padded to 4-byte boundaries.
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * rowStride;
    let dst = pixelDataOffset + y * paddedRowStride;
    for (let x = 0; x < width; x++) {
      const src = srcRow + x * 3;
      buffer[dst++] = rgb[src + 2]!; // B
      buffer[dst++] = rgb[src + 1]!; // G
      buffer[dst++] = rgb[src]!; // R
    }
    // remaining bytes in the padded row stay zero (already alloc'd to 0)
  }

  return buffer;
}

/**
 * Converts a raw full-color screenshot for a given render profile and encodes
 * it to the profile's image format in one step. This is the single
 * convert-and-encode helper shared by device renders ({@link
 * processAndCacheRender}), dashboard previews ({@link
 * DashboardRenderer.renderPreview}) and widget previews — it is exactly
 * `applyConversionPipeline(...)` followed by `encodeImage(...)`, so every caller
 * applies the identical conversion sequence (Req 9.4, 9.5).
 *
 * @param screenshot - The raw full-color PNG from the render container.
 * @param profile - The render profile driving resolution, color model,
 *   conversion algorithm/threshold and output format.
 * @returns The final encoded image bytes in the profile's `imageFormat`.
 */
export async function convertForProfile(
  screenshot: Buffer,
  profile: DeviceRenderProfile,
): Promise<Buffer> {
  const converted = await applyConversionPipeline(
    screenshot,
    profile.resolutionWidth,
    profile.resolutionHeight,
    profile.colorModel,
    profile.conversionAlgorithm,
    profile.conversionThreshold,
  );
  return encodeImage(converted, profile.imageFormat);
}

/**
 * Computes a stable, deterministic hash of the given data for use as the
 * render cache's `dataHash`. Uses SHA-256 hex digest.
 */
export function computeDataHash(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Stores the encoded image in render_cache (upsert), keyed by the composite
 * `(dashboardId, deviceId)`. On failure, leaves any existing cache row
 * untouched and logs the error (Requirement 1.7).
 *
 * This is the full-render persist path: it writes the image and `data_hash`,
 * sets `generated_at = checked_at = now`, records the Render_Fingerprint, and
 * clears the stale flag (`stale = 0`) — Req 6.4, 6.5, 6.6. The skip path (equal
 * fingerprint on a non-stale row) does NOT call this; it only touches
 * `checked_at` elsewhere.
 *
 * @param fingerprint - The Render_Fingerprint of the inputs that produced this
 *   image, stored so a later unchanged render can skip the screenshot.
 * @returns true on success, false on failure.
 */
export async function persistRenderCache(
  db: DbClient,
  dashboardId: number,
  deviceId: number,
  imageData: Buffer,
  dataHash: string,
  fingerprint: string,
  logger?: { error: (msg: string, err?: unknown) => void },
): Promise<boolean> {
  try {
    // generated_at and checked_at share the same instant on a full render: the
    // image was both regenerated and checked now (Req 6.4, 6.6).
    const now = new Date().toISOString();

    // Check if a row exists for this (dashboardId, deviceId) pair.
    const existing = await db.query.renderCache.findFirst({
      where: and(
        eq(schema.renderCache.dashboardId, dashboardId),
        eq(schema.renderCache.deviceId, deviceId),
      ),
    });

    if (existing) {
      await db
        .update(schema.renderCache)
        .set({ imageData, dataHash, generatedAt: now, checkedAt: now, fingerprint, stale: 0 })
        .where(
          and(
            eq(schema.renderCache.dashboardId, dashboardId),
            eq(schema.renderCache.deviceId, deviceId),
          ),
        );
    } else {
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId,
        imageData,
        dataHash,
        generatedAt: now,
        checkedAt: now,
        fingerprint,
        stale: 0,
      });
    }

    return true;
  } catch (err) {
    logger?.error(
      `Failed to persist render cache for dashboard ${dashboardId}, device ${deviceId}`,
      err,
    );
    return false;
  }
}

/**
 * Full render-and-cache pipeline: takes a raw full-color screenshot, applies
 * the device's whole-screen conversion, encodes it to the device's image
 * format, and persists the result keyed by `(dashboardId, deviceId)`.
 *
 * This is the main entry point called after the render container returns a
 * screenshot. All screen-specific decisions (resolution, color model,
 * conversion, format) come from the supplied device profile — no dashboard or
 * widget assignment lookup is performed here.
 *
 * @param fingerprint - The Render_Fingerprint of the inputs that produced this
 *   screenshot; persisted so a later unchanged render can skip the screenshot.
 * @returns The final encoded image buffer, or null if the pipeline fails.
 */
export async function processAndCacheRender(
  db: DbClient,
  dashboardId: number,
  deviceId: number,
  deviceProfile: DeviceRenderProfile,
  screenshotPng: Buffer,
  fingerprint: string,
  logger?: { error: (msg: string, err?: unknown) => void },
): Promise<Buffer | null> {
  try {
    // 1. Convert the whole raster once and encode to the device's image format
    //    via the shared convert-and-encode helper.
    const encoded = await convertForProfile(screenshotPng, deviceProfile);

    // 2. Hash the encoded bytes and persist per (dashboardId, deviceId).
    const dataHash = computeDataHash(encoded);
    const persisted = await persistRenderCache(
      db,
      dashboardId,
      deviceId,
      encoded,
      dataHash,
      fingerprint,
      logger,
    );

    if (!persisted) {
      return null;
    }

    return encoded;
  } catch (err) {
    logger?.error(`Render pipeline failed for dashboard ${dashboardId}, device ${deviceId}`, err);
    return null;
  }
}
