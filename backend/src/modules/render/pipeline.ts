/**
 * Region-based monochrome conversion pipeline (Requirements 5.5, 5.6, 5.7, 11.3).
 *
 * Given a raw PNG screenshot and a dashboard's layout/slot geometry, this module:
 * 1. For color dashboards: passes the screenshot through unchanged.
 * 2. For monochrome dashboards:
 *    a. Crops each widget's region based on slot geometry.
 *    b. Applies that widget's configured conversion mode (threshold or dither).
 *    c. Composites all converted regions back into a single output image.
 * 3. Persists the final image, a data hash, and a timestamp into render_cache.
 * 4. On failure, leaves any existing cache row untouched and logs the error.
 */

import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  LAYOUT_TEMPLATES,
  type LayoutTemplateKey,
  type SlotGeometry,
} from '../dashboards/layoutTemplates.js';
import {
  applyFloydSteinbergDither,
  applyGrayscale4,
  applyThreshold,
  normalizeConversionMode,
  type ConversionMode,
} from './conversion.js';

/**
 * Per-slot conversion configuration, derived from the widget's config JSON.
 */
export interface SlotConversionConfig {
  slotIndex: number;
  conversionMode: ConversionMode;
  /** Optional threshold cutoff value (only used when mode is 'threshold'). Defaults to 128. */
  thresholdValue?: number;
}

/**
 * Computes the pixel bounding box (left, top, width, height) for a given slot
 * in a layout template at a specific dashboard resolution.
 *
 * The layout template uses CSS-grid-style 1-based line numbers. Each slot's
 * position is determined by its column/row start/end relative to the template's
 * total columns/rows.
 */
export function computeSlotBounds(
  slotGeo: SlotGeometry,
  templateColumns: number,
  templateRows: number,
  resolutionWidth: number,
  resolutionHeight: number,
): { left: number; top: number; width: number; height: number } {
  // CSS grid lines are 1-based. Column 1 to 2 means the first column,
  // spanning columns/templateColumns of the width.
  const colWidth = resolutionWidth / templateColumns;
  const rowHeight = resolutionHeight / templateRows;

  const left = Math.round((slotGeo.colStart - 1) * colWidth);
  const top = Math.round((slotGeo.rowStart - 1) * rowHeight);
  const right = Math.round((slotGeo.colEnd - 1) * colWidth);
  const bottom = Math.round((slotGeo.rowEnd - 1) * rowHeight);

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * Applies the monochrome conversion pipeline to a raw PNG screenshot.
 *
 * For each widget slot region:
 * - Crops the region from the source image.
 * - Converts to grayscale.
 * - Applies the slot's configured quantization (threshold, dither, grayscale4, dither4).
 * - The result is composited back into the final output.
 *
 * If the dashboard's colorMode is 'color', the screenshot is returned unchanged.
 *
 * @param screenshotPng - The raw PNG buffer from the render container.
 * @param layoutTemplate - The layout template key (e.g. '2x1', '2x2').
 * @param resolutionWidth - Dashboard width in pixels.
 * @param resolutionHeight - Dashboard height in pixels.
 * @param colorMode - 'monochrome' or 'color'.
 * @param slotConfigs - Conversion settings per occupied slot.
 * @returns The final PNG image buffer (1-bit for monochrome, original for color).
 */
export async function applyConversionPipeline(
  screenshotPng: Buffer,
  layoutTemplate: LayoutTemplateKey,
  resolutionWidth: number,
  resolutionHeight: number,
  colorMode: string,
  slotConfigs: SlotConversionConfig[],
): Promise<Buffer> {
  // For color dashboards, skip the entire conversion (Requirement 11.3).
  if (colorMode === 'color') {
    return screenshotPng;
  }

  const template = LAYOUT_TEMPLATES[layoutTemplate];
  if (!template) {
    throw new Error(`Unknown layout template: ${layoutTemplate}`);
  }

  // Get the full grayscale raw pixel buffer
  const grayscaleBuffer = await sharp(screenshotPng)
    .grayscale()
    .resize(resolutionWidth, resolutionHeight, { fit: 'fill' })
    .raw()
    .toBuffer();

  const width = resolutionWidth;
  const height = resolutionHeight;

  // Build a map of slot configs by index for quick lookup
  const configMap = new Map<number, SlotConversionConfig>();
  for (const sc of slotConfigs) {
    configMap.set(sc.slotIndex, sc);
  }

  // Start with a white output buffer (all 255)
  const outputBuffer = Buffer.alloc(width * height, 255);

  // Process each slot region: extract, convert, write back into output buffer
  for (let i = 0; i < template.slots.length; i++) {
    const slotGeo = template.slots[i]!;
    const bounds = computeSlotBounds(slotGeo, template.columns, template.rows, width, height);

    // Extract the region from the grayscale buffer
    const regionPixels = extractRegion(grayscaleBuffer, width, bounds);

    // Determine conversion mode for this slot
    const config = configMap.get(i);
    const mode: ConversionMode = config?.conversionMode ?? 'dither';
    const thresholdValue = config?.thresholdValue ?? 128;

    // Apply the conversion
    let convertedPixels: Buffer;
    switch (mode) {
      case 'none':
        // No quantization — pass the grayscale region through unchanged.
        convertedPixels = regionPixels;
        break;
      case 'dither':
        convertedPixels = applyFloydSteinbergDither(regionPixels, bounds.width, bounds.height, 2);
        break;
      case 'grayscale4':
        convertedPixels = applyGrayscale4(regionPixels, bounds.width, bounds.height);
        break;
      case 'dither4':
        convertedPixels = applyFloydSteinbergDither(regionPixels, bounds.width, bounds.height, 4);
        break;
      case 'threshold':
      default:
        convertedPixels = applyThreshold(regionPixels, bounds.width, bounds.height, thresholdValue);
        break;
    }

    // Write the converted region back into the output buffer
    writeRegion(outputBuffer, width, bounds, convertedPixels);
  }

  // Encode the final raw buffer as a grayscale PNG
  const result = await sharp(outputBuffer, {
    raw: { width, height, channels: 1 },
  })
    .png()
    .toBuffer();

  return result;
}

/**
 * Extracts a rectangular region from a flat row-major single-channel pixel buffer.
 */
function extractRegion(
  buffer: Buffer,
  fullWidth: number,
  bounds: { left: number; top: number; width: number; height: number },
): Buffer {
  const region = Buffer.alloc(bounds.width * bounds.height);
  for (let y = 0; y < bounds.height; y++) {
    const srcOffset = (bounds.top + y) * fullWidth + bounds.left;
    const dstOffset = y * bounds.width;
    buffer.copy(region, dstOffset, srcOffset, srcOffset + bounds.width);
  }
  return region;
}

/**
 * Writes a rectangular region back into a flat row-major single-channel pixel buffer.
 */
function writeRegion(
  buffer: Buffer,
  fullWidth: number,
  bounds: { left: number; top: number; width: number; height: number },
  regionPixels: Buffer,
): void {
  for (let y = 0; y < bounds.height; y++) {
    const srcOffset = y * bounds.width;
    const dstOffset = (bounds.top + y) * fullWidth + bounds.left;
    regionPixels.copy(buffer, dstOffset, srcOffset, srcOffset + bounds.width);
  }
}

/**
 * Computes a stable, deterministic hash of the given data for use as the
 * render cache's `dataHash`. Uses SHA-256 hex digest.
 */
export function computeDataHash(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Stores the converted image in render_cache (upsert). On failure, leaves
 * any existing cache row untouched and logs the error (Requirement 5.7).
 *
 * @returns true on success, false on failure.
 */
export async function persistRenderCache(
  db: DbClient,
  dashboardId: number,
  imageData: Buffer,
  dataHash: string,
  logger?: { error: (msg: string, err?: unknown) => void },
): Promise<boolean> {
  try {
    const generatedAt = new Date().toISOString();

    // Check if a row exists
    const existing = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashboardId),
    });

    if (existing) {
      await db
        .update(schema.renderCache)
        .set({ imageData, dataHash, generatedAt })
        .where(eq(schema.renderCache.dashboardId, dashboardId));
    } else {
      await db.insert(schema.renderCache).values({
        dashboardId,
        imageData,
        dataHash,
        generatedAt,
      });
    }

    return true;
  } catch (err) {
    logger?.error(`Failed to persist render cache for dashboard ${dashboardId}`, err);
    return false;
  }
}

