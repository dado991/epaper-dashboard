import { and, eq, inArray } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { recordEvent } from '../events/recorder.js';
import { bumpRevisionForDashboards } from '../render/cacheInvalidation.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { PREVIEW_DEVICE_LARGE } from '../render/pipeline.js';
import { isStale, readRevision, sameRevision } from '../render/revisions.js';
import { RerunSingleFlight } from '../render/singleFlight.js';
import { getSlotCount } from './layoutTemplates.js';

// ─── Error classes ──────────────────────────────────────────────────────────

/**
 * Retained for internal geometry lookups that can still fail (e.g. a corrupt
 * `basePresetKey` on a layout row). Dashboard create/update no longer validate
 * a `layoutTemplate` string — they validate a `layoutId` reference instead
 * (see `LayoutReferenceNotFoundError`).
 */
export class InvalidLayoutTemplateError extends Error {
  constructor(template: string) {
    super(`Invalid layout template: '${template}'`);
    this.name = 'InvalidLayoutTemplateError';
  }
}

/**
 * A dashboard create/update referenced a `layoutId` that resolves to no
 * existing `layouts` row (Req 9.7). Mapped to HTTP 400 at the route layer; the
 * dashboard is neither created nor modified.
 */
export class LayoutReferenceNotFoundError extends Error {
  constructor(layoutId: number) {
    super(`Referenced layout with id ${layoutId} does not exist`);
    this.name = 'LayoutReferenceNotFoundError';
  }
}

export class SlotIndexOutOfRangeError extends Error {
  constructor(slotIndex: number, slotCount: number) {
    super(`Slot index ${slotIndex} is out of range [0, ${slotCount - 1}]`);
    this.name = 'SlotIndexOutOfRangeError';
  }
}

export class DashboardNotFoundError extends Error {
  constructor(id: number) {
    super(`Dashboard with id ${id} not found`);
    this.name = 'DashboardNotFoundError';
  }
}

/** A device page that uses this dashboard as its default (Req 2.6). */
export interface DashboardPageReference {
  deviceId: number;
  pageOrder: number;
}

export class DashboardInUseError extends Error {
  /**
   * The usage sites that still reference this dashboard (Req 2.6):
   *   - `pages`: device pages whose `defaultDashboardId` points at it.
   *   - `schedules`: schedule ids whose `dashboardId` points at it.
   */
  readonly references: { pages: DashboardPageReference[]; schedules: number[] };
  constructor(references: { pages: DashboardPageReference[]; schedules: number[] }) {
    const parts: string[] = [];
    if (references.pages.length > 0) {
      const sites = references.pages
        .map((p) => `device ${p.deviceId} page ${p.pageOrder}`)
        .join(', ');
      parts.push(`it is the default dashboard for: ${sites}`);
    }
    if (references.schedules.length > 0) {
      parts.push(`it is used by schedule(s): ${references.schedules.join(', ')}`);
    }
    super(`This dashboard cannot be deleted because ${parts.join('; ')}.`);
    this.name = 'DashboardInUseError';
    this.references = references;
  }
}

export class WidgetNotFoundError extends Error {
  constructor(id: number) {
    super(`Widget with id ${id} not found`);
    this.name = 'WidgetNotFoundError';
  }
}

// ─── Input types ────────────────────────────────────────────────────────────

export interface CreateDashboardInput {
  name: string;
  layoutId: number;
  orientation: string;
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  refreshIntervalSeconds?: number;
}

export interface UpdateDashboardInput {
  name?: string;
  layoutId?: number;
  orientation?: string;
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  refreshIntervalSeconds?: number;
}

// ─── Layout resolution ────────────────────────────────────────────────────────

/**
 * Loads the `layouts` row referenced by `layoutId`, throwing
 * `LayoutReferenceNotFoundError` when it resolves to no row (Req 9.6, 9.7).
 * Used by create/update before any write so a bad reference persists nothing.
 */
