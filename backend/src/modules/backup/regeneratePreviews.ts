/**
 * Post-restore preview regeneration pass.
 *
 * A restore wipes the regenerable preview caches (`widget_previews`,
 * `dashboard_previews`) and does NOT repopulate them inline (Req 10.7), so a
 * freshly-restored installation would otherwise show "No preview available" for
 * every widget and dashboard until each entity is next saved or a device polls.
 *
 * This pass closes that gap: after a successful apply it re-renders every
 * widget preview (on the Small generic preview device) and every dashboard
 * preview (on the Large generic preview device — the same "dumb" device the
 * edit-menu live preview and the Dashboards list thumbnail use), repopulating
 * both caches so the lists have thumbnails immediately.
 *
 * It is deliberately BEST-EFFORT and non-fatal: the live data has already been
 * committed by the time it runs, and previews are regenerable, so a render
 * failure for one entity (or the whole pass) must never fail the restore. Each
 * item is awaited (so the restore's `regenerate` phase can report completion)
 * but errors are contained per item, and the renders run with a small
 * concurrency cap to avoid hammering the single-worker render queue.
 */

import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { regenerateDashboardPreview } from '../dashboards/service.js';
import {
  regenerateWidgetPreviewNow,
  type WidgetPreviewRendererOptions,
} from '../widgets/service.js';

/** Default parallelism for the regeneration pass. */
const DEFAULT_CONCURRENCY = 3;

/** The outcome counts of a regeneration pass (for the restore step log). */
export interface RegeneratePreviewsResult {
  /** Number of widgets whose preview regeneration was attempted. */
  widgets: number;
  /** Number of dashboards whose preview regeneration was attempted. */
  dashboards: number;
}

export interface RegeneratePreviewsOptions {
  /** Options for widget-preview rendering (internal render URL + screenshot fetcher). */
  widgetPreviewOptions: WidgetPreviewRendererOptions;
  /** The shared dashboard renderer (owns `renderPreview` + the preview devices). */
  renderer: DashboardRenderer;
  /** Max concurrent renders (default {@link DEFAULT_CONCURRENCY}). */
  concurrency?: number;
  logger?: Logger;
}

/** Runs an async task over `items` with at most `concurrency` in flight. */
async function runPooled<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const item = items[cursor++]!;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

/**
 * Regenerates the persisted preview for every widget and every dashboard,
 * repopulating the `widget_previews` and `dashboard_previews` caches that a
 * restore left empty.
 *
 * Best-effort: a failure rendering any single preview is logged and skipped;
 * the pass itself never throws, so the caller (the restore `regenerate` phase)
 * can run it without risking the already-committed restore.
 *
 * @returns the number of widgets and dashboards processed.
 */
export async function regenerateAllPreviews(
  db: DbClient,
  opts: RegeneratePreviewsOptions,
): Promise<RegeneratePreviewsResult> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const logger = opts.logger;

  const widgets = await db
    .select({ id: schema.widgets.id, type: schema.widgets.type, config: schema.widgets.config })
    .from(schema.widgets);
  const dashboards = await db.select({ id: schema.dashboards.id }).from(schema.dashboards);

  await runPooled(widgets, concurrency, async (w) => {
    let config: unknown;
    try {
      config = JSON.parse(w.config);
    } catch {
      config = {};
    }
    try {
      await regenerateWidgetPreviewNow(db, w.id, w.type, config, opts.widgetPreviewOptions);
    } catch (err) {
      logger?.warn(`Post-restore: widget ${w.id} preview regeneration failed: ${String(err)}`);
    }
  });

  await runPooled(dashboards, concurrency, async (d) => {
    try {
      await regenerateDashboardPreview(db, d.id, opts.renderer, { postRestore: true });
    } catch (err) {
      logger?.warn(`Post-restore: dashboard ${d.id} preview regeneration failed: ${String(err)}`);
    }
  });

  return { widgets: widgets.length, dashboards: dashboards.length };
}