/**
 * Full render-and-cache pipeline: takes a raw screenshot, applies the
 * monochrome conversion (if needed), and persists the result.
 *
 * This is the main entry point called after the render container returns a
 * screenshot. It reads the dashboard's config and widget assignments from the
 * DB to determine the slot conversion settings.
 *
 * @returns The final image buffer, or null if the pipeline fails.
 */
export async function processAndCacheRender(
  db: DbClient,
  dashboardId: number,
  screenshotPng: Buffer,
  logger?: { error: (msg: string, err?: unknown) => void },
): Promise<Buffer | null> {
  try {
    // Fetch dashboard info
    const dashboard = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });

    if (!dashboard) {
      logger?.error(`Dashboard ${dashboardId} not found during render pipeline`);
      return null;
    }

    // Fetch widget slot assignments
    const assignments = await db.query.dashboardWidgets.findMany({
      where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
    });

    // Fetch widgets to get their conversion mode configs
    const widgetIds = assignments.map((a) => a.widgetId);
    const widgetRows =
      widgetIds.length > 0
        ? await db.query.widgets.findMany({
            where: (widgets, { inArray }) => inArray(widgets.id, widgetIds),
          })
        : [];

    const widgetMap = new Map(widgetRows.map((w) => [w.id, w]));

    // Build slot conversion configs from widget configs
    const slotConfigs: SlotConversionConfig[] = [];
    for (const assignment of assignments) {
      const widget = widgetMap.get(assignment.widgetId);
      if (!widget) continue;

      let config: Record<string, unknown> = {};
      try {
        config = JSON.parse(widget.config) as Record<string, unknown>;
      } catch {
        // Default config
      }

      const conversionMode: ConversionMode = normalizeConversionMode(config.conversionMode);
      const thresholdValue =
        typeof config.thresholdValue === 'number' ? config.thresholdValue : 128;

      slotConfigs.push({
        slotIndex: assignment.slotIndex,
        conversionMode,
        thresholdValue,
      });
    }

    // Apply the conversion pipeline
    const finalImage = await applyConversionPipeline(
      screenshotPng,
      dashboard.layoutTemplate as LayoutTemplateKey,
      dashboard.resolutionWidth,
      dashboard.resolutionHeight,
      dashboard.colorMode,
      slotConfigs,
    );

    // Compute data hash and persist
    const dataHash = computeDataHash(finalImage);
    const persisted = await persistRenderCache(db, dashboardId, finalImage, dataHash, logger);

    if (!persisted) {
      return null;
    }

    return finalImage;
  } catch (err) {
    logger?.error(`Render pipeline failed for dashboard ${dashboardId}`, err);
    return null;
  }
}
