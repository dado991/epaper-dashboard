/**
 * Core image download/validate/store step for url-mode `static_image` widgets.
 *
 * This module holds the networked part of a url-mode static_image refresh,
 * split out from `service.ts` so the `static_image` provider can call it from
 * its `fetch` without creating an import cycle (`service.ts` imports the
 * provider registry, which imports the provider — the provider importing
 * `service.ts` would close that loop). It performs NO fetch-status bookkeeping
 * (`lastDataJson` / `lastFetchStatus` / `lastFetchedAt`): that is owned by the
 * caller — either the widgets fetch step (`fetchService.ts`, which persists the
 * provider's returned data) or the standalone `downloadWidgetImage` wrapper in
 * `service.ts` for create-time / background downloads.
 *
 * All networking happens in the backend; the render service stays
 * internet-free.
 */

import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { Logger } from '../../logger.js';
import { storeImage } from './imageStore.js';
import { validateImage } from './imageValidation.js';

/** Timeout for a single remote image download. */
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The result of a successful download+validate+store. */
export interface DownloadedImage {
  /** The stored local file path (set into `config.src`). */
  src: string;
  /** A sha256 hex digest of the stored image bytes. */
  contentHash: string;
}

/**
 * Computes a sha256 hex digest of the given bytes. Used as the content hash so
 * the render fingerprint changes when the remote image content changes
 * (Requirement 4.7).
 */
export function hashImageBytes(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Downloads, validates and stores a remote image for a url-mode `static_image`
 * widget, updates the widget row's `config.src` to the stored path, and returns
 * the stored path together with a content hash of the stored bytes
 * (Requirement 4.7).
 *
 * This function does NOT touch `lastDataJson`, `lastFetchStatus`,
 * `lastSuccessAt` or `lastFetchedAt` — that bookkeeping belongs to the caller.
 * It throws on any failure (network, non-OK response, validation, missing
 * widget) so the caller can record the failure as it sees fit.
 */
export async function downloadAndStoreImage(
  db: DbClient,
  widgetId: number,
  sourceUrl: string,
  logger?: Logger,
): Promise<DownloadedImage> {
  logger?.debug?.({ widgetId, sourceUrl }, 'Downloading widget image');

  const response = await fetch(sourceUrl, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  // Validate (size + magic bytes) before storing.
  const mimeType = await validateImage(buffer);

  // Resolve the current row to find the previous stored path (for cleanup) and
  // to write the new path back into config.
  const currentRow = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, widgetId),
  });
  if (!currentRow) {
    throw new Error(`Widget ${widgetId} not found`);
  }

  const currentConfig = JSON.parse(currentRow.config) as Record<string, unknown>;
  const previousPath = typeof currentConfig.src === 'string' ? currentConfig.src : undefined;

  const newPath = await storeImage(widgetId, buffer, mimeType, previousPath);
  currentConfig.src = newPath;

  await db
    .update(schema.widgets)
    .set({ config: JSON.stringify(currentConfig) })
    .where(eq(schema.widgets.id, widgetId));

  const contentHash = hashImageBytes(buffer);
  logger?.debug?.({ widgetId, src: newPath, contentHash }, 'Stored widget image');

  return { src: newPath, contentHash };
}