async function requireLayout(db: DbClient, layoutId: number) {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.id, layoutId),
  });
  if (!layout) {
    throw new LayoutReferenceNotFoundError(layoutId);
  }
  return layout;
}

/**
 * Resolves a dashboard's slot count from its referenced layout's base preset
 * (Req 9.9). The layout's `basePresetKey` is one of the seven keys written by
 * the Layouts_Service/seed; a corrupt value surfaces as
 * `InvalidLayoutTemplateError`.
 */
function slotCountForBasePreset(basePresetKey: string): number {
  const slotCount = getSlotCount(basePresetKey);
  if (slotCount === undefined) {
    throw new InvalidLayoutTemplateError(basePresetKey);
  }
  return slotCount;
}

// ─── Dashboard CRUD ─────────────────────────────────────────────────────────

export async function createDashboard(db: DbClient, input: CreateDashboardInput) {
  // Verify the referenced layout exists before any write (Req 9.6, 9.7).
  await requireLayout(db, input.layoutId);

  const [inserted] = await db
    .insert(schema.dashboards)
    .values({
      name: input.name,
      layoutId: input.layoutId,
      orientation: input.orientation,
      ...(input.boxBorderStyle !== undefined && { boxBorderStyle: input.boxBorderStyle }),
      ...(input.boxBorderWidth !== undefined && { boxBorderWidth: input.boxBorderWidth }),
      ...(input.boxBorderColor !== undefined && { boxBorderColor: input.boxBorderColor }),
      ...(input.boxBackground !== undefined && { boxBackground: input.boxBackground }),
      ...(input.refreshIntervalSeconds !== undefined && {
        refreshIntervalSeconds: input.refreshIntervalSeconds,
      }),
    })
    .returning();

  recordEvent(db, {
    type: 'dashboard-created',
    description: `Dashboard created: id ${inserted!.id} (${inserted!.name})`,
    dashboardId: inserted!.id,
  });

  return {
    ...formatDashboard(inserted!),
    previewGeneratedAt: null as string | null,
    previewStale: false,
  };
}

export async function listDashboards(db: DbClient) {
  const rows = await db
    .select({
      dashboard: schema.dashboards,
      previewGeneratedAt: schema.dashboardPreviews.generatedAt,
      previewDashboardRev: schema.dashboardPreviews.dashboardRev,
    })
    .from(schema.dashboards)
    .leftJoin(
      schema.dashboardPreviews,
      eq(schema.dashboards.id, schema.dashboardPreviews.dashboardId),
    );
  return rows.map((r) => ({
    ...formatDashboard(r.dashboard),
    previewGeneratedAt: r.previewGeneratedAt ?? null,
    previewStale: computePreviewStale(r, r.dashboard.revision),
  }));
}

export async function getDashboard(db: DbClient, id: number) {
  const rows = await db
    .select({
      dashboard: schema.dashboards,
      previewGeneratedAt: schema.dashboardPreviews.generatedAt,
      previewDashboardRev: schema.dashboardPreviews.dashboardRev,
    })
    .from(schema.dashboards)
    .leftJoin(
      schema.dashboardPreviews,
      eq(schema.dashboards.id, schema.dashboardPreviews.dashboardId),
    )
    .where(eq(schema.dashboards.id, id));
  const row = rows[0];
  if (!row) throw new DashboardNotFoundError(id);
  return {
    ...formatDashboard(row.dashboard),
    previewGeneratedAt: row.previewGeneratedAt ?? null,
    previewStale: computePreviewStale(row, row.dashboard.revision),
  };
}

/**
 * Thumbnail staleness for the API: a dashboard without a thumbnail row is not
 * reported stale (there is nothing to regenerate-on-view yet); a row is stale
 * iff its stamp differs from the current dashboard revision.
 */
