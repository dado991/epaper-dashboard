/**
 * Flexible Layouts — data seeding run by the migrate runner.
 *
 * The steering rule "never hand-write migration SQL / never edit
 * `backend/drizzle/`" is honored by performing the *data* work (seeding the
 * seven built-in layouts) in this dedicated TypeScript module. Drizzle still
 * owns every *schema* change via `db:generate`; this module runs after those
 * migrations are applied.
 *
 * Both functions are safe to call on every backend startup:
 *   - `seedBuiltinLayouts` is idempotent (keyed on `builtin_key`): a re-run
 *     inserts nothing because every key already exists, so the seven stay
 *     unique and stable (Req 2.1).
 *   - `backfillDashboardLayouts` runs in a single transaction and is a no-op
 *     once every dashboard has a non-null `layout_id`; it aborts (rolls back)
 *     on any unmapped/null/empty former `layout_template` (Req 9.5, 13.2).
 *   - `resetMinFetchIntervals` runs exactly once (guarded by an `app_config`
 *     marker): it sets each widget's `min_fetch_interval_seconds` from the
 *     shared provider policy and backfills `last_success_at` (Req 3.5).
 *
 * Requirements: 2.1, 2.2, 2.3, 3.5, 9.1, 9.2, 9.4, 9.5, 13.1, 13.2
 */

import type Database from 'better-sqlite3';
import {
  LAYOUT_TEMPLATE_KEYS,
  LAYOUT_TEMPLATES,
  type LayoutTemplateKey,
} from '../modules/dashboards/layoutTemplates.js';
import { equalShareDividers } from '../modules/layouts/dividers.js';
import { classifyDataSource, type WidgetDataSource } from '../modules/widgets/dataSource.js';

/**
 * Seeds one read-only Built_In_Layout row per Base_Preset, idempotently.
 *
 * For each preset key, a row is inserted only when no row with that
 * `builtin_key` already exists (SELECT-then-INSERT guard — there is no DB
 * UNIQUE index on `builtin_key`, so the guard is the enforcement point). Each
 * seeded row carries (Req 2.1–2.3):
 *   - `builtin_key = basePresetKey`,
 *   - `read_only = 1`,
 *   - `name = LAYOUT_TEMPLATES[key].label`,
 *   - `divider_percentages = JSON.stringify(equalShareDividers(key))`.
 *
 * Because the guard keys on `builtin_key`, re-runs insert nothing: the
 * built-ins stay unique and stable (Req 2.1).
 */
export function seedBuiltinLayouts(sqlite: Database.Database): void {
  const existsStmt = sqlite.prepare('SELECT 1 FROM layouts WHERE builtin_key = ? LIMIT 1');
  const insertStmt = sqlite.prepare(
    `INSERT INTO layouts (name, builtin_key, read_only, base_preset_key, divider_percentages)
     VALUES (?, ?, 1, ?, ?)`,
  );

  const seedAll = sqlite.transaction((keys: readonly LayoutTemplateKey[]) => {
    for (const key of keys) {
      const already = existsStmt.get(key);
      if (already) {
        continue;
      }
      const template = LAYOUT_TEMPLATES[key];
      const dividerPercentages = JSON.stringify(equalShareDividers(key));
      insertStmt.run(template.label, key, key, dividerPercentages);
    }
  });

  seedAll(LAYOUT_TEMPLATE_KEYS);
}

interface DashboardLayoutRow {
  id: number;
  layout_id: number | null;
  layout_template: string | null;
}

/**
 * Backfills `dashboards.layout_id` from each dashboard's former
 * `layout_template` string, in a single transaction (Req 9.2, 9.4, 13.1).
 *
 * Runs only while the former `dashboards.layout_template` column still exists
 * (the column-drop migration is sequenced after backfill). For every dashboard
 * with a null `layout_id`, it looks up the Built_In_Layout whose `builtin_key`
 * string-equals the former `layout_template` and sets `layout_id` to that
 * built-in's id. If the former value is null, empty, or matches no built-in,
 * it throws — the transaction rolls back, leaving every `layout_id` and
 * `layout_template` untouched, and the message carries the offending dashboard
 * id + value (Req 9.5, 13.2).
 *
 * No-op (and does not throw) once `layout_template` has been dropped or every
 * dashboard already has a non-null `layout_id`, so it is safe on every
 * startup.
 */
