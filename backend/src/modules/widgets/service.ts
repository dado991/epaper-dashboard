import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider, getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import { computeContentHash } from '../scheduler/contentHash.js';
import { deleteImage, storeImage } from './imageStore.js';
import { validateImage } from './imageValidation.js';
import type { RenderQueue } from '../render/renderQueue.js';
import { renderWidgetPreviewHtml } from '../render/templateEngine.js';
import type { Logger } from '../../logger.js';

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
 * Fires a background image download for a static_image widget with url mode.
 * Downloads the image, validates it, stores it, and updates the DB.
 * On failure, sets lastFetchStatus to 'error' and preserves existing image.
 */
export function triggerBackgroundDownload(db: DbClient, widgetId: number, sourceUrl: string): void {
  const log = imageDownloadLogger ?? {
    debug: console.log,
    info: console.log,
    warn: console.warn,
    error: console.error,
  } as unknown as Logger;

  log.debug({ widgetId, sourceUrl }, 'Starting download');
  setImmediate(async () => {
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
  });
}

/**
 * Options for preview generation, passed through from route registration.
 */
export interface PreviewGenerationOptions {
  renderQueue: RenderQueue;
  internalRenderBaseUrl: string;
}

/**
 * Fires a background preview generation for a widget. Renders the widget's
 * current HTML at 400×300 via the render queue, then upserts the screenshot
 * into the widgetPreviews table. Fire-and-forget: errors are logged silently.
 */
export function triggerPreviewGeneration(
  db: DbClient,
  widgetId: number,
  widgetType: string,
  config: unknown,
  ctx: ProviderContext,
  options: PreviewGenerationOptions,
): void {
  setImmediate(async () => {
    try {
      const provider = getProvider(widgetType);
      if (!provider) return;

      // Fetch current data for the widget
      let data: unknown = null;
      try {
        data = await provider.fetch(config, ctx);
      } catch {
        // If fetch fails, try rendering with null data
      }

      // The internal endpoint will serve the preview HTML for screenshotting
      const previewUrl = `${options.internalRenderBaseUrl}/internal/widget-preview/${widgetId}`;

      const result = await options.renderQueue.enqueue({
        dashboardId: -widgetId, // Use negative ID to avoid collisions with dashboard renders
        url: previewUrl,
        width: 400,
        height: 300,
      });

      // Upsert the preview into the database
      await db
        .insert(schema.widgetPreviews)
        .values({
          widgetId,
          imageData: result.screenshot,
          generatedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: schema.widgetPreviews.widgetId,
          set: {
            imageData: result.screenshot,
            generatedAt: new Date().toISOString(),
          },
        });
    } catch {
      // Preview generation is fire-and-forget; failure is silent
    }
  });
}