function computePreviewStale(
  preview: { previewGeneratedAt: string | null; previewDashboardRev: number | null },
  dashboardRevision: number,
): boolean {
  if (preview.previewGeneratedAt === null) return false;
  return isStale({ dashboardRev: preview.previewDashboardRev ?? -1 }, dashboardRevision);
}

/**
 * Updates a dashboard. If `layoutId` changes, the new layout's base preset
 * determines the slot count: assignments whose zero-based `slotIndex` is `>= N`
 * are removed and reported as `removedSlots`, while indices `0..N-1` are
 * retained (Req 12.3–12.6, correctness property 21). A `layoutId` that
 * references no existing layout is rejected before any write (Req 9.6, 9.7).
 * Returns the updated dashboard and the set of removed slot indices (`[]` when
 * none were removed).
 */
export async function updateDashboard(
  db: DbClient,
  id: number,
  input: UpdateDashboardInput,
): Promise<{
  dashboard: ReturnType<typeof formatDashboard> & {
    previewGeneratedAt: string | null;
    previewStale: boolean;
  };
  removedSlots: number[];
  /** True when the edit changed what the dashboard image looks like. */
  visualChanged: boolean;
}> {
  // Ensure the dashboard exists; keep the pre-update row so we can detect
  // whether a rendering-relevant field actually changed (cache invalidation).
  const before = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, id),
  });
  if (!before) throw new DashboardNotFoundError(id);

  // When the layout reference changes, resolve the new layout up front so an
  // invalid reference is rejected before any write (Req 9.6, 9.7) and the new
  // base preset's slot count is known for the removed-slot cleanup (Req 9.9).
  const updates: Partial<typeof schema.dashboards.$inferInsert> = { ...input };
  let newSlotCount: number | undefined;
  if (input.layoutId !== undefined) {
    const layout = await requireLayout(db, input.layoutId);
    newSlotCount = slotCountForBasePreset(layout.basePresetKey);
  }

  const [updated] = await db
    .update(schema.dashboards)
    .set(updates)
    .where(eq(schema.dashboards.id, id))
    .returning();

  if (!updated) throw new DashboardNotFoundError(id);

  recordEvent(db, {
    type: 'dashboard-updated',
    description: `Dashboard updated: id ${updated.id} (${updated.name})`,
    dashboardId: updated.id,
  });

  // Invalidate cached device images when a rendering-relevant field actually
  // changed (Req 5.2). A name-only edit — or a refresh-interval-only edit,
  // which never alters the image, only scheduled cadence — marks nothing
  // (Req 5.4). `layoutId`, `orientation` and the box styles determine the
  // rendered image. The same bump also makes the list thumbnail stale (lazy
  // regeneration on the next preview.png GET; no render here).
  const renderRelevantChanged =
    updated.layoutId !== before.layoutId ||
    updated.orientation !== before.orientation ||
    updated.boxBorderStyle !== before.boxBorderStyle ||
    updated.boxBorderWidth !== before.boxBorderWidth ||
    updated.boxBorderColor !== before.boxBorderColor ||
    updated.boxBackground !== before.boxBackground;
  let removedSlots: number[] = [];

  // If the layout changed, remove slot assignments that are out of range for
  // the new base preset's slot count.
  if (newSlotCount !== undefined) {
    // Find all slot assignments for this dashboard with slotIndex >= newSlotCount
    const outOfRange = await db.query.dashboardWidgets.findMany({
      where: and(eq(schema.dashboardWidgets.dashboardId, id)),
    });

    const toRemove = outOfRange.filter((dw) => dw.slotIndex >= newSlotCount!);
    removedSlots = toRemove.map((dw) => dw.slotIndex);

    if (toRemove.length > 0) {
      await db.delete(schema.dashboardWidgets).where(
        and(
          eq(schema.dashboardWidgets.dashboardId, id),
          inArray(
            schema.dashboardWidgets.slotIndex,
            toRemove.map((dw) => dw.slotIndex),
          ),
        ),
      );
    }
  }

  // Bump AFTER the slot cleanup: a render that reads the new revision must also
  // see the cleaned-up slots, otherwise it would stamp the new revision on
  // content that still has the removed slots.
  const visualChanged = renderRelevantChanged || removedSlots.length > 0;
  if (visualChanged) {
    bumpRevisionForDashboards(db, [id]);
  }
  // Re-read so the returned revision-derived fields reflect the bump above.
  const current = await getDashboard(db, id);
  return {
    dashboard: current,
    removedSlots,
    visualChanged,
  };
}

