/**
 * Flexible Layouts — data seeding run by the migrate runner.
 *
 * The steering rule "never hand-write migration SQL / never edit
 * `backend/drizzle/`" is honored by performing the *data* work (seeding the
 * seven built-in layouts) in this dedicated TypeScript module. Drizzle still
 * owns every *schema* change via `db:generate`; this module runs after those
 * migrations are applied.
 *
 * `seedBuiltinLayouts` is idempotent (keyed on `builtin_key`): a re-run inserts
 * nothing because every key already exists, so the seven stay unique and
 * stable (Req 2.1). It is safe to call on every backend startup.
 *
 * The schema is consolidated into a single baseline migration, so there are no
 * data backfills here: a fresh install creates the current schema outright, and
 * (per the pre-release breaking-changes steering) schema changes are a clean
 * regenerated baseline rather than data-preserving conversions of an existing
 * dev DB.
 *
 * Requirements: 2.1, 2.2, 2.3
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
 * For each preset key, a row is inserted only when no row with that
 * `builtin_key` already exists (SELECT-then-INSERT guard — there is no DB
 * UNIQUE index on `builtin_key`, so the guard is the enforcement point). Each
 * seeded row carries (Req 2.1-2.3):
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
