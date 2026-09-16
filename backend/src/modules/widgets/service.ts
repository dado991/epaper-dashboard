import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider, getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import { classifyDataSource } from './dataSource.js';
export { classifyDataSource, type WidgetDataSource } from './dataSource.js';
import { copyImage, deleteImage, storeImage } from './imageStore.js';
import { validateImage } from './imageValidation.js';
import { recordEvent } from '../events/recorder.js';
import type { Logger } from '../../logger.js';
import type { RenderFetcher } from '../render/dashboardRenderer.js';
import { applyConversionToPng, normalizeConversionMode } from '../render/conversion.js';

/** Widget preview canvas size in device pixels. */
export interface PreviewSize {
  width: number;
  height: number;
}

/** The default (small) widget preview size used for most widget types. */
export const DEFAULT_PREVIEW_SIZE: PreviewSize = { width: 400, height: 300 };

/**
 * A larger landscape preview used for widgets whose layout is designed to fill
 * a big slot. Matches the reTerminal E1001's 800×480 panel so the preview shows
 * the layout at its intended proportions instead of squeezing it into 400×300.
 */
export const LARGE_PREVIEW_SIZE: PreviewSize = { width: 800, height: 480 };

/**
 * Chooses the preview canvas size for a widget from its type and config. The
 * weather widget's `detailed-panel` layout is meant for large slots, so it
 * previews at {@link LARGE_PREVIEW_SIZE}; everything else uses the default.
 */
export function getWidgetPreviewSize(widgetType: string, config: unknown): PreviewSize {
  if (widgetType === 'weather') {
    const cfg = (config ?? {}) as Record<string, unknown>;
    if (cfg.layoutStyle === 'detailed-panel') {
      return LARGE_PREVIEW_SIZE;
    }
  }
  return DEFAULT_PREVIEW_SIZE;
}

/**
 * Extracts the conversion mode and threshold value from a widget config object
 * so a preview screenshot can be quantized the same way the widget will appear
 * on the e-paper panel. Unknown/missing modes default to 'dither'.
 */
function getConversionSettings(config: unknown): {
  mode: ReturnType<typeof normalizeConversionMode>;
  thresholdValue: number;
} {
  const cfg = (config ?? {}) as Record<string, unknown>;
  return {
    mode: normalizeConversionMode(cfg.conversionMode),
    thresholdValue: typeof cfg.thresholdValue === 'number' ? cfg.thresholdValue : 128,
  };
}

/**
 * Applies the widget's configured conversion to a preview screenshot so the
 * preview matches the e-paper appearance. Falls back to the original bytes if
 * the screenshot can't be decoded/converted (e.g. an unexpected non-image
 * response), so preview generation never fails solely due to conversion.
 */
async function convertPreviewSafely(screenshot: Buffer, config: unknown): Promise<Buffer> {
  const { mode, thresholdValue } = getConversionSettings(config);
  if (mode === 'none') return screenshot;
  try {
    return await applyConversionToPng(screenshot, mode, thresholdValue);
  } catch (err) {
    imageDownloadLogger?.warn?.(
      { err, mode },
      'Widget preview conversion failed; using unconverted screenshot',
    );
    return screenshot;
  }
}

/** Module-level logger for image download operations. Set via setImageDownloadLogger(). */
let imageDownloadLogger: Logger | undefined;

/**
 * Sets the child logger used by background image download operations.
 * Should be called at startup with a Pino child logger carrying `{ module: 'image-download' }`.
 */
export function setImageDownloadLogger(logger: Logger): void {
  imageDownloadLogger = logger;
}

export interface CreateWidgetInput {
  name: string;
  type: string;
  config: unknown;
  refreshIntervalSeconds?: number;
}

/**
 * Determines whether a static_image widget with url mode needs a background download.
 */
function needsUrlDownload(type: string, config: unknown): boolean {
  if (type !== 'static_image') return false;
  const cfg = (config ?? {}) as Record<string, unknown>;
  return cfg.imageSourceMode === 'url' && typeof cfg.sourceUrl === 'string' && cfg.sourceUrl.length > 0;
}

/**
 * Returns the sourceUrl from a static_image widget config, or undefined.
 */
function getSourceUrl(config: unknown): string | undefined {
  const cfg = (config ?? {}) as Record<string, unknown>;
  return typeof cfg.sourceUrl === 'string' ? cfg.sourceUrl : undefined;
}

