/**
 * Layouts_Service — CRUD, validation, and reference lookup for the Flexible
 * Layouts feature.
 *
 * A layout's *structure* (slot count, columns, rows, per-slot grid geometry)
 * stays in `layoutTemplates.ts`; a `layouts` row owns only the per-axis track
 * sizing (`Divider_Percentages`) plus a name and the built-in/custom marker.
 * Dashboards reference a layout by `layoutId`, so editing a layout's
 * percentages affects every referencing dashboard on its *next* render. No
 * re-render happens here, but a divider change DOES mark the referencing
 * dashboards' cached device images stale so the edit reaches devices on their
 * next render opportunity (Render & Refresh Consistency Req 5.2). A name-only
 * edit marks nothing (Req 5.4).
 *
 * All functions take `db: DbClient` first, mirroring Dashboards_Service. Each
 * create/update validates in the order base preset -> name -> dividers and
 * throws before any DB write, so a rejected request persists nothing
 * (Req 1.7, 3.x, 4.x, 10.5).
 *
 * Requirements: 1.4, 1.5, 1.6, 1.7, 2.4, 2.5, 2.6, 3.1-3.8, 4.1-4.7, 7.5,
 * 8.1-8.5, 10.2, 10.3, 10.5
 */

import { asc, eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { markStaleForLayout, markThumbnailStaleForLayout } from '../render/cacheInvalidation.js';
import { isValidLayoutTemplate, type LayoutTemplateKey } from '../dashboards/layoutTemplates.js';
import { parseDividerPercentages, validateDividers, type DividerPercentages } from './dividers.js';

// ─── Error classes ──────────────────────────────────────────────────────────
// Mirror the dashboards module style: a named Error subclass per failure mode,
// mapped to HTTP status at the route layer (see design Error Handling table).

/** Targeted layout id does not exist (-> 404). */
export class LayoutNotFoundError extends Error {
  constructor(id: number) {
    super(`Layout with id ${id} not found`);
    this.name = 'LayoutNotFoundError';
  }
}

/** Attempt to modify or delete a read-only (built-in) layout (-> 409). */
export class LayoutReadOnlyError extends Error {
  constructor(id: number) {
    super(`Layout with id ${id} is read-only and cannot be modified or deleted`);
    this.name = 'LayoutReadOnlyError';
  }
}

/**
 * Base preset key is not one of the valid base presets, or an update attempts to change the
 * immutable base preset of an existing layout (-> 400).
 */
export class InvalidBasePresetError extends Error {
  constructor(key: string) {
    super(`Invalid base preset key: '${key}'`);
    this.name = 'InvalidBasePresetError';
  }
}

/** Divider percentages failed validation (-> 400); `reason` is human-readable. */
export class InvalidDividerPercentagesError extends Error {
  constructor(reason: string) {
    super(`Invalid divider percentages: ${reason}`);
    this.name = 'InvalidDividerPercentagesError';
  }
}

/** Name is blank, whitespace-only, or longer than 100 characters (-> 400). */
export class InvalidLayoutNameError extends Error {
  constructor() {
    super('Layout name must be 1 to 100 non-blank characters');
    this.name = 'InvalidLayoutNameError';
  }
}

/**
 * Deletion blocked because one or more dashboards still reference the layout
 * (-> 409). Carries the complete referencing set so the route can surface it
 * (Req 8.4), mirroring `DashboardInUseError`.
 */
export class LayoutInUseError extends Error {
  readonly references: { id: number; name: string }[];
  constructor(references: { id: number; name: string }[]) {
    const sites = references.map((r) => `${r.id} (${r.name})`).join(', ');
    super(`This layout cannot be deleted because it is referenced by dashboard(s): ${sites}.`);
    this.name = 'LayoutInUseError';
    this.references = references;
  }
}

// ─── Types ──────────────────────────────────────────────────────────────────

/** A layout as returned by the service, with `dividerPercentages` parsed. */
export interface LayoutResult {
  id: number;
  name: string;
  builtinKey: string | null;
  readOnly: number;
  basePresetKey: string;
  dividerPercentages: DividerPercentages;
}

export interface CreateLayoutInput {
  name: string;
  basePresetKey: string;
  dividerPercentages: DividerPercentages;
}

export interface UpdateLayoutInput {
  name?: string;
  // Accepted so a mismatch can be rejected (base preset is immutable, Req 3.8).
  basePresetKey?: string;
  dividerPercentages?: DividerPercentages;
}

// ─── Validation helpers ───────────────────────────────────────────────────────

/** 1..100 characters and not blank/whitespace-only (Req 3.3, 4.4). */
function isValidName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length >= 1 && name.length <= 100;
}

