/**
 * Render snapshot (Requirements 2.1, 2.2, 2.3, 2.4).
 *
 * A Render_Snapshot is the complete, point-in-time description of everything the
 * dashboard HTML needs for a single render: the layout preset and divider track
 * sizing, the dashboard's box styles, the document language, the output
 * resolution, and — crucially — the fully-resolved slot data for every assigned
 * widget. `buildRenderSnapshot` gathers it once, in the backend process, so the
 * screenshot and the (later) Render_Fingerprint describe exactly the same values
 * (Req 2.3).
 *
 * Slot data is gathered per the provider Data_Policy (via {@link classifyDataSource}):
 *   - `static`   → `provider.fetch(config, ctx)` — pure, config-only, no network.
 *   - `remote`   → the widget's stored `lastDataJson` (fetched elsewhere; the
 *                  fetch step is out of scope for this component).
 *   - `computed` → `provider.fetch(config, ctx)` computed NOW, in memory, at
 *                  build time (Req 2.1). The result is NOT written back to
 *                  `widgets.lastDataJson` and produces NO widget-fetch events
 *                  (Req 2.2). If computing fails, the slot keeps the provider's
 *                  error/fallback render (data left null) and the rest of the
 *                  dashboard still renders (Req 2.4).
 *
 * The backend serves the internal render target (`:8082`) in the same process,
 * so a built snapshot is handed to the render route by an opaque token through
 * an in-memory store: {@link registerSnapshot} mints a 128-bit random token with
 * a 60 s TTL, and {@link takeSnapshot} reads it exactly once (deleted on read).
 * An unknown or expired token resolves to `null`.
 *
 * This module runs entirely in the backend; it performs no outbound network
 * calls of its own beyond the provider `fetch` calls it is handed (which, for
 * `remote`, it deliberately does not invoke). The render service stays
 * internet-free.
 */

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { type LayoutTemplateKey, isValidLayoutTemplate } from '../dashboards/layoutTemplates.js';
import { parseDividerPercentages } from '../layouts/dividers.js';
import { classifyDataSource } from '../widgets/dataSource.js';
import { getProvider } from '../widgets/providers/index.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import type { SlotData } from './templateEngine.js';

/** Default single-use snapshot token lifetime: 60 seconds (design.md Component 2). */
export const SNAPSHOT_TTL_MS = 60_000;

/** The box-style subset the dashboard HTML needs, mirrored from the dashboard row. */
export interface SnapshotBoxStyle {
  boxBorderStyle: string;
  boxBorderWidth: number;
  boxBorderColor: string;
  boxBackground: string;
}

/** The layout geometry the dashboard HTML needs, resolved from the layout row. */
export interface SnapshotLayout {
  /** The base preset key carrying the grid geometry (columns/rows/slots). */
  layoutTemplate: LayoutTemplateKey;
  /** Per-column track sizing from the layout's divider percentages, or undefined. */
  columnSizes?: number[];
  /** Per-row track sizing from the layout's divider percentages, or undefined. */
  rowSizes?: number[];
}

/**
 * The complete, point-in-time description of one dashboard render. Everything
 * the HTML template needs is captured here so the screenshot and fingerprint
 * reflect the same values (Req 2.3). `deviceId` is `null` for ad-hoc previews
 * that are not tied to a real device.
 */
export interface RenderSnapshot {
  dashboardId: number;
  deviceId: number | null;
  width: number;
  height: number;
  slots: SlotData[];
  layout: SnapshotLayout;
  box: SnapshotBoxStyle;
  /** BCP-47 language tag for the document's root `<html lang>` attribute. */
  language: string;
}

/** The output resolution a snapshot is built for. */
export interface SnapshotSize {
  width: number;
  height: number;
}

/** Optional hooks for {@link buildRenderSnapshot}. */
export interface BuildSnapshotOptions {
  logger?: Logger;
}

/**
 * The outcome of resolving a dashboard into a snapshot. `null` snapshot means
 * the dashboard could not be rendered (missing, no layout, or an invalid
 * layout); the reason is logged. Callers map this to a 404/500 as appropriate.
 */