/**
 * Downloads, validates, and stores an image for a static_image widget in url mode.
 * On success: updates config.src, lastDataJson, lastFetchStatus='ok', lastFetchedAt.
 * On failure: sets lastFetchStatus='error', preserves existing image.
 *
 * Returns a promise so callers can await completion (used by
 * regenerateWidgetPreview's sequential pipeline).
 */
export async function downloadWidgetImage(db: DbClient, widgetId: number, sourceUrl: string): Promise<void> {
  const log = imageDownloadLogger ?? {
    debug: console.log,
    info: console.log,
    warn: console.warn,
    error: console.error,
  } as unknown as Logger;

  log.debug({ widgetId, sourceUrl }, 'Starting download');
  try {
    const response = await fetch(sourceUrl, {
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    log.debug({ widgetId, bytes: buffer.length }, 'Downloaded');

    // Validate image (size + magic bytes)
    const mimeType = await validateImage(buffer);
    log.debug({ widgetId, mimeType }, 'Validated');

    // Get the current widget row to find existing image path
    const currentRow = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widgetId),
    });
    if (!currentRow) {
      log.warn({ widgetId }, 'Widget not found in DB, aborting');
      return;
    }

    const currentConfig = JSON.parse(currentRow.config) as Record<string, unknown>;
    const previousPath = typeof currentConfig.src === 'string' ? currentConfig.src : undefined;

    // Store the image
    const newPath = await storeImage(widgetId, buffer, mimeType, previousPath);
    log.debug({ widgetId, path: newPath }, 'Stored image');

    // Update widget: set src in config and status to 'ok'
    currentConfig.src = newPath;

    // Also persist lastDataJson so the dashboard render has data available
    const dataJson = JSON.stringify({ src: newPath, alt: (currentConfig.alt as string) ?? '' });

    await db
      .update(schema.widgets)
      .set({
        config: JSON.stringify(currentConfig),
        lastDataJson: dataJson,
        lastFetchStatus: 'ok',
        lastFetchedAt: new Date().toISOString(),
      })
      .where(eq(schema.widgets.id, widgetId));

    log.debug({ widgetId, src: newPath }, 'Download complete');
  } catch (err) {
    log.error({ widgetId, err }, 'Download FAILED');
    // On failure: set status to 'error', preserve existing image
    await db
      .update(schema.widgets)
      .set({
        lastFetchStatus: 'error',
      })
      .where(eq(schema.widgets.id, widgetId))
      .catch(() => {
        // If even the error status update fails (e.g. widget deleted), ignore
      });
  }
}

/**
 * Fire-and-forget wrapper around downloadWidgetImage for backward compatibility.
 * Schedules the download on the next microtask and returns immediately.
 */
export function triggerBackgroundDownload(db: DbClient, widgetId: number, sourceUrl: string): void {
  setImmediate(() => {
    downloadWidgetImage(db, widgetId, sourceUrl).catch(() => {
      // Errors already handled inside downloadWidgetImage
    });
  });
}

/**
 * Options for widget preview rendering, passed through from route registration.
 * The fetcher calls the render service's POST /render endpoint to take a
 * screenshot of the internal widget-preview HTML page.
 */
export interface WidgetPreviewRendererOptions {
  internalRenderBaseUrl: string;
  fetcher: RenderFetcher;
}

/**
 * Module-level in-flight guard for persisted widget preview regeneration.
 * Keyed by widgetId — concurrent regenerate calls for the same widget join
 * the existing promise rather than starting a duplicate render.
 * Independent of the DashboardRenderer's in-flight guard (Requirement 4.6).
 */
const regenerateInFlight = new Map<number, Promise<void>>();

/** Exposed for testing: clear the in-flight guard state. */
export function _clearRegenerateInFlight(): void {
  regenerateInFlight.clear();
}

/** Exposed for testing: returns the in-flight promise for a given widgetId, or undefined. */
export function _getRegenerateInFlight(widgetId: number): Promise<void> | undefined {
  return regenerateInFlight.get(widgetId);
}

