import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider, getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import { classifyDataSource } from './dataSource.js';
import { providerHasDailyQuota } from './providers/index.js';
export { classifyDataSource, type WidgetDataSource } from './dataSource.js';
import { copyImage, deleteImage } from './imageStore.js';
import { downloadAndStoreImage } from './imageDownload.js';
import { bumpRevisionForWidget } from '../render/cacheInvalidation.js';
import { recordEvent } from '../events/recorder.js';
import type { Logger } from '../../logger.js';
import type { RenderFetcher } from '../render/dashboardRenderer.js';
import {
  PREVIEW_DEVICE_SMALL,
  PREVIEW_DEVICE_LARGE,
  convertForProfile,
  type DeviceRenderProfile,
} from '../render/pipeline.js';

/**
 * The size toggle offered by the widget edit page for the ephemeral "Generate
 * Preview" action: `small` → the 400×300 Generic_Preview_Device, `large` → the
 * 800×480 one. The persisted preview is always Small, so it has no toggle
 * (Req 9.4). No per-widget-type size override exists.
 */
export type PreviewSize = 'small' | 'large';

/** Maps a {@link PreviewSize} to its Generic_Preview_Device render profile. */
function previewProfile(size: PreviewSize): DeviceRenderProfile {
  return size === 'large' ? PREVIEW_DEVICE_LARGE : PREVIEW_DEVICE_SMALL;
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
  minFetchIntervalSeconds?: number;
}

/**
 * Determines whether a static_image widget with url mode needs a background download.
 */
function needsUrlDownload(type: string, config: unknown): boolean {
  if (type !== 'static_image') return false;
  const cfg = (config ?? {}) as Record<string, unknown>;
  return (
    cfg.imageSourceMode === 'url' && typeof cfg.sourceUrl === 'string' && cfg.sourceUrl.length > 0
  );
}

/**
 * Returns the sourceUrl from a static_image widget config, or undefined.
 */
function getSourceUrl(config: unknown): string | undefined {
  const cfg = (config ?? {}) as Record<string, unknown>;
  return typeof cfg.sourceUrl === 'string' ? cfg.sourceUrl : undefined;
}

/** `src|contentHash` of a widget's last stored image data, or null. */
function imageIdentity(lastDataJson: string | null): string | null {
  if (!lastDataJson) return null;
  try {
    const d = JSON.parse(lastDataJson) as { src?: unknown; contentHash?: unknown };
    return `${String(d.src)}|${String(d.contentHash)}`;
  } catch {
    return null;
  }
}

/**
 * Downloads, validates, and stores an image for a static_image widget in url
 * mode, used by the STANDALONE callers (create-time download,
 * {@link triggerBackgroundDownload}, {@link regenerateWidgetPreview}) that own
 * the widget's fetch bookkeeping themselves.
 *
 * The networked download/validate/store + `config.src` update is delegated to
 * {@link downloadAndStoreImage}; this wrapper additionally persists the fetch
 * status so a subsequent render has data available:
 *   On success: `lastDataJson` (with the stored src + content hash),
 *               `lastFetchStatus='ok'`, `lastFetchedAt`.
 *   On failure: `lastFetchStatus='error'`, preserving the existing image.
 *
 * NOTE: the render-time widgets fetch step (`fetchService.ts`) does NOT call
 * this wrapper. It calls the `static_image` provider's `fetch`, which runs
 * {@link downloadAndStoreImage} directly and returns `{ src, alt, contentHash }`;
 * the fetch step then owns the `lastDataJson` / status bookkeeping. This wrapper
 * exists only for the non-fetch-step call sites.
 *
 * Returns a promise so callers can await completion (used by
 * regenerateWidgetPreview's sequential pipeline).
 */
