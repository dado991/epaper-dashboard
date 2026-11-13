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

/**
 * The output encodings a device can be served, as the single source of truth
 * for the devices module and the image endpoint. Only standard, well
 * documented formats, independent of the panel: any format works with any
 * color model.
 *
 * - `png`   lossless; the default.
 * - `jpeg`  baseline (never progressive) JPEG at the device's `jpegQuality`.
 * - `bmp24` uncompressed 24-bit BMP.
 * - `bmp8`  uncompressed 8-bit BMP with a color table of at most 256 entries.
 *
 * These are the variants embedded decoders such as ESPHome's `online_image`
 * accept: its BMP decoder reads only uncompressed 1-, 8- and 24-bit files, and
 * its JPEG decoder does not read progressive JPEG.
 */
export const IMAGE_FORMATS = ['png', 'jpeg', 'bmp24', 'bmp8'] as const;

/** Output encoding for the converted raster. Sourced from `devices.imageFormat`. */
export type ImageFormat = (typeof IMAGE_FORMATS)[number];

/** Default and bounds of `devices.jpegQuality` (sharp's own default is 80). */
export const DEFAULT_JPEG_QUALITY = 80;
export const MIN_JPEG_QUALITY = 1;
export const MAX_JPEG_QUALITY = 100;

/** Most entries a `bmp8` color table can hold. */
const BMP8_MAX_COLORS = 256;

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
  /** JPEG quality 1-100, used only when `imageFormat` is 'jpeg'. */
  jpegQuality: number;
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
  jpegQuality: DEFAULT_JPEG_QUALITY,
  resolutionWidth: 400,
  resolutionHeight: 300,
  orientation: 'landscape',
};