/**
 * Regenerates a widget's persisted preview (Requirement 4.2, 4.3).
 *
 * Sequential pipeline triggered by Save:
 * 1. For `static_image` widgets in `url` Image_Source_Mode, awaits the
 *    download+validate+store step FIRST (Requirement 4.4).
 * 2. Then renders a 400×300 screenshot via the render service, targeting
 *    `/internal/widget-preview/:id`, and upserts the result into
 *    `widget_previews`.
 *
 * Guarded by an in-flight Map<widgetId, Promise> independent of the
 * dashboard renderer (Requirement 4.5, 4.6). Fire-and-forget from the
 * caller's perspective — errors are logged silently.
 */
export function regenerateWidgetPreview(
  db: DbClient,
  widgetId: number,
  widgetType: string,
  config: unknown,
  options: WidgetPreviewRendererOptions,
): void {
  // In-flight guard: join existing promise if one is in progress
  const existing = regenerateInFlight.get(widgetId);
  if (existing) {
    // Already running — nothing to do; the caller is fire-and-forget anyway
    return;
  }

  const promise = doRegenerateWidgetPreview(db, widgetId, widgetType, config, options).finally(() => {
    regenerateInFlight.delete(widgetId);
  });

  regenerateInFlight.set(widgetId, promise);
}

async function doRegenerateWidgetPreview(
  db: DbClient,
  widgetId: number,
  widgetType: string,
  config: unknown,
  options: WidgetPreviewRendererOptions,
): Promise<void> {
  const log = imageDownloadLogger ?? {
    debug: console.log,
    info: console.log,
    warn: console.warn,
    error: console.error,
  } as unknown as Logger;

  try {
    // Step 1: For static_image/url mode, sequentially download first (Req 4.4)
    if (needsUrlDownload(widgetType, config)) {
      const sourceUrl = getSourceUrl(config);
      if (sourceUrl) {
        await downloadWidgetImage(db, widgetId, sourceUrl);
      }
    }

    // Step 2: Render the preview via the render service. Size can depend on the
    // config (e.g. the weather 'detailed-panel' layout previews larger); pass
    // it to the render-target so its HTML canvas matches the screenshot.
    const { width, height } = getWidgetPreviewSize(widgetType, config);
    const previewUrl =
      `${options.internalRenderBaseUrl}/internal/widget-preview/${widgetId}?w=${width}&h=${height}`;
    const screenshot = await options.fetcher(previewUrl, width, height);

    // Step 2b: Apply the widget's configured conversion so the persisted
    // preview matches the e-paper appearance (Requirement: preview reflects
    // the selected quantization). 'none' passes the image through unchanged.
    const converted = await convertPreviewSafely(screenshot, config);

    // Step 3: Upsert the preview into the database
    await db
      .insert(schema.widgetPreviews)
      .values({
        widgetId,
        imageData: converted,
        generatedAt: new Date().toISOString(),
      })
      .onConflictDoUpdate({
        target: schema.widgetPreviews.widgetId,
        set: {
          imageData: converted,
          generatedAt: new Date().toISOString(),
        },
      });

    log.debug({ widgetId }, 'Widget preview regenerated');
  } catch (err) {
    log.error({ widgetId, err }, 'Widget preview regeneration failed');
    // Fire-and-forget: failure is silent to the caller
  }
}

export interface UpdateWidgetInput {
  name?: string;
  type?: string;
  config?: unknown;
  refreshIntervalSeconds?: number;
}

// ---------------------------------------------------------------------------
// generateWidgetPreview — ephemeral "Generate Preview" pathway (Req 3.3–3.5, 4.5, 4.6)
// ---------------------------------------------------------------------------

/**
 * Module-level in-flight guard for generateWidgetPreview.
 * SEPARATE Map instance from regenerateWidgetPreview's guard so the two
 * pathways can never coalesce with each other (Requirement 4.6).
 */
const generatePreviewInFlight = new Map<number, Promise<Buffer>>();

/** Exposed for testing: clear the generate-preview in-flight guard state. */
export function _clearGeneratePreviewInFlight(): void {
  generatePreviewInFlight.clear();
}

/**
 * Renders a widget using an override (possibly unsaved) config, live-fetching
 * provider data, and returns the resulting 400×300 PNG screenshot bytes.
 *
 * - Always live-fetches via `/internal/widget-preview/:id?config=<encoded>`.
 * - NEVER writes to `widget_previews` (Requirement 3.5).
 * - Uses its own in-flight guard keyed by widgetId so that concurrent calls
 *   coalesce (Requirement 4.5) but remain independent of the persisted-preview
 *   pathway (Requirement 4.6).
 */
