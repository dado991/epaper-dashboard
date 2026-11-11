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

/**
 * Strips the obsolete per-widget conversion keys (`conversionMode`,
 * `thresholdValue`) from every stored widget `config` JSON blob.
 *
 * The single conversion pipeline now derives all conversion settings from the
 * device profile, so these two keys no longer belong on a widget's config
 * (Req 9.2). This is a *data* step (not a schema change): it rewrites the JSON
 * text in `widgets.config`, so — like `seedBuiltinLayouts` — it lives here in
 * TypeScript and the steering rule "never hand-write migration SQL" is honored.
 *
 * Idempotent: a second run is a no-op because `json_remove` of an absent key
 * leaves the config unchanged, and the `WHERE` guard only matches rows that
 * still carry at least one of the two keys. It is therefore safe to run on
 * every backend startup (and it also cleans configs that arrive via a restored
 * backup archive).
 *
 * Robustness: only rows whose config is valid JSON *and* actually contain one
 * of the keys are touched. The `json_valid(config)` guard means a malformed
 * (non-JSON) config is left untouched rather than erroring the SQLite JSON
 * functions.
 *
 * Requirements: 9.2
 */
/**
 * Brings every stored device's `image_format` onto the current set of standard
 * formats ('png' | 'jpeg' | 'bmp24' | 'bmp8', see IMAGE_FORMATS in
 * render/pipeline.ts): 'bmp' becomes 'bmp24' (the old BMP was already 24-bit),
 * 'raw' and any other unknown value become 'png'.
 *
 * Idempotent and safe on every startup: a database already on the current set
 * matches no row. Restored backups are upgraded by the v3 -> v4 backup
 * transform; this pass covers databases from before the change.
 */
export function normalizeDeviceImageFormats(sqlite: Database.Database): void {
  // Devices whose cached images were encoded in a removed format ('raw' or an
  // unknown value): drop those cache rows first, so the next request renders
  // a PNG instead of serving raw bytes labelled image/png. 'bmp' was already
  // 24-bit, so 'bmp24' devices keep their cached images.
  const dropCaches = sqlite.prepare(
    `DELETE FROM render_cache
      WHERE device_id IN (
        SELECT id FROM devices WHERE image_format NOT IN ('png', 'jpeg', 'bmp', 'bmp24', 'bmp8')
      )`,
  );
  const renameBmp = sqlite.prepare(
    `UPDATE devices SET image_format = 'bmp24' WHERE image_format = 'bmp'`,
  );
  const toPng = sqlite.prepare(
    `UPDATE devices SET image_format = 'png'
      WHERE image_format NOT IN ('png', 'jpeg', 'bmp24', 'bmp8')`,
  );
  sqlite.transaction(() => {
    dropCaches.run();
    renameBmp.run();
    toPng.run();
  })();
}

export function normalizeWidgetConfigs(sqlite: Database.Database): void {
  const updateStmt = sqlite.prepare(
    `UPDATE widgets
        SET config = json_remove(config, '$.conversionMode', '$.thresholdValue')
      WHERE json_valid(config)
        AND (
          json_extract(config, '$.conversionMode') IS NOT NULL
          OR json_extract(config, '$.thresholdValue') IS NOT NULL
        )`,
  );

  const normalizeAll = sqlite.transaction(() => {
    updateStmt.run();
  });

  normalizeAll();
}