export type BuildSnapshotResult =
  | { snapshot: RenderSnapshot }
  | { snapshot: null; reason: 'dashboard-not-found' | 'no-layout' | 'invalid-layout' };

/**
 * Gathers everything the dashboard HTML needs for a single render into a
 * {@link RenderSnapshot}, resolving each slot's data per the provider
 * Data_Policy. Shared by device renders and dashboard previews.
 *
 * Data gathering per policy (Req 2.1, 2.2, 2.4):
 *   - `static`   → `provider.fetch(config, ctx)` (pure, config-only).
 *   - `remote`   → the widget's stored `lastDataJson` (not fetched here).
 *   - `computed` → `provider.fetch(config, ctx)` computed now, in memory; the
 *                  result is NOT persisted and emits NO events. On failure the
 *                  slot's data is left `null` so the provider renders its own
 *                  error/fallback content and the rest of the dashboard still
 *                  renders.
 *
 * Static fetch failures and remote `lastDataJson` parse failures likewise leave
 * the slot data `null` rather than aborting the whole snapshot, so one broken
 * widget never blanks the dashboard.
 *
 * @param db - Drizzle client.
 * @param dashboardId - The dashboard to snapshot.
 * @param size - Output resolution (device resolution, or explicit preview size).
 * @param ctx - Provider context (timezone / units / language / locale).
 * @param deviceId - The device this render targets, or `null` for a preview.
 * @param opts - Optional logger.
 */
export async function buildRenderSnapshot(
  db: DbClient,
  dashboardId: number,
  size: SnapshotSize,
  ctx: ProviderContext,
  deviceId: number | null = null,
  opts: BuildSnapshotOptions = {},
): Promise<BuildSnapshotResult> {
  const logger = opts.logger;

  const dashboard = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, dashboardId),
  });
  if (!dashboard) {
    logger?.error(`Dashboard ${dashboardId} not found while building render snapshot`);
    return { snapshot: null, reason: 'dashboard-not-found' };
  }

  if (dashboard.layoutId === null) {
    logger?.error(`Dashboard ${dashboardId} has no layout assigned; cannot build snapshot`);
    return { snapshot: null, reason: 'no-layout' };
  }

  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.id, dashboard.layoutId),
  });
  if (!layout) {
    logger?.error(`Referenced layout ${dashboard.layoutId} not found for dashboard ${dashboardId}`);
    return { snapshot: null, reason: 'invalid-layout' };
  }
  if (!isValidLayoutTemplate(layout.basePresetKey)) {
    logger?.error(
      `Invalid base preset "${layout.basePresetKey}" on layout ${layout.id} (dashboard ${dashboardId})`,
    );
    return { snapshot: null, reason: 'invalid-layout' };
  }

  // Parse the layout's track sizing; malformed JSON yields null → undefined so
  // the template engine falls back to equal tracks.
  const dividers = parseDividerPercentages(layout.dividerPercentages);

  // Resolve the assigned widgets and gather each slot's data per policy.
  const assignments = await db.query.dashboardWidgets.findMany({
    where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
  });

  const widgetIds = assignments.map((a) => a.widgetId);
  const widgetRows =
    widgetIds.length > 0
      ? await db.query.widgets.findMany({
          where: (widgets, { inArray }) => inArray(widgets.id, widgetIds),
        })
      : [];
  const widgetMap = new Map(widgetRows.map((w) => [w.id, w]));

  const slots: SlotData[] = [];
  for (const assignment of assignments) {
    const widget = widgetMap.get(assignment.widgetId);
    if (!widget) continue;

    const config = parseJsonOr(widget.config, {} as unknown);
    const data = await gatherSlotData(widget, config, ctx, logger);

    slots.push({
      slotIndex: assignment.slotIndex,
      widgetType: widget.type,
      config,
      data,
    });
  }

  const snapshot: RenderSnapshot = {
    dashboardId,
    deviceId,
    width: size.width,
    height: size.height,
    slots,
    layout: {
      layoutTemplate: layout.basePresetKey as LayoutTemplateKey,
      columnSizes: dividers?.columnSizes,
      rowSizes: dividers?.rowSizes,
    },
    box: {
      boxBorderStyle: dashboard.boxBorderStyle,
      boxBorderWidth: dashboard.boxBorderWidth,
      boxBorderColor: dashboard.boxBorderColor,
      boxBackground: dashboard.boxBackground,
    },
    language: ctx.language,
  };

  return { snapshot };
}