export function generateWidgetPreview(
  widgetId: number,
  _widgetType: string,
  overrideConfig: unknown,
  _ctx: ProviderContext,
  options: WidgetPreviewRendererOptions,
): Promise<Buffer> {
  const existing = generatePreviewInFlight.get(widgetId);
  if (existing) return existing;

  const work = (async (): Promise<Buffer> => {
    // The preview size can depend on the (possibly unsaved) config — e.g. the
    // weather widget's 'detailed-panel' layout previews larger. The size is
    // passed to the render-target so its HTML canvas matches the screenshot.
    const { width, height } = getWidgetPreviewSize(_widgetType, overrideConfig);

    // Build the internal preview URL with the config override as a query param
    const configJson = JSON.stringify(overrideConfig);
    const previewUrl =
      `${options.internalRenderBaseUrl}/internal/widget-preview/${widgetId}` +
      `?config=${encodeURIComponent(configJson)}&w=${width}&h=${height}`;

    const screenshot = await options.fetcher(previewUrl, width, height);

    // Apply the conversion selected in the (possibly unsaved) override config
    // so the live preview reflects the e-paper appearance. 'none' passes the
    // image through unchanged.
    return convertPreviewSafely(screenshot, overrideConfig);
  })();

  // Store and clean up in-flight guard on completion (success or failure)
  const guarded = work.finally(() => {
    generatePreviewInFlight.delete(widgetId);
  });
  generatePreviewInFlight.set(widgetId, guarded);

  return guarded;
}

export class WidgetTypeNotFoundError extends Error {
  constructor(type: string) {
    super(`Unknown widget type: ${type}. Available types: ${getRegisteredTypes().join(', ')}`);
    this.name = 'WidgetTypeNotFoundError';
  }
}

export class WidgetNotFoundError extends Error {
  constructor(id: number) {
    super(`Widget not found: ${id}`);
    this.name = 'WidgetNotFoundError';
  }
}

/**
 * Thrown when a manual data refresh is requested for a widget that has no
 * fetch interval (refresh interval 0 — e.g. static_text or upload-mode
 * static_image). Such widgets carry no external data to fetch.
 */
export class WidgetNotRefreshableError extends Error {
  constructor(id: number, type: string) {
    super(`Widget ${id} [${type}] has no fetch interval and cannot be refreshed`);
    this.name = 'WidgetNotRefreshableError';
  }
}

export class WidgetInUseError extends Error {
  /** IDs of dashboards that still reference this widget. */
  readonly dashboardIds: number[];
  constructor(dashboardIds: number[]) {
    super('Widget is still in use by one or more dashboards');
    this.name = 'WidgetInUseError';
    this.dashboardIds = dashboardIds;
  }
}

/**
 * Determines whether a widget should have its refresh interval forced to zero.
 * Static widgets never need scheduler-driven refreshes. Derived from
 * {@link classifyDataSource} so there is exactly one static-ness rule.
 */
function shouldForceZeroInterval(type: string, config: unknown): boolean {
  return classifyDataSource(type, config) === 'static';
}

/**
 * Creates a new widget, validating that the type is registered in the
 * provider registry.
 */
export async function createWidget(
  db: DbClient,
  input: CreateWidgetInput,
  previewOptions?: WidgetPreviewRendererOptions,
) {
  if (!getProvider(input.type)) {
    throw new WidgetTypeNotFoundError(input.type);
  }

  // Enforce zero refresh interval for static widgets (Req 1.2, 1.3)
  const refreshIntervalSeconds = shouldForceZeroInterval(input.type, input.config)
    ? 0
    : (input.refreshIntervalSeconds ?? 10800);

  // Determine initial fetch status: 'fetching' for url-mode static_image (Req 5.1),
  // 'pending' otherwise until the first provider fetch. Static widgets stay
  // 'pending' internally; the GUI keys off `dataSource` (not this status) to
  // avoid showing them a fetch state that will never change.
  const isUrlDownload = needsUrlDownload(input.type, input.config);
  const now = new Date().toISOString();

  const [inserted] = await db
    .insert(schema.widgets)
    .values({
      name: input.name,
      type: input.type,
      config: JSON.stringify(input.config ?? {}),
      refreshIntervalSeconds,
      lastFetchStatus: isUrlDownload ? 'fetching' : 'pending',
      lastFetchedAt: isUrlDownload ? now : undefined,
    })
    .returning();

  const widget = { ...formatWidget(inserted!), previewGeneratedAt: null as string | null };

  recordEvent(db, {
    type: 'widget-created',
    description: `Widget created: id ${inserted!.id} (${inserted!.name}) [${inserted!.type}]`,
    widgetId: inserted!.id,
  });

  // Fire-and-forget: regenerate widget preview (sequential download + preview render)
  // Replaces the old separate triggerBackgroundDownload + triggerPreviewGeneration calls
  if (previewOptions) {
    regenerateWidgetPreview(db, inserted!.id, input.type, input.config ?? {}, previewOptions);
  } else if (isUrlDownload) {
    // If no preview options (no render infrastructure), still download the image
    const sourceUrl = getSourceUrl(input.config)!;
    triggerBackgroundDownload(db, inserted!.id, sourceUrl);
  }

  return widget;
}