export const PREVIEW_DEVICE_LARGE: DeviceRenderProfile = {
  colorModel: 'full-color',
  conversionAlgorithm: 'none',
  conversionThreshold: 128,
  imageFormat: 'png',
  jpegQuality: DEFAULT_JPEG_QUALITY,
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
 * - `png`   → returned unchanged (the raster is already a PNG).
 * - `jpeg`  → re-encoded via sharp as a baseline JPEG at `jpegQuality`
 *             (progressive explicitly off: many embedded decoders reject it).
 * - `bmp24` → uncompressed 24-bit BMP (BITMAPINFOHEADER, BGR, bottom-up rows
 *             padded to 4-byte boundaries).
 * - `bmp8`  → uncompressed 8-bit BMP with a color table. Exact when the
 *             raster has at most 256 colors (every mono, gray and 7-color
 *             conversion); otherwise the raster is first quantized to 256
 *             colors.
 *
 * @param pngRaster - The converted image as a PNG buffer.
 * @param format - The target image format from the device profile.
 * @param jpegQuality - JPEG quality 1-100 (used only for `jpeg`).
 * @returns The encoded image bytes in the requested format.
 */
export async function encodeImage(
  pngRaster: Buffer,
  format: ImageFormat,
  jpegQuality: number = DEFAULT_JPEG_QUALITY,
): Promise<Buffer> {
  switch (format) {
    case 'png':
      return pngRaster;
    case 'jpeg':
      return sharp(pngRaster)
        .jpeg({ quality: clampJpegQuality(jpegQuality), progressive: false })
        .toBuffer();
    case 'bmp24': {
      const { data, info } = await decodeRgb(pngRaster);
      return encodeBmp(data, info.width, info.height);
    }
    case 'bmp8':
      return encodeBmp8FromPng(pngRaster);
    default:
      return pngRaster;
  }
}

/** Clamps a JPEG quality into the valid 1-100 range (integer). */
function clampJpegQuality(q: number): number {
  if (!Number.isFinite(q)) return DEFAULT_JPEG_QUALITY;
  return Math.min(MAX_JPEG_QUALITY, Math.max(MIN_JPEG_QUALITY, Math.round(q)));
}

/** Decodes any raster to row-major 3-channel sRGB pixels (alpha dropped). */
function decodeRgb(raster: Buffer) {
  return sharp(raster)
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/**
 * Indexes RGB pixels against their own distinct colors. Returns null as soon as
 * more than `max` distinct colors are seen.
 */
function indexColors(rgb: Buffer, max: number): { palette: number[]; indices: Uint8Array } | null {
  const lookup = new Map<number, number>();
  const palette: number[] = [];
  const indices = new Uint8Array(rgb.length / 3);
  for (let p = 0, i = 0; i < rgb.length; i += 3, p++) {
    const color = (rgb[i]! << 16) | (rgb[i + 1]! << 8) | rgb[i + 2]!;
    let index = lookup.get(color);
    if (index === undefined) {
      if (palette.length === max) return null;
      index = palette.length;
      lookup.set(color, index);
      palette.push(color);
    }
    indices[p] = index;
  }
  return { palette, indices };
}

/**
 * Encodes a raster as an 8-bit BMP. A raster with more than 256 colors (a
 * full-color screenshot) is quantized to a 256-color palette first, with
 * dithering, via sharp's palette PNG encoder.
 */
async function encodeBmp8FromPng(pngRaster: Buffer): Promise<Buffer> {
  let { data, info } = await decodeRgb(pngRaster);
  let indexed = indexColors(data, BMP8_MAX_COLORS);
  if (indexed === null) {
    const quantized = await sharp(pngRaster)
      .removeAlpha()
      .png({ palette: true, colours: BMP8_MAX_COLORS, dither: 1 })
      .toBuffer();
    ({ data, info } = await decodeRgb(quantized));
    indexed = indexColors(data, BMP8_MAX_COLORS);
    if (indexed === null) {
      throw new Error('bmp8: palette quantization left more than 256 colors');
    }
  }
  return encodeBmp8(indexed.indices, indexed.palette, info.width, info.height);
}

/**
 * Encodes palette indices as an uncompressed 8-bit BMP (BITMAPINFOHEADER,
 * `biClrUsed` color table entries stored as B,G,R,0, bottom-up rows padded to
 * a multiple of 4 bytes).
 */
export function encodeBmp8(
  indices: Uint8Array,
  palette: number[],
  width: number,
  height: number,
): Buffer {
  if (palette.length < 1 || palette.length > BMP8_MAX_COLORS) {
    throw new Error(`bmp8: palette must have 1-${BMP8_MAX_COLORS} entries`);
  }
  const fileHeaderSize = 14;
  const infoHeaderSize = 40;
  const tableSize = palette.length * 4;
  const rowStride = (width + 3) & ~3;
  const pixelDataSize = rowStride * height;
  const pixelDataOffset = fileHeaderSize + infoHeaderSize + tableSize;
  const fileSize = pixelDataOffset + pixelDataSize;
  const buffer = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER
  buffer.write('BM', 0, 'latin1');
  buffer.writeUInt32LE(fileSize, 2);
  buffer.writeUInt32LE(0, 6); // reserved
  buffer.writeUInt32LE(pixelDataOffset, 10);

  // BITMAPINFOHEADER
  buffer.writeUInt32LE(infoHeaderSize, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22); // positive height = bottom-up rows
  buffer.writeUInt16LE(1, 26); // planes
  buffer.writeUInt16LE(8, 28); // bits per pixel
  buffer.writeUInt32LE(0, 30); // BI_RGB (no compression)
  buffer.writeUInt32LE(pixelDataSize, 34);
  buffer.writeInt32LE(2835, 38); // ~72 DPI horizontal
  buffer.writeInt32LE(2835, 42); // ~72 DPI vertical
  buffer.writeUInt32LE(palette.length, 46); // colors used
  buffer.writeUInt32LE(palette.length, 50); // colors important

  // Color table: B, G, R, reserved
  let off = fileHeaderSize + infoHeaderSize;
  for (const color of palette) {
    buffer[off++] = color & 0xff;
    buffer[off++] = (color >> 8) & 0xff;
    buffer[off++] = (color >> 16) & 0xff;
    buffer[off++] = 0;
  }

  // Pixel data, bottom-up; row padding stays zero.
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * width;
    buffer.set(indices.subarray(src, src + width), pixelDataOffset + y * rowStride);
  }
  return buffer;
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
  return encodeImage(converted, profile.imageFormat, profile.jpegQuality);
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
 * stamps the dashboard revision the render started from (`revision`, read before
 * any data) — Req 6.4, 6.5, 6.6. Staleness is computed from that stamp, so an edit that
 * landed during the render leaves the row behind instead of being cleared. The
 * skip path (equal fingerprint on a current row) does NOT call this; it only
 * touches `checked_at` elsewhere.
 *
 * @param fingerprint - The Render_Fingerprint of the inputs that produced this
 *   image, stored so a later unchanged render can skip the screenshot.
 * @param revision - Dashboard revision read at the start of the render, stamped on the row.
 * @returns true on success, false on failure.
 */
export async function persistRenderCache(
  db: DbClient,
  dashboardId: number,
  deviceId: number,
  imageData: Buffer,
  dataHash: string,
  fingerprint: string,
  revision: number,
  logger?: { error: (msg: string, err?: unknown) => void },
): Promise<boolean> {
  try {
    // generated_at and checked_at share the same instant on a full render: the
    // image was both regenerated and checked now (Req 6.4, 6.6).
    const now = new Date().toISOString();

    const stamps = {
      imageData,
      dataHash,
      generatedAt: now,
      checkedAt: now,
      fingerprint,
      dashboardRev: revision,
    };
    await db
      .insert(schema.renderCache)
      .values({ dashboardId, deviceId, ...stamps })
      .onConflictDoUpdate({
        target: [schema.renderCache.dashboardId, schema.renderCache.deviceId],
        set: stamps,
      });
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
 * @param revision - Dashboard revision read before the render's data reads; stamped on the row.
 * @param shouldPersist - Optional last-moment guard; when it returns false nothing is
 *   persisted and null is returned (used to drop renders that span a restore).
 * @returns The final encoded image buffer, or null if the pipeline fails.
 */
export async function processAndCacheRender(
  db: DbClient,
  dashboardId: number,
  deviceId: number,
  deviceProfile: DeviceRenderProfile,
  screenshotPng: Buffer,
  fingerprint: string,
  revision: number,
  logger?: { error: (msg: string, err?: unknown) => void },
  shouldPersist?: () => boolean,
): Promise<Buffer | null> {
  try {
    // 1. Convert the whole raster once and encode to the device's image format
    //    via the shared convert-and-encode helper.
    const encoded = await convertForProfile(screenshotPng, deviceProfile);

    // 2. Hash the encoded bytes and persist per (dashboardId, deviceId). The
    //    guard runs right before the (synchronous) write with no await between,
    //    so a restore cannot slip in after the check.
    const dataHash = computeDataHash(encoded);
    if (shouldPersist && !shouldPersist()) {
      return null;
    }
    const persisted = await persistRenderCache(
      db,
      dashboardId,
      deviceId,
      encoded,
      dataHash,
      fingerprint,
      revision,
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
