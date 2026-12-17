/**
 * Widget fetch step (Requirements 3.3, 4.1–4.6).
 *
 * The widgets module owns the due-check and the fetch step for remote widgets.
 * The renderer calls {@link refreshDueWidgets} before building its snapshot so a
 * remote widget's stored `lastDataJson` is current when the snapshot reads it;
 * the manual-refresh route calls {@link fetchWidgetNow} (Task 2.4).
 *
 * Only `'remote'` widgets are ever fetched here — `'static'` widgets carry no
 * refreshable data and `'computed'` widgets are derived in memory at render
 * time. The classification (via {@link classifyDataSource}) is the single
 * source of truth.
 *
 * Fetch resilience:
 * - Due remote widgets are fetched in parallel with a concurrency cap of 4
 *   (a tiny worker pool; no new dependency) — Req 4.2.
 * - Each provider fetch is bounded by a 10 s timeout via `Promise.race`; a
 *   timeout counts as a failure and the late result (providers are not
 *   cancellable) is discarded — Req 4.3.
 * - On success / failure the success and backoff bookkeeping follows Req 4.4 /
 *   4.5, and `widget-fetch-success` / `widget-fetch-error` events are recorded
 *   for remote fetches — Req 4.6.
 */

import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { recordEvent } from '../events/recorder.js';
import { classifyDataSource } from './dataSource.js';
import { getProvider } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import { WidgetNotRefreshableError } from './service.js';

/** A widget row as stored in the `widgets` table. */
export type WidgetRow = typeof schema.widgets.$inferSelect;

/** Default parallelism for {@link refreshDueWidgets} (Req 4.2). */
export const DEFAULT_FETCH_CONCURRENCY = 4;

/** Default per-fetch timeout in milliseconds (Req 4.3). */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** Base backoff after the first failure (Req 4.5). */
const BACKOFF_BASE_MS = 60_000;

/** Maximum backoff cap (Req 4.5). */
const BACKOFF_MAX_MS = 30 * 60_000;

/** Outcome of a single widget fetch attempt. */
export type FetchOutcome = { status: 'ok'; data: unknown } | { status: 'error'; error: unknown };

export interface RefreshDueWidgetsOptions {
  /** Max concurrent fetches (default {@link DEFAULT_FETCH_CONCURRENCY}). */
  concurrency?: number;
  /** Per-fetch timeout in ms (default {@link DEFAULT_FETCH_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Injectable clock; defaults to real time. */
  now?: () => Date;
  logger?: Logger;
}

export interface FetchWidgetNowOptions {
  /** Per-fetch timeout in ms (default {@link DEFAULT_FETCH_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Injectable clock; defaults to real time. */
  now?: () => Date;
  logger?: Logger;
}

/**
 * Computes the Fetch_Backoff retry delay in ms after `failureCount` consecutive
 * failures: `min(60 s × 2^(failureCount − 1), 30 min)` (Req 4.5). `failureCount`
 * is the post-increment count (≥ 1).
 */
export function backoffMs(failureCount: number): number {
  const n = Math.max(1, failureCount);
  // 2^(n-1) can overflow for large n; cap before multiplying.
  if (n - 1 >= 31) return BACKOFF_MAX_MS;
  return Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_MAX_MS);
}

/**
 * Determines whether a remote widget is due for a fetch during a render
 * (Req 3.3).
 *
 * Only `'remote'` widgets are considered — `'static'` and `'computed'` are
 * never due (classified via {@link classifyDataSource}). A remote widget is due
 * WHEN:
 *   (`minFetchIntervalSeconds` is 0  — fetch on every render, OR
 *    it has never fetched successfully (`lastSuccessAt` null), OR
 *    `now − lastSuccessAt ≥ minFetchIntervalSeconds`)
 *   AND no Fetch_Backoff is pending (`nextRetryAt` null, or `now ≥ nextRetryAt`).
 */
export function isWidgetFetchDue(w: WidgetRow, now: Date = new Date()): boolean {
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(w.config);
  } catch {
    parsedConfig = {};
  }
  if (classifyDataSource(w.type, parsedConfig) !== 'remote') {
    return false;
  }

  // A pending Fetch_Backoff suppresses the fetch regardless of the floor.
  if (w.nextRetryAt) {
    const retryAt = new Date(w.nextRetryAt).getTime();
    // An invalid nextRetryAt is treated as "no backoff pending".
    if (!Number.isNaN(retryAt) && now.getTime() < retryAt) {
      return false;
    }
  }

  // 0 = no limit: due on every render (subject to backoff above).
  if (w.minFetchIntervalSeconds === 0) {
    return true;
  }

  // Never fetched successfully — immediately due.
  if (!w.lastSuccessAt) {
    return true;
  }

  const lastSuccess = new Date(w.lastSuccessAt).getTime();
  if (Number.isNaN(lastSuccess)) {
    // Invalid timestamp — treat as never succeeded.
    return true;
  }

  const elapsedMs = now.getTime() - lastSuccess;
  return elapsedMs >= w.minFetchIntervalSeconds * 1000;
}