/**
 * Lists all widgets, including the preview generation timestamp for
 * cache-busting on the frontend.
 */
export async function listWidgets(db: DbClient) {
  const rows = await db
    .select({
      widget: schema.widgets,
      previewGeneratedAt: schema.widgetPreviews.generatedAt,
    })
    .from(schema.widgets)
    .leftJoin(schema.widgetPreviews, eq(schema.widgets.id, schema.widgetPreviews.widgetId));

  return rows.map((r) => ({
    ...formatWidget(r.widget),
    previewGeneratedAt: r.previewGeneratedAt ?? null,
  }));
}

/**
 * Gets a single widget by ID, including the preview generation timestamp.
 */
export async function getWidget(db: DbClient, id: number) {
  const rows = await db
    .select({
      widget: schema.widgets,
      previewGeneratedAt: schema.widgetPreviews.generatedAt,
    })
    .from(schema.widgets)
    .leftJoin(schema.widgetPreviews, eq(schema.widgets.id, schema.widgetPreviews.widgetId))
    .where(eq(schema.widgets.id, id));

  if (rows.length === 0) {
    throw new WidgetNotFoundError(id);
  }
  const row = rows[0]!;
  return {
    ...formatWidget(row.widget),
    previewGeneratedAt: row.previewGeneratedAt ?? null,
  };
}

/**
 * Updates an existing widget.
 */
export async function updateWidget(
  db: DbClient,
  id: number,
  input: UpdateWidgetInput,
  previewOptions?: WidgetPreviewRendererOptions,
) {
  // Validate type if provided
  if (input.type !== undefined && !getProvider(input.type)) {
    throw new WidgetTypeNotFoundError(input.type);
  }

  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  const updates: Record<string, unknown> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.type !== undefined) updates.type = input.type;
  if (input.config !== undefined) {
    // For static_image widgets, preserve system-managed fields (src) that the
    // frontend doesn't send back. The upload/download handlers set these.
    const newConfig = input.config as Record<string, unknown>;
    const existingConfig = JSON.parse(existing.config) as Record<string, unknown>;
    if ((input.type ?? existing.type) === 'static_image' && existingConfig.src && newConfig.src === undefined) {
      newConfig.src = existingConfig.src;
    }
    updates.config = JSON.stringify(newConfig);
  }
  if (input.refreshIntervalSeconds !== undefined) updates.refreshIntervalSeconds = input.refreshIntervalSeconds;

  // Enforce zero refresh interval for static widgets (Req 1.2, 1.3)
  const effectiveType = input.type ?? existing.type;
  const effectiveConfig = input.config ?? JSON.parse(existing.config);

  // Enforce zero refresh interval for static widgets (Req 1.2, 1.3)
  if (shouldForceZeroInterval(effectiveType, effectiveConfig)) {
    updates.refreshIntervalSeconds = 0;
  }

  // Detect if we need a background URL download (Req 5.1, 5.5)
  const isUrlDownload = needsUrlDownload(effectiveType, effectiveConfig);
  let shouldDownload = false;

  if (isUrlDownload) {
    const newSourceUrl = getSourceUrl(effectiveConfig);
    const oldConfig = JSON.parse(existing.config) as Record<string, unknown>;
    const oldSourceUrl = getSourceUrl(oldConfig);
    const oldMode = oldConfig.imageSourceMode;

    // Trigger download if: URL changed, mode switched to 'url', or local
    // cached file is missing (e.g. after container recreation) (Req 5.5)
    const hasLocalCopy = typeof oldConfig.src === 'string' && oldConfig.src.length > 0;
    if (newSourceUrl !== oldSourceUrl || oldMode !== 'url' || !hasLocalCopy) {
      shouldDownload = true;
      const now = new Date().toISOString();
      updates.lastFetchStatus = 'fetching';
      updates.lastFetchedAt = now;
    }
  }

  if (Object.keys(updates).length === 0) {
    // Look up existing preview timestamp for consistent response shape
    const preview = await db.query.widgetPreviews.findFirst({
      where: eq(schema.widgetPreviews.widgetId, id),
    });
    return { ...formatWidget(existing), previewGeneratedAt: preview?.generatedAt ?? null };
  }

  const [updated] = await db
    .update(schema.widgets)
    .set(updates)
    .where(eq(schema.widgets.id, id))
    .returning();

  // Look up existing preview timestamp (new preview is generated async)
  const preview = await db.query.widgetPreviews.findFirst({
    where: eq(schema.widgetPreviews.widgetId, id),
  });
  const widget = { ...formatWidget(updated!), previewGeneratedAt: preview?.generatedAt ?? null };

  recordEvent(db, {
    type: 'widget-updated',
    description: `Widget updated: id ${updated!.id} (${updated!.name}) [${updated!.type}]`,
    widgetId: updated!.id,
  });

  // Fire-and-forget: regenerate widget preview (sequential download + preview render)
  // Replaces the old separate triggerBackgroundDownload + triggerPreviewGeneration calls
  if (previewOptions) {
    regenerateWidgetPreview(db, id, effectiveType, effectiveConfig, previewOptions);
  } else if (shouldDownload) {
    // If no preview options (no render infrastructure), still download the image
    const sourceUrl = getSourceUrl(effectiveConfig)!;
    triggerBackgroundDownload(db, id, sourceUrl);
  }

  return widget;
}