export interface UpdateWidgetInput {
  name?: string;
  type?: string;
  config?: unknown;
  refreshIntervalSeconds?: number;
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
 * Determines whether a widget should have its refresh interval forced to zero.
 * Static widgets (static_text, or static_image in upload mode) never need
 * scheduler-driven refreshes.
 */
function shouldForceZeroInterval(type: string, config: unknown): boolean {
  if (type === 'static_text') return true;
  if (type === 'static_image') {
    const cfg = (config ?? {}) as Record<string, unknown>;
    return cfg.imageSourceMode === 'upload';
  }
  return false;
}

/**
 * Creates a new widget, validating that the type is registered in the
 * provider registry.
 */
export async function createWidget(
  db: DbClient,
  input: CreateWidgetInput,
  previewOptions?: { preview: PreviewGenerationOptions; ctx: ProviderContext },
) {
  if (!getProvider(input.type)) {
    throw new WidgetTypeNotFoundError(input.type);
  }

  // Enforce zero refresh interval for static widgets (Req 1.2, 1.3)
  const refreshIntervalSeconds = shouldForceZeroInterval(input.type, input.config)
    ? 0
    : (input.refreshIntervalSeconds ?? 10800);

  // Determine initial fetch status: 'fetching' for url-mode static_image (Req 5.1)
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

  // Fire background download for url-mode static_image (Req 5.1, 5.2, 5.3)
  if (isUrlDownload) {
    const sourceUrl = getSourceUrl(input.config)!;
    triggerBackgroundDownload(db, inserted!.id, sourceUrl);
  }

  // Fire-and-forget preview generation (Req 3.5)
  if (previewOptions) {
    triggerPreviewGeneration(
      db,
      inserted!.id,
      input.type,
      input.config ?? {},
      previewOptions.ctx,
      previewOptions.preview,
    );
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
  previewOptions?: { preview: PreviewGenerationOptions; ctx: ProviderContext },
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

  // Fire background download if URL changed or mode switched to url (Req 5.1, 5.2, 5.3, 5.5)
  if (shouldDownload) {
    const sourceUrl = getSourceUrl(effectiveConfig)!;
    triggerBackgroundDownload(db, id, sourceUrl);
  }

  // Fire-and-forget preview generation (Req 3.5)
  if (previewOptions) {
    triggerPreviewGeneration(
      db,
      id,
      effectiveType,
      effectiveConfig,
      previewOptions.ctx,
      previewOptions.preview,
    );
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

  // Remove stored image from disk if present (Req 4.7)
  const config = JSON.parse(existing.config) as Record<string, unknown>;
  if (typeof config.src === 'string' && config.src.length > 0) {
    await deleteImage(config.src);
  }

  await db.delete(schema.widgets).where(eq(schema.widgets.id, id));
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
 * Manually triggers a widget data refresh: fetches from the provider,
 * persists the result (with content-hash change detection), and returns
 * the updated widget. Returns `{ widget, dataChanged }` so the caller
 * can decide whether to trigger re-renders.
 */
export async function refreshWidgetData(
  db: DbClient,
  id: number,
  ctx: ProviderContext,
): Promise<{ widget: ReturnType<typeof formatWidget> & { previewGeneratedAt: string | null }; dataChanged: boolean }> {
  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  const provider = getProvider(existing.type);
  if (!provider) {
    throw new WidgetTypeNotFoundError(existing.type);
  }

  const config = JSON.parse(existing.config);
  const now = new Date();

  try {
    const data = await provider.fetch(config, ctx);

    // Compute content hash to detect changes
    const newHash = computeContentHash(data);
    const oldHash = existing.lastDataJson
      ? computeContentHash(JSON.parse(existing.lastDataJson))
      : null;
    const dataChanged = newHash !== oldHash;

    const updates: Record<string, unknown> = {
      lastFetchedAt: now.toISOString(),
      lastFetchStatus: 'ok',
    };
    if (dataChanged) {
      updates.lastDataJson = JSON.stringify(data);
    }

    const [updated] = await db
      .update(schema.widgets)
      .set(updates)
      .where(eq(schema.widgets.id, id))
      .returning();

    const preview = await db.query.widgetPreviews.findFirst({
      where: eq(schema.widgetPreviews.widgetId, id),
    });
    return { widget: { ...formatWidget(updated!), previewGeneratedAt: preview?.generatedAt ?? null }, dataChanged };
  } catch (err) {
    // Record failure but preserve existing data
    const [updated] = await db
      .update(schema.widgets)
      .set({
        lastFetchedAt: now.toISOString(),
        lastFetchStatus: 'error',
      })
      .where(eq(schema.widgets.id, id))
      .returning();

    const preview = await db.query.widgetPreviews.findFirst({
      where: eq(schema.widgetPreviews.widgetId, id),
    });
    return { widget: { ...formatWidget(updated!), previewGeneratedAt: preview?.generatedAt ?? null }, dataChanged: false };
  }
}

/**
 * Format a DB row into a clean API response object, parsing JSON fields.
 */
function formatWidget(row: typeof schema.widgets.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: JSON.parse(row.config),
    refreshIntervalMinutes: Math.round(row.refreshIntervalSeconds / 60),
    lastFetchedAt: row.lastFetchedAt,
    lastDataJson: row.lastDataJson ? JSON.parse(row.lastDataJson) : null,
    lastFetchStatus: row.lastFetchStatus,
  };
}
