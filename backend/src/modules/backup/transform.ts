import {
  CURRENT_BACKUP_FORMAT_VERSION,
  type DeviceRow,
  type LayoutRow,
  type LegacyDeviceRowV3,
  type LegacyDashboardRowV1,
  type LegacyWidgetRowV2,
  type LogicalData,
  type WidgetRow,
} from './format.js';
import {
  LAYOUT_TEMPLATE_KEYS,
  LAYOUT_TEMPLATES,
  type LayoutTemplateKey,
} from '../dashboards/layoutTemplates.js';
import { equalShareDividers } from '../layouts/dividers.js';

/**
 * Backup format-version transform registry.
 *
 * The backup format is **logical** and versioned by `backupFormatVersion`
 * (independent of the Drizzle schema). To keep older backups usable across
 * application upgrades, {@link transformToCurrent} brings a backup's
 * {@link LogicalData} forward from the version it was written at to
 * {@link CURRENT_BACKUP_FORMAT_VERSION} by composing a chain of
 * {@link TransformFn}s, one per version step `n -> n+1`.
 *
 * Each Format_Transform is **pure**: it derives a new {@link LogicalData} from
 * its input and never mutates live data, the input value, the database, or the
 * filesystem (Req 7.3).
 *
 * A transform may also report **skipped** rows — data from the old format that
 * cannot be faithfully migrated forward (e.g. a legacy dashboard whose
 * `layoutTemplate` matches no known base preset). Skipped rows are dropped from
 * the returned data and surfaced to the restore orchestrator, which, when any
 * skips occur, pauses the restore and asks the user to choose a partial restore
 * or abort. A clean upgrade (no skips) restores transparently.
 *
 * A declared older version with no registered path to the current version is a
 * missing-link error (Req 7.4): {@link transformToCurrent} throws a
 * {@link MissingTransformError}.
 */

/** A single piece of old-format data that could not be migrated forward. */
export interface SkippedItem {
  /** The entity kind the skipped row belongs to (e.g. 'dashboards'). */
  entity: string;
  /** The row's identifier, when it has one (e.g. the dashboard id). */
  id: number | string | null;
  /** A short human-readable label (e.g. the dashboard name). */
  label: string;
  /** Why the row could not be migrated. */
  reason: string;
}

/** The result of a single transform step or the whole chain. */
export interface TransformResult {
  /** The upgraded logical data (skipped rows removed). */
  data: LogicalData;
  /** Rows that could not be migrated forward and were dropped. */
  skipped: SkippedItem[];
}

/**
 * A pure transformation from one Backup_Format_Version to the next. Given the
 * {@link LogicalData} as read at version `n`, it returns the equivalent data at
 * version `n + 1` plus any rows it had to skip. It must not mutate its input
 * (Req 7.3).
 */
export type TransformFn = (data: LogicalData) => TransformResult;

/**
 * Error thrown by {@link transformToCurrent} when the chain from the source
 * version to {@link CURRENT_BACKUP_FORMAT_VERSION} has no transform registered
 * for some step (a missing link — Req 7.4). The restore engine surfaces this as
 * a failing Validation_Result; no live data is mutated.
 */
export class MissingTransformError extends Error {
  /** The version step (`version -> version + 1`) that had no transform. */
  readonly missingStep: number;

  constructor(missingStep: number) {
    super(
      `No transform registered to bring backup format version ${missingStep} ` +
        `to ${missingStep + 1}; cannot reach current version ${CURRENT_BACKUP_FORMAT_VERSION}.`,
    );
    this.name = 'MissingTransformError';
    this.missingStep = missingStep;
  }
}

/**
 * Deterministically synthesizes the built-in Layout rows for a v1 -> v2
 * upgrade. A v1 Backup_Archive predates the `layouts` table, so the built-ins
 * must be reconstructed from the fixed Base_Preset registry. Ids are assigned
 * 1..N in ascending preset-key order (the same order Layouts_Service/seed list
 * built-ins), each row read-only with equal-share divider percentages — exactly
 * what the live seed produces for a fresh install.
 *
 * The returned map resolves a legacy `layoutTemplate` key to its synthesized
 * built-in id so dashboards can be remapped.
 */
function synthesizeBuiltinLayouts(): { rows: LayoutRow[]; idByKey: Map<string, number> } {
  const sortedKeys = [...LAYOUT_TEMPLATE_KEYS].sort();
  const rows: LayoutRow[] = [];
  const idByKey = new Map<string, number>();
  sortedKeys.forEach((key, index) => {
    const id = index + 1;
    idByKey.set(key, id);
    rows.push({
      id,
      name: LAYOUT_TEMPLATES[key as LayoutTemplateKey].label,
      builtinKey: key,
      readOnly: 1,
      basePresetKey: key,
      dividerPercentages: JSON.stringify(equalShareDividers(key as LayoutTemplateKey)),
    });
  });
  return { rows, idByKey };
}