/**
 * Resolves a single widget's render data according to its Data_Policy. Never
 * throws: any failure degrades to `null` so the slot renders the provider's
 * own fallback and the rest of the dashboard is unaffected (Req 2.4).
 */
async function gatherSlotData(
  widget: typeof schema.widgets.$inferSelect,
  config: unknown,
  ctx: ProviderContext,
  logger?: Logger,
): Promise<unknown> {
  const policy = classifyDataSource(widget.type, config);

  if (policy === 'remote') {
    // Remote data is produced by the fetch step elsewhere; the snapshot only
    // reads what's already stored. It is never fetched here.
    return parseJsonOr(widget.lastDataJson, null);
  }

  // static + computed: compute in memory via the provider's (pure / networkless)
  // fetch. Computed data is explicitly NOT persisted and emits NO events (Req 2.2).
  const provider = getProvider(widget.type);
  if (!provider) {
    // Unknown type classifies as remote above; reaching here is defensive.
    logger?.warn(`No provider for widget type "${widget.type}" (widget ${widget.id})`);
    return null;
  }

  try {
    return await provider.fetch(config, ctx);
  } catch (err) {
    // Computed/static compute failure → fallback content; dashboard still renders.
    logger?.error(
      `Computing ${policy} widget ${widget.id} (${widget.type}) failed during snapshot build: ${String(err)}`,
    );
    return null;
  }
}

/** Parses a JSON string, returning `fallback` on null/invalid input. */
function parseJsonOr<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * In-memory single-use snapshot store. The backend hands a snapshot to the
 * internal render route by token (same process serves `:8082`), so the token
 * only ever travels on the internal Docker network.
 */
interface StoredSnapshot {
  snapshot: RenderSnapshot;
  expiresAt: number;
}

const snapshotStore = new Map<string, StoredSnapshot>();

/**
 * Registers a snapshot and returns a fresh 128-bit random, single-use token
 * valid for {@link SNAPSHOT_TTL_MS} (60 s). The token is URL-safe (a UUIDv4,
 * 122 bits of randomness from `node:crypto`).
 *
 * @param snapshot - The snapshot to store.
 * @param now - Injectable clock (ms since epoch) for tests. Defaults to `Date.now`.
 * @returns The opaque token to pass as `?snapshot=` to the render route.
 */
export function registerSnapshot(snapshot: RenderSnapshot, now: number = Date.now()): string {
  const token = randomUUID();
  snapshotStore.set(token, { snapshot, expiresAt: now + SNAPSHOT_TTL_MS });
  return token;
}

/**
 * Reads a snapshot by token exactly once. The entry is deleted on read
 * (single-use), so a second read of the same token returns `null`. A token that
 * is unknown or whose TTL has elapsed also returns `null` (and, if expired, is
 * evicted).
 *
 * @param token - The token minted by {@link registerSnapshot}.
 * @param now - Injectable clock (ms since epoch) for tests. Defaults to `Date.now`.
 * @returns The stored snapshot, or `null` if unknown / expired / already read.
 */
export function takeSnapshot(token: string, now: number = Date.now()): RenderSnapshot | null {
  const entry = snapshotStore.get(token);
  if (!entry) return null;

  // Single-use: remove on read regardless of expiry outcome.
  snapshotStore.delete(token);

  if (now >= entry.expiresAt) {
    return null;
  }
  return entry.snapshot;
}

/**
 * Removes any expired snapshot entries. Not required for correctness
 * ({@link takeSnapshot} already rejects expired tokens), but lets a caller or
 * test bound the store's size without waiting for reads. Returns the number of
 * entries evicted.
 */
export function pruneExpiredSnapshots(now: number = Date.now()): number {
  let removed = 0;
  for (const [token, entry] of snapshotStore) {
    if (now >= entry.expiresAt) {
      snapshotStore.delete(token);
      removed++;
    }
  }
  return removed;
}
