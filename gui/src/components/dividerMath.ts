/**
 * Pure divider-editor math for the Flexible Layouts Divider_Editor.
 *
 * These helpers are intentionally side-effect-free so the editor's drag and
 * numeric-input behavior can be unit-tested directly (see `dividerMath.test.ts`)
 * without mounting a component. The component wires pointer events and numeric
 * inputs to `applyDrag` / `applyNumericEntry`.
 *
 * Model: a divider splits a Region into two complementary tracks whose
 * percentages sum to 100. The leading track's percentage is the value we track;
 * the trailing track is always its `complement`. A dragged position is first
 * `snap`-ped to the nearest `SNAP_STEP`, then `clamp`-ed into the valid range
 * `[MIN_REGION_SIZE, 100 − MIN_REGION_SIZE]` so neither track drops below the
 * minimum. Snapping happens before clamping (Req 5.5).
 *
 * Requirements: 5.3, 5.4, 5.5, 5.6, 5.7, 5.9, 5.10
 */

/** The percentage increment a dragged divider snaps to (Req 5.6). */
export const SNAP_STEP = 5;

/** The smallest allowed percentage for any single track (Req 5.7). */
export const MIN_REGION_SIZE = 10;

/** The largest a leading track may be so its complement stays ≥ the minimum. */
export const MAX_REGION_SIZE = 100 - MIN_REGION_SIZE;

/**
 * Rounds `value` to the nearest multiple of `SNAP_STEP` (ties round up, via
 * `Math.round`). This is applied to a raw dragged percentage *before* the
 * min-size clamp (Req 5.5). Non-finite input returns `0` so downstream clamping
 * still yields a valid track.
 */
export function snap(value: number, step: number = SNAP_STEP): number {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) {
    return 0;
  }
  return Math.round(value / step) * step;
}

/**
 * Clamps `value` into `[min, max]`. Used to hold a divider at the
 * `[MIN_REGION_SIZE, 100 − MIN_REGION_SIZE]` boundary so neither track drops
 * below the Minimum_Region_Size (Req 5.7). Non-finite input returns `min`.
 */
export function clamp(
  value: number,
  min: number = MIN_REGION_SIZE,
  max: number = MAX_REGION_SIZE,
): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Returns the complementary track percentage so the pair sums to 100
 * (Req 5.3, 5.4). `complement(complement(v)) === v` for any `v`.
 */
export function complement(value: number): number {
  return 100 - value;
}

/** The resolved pair of a Region's two complementary track percentages. */
export interface DividerPair {
  /** Leading track percentage, snapped and clamped into the valid range. */
  value: number;
  /** Trailing track percentage, always `100 − value`. */
  complement: number;
}

/**
 * Resolves a raw dragged (or otherwise proposed) leading-track percentage into
 * a valid complementary pair: snap to the nearest `SNAP_STEP`, then clamp into
 * `[MIN_REGION_SIZE, 100 − MIN_REGION_SIZE]`, holding the divider at the
 * boundary when clamped, and set the complementary track to `100 − value`
 * (Req 5.3, 5.5, 5.7). The result always satisfies
 * `value + complement === 100` with both tracks ≥ `MIN_REGION_SIZE`.
 */
export function applyDrag(rawValue: number, step: number = SNAP_STEP): DividerPair {
  const value = clamp(snap(rawValue, step));
  return { value, complement: complement(value) };
}

/** Outcome of validating a numeric percentage entry (Req 5.4, 5.10). */
export type NumericEntryResult = { valid: true; pair: DividerPair } | { valid: false };

/**
 * Validates a numeric input entry for a track's leading percentage. Accepts an
 * integer-or-decimal value in `[MIN_REGION_SIZE, 100 − MIN_REGION_SIZE]`
 * inclusive and returns the resolved complementary pair (Req 5.4). A
 * non-numeric, empty, or out-of-range entry is rejected (`valid: false`) so the
 * caller retains the track's last valid value and flags the input (Req 5.10).
 *
 * Unlike `applyDrag`, a numeric entry is *not* snapped — the administrator's
 * explicit value is honored as entered, only range-checked.
 */
export function applyNumericEntry(raw: string | number): NumericEntryResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : raw;
  if (trimmed === '' || trimmed === null || trimmed === undefined) {
    return { valid: false };
  }
  const value = typeof trimmed === 'number' ? trimmed : Number(trimmed);
  if (!Number.isFinite(value) || value < MIN_REGION_SIZE || value > MAX_REGION_SIZE) {
    return { valid: false };
  }
  return { valid: true, pair: { value, complement: complement(value) } };
}

/**
 * Equal-share track sizes for an axis of `trackCount` tracks (Req 2.3 mirror).
 * Each track carries `100 / trackCount` rounded to two decimals so a 3-track
 * axis reads `33.33` — consistent with the backend `equalShareDividers` seed so
 * a freshly-created custom layout's defaults round-trip as valid.
 */
export function equalShareAxis(trackCount: number): number[] {
  if (!Number.isFinite(trackCount) || trackCount <= 0) {
    return [100];
  }
  const share = Math.round((100 / trackCount) * 100) / 100;
  return Array.from({ length: trackCount }, () => share);
}

/**
 * Equal-share `DividerPercentages` for a base preset's `columns`/`rows`
 * geometry — the default sizing used when creating a brand-new custom layout.
 */
export function equalShareDividers(
  columns: number,
  rows: number,
): {
  columnSizes: number[];
  rowSizes: number[];
} {
  return { columnSizes: equalShareAxis(columns), rowSizes: equalShareAxis(rows) };
}

/**
 * Proposes a create-time default layout name distinct from `existingNames`
 * (Req 5.9). Starts from the base-preset label and, if that collides, appends
 * an incrementing counter (` 2`, ` 3`, …) until the name is not in the set.
 * The returned name is guaranteed to be absent from `existingNames`.
 */
export function proposeDefaultName(baseLabel: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  const base = baseLabel.trim().length > 0 ? baseLabel.trim() : 'Layout';
  if (!taken.has(base)) {
    return base;
  }
  let counter = 2;
  let candidate = `${base} ${counter}`;
  while (taken.has(candidate)) {
    counter += 1;
    candidate = `${base} ${counter}`;
  }
  return candidate;
}