/**
 * Formats a stored `layouts` row into a `LayoutResult`, parsing the JSON
 * `dividerPercentages` text column. A malformed stored value (should not occur
 * for rows written by this service) falls back to empty axes so the shape is
 * always well-formed.
 */
function formatLayout(row: typeof schema.layouts.$inferSelect): LayoutResult {
  const parsed = parseDividerPercentages(row.dividerPercentages) ?? {
    columnSizes: [],
    rowSizes: [],
  };
  return {
    id: row.id,
    name: row.name,
    builtinKey: row.builtinKey,
    readOnly: row.readOnly,
    basePresetKey: row.basePresetKey,
    dividerPercentages: parsed,
  };
}

// ─── Reads ──────────────────────────────────────────────────────────────────

/**
 * Returns all layouts: built-ins first (ordered by `builtinKey`), then customs
 * (ordered by ascending `id`). Built-ins are sourced from `layouts` rows, never
 * from code (Req 2.4, 2.5, 3.6).
 */
export async function listLayouts(db: DbClient): Promise<LayoutResult[]> {
  const rows = await db.query.layouts.findMany();

  const builtins = rows
    .filter((row) => row.builtinKey !== null)
    .sort((a, b) => (a.builtinKey! < b.builtinKey! ? -1 : a.builtinKey! > b.builtinKey! ? 1 : 0));
  const customs = rows.filter((row) => row.builtinKey === null).sort((a, b) => a.id - b.id);

  return [...builtins, ...customs].map(formatLayout);
}

/** Returns a single layout; throws `LayoutNotFoundError` if missing (Req 4.3, 8.5). */
export async function getLayout(db: DbClient, id: number): Promise<LayoutResult> {
  const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.id, id) });
  if (!row) {
    throw new LayoutNotFoundError(id);
  }
  return formatLayout(row);
}

// ─── Create ───────────────────────────────────────────────────────────────────

/**
 * Creates a Custom_Layout (Req 3.1). Validation order — base preset -> name ->
 * dividers — each throwing before the insert so a rejected request persists
 * nothing (Req 1.7, 3.2-3.5). The row is written with `builtinKey = null` and
 * `readOnly = 0` (Req 1.4). Returns the created layout with parsed dividers.
 */
export async function createLayout(db: DbClient, input: CreateLayoutInput): Promise<LayoutResult> {
  if (!isValidLayoutTemplate(input.basePresetKey)) {
    throw new InvalidBasePresetError(input.basePresetKey);
  }
  const key: LayoutTemplateKey = input.basePresetKey;

  if (!isValidName(input.name)) {
    throw new InvalidLayoutNameError();
  }

  const dividerResult = validateDividers(key, input.dividerPercentages);
  if (!dividerResult.ok) {
    throw new InvalidDividerPercentagesError(dividerResult.reason);
  }

  const [inserted] = await db
    .insert(schema.layouts)
    .values({
      name: input.name,
      builtinKey: null,
      readOnly: 0,
      basePresetKey: key,
      dividerPercentages: JSON.stringify(input.dividerPercentages),
    })
    .returning();

  return formatLayout(inserted!);
}

// ─── Update ───────────────────────────────────────────────────────────────────

/**
 * Updates a Custom_Layout's name and/or divider percentages (Req 4.1, 4.2).
 *
 * Loads the row (404 if missing), rejects read-only layouts with a conflict
 * (Req 2.6), rejects any attempt to change the immutable base preset (Req 3.8),
 * then validates name/dividers as applicable. On any rejection the row is left
 * unchanged (Req 4.4-4.6, 10.5). Only valid fields are persisted; the base
 * preset's track count/structure is retained because dividers are validated
 * against the stored base preset (Req 4.7). Does not re-render or touch the
 * render cache (Req 10.2, 10.3).
 */