export async function downloadWidgetImage(
  db: DbClient,
  widgetId: number,
  sourceUrl: string,
): Promise<void> {
  const log =
    imageDownloadLogger ??
    ({
      debug: console.log,
      info: console.log,
      warn: console.warn,
      error: console.error,
    } as unknown as Logger);

  log.debug({ widgetId, sourceUrl }, 'Starting download');
  try {
    const { src, contentHash } = await downloadAndStoreImage(db, widgetId, sourceUrl, log);

    // Re-read the row after the network operation, immediately before writing
    // the new lastDataJson. The no-op decision (same bytes, e.g. name-only edit)
    // is based on this fresh identity, not a pre-download snapshot, so an
    // overlapping download that already changed the image cannot suppress a bump.
    const currentRow = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widgetId),
    });
    const previousIdentity = imageIdentity(currentRow?.lastDataJson ?? null);
    const alt =
      currentRow &&
      (() => {
        try {
          const cfg = JSON.parse(currentRow.config) as Record<string, unknown>;
          return typeof cfg.alt === 'string' ? cfg.alt : '';
        } catch {
          return '';
        }
      })();

    // Persist lastDataJson (with the content hash) so a render has data ready.
    const dataJson = JSON.stringify({ src, alt: alt || '', contentHash });

    await db
      .update(schema.widgets)
      .set({
        lastDataJson: dataJson,
        lastFetchStatus: 'ok',
        lastFetchedAt: new Date().toISOString(),
      })
      .where(eq(schema.widgets.id, widgetId));

    // A standalone url-download success changed the stored image content, so
    // the rendered image changes for every dashboard containing this widget
    // (Req 5.2). This is the create-time / background / preview-regen path, NOT
    // the render-time fetch step (that path is handled by the fingerprint, so
    // it must not mark stale — Req 5.4).
    // Only a changed image (src or content hash) is a visual change.
    if (previousIdentity !== `${src}|${contentHash}`) {
      bumpRevisionForWidget(db, widgetId);
    }

    log.debug({ widgetId, src }, 'Download complete');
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

  const promise = doRegenerateWidgetPreview(db, widgetId, widgetType, config, options).finally(
    () => {
      regenerateInFlight.delete(widgetId);
    },
  );

  regenerateInFlight.set(widgetId, promise);
}

/**
 * Awaitable variant of {@link regenerateWidgetPreview}: regenerates a widget's
 * persisted preview and resolves when the (download +) render + upsert
 * completes. Shares the same in-flight guard, so a concurrent fire-and-forget
 * regeneration for the same widget is joined rather than duplicated.
 *
 * Used by the post-restore regeneration pass, which needs to await completion
 * and bound its own concurrency (the fire-and-forget `regenerateWidgetPreview`
 * returns void). Never throws: `doRegenerateWidgetPreview` logs and swallows
 * render failures so one bad widget cannot abort the pass.
 */
export function regenerateWidgetPreviewNow(
  db: DbClient,
  widgetId: number,
  widgetType: string,
  config: unknown,
  options: WidgetPreviewRendererOptions,
): Promise<void> {
  const existing = regenerateInFlight.get(widgetId);
  if (existing) return existing;

  const promise = doRegenerateWidgetPreview(db, widgetId, widgetType, config, options).finally(
    () => {
      regenerateInFlight.delete(widgetId);
    },
  );
  regenerateInFlight.set(widgetId, promise);
  return promise;
}