export function backfillDashboardLayouts(sqlite: Database.Database): void {
  if (!dashboardsHasLayoutTemplateColumn(sqlite)) {
    // The former column is already gone; the backfill has nothing to do and
    // every `layout_id` is non-null by invariant.
    return;
  }

  const selectUnmapped = sqlite.prepare(
    `SELECT id, layout_id, layout_template
       FROM dashboards
      WHERE layout_id IS NULL`,
  );
  const findBuiltin = sqlite.prepare('SELECT id FROM layouts WHERE builtin_key = ? LIMIT 1');
  const updateLayoutId = sqlite.prepare('UPDATE dashboards SET layout_id = ? WHERE id = ?');

  const backfillAll = sqlite.transaction(() => {
    const rows = selectUnmapped.all() as DashboardLayoutRow[];
    for (const row of rows) {
      const former = row.layout_template;
      if (former === null || former.length === 0) {
        throw new Error(
          `backfillDashboardLayouts: dashboard ${row.id} has a null/empty layout_template and cannot be mapped to a built-in layout`,
        );
      }
      const match = findBuiltin.get(former) as { id: number } | undefined;
      if (!match) {
        throw new Error(
          `backfillDashboardLayouts: dashboard ${row.id} has layout_template "${former}" that matches no built-in layout`,
        );
      }
      updateLayoutId.run(match.id, row.id);
    }
  });

  backfillAll();
}

/**
 * True when the `dashboards` table still has the former `layout_template`
 * column. After the column-drop migration runs, backfill becomes a no-op.
 */
function dashboardsHasLayoutTemplateColumn(sqlite: Database.Database): boolean {
  const columns = sqlite.prepare(`PRAGMA table_info('dashboards')`).all() as Array<{
    name: string;
  }>;
  return columns.some((column) => column.name === 'layout_template');
}

/**
 * `app_config` marker key guarding the one-time min-fetch-interval reset.
 * Its presence means {@link resetMinFetchIntervals} has already run and must
 * never run again (Req 3.5).
 */
const MIN_FETCH_INTERVAL_RESET_MARKER = 'min_fetch_interval_reset_v1';

interface WidgetResetRow {
  id: number;
  type: string;
  config: string;
  last_fetched_at: string | null;
  last_fetch_status: string | null;
}

/**
 * One-time startup normalisation that establishes a sane baseline for the
 * per-widget minimum fetch interval and backfills `last_success_at`
 * (Req 3.5), run by the migrate runner after migrations are applied — the
 * same data-only, idempotent pattern as {@link backfillDashboardLayouts}.
 *
 * Guarded by an `app_config` marker (`min_fetch_interval_reset_v1`): on the
 * first run it does the work and inserts the marker in the SAME transaction,
 * so it executes exactly once per database. Every subsequent startup finds the
 * marker and returns immediately as a no-op.
 *
 * For every existing widget it:
 *   - classifies the widget via the shared provider policy
 *     ({@link classifyDataSource}, so url-mode `static_image` counts as
 *     `remote`), parsing its `config` JSON;
 *   - sets `min_fetch_interval_seconds = 900` for `remote` widgets and `0` for
 *     `static` / `computed` widgets (which are never fetched);
 *   - backfills `last_success_at = last_fetched_at` where the last fetch
 *     succeeded (`last_fetch_status = 'ok'`), leaving it null otherwise.
 *
 * A widget whose `config` is not valid JSON is classified as `remote` (the
 * safe default, matching the registry's unknown-type behaviour), so a bad
 * config still gets the fetched baseline rather than being silently skipped.
 */
export function resetMinFetchIntervals(sqlite: Database.Database): void {
  const marker = sqlite
    .prepare('SELECT 1 FROM app_config WHERE key = ? LIMIT 1')
    .get(MIN_FETCH_INTERVAL_RESET_MARKER);
  if (marker) {
    // Already run on this database — never run again (Req 3.5).
    return;
  }

  const selectWidgets = sqlite.prepare(
    `SELECT id, type, config, last_fetched_at, last_fetch_status FROM widgets`,
  );
  const updateWidget = sqlite.prepare(
    `UPDATE widgets
        SET min_fetch_interval_seconds = ?,
            last_success_at = ?
      WHERE id = ?`,
  );
  const insertMarker = sqlite.prepare(
    `INSERT INTO app_config (key, value) VALUES (?, ?)`,
  );

  const resetAll = sqlite.transaction(() => {
    const rows = selectWidgets.all() as WidgetResetRow[];
    for (const row of rows) {
      const policy = classifyWidgetPolicy(row.type, row.config);
      const minInterval = policy === 'remote' ? 900 : 0;
      const lastSuccessAt = row.last_fetch_status === 'ok' ? row.last_fetched_at : null;
      updateWidget.run(minInterval, lastSuccessAt, row.id);
    }
    // Insert the marker in the SAME transaction so the step runs exactly once.
    insertMarker.run(MIN_FETCH_INTERVAL_RESET_MARKER, new Date().toISOString());
  });

  resetAll();
}

/**
 * Classifies a widget by its stored `type` + `config` JSON via the shared
 * provider policy, falling back to `'remote'` (the registry's safe default)
 * when the config is malformed or a provider's policy resolver throws on it.
 * A widget is therefore never silently misclassified as static/computed, so a
 * bad config still gets the fetched baseline rather than being skipped.
 */
function classifyWidgetPolicy(type: string, config: string): WidgetDataSource {
  let parsed: unknown;
  try {
    parsed = JSON.parse(config);
  } catch {
    return 'remote';
  }
  try {
    return classifyDataSource(type, parsed);
  } catch {
    return 'remote';
  }
}