/**
 * Deletes a dashboard. Refuses with `DashboardInUseError` (mapped to 409) when
 * the dashboard is still referenced, as either (Requirement 2.6):
 *   - a page default — a `device_pages` row whose `defaultDashboardId = id`, or
 *   - a page schedule — a `schedules` row whose `dashboardId = id`.
 * The error lists the usage sites (which device/page, and which schedule ids).
 *
 * Force semantics (Phase 2): `device_pages.defaultDashboardId` is NOT NULL, so
 * a page default cannot be nulled out and there is no safe fallback dashboard to
 * reassign it to. Therefore `force` can only resolve the *schedule* references:
 * it deletes referencing schedules, then re-checks. If the dashboard is still a
 * page default after that, deletion is STILL refused with `DashboardInUseError`
 * (now listing only the page defaults) — force cannot violate the page's NOT NULL
 * default. The caller must first reassign those pages' defaults.
 */
export async function deleteDashboard(db: DbClient, id: number, force = false): Promise<void> {
  const dashboard = await getDashboard(db, id);

  // Resolve page-default references to meaningful usage sites (deviceId + pageOrder).
  async function findPageReferences(): Promise<DashboardPageReference[]> {
    const pages = await db.query.devicePages.findMany({
      where: eq(schema.devicePages.defaultDashboardId, id),
    });
    return pages.map((p) => ({ deviceId: p.deviceId, pageOrder: p.pageOrder }));
  }

  const referencingPages = await findPageReferences();
  const referencingSchedules = await db.query.schedules.findMany({
    where: eq(schema.schedules.dashboardId, id),
  });

  const hasRefs = referencingPages.length > 0 || referencingSchedules.length > 0;

  if (hasRefs && !force) {
    throw new DashboardInUseError({
      pages: referencingPages,
      schedules: referencingSchedules.map((s) => s.id),
    });
  }

  if (hasRefs && force) {
    // Force can safely remove referencing schedules …
    if (referencingSchedules.length > 0) {
      await db.delete(schema.schedules).where(eq(schema.schedules.dashboardId, id));
    }
    // … but it cannot resolve a page default (NOT NULL, no fallback). If any
    // page still uses this dashboard as its default, refuse even under force.
    if (referencingPages.length > 0) {
      throw new DashboardInUseError({
        pages: referencingPages,
        schedules: [],
      });
    }
  }

  // Remove dashboard_widgets
  await db.delete(schema.dashboardWidgets).where(eq(schema.dashboardWidgets.dashboardId, id));
  // Remove render_cache
  await db.delete(schema.renderCache).where(eq(schema.renderCache.dashboardId, id));
  // Remove the dashboard itself
  await db.delete(schema.dashboards).where(eq(schema.dashboards.id, id));

  // Reference the just-deleted id: the entity ref is a plain nullable int,
  // not an FK, so historical trace events outlive the entity (design §1).
  recordEvent(db, {
    type: 'dashboard-deleted',
    description: `Dashboard deleted: id ${id} (${dashboard.name})`,
    dashboardId: id,
  });
}

/**
 * Clones an existing dashboard (shallow clone).
 *
 * Copies all dashboard properties (name with " (copy)" suffix, layout,
 * orientation, box styling, refresh interval) and replicates slot
 * assignments pointing to the same existing widgets.
 * Does NOT clone renderCache, device assignments, or schedules.
 */
