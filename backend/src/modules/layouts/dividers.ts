/**
 * Pure divider-percentage helpers for the Flexible Layouts feature.
 *
 * A layout's *structure* (slot count, columns, rows, per-slot grid geometry)
 * stays in `layoutTemplates.ts`. What becomes first-class and editable is the
 * per-axis track *sizing*: the `Divider_Percentages`.
 *
 * These helpers are deliberately pure (no DB, no I/O) so they can be shared by
 * the Layouts_Service (validation) and the render engine (equal-share
 * detection) and exhaustively property-tested.
 *
 * Requirements: 1.1, 2.3, 3.4, 3.5, 4.5, 4.6, 11.2, 11.4
 */

import { LAYOUT_TEMPLATES, type LayoutTemplateKey } from '../dashboards/layoutTemplates.js';

/**
 * Per-axis track sizing for a layout. Both arrays are always present; a
 * single-track axis is `[100]`. `columnSizes.length === basePreset.columns`
 * and `rowSizes.length === basePreset.rows` (Req 1.1).
 */
export interface DividerPercentages {
  columnSizes: number[];
  rowSizes: number[];
}

/** Minimum size (percent) any single track may occupy (Req 3.5, 4.6). */
export const MIN_TRACK_PERCENT = 10;

/** Default per-track tolerance for equal-share detection (Req 11.2). */
const EQUAL_SHARE_TOL = 0.01;

/** Default tolerance for the axis-sum check (Req 3.4, 4.5, 11.4). */
const AXIS_SUM_TOL = 0.01;

/**
 * Widened sum tolerance for validation so the seeded equal-share arrays (e.g.
 * `1x3` stored as `[33.33, 33.33, 33.33]`, sum 99.99) round-trip as valid.
 * Design Decision D4: an axis is treated as summing to 100 when
 * `|sum - 100| <= 0.05` OR every track is within `EQUAL_SHARE_TOL` of `100/N`.
 */
const VALIDATION_SUM_TOL = 0.05;

/**
 * Equal-share default for a base preset (Req 2.3).
 *
 * `columnSizes` has one entry per column and `rowSizes` one per row, each track
 * carrying an equal `100 / trackCount` share. The repeating value is rounded to
 * two decimal places so a 3-track axis is stored as `33.33` (Design Decision
 * D4) — unambiguously within the equal-share tolerance band.
 */
export function equalShareDividers(key: LayoutTemplateKey): DividerPercentages {
  const template = LAYOUT_TEMPLATES[key];
  return {
    columnSizes: equalShareAxis(template.columns),
    rowSizes: equalShareAxis(template.rows),
  };
}

/** Builds a single equal-share axis of the given track count. */
function equalShareAxis(trackCount: number): number[] {
  const share = Math.round((100 / trackCount) * 100) / 100;
  return Array.from({ length: trackCount }, () => share);
}

/**
 * True when every track is within `tol` of `100 / N` (Req 11.2). Used by the
 * render engine to decide whether an axis can be emitted as the byte-identical
 * legacy `repeat(N, 1fr)` string.
 *
 * An empty axis is never equal-share (there is no well-defined share).
 */
export function isEqualShareAxis(sizes: number[], tol: number = EQUAL_SHARE_TOL): boolean {
  if (sizes.length === 0) {
    return false;
  }
  const share = 100 / sizes.length;
  return sizes.every((p) => Math.abs(p - share) <= tol);
}

/**
 * Axis validity for the render engine (Req 11.4): the track count matches
 * `expectedCount`, every track is strictly positive, and the sum is within
 * `tol` of 100 or every track is an equal share (see {@link isEqualShareAxis}).
 */