/**
 * Deletes a widget by ID. Removes any stored image file from disk before
 * deleting the database row.
 */
export async function deleteWidget(db: DbClient, id: number) {
  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  // Refuse deletion if the widget is still assigned to any dashboard slot.
  // dashboard_widgets.widget_id is a FK without cascade, so deleting the row
  // would raise a raw "FOREIGN KEY constraint failed" error surfaced as a
  // generic HTTP 500. Fail fast with a typed error (mapped to 409) instead,
  // leaving the widget and its image untouched (clean no-op on the in-use path).
  const references = await db.query.dashboardWidgets.findMany({
    where: eq(schema.dashboardWidgets.widgetId, id),
  });
  if (references.length > 0) {
    throw new WidgetInUseError([...new Set(references.map((r) => r.dashboardId))]);
  }

  // Remove stored image from disk if present (Req 4.7)
  const config = JSON.parse(existing.config) as Record<string, unknown>;
  if (typeof config.src === 'string' && config.src.length > 0) {
    await deleteImage(config.src);
  }

  await db.delete(schema.widgets).where(eq(schema.widgets.id, id));

  recordEvent(db, {
    type: 'widget-deleted',
    description: `Widget deleted: id ${id} (${existing.name}) [${existing.type}]`,
    widgetId: id,
  });
}

/**
 * Clones an existing widget, creating an independent copy.
 *
 * - Copies name (with " (copy)" suffix), type, config, refreshIntervalSeconds.
 * - Resets transient fields (lastFetchedAt, lastDataJson, lastFetchStatus).
 * - For static_image widgets with a stored image file, copies the file on disk
 *   to `<newWidgetId>.<ext>` and updates config.src.
 * - Triggers preview regeneration if render infrastructure is available.
 */
export async function cloneWidget(
  db: DbClient,
  id: number,
  previewOptions?: WidgetPreviewRendererOptions,
) {
  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  const config = JSON.parse(existing.config) as Record<string, unknown>;

  const [inserted] = await db
    .insert(schema.widgets)
    .values({
      name: `${existing.name} (copy)`,
      type: existing.type,
      config: existing.config, // will be overwritten below if image is copied
      refreshIntervalSeconds: existing.refreshIntervalSeconds,
    })
    .returning();

  const newId = inserted!.id;

  recordEvent(db, {
    type: 'widget-created',
    description: `Widget created: id ${newId} (${inserted!.name}) [${inserted!.type}]`,
    widgetId: newId,
  });

  // Copy the stored image file if present (static_image widgets)
  if (typeof config.src === 'string' && config.src.length > 0) {
    const newPath = await copyImage(config.src, newId);
    if (newPath) {
      config.src = newPath;
      await db
        .update(schema.widgets)
        .set({ config: JSON.stringify(config) })
        .where(eq(schema.widgets.id, newId));
    }
  }

  // Fire-and-forget: regenerate preview for the clone
  if (previewOptions) {
    regenerateWidgetPreview(db, newId, existing.type, config, previewOptions);
  }

  return getWidget(db, newId);
}