export async function cloneDashboard(db: DbClient, id: number) {
  const existing = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, id),
  });
  if (!existing) {
    throw new DashboardNotFoundError(id);
  }

  // Insert the cloned dashboard row. The clone copies the source's `layoutId`
  // (a shared reference — the clone points at the same layout row).
  const [inserted] = await db
    .insert(schema.dashboards)
    .values({
      name: `${existing.name} (copy)`,
      layoutId: existing.layoutId,
      orientation: existing.orientation,
      boxBorderStyle: existing.boxBorderStyle,
      boxBorderWidth: existing.boxBorderWidth,
      boxBorderColor: existing.boxBorderColor,
      boxBackground: existing.boxBackground,
      refreshIntervalSeconds: existing.refreshIntervalSeconds,
    })
    .returning();

  const newId = inserted!.id;

  // Replicate slot assignments
  const slots = await db.query.dashboardWidgets.findMany({
    where: eq(schema.dashboardWidgets.dashboardId, id),
  });

  if (slots.length > 0) {
    await db.insert(schema.dashboardWidgets).values(
      slots.map((s) => ({
        dashboardId: newId,
        widgetId: s.widgetId,
        slotIndex: s.slotIndex,
      })),
    );
  }

  recordEvent(db, {
    type: 'dashboard-created',
    description: `Dashboard created: id ${newId} (${inserted!.name})`,
    dashboardId: newId,
  });

  return {
    ...formatDashboard(inserted!),
    previewGeneratedAt: null as string | null,
    previewStale: false,
  };
}

// ─── Slot assignment ────────────────────────────────────────────────────────

/**
 * Assigns a widget to a slot in a dashboard. Validates:
 * - Dashboard exists
 * - Widget exists
 * - slotIndex is in range [0, slotCount)
 *
 * If the slot already has an assignment, it is replaced (upsert behavior via
 * the PK constraint on (dashboardId, slotIndex)).
 */
export async function assignWidgetToSlot(
  db: DbClient,
  dashboardId: number,
  slotIndex: number,
  widgetId: number,
): Promise<boolean> {
  const dashboard = await getDashboard(db, dashboardId);

  // Resolve the slot count from the dashboard's referenced layout's base
  // preset (Req 9.9), not the former `layoutTemplate` string. Every dashboard
  // created/updated through this service has a non-null, resolvable `layoutId`.
  if (dashboard.layoutId === null) {
    throw new InvalidLayoutTemplateError('(dashboard has no layoutId)');
  }
  const layout = await requireLayout(db, dashboard.layoutId);
  const slotCount = slotCountForBasePreset(layout.basePresetKey);

  if (slotIndex < 0 || slotIndex >= slotCount) {
    throw new SlotIndexOutOfRangeError(slotIndex, slotCount);
  }

  // Verify widget exists
  const widget = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, widgetId),
  });
  if (!widget) throw new WidgetNotFoundError(widgetId);

  // Re-assigning the same widget to the slot is not a visual change.
  const current = await db.query.dashboardWidgets.findFirst({
    where: and(
      eq(schema.dashboardWidgets.dashboardId, dashboardId),
      eq(schema.dashboardWidgets.slotIndex, slotIndex),
    ),
  });
  if (current?.widgetId === widgetId) return false;
  // Upsert: delete existing + insert (SQLite doesn't support ON CONFLICT on
  // composite PKs well in Drizzle's insert API, so we delete first)
  await db
    .delete(schema.dashboardWidgets)
    .where(
      and(
        eq(schema.dashboardWidgets.dashboardId, dashboardId),
        eq(schema.dashboardWidgets.slotIndex, slotIndex),
      ),
    );

  await db.insert(schema.dashboardWidgets).values({
    dashboardId,
    widgetId,
    slotIndex,
  });

  // A slot's widget changed → the rendered image changes (Req 5.2).
  bumpRevisionForDashboards(db, [dashboardId]);
  return true;
}

/**
 * Removes a widget assignment from a specific slot.
 */