async function doRegenerateWidgetPreview(
  db: DbClient,
  widgetId: number,
  widgetType: string,
  config: unknown,
  options: WidgetPreviewRendererOptions,
): Promise<void> {
  const log =
    imageDownloadLogger ??
    ({
      debug: console.log,
      info: console.log,
      warn: console.warn,
      error: console.error,
    } as unknown as Logger);

  try {
    // Step 1: For static_image/url mode, sequentially download first (Req 4.4)
    if (needsUrlDownload(widgetType, config)) {
      const sourceUrl = getSourceUrl(config);
      if (sourceUrl) {
        await downloadWidgetImage(db, widgetId, sourceUrl);
      }
    }

    // Step 2: Render the preview via the render service. The persisted preview
    // is always rendered on the Small Generic_Preview_Device (400×300, Req 9.4).
    // Pass the chosen device's size to the render-target so its HTML canvas
    // matches the screenshot.
    const profile = PREVIEW_DEVICE_SMALL;
    const { resolutionWidth: width, resolutionHeight: height } = profile;
    const previewUrl = `${options.internalRenderBaseUrl}/internal/widget-preview/${widgetId}?w=${width}&h=${height}`;
    const screenshot = await options.fetcher(previewUrl, width, height);

    // Step 2b: Run the screenshot through the device pipeline for the Small
    // Generic_Preview_Device. Small is full-colour with no conversion, so the
    // result is the full-colour PNG (Req 9.4) — the single conversion
    // orchestrator (`convertForProfile`) replaces the removed per-widget
    // conversion path.
    const converted = await convertForProfile(screenshot, profile);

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
  minFetchIntervalSeconds?: number;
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
 * provider data, and returns the resulting PNG screenshot bytes.
 *
 * - Renders on a Generic_Preview_Device chosen by `previewSize`: `small` →
 *   400×300, `large` → 800×480 (Req 9.4, defaults to `small`). The widget edit
 *   page drives this via a Small/Large toggle; there is no per-widget-type size
 *   override.
 * - Converts the screenshot through the device pipeline (`convertForProfile`).
 *   Both preview devices are full-colour with no conversion, so the result is
 *   the full-colour PNG.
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
  previewSize: PreviewSize = 'small',
): Promise<Buffer> {
  const existing = generatePreviewInFlight.get(widgetId);
  if (existing) return existing;

  const work = (async (): Promise<Buffer> => {
    // Render on the chosen Generic_Preview_Device (Small 400×300 or Large
    // 800×480). The size is passed to the render-target so its HTML canvas
    // matches the screenshot.
    const profile = previewProfile(previewSize);
    const { resolutionWidth: width, resolutionHeight: height } = profile;

    // Build the internal preview URL with the config override as a query param
    const configJson = JSON.stringify(overrideConfig);
    const previewUrl =
      `${options.internalRenderBaseUrl}/internal/widget-preview/${widgetId}` +
      `?config=${encodeURIComponent(configJson)}&w=${width}&h=${height}`;

    const screenshot = await options.fetcher(previewUrl, width, height);

    // Run the screenshot through the device pipeline for the chosen preview
    // device. Both preview devices are full-colour with no conversion, so this
    // returns the full-colour PNG.
    return convertForProfile(screenshot, profile);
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
 * Determines whether a widget should have its Min_Fetch_Interval forced to
 * zero. Only remote widgets are rate-limited; static and computed widgets carry
 * no fetched data and ignore the interval (Req 3.4), so both store 0. Derived
 * from {@link classifyDataSource} so there is exactly one rule.
 */
function shouldForceZeroInterval(type: string, config: unknown): boolean {
  return classifyDataSource(type, config) !== 'remote';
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

  // Static/computed widgets ignore Min_Fetch_Interval and store 0; remote
  // widgets use the supplied value or the schema default (900 s = 15 min)
  // (Req 3.2, 3.4).
  const minFetchIntervalSeconds = shouldForceZeroInterval(input.type, input.config)
    ? 0
    : (input.minFetchIntervalSeconds ?? 900);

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
      minFetchIntervalSeconds,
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
    if (
      (input.type ?? existing.type) === 'static_image' &&
      existingConfig.src &&
      newConfig.src === undefined
    ) {
      newConfig.src = existingConfig.src;
    }
    updates.config = JSON.stringify(newConfig);
  }
  if (input.minFetchIntervalSeconds !== undefined)
    updates.minFetchIntervalSeconds = input.minFetchIntervalSeconds;

  // Static/computed widgets ignore Min_Fetch_Interval and store 0 (Req 3.4).
  const effectiveType = input.type ?? existing.type;
  const effectiveConfig = input.config ?? JSON.parse(existing.config);
  if (shouldForceZeroInterval(effectiveType, effectiveConfig)) {
    updates.minFetchIntervalSeconds = 0;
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

  // Invalidate cached device images for every dashboard containing this widget
  // when its type or config actually changed (Req 5.2). A name-only edit — or
  // an interval-only edit, which never alters the image — marks nothing
  // (Req 5.4). `updates.config` is the freshly serialised config (with any
  // system-managed `src` merged back in), so comparing against the stored
  // string catches real content changes while ignoring no-op resaves.
  const typeChanged = updated!.type !== existing.type;
  const configChanged = typeof updates.config === 'string' && updates.config !== existing.config;
  if (typeChanged || configChanged) {
    bumpRevisionForWidget(db, id);
  }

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
 * - Copies name (with " (copy)" suffix), type, config, minFetchIntervalSeconds.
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
      minFetchIntervalSeconds: existing.minFetchIntervalSeconds,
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
 * Manual "Refresh now" now lives in `fetchService.ts` as {@link fetchWidgetNow},
 * which the refresh route calls directly. It ignores the minimum fetch interval
 * and any pending backoff (Req 3.8), refuses static/computed widgets with
 * {@link WidgetNotRefreshableError}, and shares the success/failure bookkeeping
 * with the render-time fetch path. The old `refreshWidgetData` service wrapper
 * was removed to keep a single fetch implementation and avoid a module cycle
 * (fetchService → service for the error type).
 */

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
    minFetchIntervalMinutes: Math.round(row.minFetchIntervalSeconds / 60),
    // Single source of truth for the static/computed/remote distinction (see
    // classifyDataSource). The GUI branches on this rather than re-deriving it.
    dataSource: classifyDataSource(row.type, config),
    // Whether this widget's backing API enforces a daily request quota, so the
    // GUI can warn when a short (or zero) fetch interval risks exhausting it.
    dailyQuota: providerHasDailyQuota(row.type, config),
    lastFetchedAt: row.lastFetchedAt,
    lastDataJson: row.lastDataJson ? JSON.parse(row.lastDataJson) : null,
    lastFetchStatus: row.lastFetchStatus,
  };
}