/**
 * v1 -> v2 (Flexible Layouts). A v1 backup has no `layouts` and its dashboards
 * carry a `layoutTemplate` base-preset string instead of a `layoutId`. This
 * transform:
 *   - synthesizes the built-in layouts into `data.layouts` (deterministic ids),
 *   - rewrites each dashboard: drop `layoutTemplate`, add the matching built-in
 *     `layoutId`.
 *
 * A legacy `layoutTemplate` that matches no base preset cannot be migrated: the
 * dashboard is **skipped** (dropped from the result and reported), along with
 * the rows that depend on it (its `dashboard_widgets`, any `device_pages` whose
 * default points at it, and `schedules` targeting it) so the upgraded data
 * stays referentially consistent. The orchestrator turns a non-empty skip list
 * into a user partial-restore / abort decision.
 *
 * Pure: derives a fresh LogicalData; never mutates the input (Req 7.3).
 */
const transformV1ToV2: TransformFn = (data) => {
  const { rows: layoutRows, idByKey } = synthesizeBuiltinLayouts();
  const skipped: SkippedItem[] = [];

  // A v1 payload's dashboards are LegacyDashboardRowV1 (layoutTemplate, no
  // layoutId). Partition into mappable (remapped) and skipped (unknown preset).
  const legacyDashboards = data.dashboards as unknown as LegacyDashboardRowV1[];
  const dashboards: LogicalData['dashboards'] = [];
  const skippedDashboardIds = new Set<number>();

  for (const d of legacyDashboards) {
    const layoutId = idByKey.get(d.layoutTemplate);
    if (layoutId === undefined) {
      skippedDashboardIds.add(d.id);
      skipped.push({
        entity: 'dashboards',
        id: d.id,
        label: d.name,
        reason: `layout template "${d.layoutTemplate}" is not a known base preset`,
      });
      continue;
    }
    const { layoutTemplate: _layoutTemplate, ...rest } = d;
    dashboards.push({ ...rest, layoutId } as LogicalData['dashboards'][number]);
  }

  // If any dashboard was skipped, cascade the drop to its dependents so the
  // upgraded payload passes referential-integrity validation.
  let dashboardWidgets = data.dashboardWidgets;
  let devicePages = data.devicePages;
  let schedules = data.schedules;

  if (skippedDashboardIds.size > 0) {
    for (const dw of data.dashboardWidgets) {
      if (skippedDashboardIds.has(dw.dashboardId)) {
        skipped.push({
          entity: 'dashboardWidgets',
          id: dw.dashboardId,
          label: `slot ${dw.slotIndex} of dashboard ${dw.dashboardId}`,
          reason: 'its dashboard was skipped',
        });
      }
    }
    dashboardWidgets = data.dashboardWidgets.filter(
      (dw) => !skippedDashboardIds.has(dw.dashboardId),
    );

    for (const p of data.devicePages) {
      if (skippedDashboardIds.has(p.defaultDashboardId)) {
        skipped.push({
          entity: 'devicePages',
          id: p.id,
          label: `page ${p.pageOrder} of device ${p.deviceId}`,
          reason: `its default dashboard ${p.defaultDashboardId} was skipped`,
        });
      }
    }
    devicePages = data.devicePages.filter((p) => !skippedDashboardIds.has(p.defaultDashboardId));

    const droppedPageIds = new Set(
      data.devicePages
        .filter((p) => skippedDashboardIds.has(p.defaultDashboardId))
        .map((p) => p.id),
    );
    for (const sch of data.schedules) {
      if (skippedDashboardIds.has(sch.dashboardId) || droppedPageIds.has(sch.pageId)) {
        skipped.push({
          entity: 'schedules',
          id: sch.id,
          label: `schedule ${sch.id}`,
          reason: 'it references a skipped dashboard or page',
        });
      }
    }
    schedules = data.schedules.filter(
      (sch) => !skippedDashboardIds.has(sch.dashboardId) && !droppedPageIds.has(sch.pageId),
    );
  }

  return {
    data: {
      ...data,
      layouts: layoutRows,
      dashboards,
      dashboardWidgets,
      devicePages,
      schedules,
    },
    skipped,
  };
};

/**
 * Fallback minimum-fetch floor (seconds) applied by the v2 -> v3 transform when
 * a legacy widget's `refreshIntervalSeconds` is missing or not a valid
 * non-negative number. Matches the live schema default for remote widgets
 * (`min_fetch_interval_seconds` default 900 / 15 min).
 */
const DEFAULT_MIN_FETCH_INTERVAL_SECONDS = 900;