export async function removeWidgetFromSlot(
  db: DbClient,
  dashboardId: number,
  slotIndex: number,
): Promise<boolean> {
  await getDashboard(db, dashboardId);

  const removed = await db
    .delete(schema.dashboardWidgets)
    .where(
      and(
        eq(schema.dashboardWidgets.dashboardId, dashboardId),
        eq(schema.dashboardWidgets.slotIndex, slotIndex),
      ),
    )
    .returning();

  // Only a real removal changes the rendered image; clearing an already-empty
  // slot marks nothing (Req 5.2, 5.4).
  if (removed.length > 0) {
    bumpRevisionForDashboards(db, [dashboardId]);
    return true;
  }
  return false;
}

/**
 * Lists all widget assignments for a dashboard, ordered by slot index.
 */
export async function listDashboardWidgets(db: DbClient, dashboardId: number) {
  await getDashboard(db, dashboardId);

  const rows = await db.query.dashboardWidgets.findMany({
    where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
  });

  // Enrich with widget name and type
  if (rows.length === 0) return [];

  const widgetIds = rows.map((r) => r.widgetId);
  const widgets = await db
    .select({ id: schema.widgets.id, name: schema.widgets.name, type: schema.widgets.type })
    .from(schema.widgets)
    .where(inArray(schema.widgets.id, widgetIds));

  const widgetMap = new Map(widgets.map((w) => [w.id, w]));

  return rows.map((r) => ({
    slotIndex: r.slotIndex,
    widgetId: r.widgetId,
    widgetName: widgetMap.get(r.widgetId)?.name ?? null,
    widgetType: widgetMap.get(r.widgetId)?.type ?? null,
  }));
}

// ─── Formatting ─────────────────────────────────────────────────────────────

/**
 * Format a DB row into a clean API response object, converting
 * refreshIntervalSeconds to refreshIntervalMinutes (matching the widget pattern).
 */
function formatDashboard(row: typeof schema.dashboards.$inferSelect) {
  // `revision` is internal render bookkeeping, not part of the API.
  const { refreshIntervalSeconds, revision: _revision, ...rest } = row;
  return {
    ...rest,
    refreshIntervalMinutes: Math.round(refreshIntervalSeconds / 60),
  };
}

// ─── Dashboard list-thumbnail preview (regenerable cache) ────────────────────

/**
 * Module-level single-flight for persisted dashboard-preview regeneration,
 * keyed by dashboardId. Concurrent regenerate calls for the same dashboard join
 * the running render, unless an edit happened since it started: then they share
 * one follow-up render (rerun-if-outdated, see `RerunSingleFlight`). Independent
 * of the DashboardRenderer's own per-(dashboard,device) single-flight.
 */
const dashboardPreviewFlight = new RerunSingleFlight<void, number>(sameRevision);

/** Exposed for testing: clears the dashboard-preview single-flight. */
export function _clearDashboardPreviewInFlight(): void {
  dashboardPreviewFlight.clear();
}

/**
 * Regenerates a dashboard's persisted list-thumbnail preview (the Dashboards
 * list reads this via `GET /api/dashboards/:id/preview.png`).
 *
 * The preview is rendered on the generic "dumb" preview device
 * ({@link PREVIEW_DEVICE_LARGE} — full-colour 800x480, the same profile the
 * edit-menu live preview uses), via `renderer.renderPreview`, so it never reads
 * or writes the real per-(dashboard,device) `render_cache` and works even when
 * no device is assigned. The resulting PNG is upserted into `dashboard_previews`
 * (REGENERABLE: excluded from backups, wiped on restore, refilled on save and
 * by the post-restore regeneration pass).
 *
 * Awaitable (returns a promise) so the restore regeneration pass can bound its
 * concurrency; the on-save callers use {@link triggerDashboardPreviewRegen} for
 * fire-and-forget behaviour. Never throws: a render failure is logged and the
 * previous preview row (if any) is left intact.
 */
