import { and, eq, inArray } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { recordEvent } from '../events/recorder.js';
import { getSlotCount, isValidLayoutTemplate } from './layoutTemplates.js';

// ─── Error classes ──────────────────────────────────────────────────────────

export class InvalidLayoutTemplateError extends Error {
  constructor(template: string) {
    super(`Invalid layout template: '${template}'`);
    this.name = 'InvalidLayoutTemplateError';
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
    super(
      `This dashboard cannot be deleted because ${parts.join('; ')}.`,
    );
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
  layoutTemplate: string;
  orientation: string;
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  refreshIntervalSeconds?: number;
}

export interface UpdateDashboardInput {
  name?: string;
  layoutTemplate?: string;
  orientation?: string;
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  refreshIntervalSeconds?: number;
}

// ─── Dashboard CRUD ─────────────────────────────────────────────────────────

export async function createDashboard(db: DbClient, input: CreateDashboardInput) {
  if (!isValidLayoutTemplate(input.layoutTemplate)) {
    throw new InvalidLayoutTemplateError(input.layoutTemplate);
  }

  const [inserted] = await db
    .insert(schema.dashboards)
    .values({
      name: input.name,
      layoutTemplate: input.layoutTemplate,
      orientation: input.orientation,
      ...(input.boxBorderStyle !== undefined && { boxBorderStyle: input.boxBorderStyle }),
      ...(input.boxBorderWidth !== undefined && { boxBorderWidth: input.boxBorderWidth }),
      ...(input.boxBorderColor !== undefined && { boxBorderColor: input.boxBorderColor }),
      ...(input.boxBackground !== undefined && { boxBackground: input.boxBackground }),
      ...(input.refreshIntervalSeconds !== undefined && { refreshIntervalSeconds: input.refreshIntervalSeconds }),
    })
    .returning();

  recordEvent(db, {
    type: 'dashboard-created',
    description: `Dashboard created: id ${inserted!.id} (${inserted!.name})`,
    dashboardId: inserted!.id,
  });

  return formatDashboard(inserted!);
}

export async function listDashboards(db: DbClient) {
  const rows = await db.query.dashboards.findMany();
  return rows.map(formatDashboard);
}

export async function getDashboard(db: DbClient, id: number) {
  const dashboard = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, id),
  });
  if (!dashboard) throw new DashboardNotFoundError(id);
  return formatDashboard(dashboard);
}

/**
 * Updates a dashboard. If `layoutTemplate` changes, slot assignments whose
 * index exceeds the new template's slot count are removed (Requirement 2.5,
 * correctness property 7). Returns the updated dashboard and, when slots were
 * invalidated, the list of removed slot indices.
 */
export async function updateDashboard(
  db: DbClient,
  id: number,
  input: UpdateDashboardInput,
): Promise<{ dashboard: ReturnType<typeof formatDashboard>; removedSlots: number[] }> {
  // Ensure the dashboard exists
  await getDashboard(db, id);

  if (input.layoutTemplate !== undefined && !isValidLayoutTemplate(input.layoutTemplate)) {
    throw new InvalidLayoutTemplateError(input.layoutTemplate);
  }

  const [updated] = await db
    .update(schema.dashboards)
    .set(input)
    .where(eq(schema.dashboards.id, id))
    .returning();

  if (!updated) throw new DashboardNotFoundError(id);

  recordEvent(db, {
    type: 'dashboard-updated',
    description: `Dashboard updated: id ${updated.id} (${updated.name})`,
    dashboardId: updated.id,
  });

  let removedSlots: number[] = [];

  // If the layout template changed, remove slots that are out of range
  if (input.layoutTemplate !== undefined) {
    const newSlotCount = getSlotCount(input.layoutTemplate)!;
    // Find all slot assignments for this dashboard with slotIndex >= newSlotCount
    const outOfRange = await db.query.dashboardWidgets.findMany({
      where: and(
        eq(schema.dashboardWidgets.dashboardId, id),
      ),
    });

    const toRemove = outOfRange.filter((dw) => dw.slotIndex >= newSlotCount);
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

  return { dashboard: formatDashboard(updated), removedSlots };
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
export async function deleteDashboard(
  db: DbClient,
  id: number,
  force = false,
): Promise<void> {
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

  // Insert the cloned dashboard row
  const [inserted] = await db
    .insert(schema.dashboards)
    .values({
      name: `${existing.name} (copy)`,
      layoutTemplate: existing.layoutTemplate,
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

  return formatDashboard(inserted!);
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
): Promise<void> {
  const dashboard = await getDashboard(db, dashboardId);

  const slotCount = getSlotCount(dashboard.layoutTemplate);
  if (slotCount === undefined) {
    throw new InvalidLayoutTemplateError(dashboard.layoutTemplate);
  }

  if (slotIndex < 0 || slotIndex >= slotCount) {
    throw new SlotIndexOutOfRangeError(slotIndex, slotCount);
  }

  // Verify widget exists
  const widget = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, widgetId),
  });
  if (!widget) throw new WidgetNotFoundError(widgetId);

  // Upsert: delete existing + insert (SQLite doesn't support ON CONFLICT on
  // composite PKs well in Drizzle's insert API, so we delete first)
  await db.delete(schema.dashboardWidgets).where(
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
}

/**
 * Removes a widget assignment from a specific slot.
 */
export async function removeWidgetFromSlot(
  db: DbClient,
  dashboardId: number,
  slotIndex: number,
): Promise<void> {
  await getDashboard(db, dashboardId);

  await db.delete(schema.dashboardWidgets).where(
    and(
      eq(schema.dashboardWidgets.dashboardId, dashboardId),
      eq(schema.dashboardWidgets.slotIndex, slotIndex),
    ),
  );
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
  const { refreshIntervalSeconds, ...rest } = row;
  return {
    ...rest,
    refreshIntervalMinutes: Math.round(refreshIntervalSeconds / 60),
  };
}