/**
 * v2 -> v3 (minimum fetch interval + fetch resilience). A v2 widget row carried
 * a single `refreshIntervalSeconds` field and none of the Phase-2
 * fetch-bookkeeping columns. This transform rewrites each widget row:
 *   - drop `refreshIntervalSeconds`,
 *   - set `minFetchIntervalSeconds` to the preserved legacy value (the user's
 *     configured interval is kept verbatim — the former reset step is gone);
 *     a missing/invalid legacy value falls back to
 *     {@link DEFAULT_MIN_FETCH_INTERVAL_SECONDS},
 *   - default the three new columns: `lastSuccessAt = null`,
 *     `nextRetryAt = null`, `fetchErrorCount = 0`.
 *
 * Only the `widgets` entity changes shape; every other entity is carried
 * forward untouched. No rows are ever skipped (every v2 widget maps cleanly).
 *
 * The downstream startup step `normalizeWidgetConfigs` (run from migrate.ts on
 * every boot) strips any `conversionMode`/`thresholdValue` keys left in a
 * widget's `config` JSON, so this transform does not need to touch `config`.
 *
 * Pure: derives a fresh LogicalData; never mutates the input (Req 7.3).
 */
const transformV2ToV3: TransformFn = (data) => {
  const legacyWidgets = data.widgets as unknown as LegacyWidgetRowV2[];

  const widgets: WidgetRow[] = legacyWidgets.map((w) => {
    const { refreshIntervalSeconds, ...rest } = w;
    const minFetchIntervalSeconds =
      typeof refreshIntervalSeconds === 'number' &&
      Number.isFinite(refreshIntervalSeconds) &&
      refreshIntervalSeconds >= 0
        ? refreshIntervalSeconds
        : DEFAULT_MIN_FETCH_INTERVAL_SECONDS;

    return {
      ...rest,
      minFetchIntervalSeconds,
      lastSuccessAt: null,
      nextRetryAt: null,
      fetchErrorCount: 0,
    };
  });

  return {
    data: {
      ...data,
      widgets,
    },
    skipped: [],
  };
};

/** v3 image formats mapped to their v4 replacement; anything else becomes 'png'. */
const V4_IMAGE_FORMAT: Record<string, DeviceRow['imageFormat']> = {
  png: 'png',
  jpeg: 'jpeg',
  bmp: 'bmp24',
};

/** Default JPEG quality given to v3 devices (sharp's own default). */
const DEFAULT_JPEG_QUALITY_V4 = 80;

/**
 * v3 -> v4 (standard image formats). Rewrites each device row:
 *   - `imageFormat` 'bmp' becomes 'bmp24' (the v3 BMP was already 24-bit, so a
 *     device keeps receiving identical bytes), 'raw' and any unknown value
 *     become 'png'; 'png' and 'jpeg' are kept,
 *   - `jpegQuality` is added with the default 80.
 *
 * Only the `devices` entity changes shape; no rows are skipped.
 *
 * Pure: derives a fresh LogicalData; never mutates the input (Req 7.3).
 */
const transformV3ToV4: TransformFn = (data) => {
  const legacyDevices = data.devices as unknown as LegacyDeviceRowV3[];
  const devices: DeviceRow[] = legacyDevices.map((d) => ({
    ...d,
    imageFormat: V4_IMAGE_FORMAT[d.imageFormat] ?? 'png',
    jpegQuality: DEFAULT_JPEG_QUALITY_V4,
  }));
  return { data: { ...data, devices }, skipped: [] };
};

/**
 * Registry of Format_Transforms keyed by the source version: `TRANSFORMS[n]`
 * brings data from version `n` to version `n + 1`.
 *
 * Forward-compatibility extension point: when the format changes again, bump
 * {@link CURRENT_BACKUP_FORMAT_VERSION} in format.ts and register the matching
 * `n -> n+1` entry here.
 */
const TRANSFORMS: Record<number, TransformFn> = {
  1: transformV1ToV2,
  2: transformV2ToV3,
  3: transformV3ToV4,
};

/**
 * Brings {@link LogicalData} written at `fromVersion` forward to
 * {@link CURRENT_BACKUP_FORMAT_VERSION} by composing the registered transform
 * chain `fromVersion -> fromVersion + 1 -> ... -> CURRENT`, accumulating any
 * skipped rows across every step.
 *
 * - When `fromVersion === CURRENT_BACKUP_FORMAT_VERSION`, no transform is
 *   applied and the data is returned unchanged with no skips (identity, Req 7.2).
 * - When `fromVersion` is older, each step's transform is applied in order,
 *   each producing a fresh value (the transforms are pure — Req 7.3).
 * - When a step in the chain has no registered transform, a
 *   {@link MissingTransformError} is thrown (missing link — Req 7.4).
 *
 * @param data The logical data as read at `fromVersion`.
 * @param fromVersion The Backup_Format_Version the data was written at.
 * @returns The upgraded data plus the accumulated list of skipped rows.
 * @throws {MissingTransformError} When the forward chain is incomplete.
 */
export function transformToCurrent(data: LogicalData, fromVersion: number): TransformResult {
  let current = data;
  const skipped: SkippedItem[] = [];
  for (let version = fromVersion; version < CURRENT_BACKUP_FORMAT_VERSION; version++) {
    const transform = TRANSFORMS[version];
    if (!transform) {
      throw new MissingTransformError(version);
    }
    const result = transform(current);
    current = result.data;
    skipped.push(...result.skipped);
  }
  return { data: current, skipped };
}