export async function regenerateDashboardPreview(
  db: DbClient,
  dashboardId: number,
  renderer: DashboardRenderer,
  options: { postRestore?: boolean } = {},
): Promise<void> {
  return dashboardPreviewFlight.run(
    String(dashboardId),
    () => readRevision(db, dashboardId),
    async (revision) => {
      // A restore that begins while this preview renders makes the result (and
      // its revision stamp) belong to the old installation: drop it. Only the
      // explicit post-restore pass (which runs under the active gate, after the
      // apply) may persist while the gate is active; every other caller (e.g.
      // regenerate-on-view) does nothing while a restore is running, because the
      // apply may still wipe the table and reuse this dashboard id at revision 0.
      // The guard check and the write below have no await in between; this relies
      // on better-sqlite3 being synchronous.
      const canPersist = renderer.restoreGuard(options.postRestore === true);
      if (!canPersist()) return;
      try {
        const image = await renderer.renderPreview(dashboardId, PREVIEW_DEVICE_LARGE);
        if (!image || !canPersist()) {
          // Missing dashboard/layout or a render failure — renderPreview already
          // logged the reason. Leave any existing preview row untouched.
          return;
        }
        const generatedAt = new Date().toISOString();
        await db
          .insert(schema.dashboardPreviews)
          .values({
            dashboardId,
            imageData: image,
            generatedAt,
            dashboardRev: revision,
          })
          .onConflictDoUpdate({
            target: schema.dashboardPreviews.dashboardId,
            set: {
              imageData: image,
              generatedAt,
              dashboardRev: revision,
            },
          });
      } catch {
        // Fire-and-forget semantics: a persisted-preview failure must never break
        // the triggering save/restore. The error is intentionally swallowed here
        // (renderPreview logs render-level failures).
      }
    },
  );
}

/** Default bound on a regenerate-on-view render (mirrors the image endpoint's 30 s). */
export const DASHBOARD_PREVIEW_REGEN_TIMEOUT_MS = 30_000;

/**
 * Runs {@link regenerateDashboardPreview} bounded by `timeoutMs`. Resolves
 * `true` when the regeneration finished within the bound, `false` on timeout.
 * On timeout the underlying render keeps running (and may still refresh the
 * row later); the timer is always cleared so nothing leaks.
 */
export async function regenerateDashboardPreviewWithTimeout(
  db: DbClient,
  dashboardId: number,
  renderer: DashboardRenderer,
  timeoutMs: number = DASHBOARD_PREVIEW_REGEN_TIMEOUT_MS,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      regenerateDashboardPreview(db, dashboardId, renderer).then(() => true as const),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fire-and-forget wrapper around {@link regenerateDashboardPreview} for the
 * on-save call sites (create/update/clone/slot-assign/slot-remove), mirroring
 * the widgets service's fire-and-forget preview regeneration. Returns
 * immediately; errors are handled inside and never surface to the caller.
 */
export function triggerDashboardPreviewRegen(
  db: DbClient,
  dashboardId: number,
  renderer: DashboardRenderer,
): void {
  void regenerateDashboardPreview(db, dashboardId, renderer);
}

/**
 * Regenerates the list thumbnail of every dashboard that contains the widget,
 * without bumping any revision (so no device cache is invalidated). Used when
 * a widget stores its first data: the thumbnail is drawn from stored data, so
 * it would otherwise keep the "no data yet" placeholder. Fire-and-forget.
 */
export function triggerPreviewRegenForWidget(
  db: DbClient,
  widgetId: number,
  renderer: DashboardRenderer,
): void {
  const rows = db
    .select({ dashboardId: schema.dashboardWidgets.dashboardId })
    .from(schema.dashboardWidgets)
    .where(eq(schema.dashboardWidgets.widgetId, widgetId))
    .all();
  for (const dashboardId of new Set(rows.map((r) => r.dashboardId))) {
    triggerDashboardPreviewRegen(db, dashboardId, renderer);
  }
}