export function isAxisValid(
  sizes: number[],
  expectedCount: number,
  tol: number = AXIS_SUM_TOL,
): boolean {
  if (sizes.length !== expectedCount) {
    return false;
  }
  if (!sizes.every((p) => typeof p === 'number' && Number.isFinite(p) && p > 0)) {
    return false;
  }
  const sum = sizes.reduce((acc, p) => acc + p, 0);
  // Same rule as the layout validation (Design Decision D4): an axis whose
  // tracks are all an equal share also counts as summing to 100. The seeded
  // defaults are rounded to two decimals (3 tracks -> [33.33, 33.33, 33.33],
  // sum 99.99, 0.010000000000005 away from 100 in floating point), so the sum
  // check alone would reject them and the engine would log a warning on every
  // render of a 3-track layout.
  return Math.abs(sum - 100) <= tol || isEqualShareAxis(sizes);
}

/**
 * True when an axis sums to 100 under the widened validation tolerance
 * (Design Decision D4): `|sum - 100| <= VALIDATION_SUM_TOL` OR every track is
 * within `EQUAL_SHARE_TOL` of `100 / N`.
 */
function axisSumValidForValidation(sizes: number[]): boolean {
  const sum = sizes.reduce((acc, p) => acc + p, 0);
  if (Math.abs(sum - 100) <= VALIDATION_SUM_TOL) {
    return true;
  }
  return isEqualShareAxis(sizes, EQUAL_SHARE_TOL);
}

/**
 * Full `Divider_Percentages` validation against a base preset
 * (Req 3.4/3.5/4.5/4.6). Checks, per axis:
 *   - track count equals the preset's columns/rows,
 *   - every track is a finite number `>= MIN_TRACK_PERCENT`,
 *   - the axis sums to 100 under the widened equal-share tolerance (D4).
 *
 * Returns a discriminated result carrying a human-readable `reason` on failure
 * so the service can surface it in an `InvalidDividerPercentagesError`.
 */
export function validateDividers(
  key: LayoutTemplateKey,
  dp: DividerPercentages,
): { ok: true } | { ok: false; reason: string } {
  const template = LAYOUT_TEMPLATES[key];

  const columnResult = validateAxis('columnSizes', dp.columnSizes, template.columns);
  if (!columnResult.ok) {
    return columnResult;
  }
  const rowResult = validateAxis('rowSizes', dp.rowSizes, template.rows);
  if (!rowResult.ok) {
    return rowResult;
  }
  return { ok: true };
}

/** Validates a single axis for `validateDividers`. */
function validateAxis(
  axis: 'columnSizes' | 'rowSizes',
  sizes: unknown,
  expectedCount: number,
): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(sizes)) {
    return { ok: false, reason: `${axis} must be an array` };
  }
  if (sizes.length !== expectedCount) {
    return {
      ok: false,
      reason: `${axis} must have ${expectedCount} track(s), got ${sizes.length}`,
    };
  }
  for (const p of sizes) {
    if (typeof p !== 'number' || !Number.isFinite(p)) {
      return { ok: false, reason: `${axis} contains a non-finite value` };
    }
    if (p < MIN_TRACK_PERCENT) {
      return {
        ok: false,
        reason: `${axis} track ${p} is below the ${MIN_TRACK_PERCENT}% minimum`,
      };
    }
  }
  if (!axisSumValidForValidation(sizes as number[])) {
    const sum = (sizes as number[]).reduce((acc, p) => acc + p, 0);
    return { ok: false, reason: `${axis} must sum to 100, got ${sum}` };
  }
  return { ok: true };
}

/**
 * Safe JSON parse of the stored `dividerPercentages` text column. Returns the
 * parsed `DividerPercentages` when the JSON is an object carrying two numeric
 * arrays; returns `null` on malformed JSON or a shape mismatch so callers can
 * fall back to equal tracks (Req 11.4).
 */
export function parseDividerPercentages(json: string): DividerPercentages | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  const { columnSizes, rowSizes } = candidate;
  if (!isNumberArray(columnSizes) || !isNumberArray(rowSizes)) {
    return null;
  }
  return { columnSizes, rowSizes };
}

/** True when the value is an array of finite numbers. */
function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}