/**
 * Runs a provider fetch bounded by a timeout (Req 4.3). The timeout rejects
 * with a `FetchTimeoutError`; the underlying provider promise is not cancelled,
 * so a late result settles and is discarded by the caller.
 */
class FetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Widget fetch timed out after ${timeoutMs}ms`);
    this.name = 'FetchTimeoutError';
  }
}

async function fetchWithTimeout(work: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new FetchTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Called with a widget id when that widget stores data for the first time. */
type FirstDataListener = (widgetId: number) => void;

let firstDataListener: FirstDataListener | null = null;

/**
 * Registers the callback fired when a widget that had no stored data receives
 * its first successful fetch. The app uses it to refresh the dashboard
 * thumbnails, which are drawn from stored data and otherwise keep showing the
 * "no data yet" placeholder until the dashboard is edited. Pass `null` to
 * clear it. It fires once per widget (later fetches have data already) and
 * does NOT bump any revision, so device caches are untouched.
 */
export function setWidgetFirstDataListener(listener: FirstDataListener | null): void {
  firstDataListener = listener;
}

/**
 * Persists a successful fetch (Req 4.4): store data, set
 * `lastSuccessAt = lastFetchedAt = now`, `lastFetchStatus = 'ok'`,
 * `fetchErrorCount = 0`, `nextRetryAt = null`.
 */
async function persistSuccess(
  db: DbClient,
  widget: WidgetRow,
  data: unknown,
  now: Date,
): Promise<void> {
  const iso = now.toISOString();
  await db
    .update(schema.widgets)
    .set({
      lastDataJson: JSON.stringify(data),
      lastSuccessAt: iso,
      lastFetchedAt: iso,
      lastFetchStatus: 'ok',
      fetchErrorCount: 0,
      nextRetryAt: null,
    })
    .where(eq(schema.widgets.id, widget.id));

  recordEvent(db, {
    type: 'widget-fetch-success',
    description: `Widget fetch ok: id ${widget.id} (${widget.name}) [${widget.type}]`,
    widgetId: widget.id,
  });
  if (widget.lastDataJson === null || widget.lastDataJson === undefined) {
    try {
      firstDataListener?.(widget.id);
    } catch {
      // A failing listener must never fail the fetch it observes.
    }
  }
}

/**
 * Persists a failed fetch (Req 4.5): keep previous `lastDataJson` and
 * `lastSuccessAt`; set `lastFetchedAt = now` (last attempt),
 * `lastFetchStatus = 'error'`, increment `fetchErrorCount`, and set
 * `nextRetryAt = now + min(60 s × 2^(count − 1), 30 min)`.
 */
async function persistFailure(
  db: DbClient,
  widget: WidgetRow,
  err: unknown,
  now: Date,
): Promise<void> {
  const nextCount = widget.fetchErrorCount + 1;
  const retryAt = new Date(now.getTime() + backoffMs(nextCount)).toISOString();
  await db
    .update(schema.widgets)
    .set({
      lastFetchedAt: now.toISOString(),
      lastFetchStatus: 'error',
      fetchErrorCount: nextCount,
      nextRetryAt: retryAt,
    })
    .where(eq(schema.widgets.id, widget.id));

  recordEvent(db, {
    type: 'widget-fetch-error',
    description: `Widget fetch failed: id ${widget.id} (${widget.name}) [${widget.type}] — ${String(err).slice(0, 200)}`,
    widgetId: widget.id,
  });
}

/**
 * Fetches a single widget's provider data with a timeout and persists the
 * success/failure bookkeeping (Req 4.3–4.6). Never throws: a missing provider
 * is logged and skipped; any fetch/timeout error is recorded as a failure.
 *
 * @returns the fetch outcome (for callers that need it, e.g. logging), or
 *   `null` when there is no provider to fetch from.
 */
async function fetchAndPersist(
  db: DbClient,
  widget: WidgetRow,
  ctx: ProviderContext,
  timeoutMs: number,
  now: Date,
  logger?: Logger,
): Promise<FetchOutcome | null> {
  const provider = getProvider(widget.type);
  if (!provider) {
    logger?.warn(`No provider registered for widget type: ${widget.type} (widget ${widget.id})`);
    return null;
  }

  let config: unknown;
  try {
    config = JSON.parse(widget.config);
  } catch {
    config = {};
  }

  // Give the provider the DB handle and widget id it may need to touch the DB
  // during a fetch (only url-mode static_image, to persist its re-downloaded
  // image — Req 4.7). Every other provider ignores these fields.
  const fetchCtx: ProviderContext = { ...ctx, db, widgetId: widget.id };

  try {
    const data = await fetchWithTimeout(provider.fetch(config, fetchCtx), timeoutMs);
    await persistSuccess(db, widget, data, now);
    return { status: 'ok', data };
  } catch (err) {
    logger?.error(`Widget ${widget.id} (${widget.type}) fetch failed during refresh: ${err}`);
    await persistFailure(db, widget, err, now);
    return { status: 'error', error: err };
  }
}

/**
 * Loads the given widgets, keeps the remote ones that are due
 * ({@link isWidgetFetchDue}), and fetches them in parallel with a concurrency
 * cap (Req 4.1, 4.2). Each fetch is bounded by `timeoutMs` and records its own
 * success/failure bookkeeping and event. Never rejects: individual failures are
 * contained so one slow/failing widget cannot block the render.
 */
export async function refreshDueWidgets(
  db: DbClient,
  widgetIds: number[],
  ctx: ProviderContext,
  opts: RefreshDueWidgetsOptions = {},
): Promise<void> {
  if (widgetIds.length === 0) return;

  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_FETCH_CONCURRENCY);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const clock = opts.now ?? (() => new Date());
  const logger = opts.logger;

  const rows = await db.query.widgets.findMany({
    where: (widgets, { inArray }) => inArray(widgets.id, widgetIds),
  });

  // The due-check is evaluated once up front against a single "now" so a slow
  // fetch earlier in the batch cannot change whether a later widget is due.
  const dueNow = clock();
  const due = rows.filter((w) => isWidgetFetchDue(w, dueNow));
  if (due.length === 0) return;

  // Small fixed-size worker pool: `concurrency` workers pull from a shared
  // index until the due list is exhausted. No new dependency (Req 4.2).
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < due.length) {
      const widget = due[cursor++]!;
      // Stamp "now" at the moment of the fetch so bookkeeping timestamps are
      // accurate even when a widget waits behind others in the pool.
      await fetchAndPersist(db, widget, ctx, timeoutMs, clock(), logger);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, due.length) }, () => worker());
  await Promise.all(workers);
}

/**
 * Manual "Refresh now" fetch for a single widget (Req 3.8, 4.3–4.6). Unlike the
 * render-time path it IGNORES both the fetch floor and any pending backoff and
 * always fetches. `'static'` and `'computed'` widgets carry nothing external to
 * fetch and are rejected with {@link WidgetNotRefreshableError}.
 *
 * The success/failure bookkeeping is identical to {@link refreshDueWidgets}:
 * success clears the backoff and failure sets it (Req 4.4, 4.5), and the
 * matching event is recorded (Req 4.6). On failure the error is rethrown so the
 * caller (the route in Task 2.4) can surface it.
 */
export async function fetchWidgetNow(
  db: DbClient,
  widget: WidgetRow,
  ctx: ProviderContext,
  opts: FetchWidgetNowOptions = {},
): Promise<FetchOutcome> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const now = (opts.now ?? (() => new Date()))();
  const logger = opts.logger;

  let config: unknown;
  try {
    config = JSON.parse(widget.config);
  } catch {
    config = {};
  }

  // Static and computed widgets have no external data to fetch.
  if (classifyDataSource(widget.type, config) !== 'remote') {
    throw new WidgetNotRefreshableError(widget.id, widget.type);
  }

  const provider = getProvider(widget.type);
  if (!provider) {
    throw new WidgetNotRefreshableError(widget.id, widget.type);
  }

  // See fetchAndPersist: hand url-mode static_image the DB + widget id so a
  // manual "Refresh now" also re-downloads and re-hashes the image (Req 4.7).
  const fetchCtx: ProviderContext = { ...ctx, db, widgetId: widget.id };

  try {
    const data = await fetchWithTimeout(provider.fetch(config, fetchCtx), timeoutMs);
    await persistSuccess(db, widget, data, now);
    return { status: 'ok', data };
  } catch (err) {
    logger?.error(`Widget ${widget.id} (${widget.type}) manual refresh failed: ${err}`);
    await persistFailure(db, widget, err, now);
    throw err;
  }
}
