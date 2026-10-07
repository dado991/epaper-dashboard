/**
 * Flexible Layouts — data seeding + backfill run by the migrate runner.
 *
 * The steering rule "never hand-write migration SQL / never edit
 * `backend/drizzle/`" is honored by performing the *data* work (seeding the
 * seven built-in layouts, backfilling `dashboards.layout_id`) in this
 * dedicated TypeScript module. Drizzle still owns every *schema* change via
 * `db:generate`; this module runs after those migrations are applied.
 *
 * Both functions are safe to call on every backend startup:
 *   - `seedBuiltinLayouts` is idempotent (keyed on `builtin_key`): a re-run
 *     inserts nothing because every key already exists, so the seven stay
 *     unique and stable (Req 2.1).
 *   - `backfillDashboardLayouts` runs in a single transaction and is a no-op
 *     once every dashboard has a non-null `layout_id`; it aborts (rolls back)
 *     on any unmapped/null/empty former `layout_template` (Req 9.5, 13.2).
 *
 * Requirements: 2.1, 2.2, 2.3, 9.1, 9.2, 9.4, 9.5, 13.1, 13.2
 */

import type Database from 'better-sqlite3';
import {
  LAYOUT_TEMPLATE_KEYS,
  LAYOUT_TEMPLATES,
  type LayoutTemplateKey,
} from '../modules/dashboards/layoutTemplates.js';
import { equalShareDividers } from '../modules/layouts/dividers.js';

/**
 * Seeds one read-only Built_In_Layout row per Base_Preset, idempotently.
 *
 * For each of the seven preset keys, a row is inserted only when no row with
 * that `builtin_key` already exists (SELECT-then-INSERT guard — there is no DB
 * UNIQUE index on `builtin_key`, so the guard is the enforcement point). Each
 * seeded row carries (Req 2.1–2.3):
 *   - `builtin_key = basePresetKey`,
 *   - `read_only = 1`,
 *   - `name = LAYOUT_TEMPLATES[key].label`,
 *   - `divider_percentages = JSON.stringify(equalShareDividers(key))`.
 *
 * Because the guard keys on `builtin_key`, re-runs insert nothing: the seven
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