export async function updateLayout(
  db: DbClient,
  id: number,
  input: UpdateLayoutInput,
): Promise<LayoutResult> {
  const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.id, id) });
  if (!row) {
    throw new LayoutNotFoundError(id);
  }

  if (row.readOnly) {
    throw new LayoutReadOnlyError(id);
  }

  // Base preset is immutable: reject any value that differs from the stored key
  // (Req 3.8). An identical value is a harmless no-op.
  if (input.basePresetKey !== undefined && input.basePresetKey !== row.basePresetKey) {
    throw new InvalidBasePresetError(input.basePresetKey);
  }

  if (input.name !== undefined && !isValidName(input.name)) {
    throw new InvalidLayoutNameError();
  }

  if (input.dividerPercentages !== undefined) {
    // The stored base preset is one of the valid base presets (written by this service or
    // the seed), so this narrows safely.
    const dividerResult = validateDividers(
      row.basePresetKey as LayoutTemplateKey,
      input.dividerPercentages,
    );
    if (!dividerResult.ok) {
      throw new InvalidDividerPercentagesError(dividerResult.reason);
    }
  }

  const updates: Partial<typeof schema.layouts.$inferInsert> = {};
  if (input.name !== undefined) {
    updates.name = input.name;
  }
  if (input.dividerPercentages !== undefined) {
    updates.dividerPercentages = JSON.stringify(input.dividerPercentages);
  }

  // Nothing valid to change -> return the current row unchanged.
  if (Object.keys(updates).length === 0) {
    return formatLayout(row);
  }

  const [updated] = await db
    .update(schema.layouts)
    .set(updates)
    .where(eq(schema.layouts.id, id))
    .returning();

  // Invalidate cached device images for every dashboard using this layout when
  // the divider percentages actually changed (Req 5.2). The base preset is
  // immutable (rejected above), so dividers are the only rendering-relevant
  // field; a name-only edit leaves `dividerPercentages` out of `updates` and
  // marks nothing (Req 5.4).
  if (
    updates.dividerPercentages !== undefined &&
    updates.dividerPercentages !== row.dividerPercentages
  ) {
    await markStaleForLayout(db, id);
    await markThumbnailStaleForLayout(db, id);
  }

  return formatLayout(updated!);
}

// ─── References + delete ──────────────────────────────────────────────────────

/**
 * Returns `{ id, name }` for every dashboard whose `layoutId` equals `id`, in
 * ascending dashboard id order; `[]` when none (Req 7.5, 8.4). Used by both the
 * in-use warning and the in-use delete error.
 */
export async function getLayoutReferences(
  db: DbClient,
  id: number,
): Promise<{ id: number; name: string }[]> {
  const rows = await db
    .select({ id: schema.dashboards.id, name: schema.dashboards.name })
    .from(schema.dashboards)
    .where(eq(schema.dashboards.layoutId, id))
    .orderBy(asc(schema.dashboards.id));
  return rows;
}

/**
 * Deletes a Custom_Layout (Req 8.3). Loads the row (404 if missing, Req 8.5),
 * rejects read-only layouts with a conflict (Req 8.2), then counts referencing
 * dashboards; if any reference it, rejects with `LayoutInUseError` carrying the
 * complete list and leaves everything unchanged (Req 8.1, 8.4). Otherwise the
 * row is removed.
 */
export async function deleteLayout(db: DbClient, id: number): Promise<void> {
  const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.id, id) });
  if (!row) {
    throw new LayoutNotFoundError(id);
  }

  if (row.readOnly) {
    throw new LayoutReadOnlyError(id);
  }

  const references = await getLayoutReferences(db, id);
  if (references.length > 0) {
    throw new LayoutInUseError(references);
  }

  await db.delete(schema.layouts).where(eq(schema.layouts.id, id));
}