/**
 * Runs the widget's provider `fetch` and returns the resolved data. Used by
 * the preview-data debug endpoint.
 */
export async function previewWidgetData(db: DbClient, id: number, ctx: ProviderContext) {
  const widget = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!widget) {
    throw new WidgetNotFoundError(id);
  }

  const provider = getProvider(widget.type);
  if (!provider) {
    throw new WidgetTypeNotFoundError(widget.type);
  }

  const config = JSON.parse(widget.config);
  const data = await provider.fetch(config, ctx);
  return data;
}

/**
 * Manually refreshes a widget's data on demand: runs the provider `fetch` and
 * **persists** the result (unlike {@link previewWidgetData}, which only returns
 * it). This mirrors the scheduler-driven refresh in
 * `DashboardRenderer.fetchWidgetData` so a subsequent render reuses the freshly
 * cached data instead of re-fetching.
 *
 * On success: updates `lastDataJson`, `lastFetchedAt`, `lastFetchStatus = 'ok'`.
 * On failure: preserves `lastDataJson`, updates `lastFetchedAt`, sets
 *             `lastFetchStatus = 'error'`, and rethrows so the caller can
 *             surface the failure.
 *
 * Static widgets (refresh interval 0, e.g. static_text or upload-mode
 * static_image) have no external data to fetch and are rejected with
 * {@link WidgetNotRefreshableError}.
 *
 * Returns the updated widget in the standard API shape.
 */
export async function refreshWidgetData(db: DbClient, id: number, ctx: ProviderContext) {
  const widget = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!widget) {
    throw new WidgetNotFoundError(id);
  }

  const provider = getProvider(widget.type);
  if (!provider) {
    throw new WidgetTypeNotFoundError(widget.type);
  }

  let config: unknown;
  try {
    config = JSON.parse(widget.config);
  } catch {
    config = {};
  }

  // Static widgets carry nothing external to fetch and cannot be refreshed.
  if (classifyDataSource(widget.type, config) === 'static') {
    throw new WidgetNotRefreshableError(id, widget.type);
  }

  const now = new Date().toISOString();

  try {
    const data = await provider.fetch(config, ctx);

    await db
      .update(schema.widgets)
      .set({
        lastDataJson: JSON.stringify(data),
        lastFetchedAt: now,
        lastFetchStatus: 'ok',
      })
      .where(eq(schema.widgets.id, id));

    recordEvent(db, {
      type: 'widget-fetch-success',
      description: `Widget fetch ok (manual): id ${widget.id} (${widget.name}) [${widget.type}]`,
      widgetId: widget.id,
    });
  } catch (err) {
    // Preserve last-good data; only update timestamp + error status.
    await db
      .update(schema.widgets)
      .set({
        lastFetchedAt: now,
        lastFetchStatus: 'error',
      })
      .where(eq(schema.widgets.id, id));

    recordEvent(db, {
      type: 'widget-fetch-error',
      description: `Widget fetch failed (manual): id ${widget.id} (${widget.name}) [${widget.type}] — ${String(err).slice(0, 200)}`,
      widgetId: widget.id,
    });

    throw err;
  }

  return getWidget(db, id);
}

/**
 * Format a DB row into a clean API response object, parsing JSON fields.
 */
function formatWidget(row: typeof schema.widgets.$inferSelect) {
  const config = JSON.parse(row.config);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config,
    refreshIntervalMinutes: Math.round(row.refreshIntervalSeconds / 60),
    // Single source of truth for the static/live distinction (see
    // classifyDataSource). The GUI branches on this rather than re-deriving it.
    dataSource: classifyDataSource(row.type, config),
    lastFetchedAt: row.lastFetchedAt,
    lastDataJson: row.lastDataJson ? JSON.parse(row.lastDataJson) : null,
    lastFetchStatus: row.lastFetchStatus,
  };
}
