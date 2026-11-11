import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { DbClient } from '../../db/client.js';
import {
  ENTITY_INSERT_ORDER,
  type AppConfigRow,
  type DashboardRow,
  type DashboardWidgetRow,
  type DeviceRow,
  type DevicePageRow,
  type EntityKind,
  type EventRow,
  type LayoutRow,
  type LogicalData,
  type ScheduleRow,
  type SettingsRow,
  type WidgetRow,
} from './format.js';

/**
 * Transactional apply (import) of a restore.
 *
 * {@link applyRestore} is the Apply phase of the restore engine. It fully
 * replaces every in-scope entity with the backup's rows, preserving the
 * original identifiers, and does so under a fail-safe sequence (Req 10):
 *
 *   1. **Stage assets.** Every restored Backup_Asset is written to a staging
 *      directory under the live image dir and verified (size + checksum) BEFORE
 *      any database write. Any write/verify failure throws here, so the DB
 *      transaction is never entered and live data is left untouched
 *      (Req 10.4, 10.5).
 *   2. **DB transaction.** A single synchronous `sqlite.transaction` deletes all
 *      in-scope rows in reverse-FK order, then inserts the restored rows in
 *      FK-safe order with explicit ids preserved. better-sqlite3 transactions
 *      are synchronous and either fully commit or fully roll back on any throw
 *      (Req 10.1, 10.2, 10.3, 10.8).
 *   3. **Place assets.** After the transaction commits, staged files are moved
 *      into the live widget-image dir, replacing any existing files (Req 10.6).
 *   4. **Clear regenerables.** `render_cache` and `widget_previews` are deleted
 *      as part of the wipe and never repopulated, so they stay empty and
 *      regenerate on demand (Req 10.7).
 *   5. **Cleanup.** The staging directory is always removed in a `finally`.
 *
 * The structure is: stage (await) → run sync transaction → place assets (await)
 * → cleanup. Because staging happens before and placement after the synchronous
 * transaction, a staging failure can never leave a committed DB referencing
 * images that were never written.
 */

/** The outcome of {@link applyRestore}. */
export interface ApplyResult {
  /** Number of staged assets successfully placed into the live image dir. */
  assetsWritten: number;
  /** Number of staged assets skipped (e.g. unresolvable archive path). */
  assetsSkipped: number;
}

/** Options controlling an apply. */
export interface ApplyOptions {
  /** Live directory holding widget-image files (`<widgetId>.<ext>`). */
  widgetImageDir: string;
}

/** A single asset staged to disk, ready to be moved into the live dir. */
interface StagedAsset {
  /** Absolute path of the verified file in the staging directory. */
  stagingPath: string;
  /** Absolute destination path in the live widget-image directory. */
  livePath: string;
}

/** Computes the lowercase hex SHA-256 of a byte buffer. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Derives the live-directory file name for an asset keyed by its archive path
 * (e.g. `assets/widget-images/1.png` → `1.png`). Returns `null` when the path
 * does not resolve to a safe base name within the widget-image dir (defense
 * against path traversal in a malformed archive).
 */
function assetFileName(archivePath: string): string | null {
  const base = path.basename(archivePath);
  if (base.length === 0 || base === '.' || base === '..') {
    return null;
  }
  // basename strips any directory component, so the result cannot traverse.
  return base;
}

/**
 * Stages every restored asset to a fresh staging directory and verifies each
 * written file by re-reading it and comparing size + checksum against the
 * source bytes. Throws on the first write/verify failure (Req 10.4, 10.5) so
 * the caller never enters the DB transaction.
 *
 * @returns the staging directory path plus the per-asset move plan, and the
 *          count of assets skipped because their archive path was unusable.
 */
async function stageAssets(
  assets: Map<string, Uint8Array>,
  stagingDir: string,
  widgetImageDir: string,
): Promise<{ staged: StagedAsset[]; skipped: number }> {
  await mkdir(stagingDir, { recursive: true });

  const staged: StagedAsset[] = [];
  let skipped = 0;

  for (const [archivePath, bytes] of assets) {
    const fileName = assetFileName(archivePath);
    if (fileName === null) {
      skipped += 1;
      continue;
    }

    const stagingPath = path.join(stagingDir, fileName);
    await writeFile(stagingPath, bytes);

    // Verify the written file: size then checksum. A mismatch means the write
    // did not land intact — fail before the transaction (Req 10.5).
    const written = await readFile(stagingPath);
    if (written.length !== bytes.length) {
      throw new Error(
        `Asset staging verification failed for "${archivePath}": ` +
          `expected ${bytes.length} bytes, wrote ${written.length}.`,
      );
    }
    if (sha256(new Uint8Array(written)) !== sha256(bytes)) {
      throw new Error(`Asset staging verification failed for "${archivePath}": checksum mismatch.`);
    }

    staged.push({
      stagingPath,
      livePath: path.join(widgetImageDir, fileName),
    });
  }

  return { staged, skipped };
}

/**
 * Builds the prepared INSERT statements and binds each entity kind's rows in
 * FK-safe order, preserving explicit ids. Column lists mirror `db/schema.ts`
 * exactly; booleans/ids are passed through as better-sqlite3 accepts (numbers,
 * strings, null). Composite-key tables (`dashboard_widgets`) and the single-row
 * `settings` table have no autoincrement id to worry about.
 *
 * This runs INSIDE the transaction callback.
 */
function insertAll(sqlite: Database.Database, data: LogicalData): void {
  const insertSettings = sqlite.prepare(
    `INSERT INTO settings
       (id, admin_username, admin_password_hash, timezone, unit_system,
        language, locale, theme, event_retention_hours)
     VALUES
       (@id, @adminUsername, @adminPasswordHash, @timezone, @unitSystem,
        @language, @locale, @theme, @eventRetentionHours)`,
  );
  const insertAppConfig = sqlite.prepare(
    `INSERT INTO app_config (key, value) VALUES (@key, @value)`,
  );
  const insertLayout = sqlite.prepare(
    `INSERT INTO layouts
       (id, name, builtin_key, read_only, base_preset_key, divider_percentages)
     VALUES
       (@id, @name, @builtinKey, @readOnly, @basePresetKey, @dividerPercentages)`,
  );
  const insertDashboard = sqlite.prepare(
    `INSERT INTO dashboards
       (id, name, layout_id, orientation, box_border_style, box_border_width,
        box_border_color, box_background, refresh_interval_seconds)
     VALUES
       (@id, @name, @layoutId, @orientation, @boxBorderStyle, @boxBorderWidth,
        @boxBorderColor, @boxBackground, @refreshIntervalSeconds)`,
  );
  const insertWidget = sqlite.prepare(
    `INSERT INTO widgets
       (id, name, type, config, min_fetch_interval_seconds,
        last_fetched_at, last_data_json, last_fetch_status,
        last_success_at, next_retry_at, fetch_error_count)
     VALUES
       (@id, @name, @type, @config, @minFetchIntervalSeconds,
        @lastFetchedAt, @lastDataJson, @lastFetchStatus,
        @lastSuccessAt, @nextRetryAt, @fetchErrorCount)`,
  );
  const insertDevice = sqlite.prepare(
    `INSERT INTO devices
       (id, name, device_token_hash, resolution_width, resolution_height, orientation,
        color_model, conversion_algorithm, conversion_threshold, image_format, jpeg_quality,
        screen_type, render_mode, min_render_interval_seconds, created_at)
     VALUES
       (@id, @name, @deviceTokenHash, @resolutionWidth, @resolutionHeight, @orientation,
        @colorModel, @conversionAlgorithm, @conversionThreshold, @imageFormat, @jpegQuality,
        @screenType, @renderMode, @minRenderIntervalSeconds, @createdAt)`,
  );
  const insertDevicePage = sqlite.prepare(
    `INSERT INTO device_pages (id, device_id, page_order, default_dashboard_id)
     VALUES (@id, @deviceId, @pageOrder, @defaultDashboardId)`,
  );
  const insertDashboardWidget = sqlite.prepare(
    `INSERT INTO dashboard_widgets (dashboard_id, widget_id, slot_index)
     VALUES (@dashboardId, @widgetId, @slotIndex)`,
  );
  const insertSchedule = sqlite.prepare(
    `INSERT INTO schedules
       (id, page_id, dashboard_id, days_of_week, start_time, end_time, priority, is_active)
     VALUES
       (@id, @pageId, @dashboardId, @daysOfWeek, @startTime, @endTime, @priority, @isActive)`,
  );
  const insertEvent = sqlite.prepare(
    `INSERT INTO events
       (id, event_type, created_at, description, device_id, dashboard_id, widget_id)
     VALUES
       (@id, @eventType, @createdAt, @description, @deviceId, @dashboardId, @widgetId)`,
  );

  // Insert in FK-safe order (parents before children). The statement for each
  // kind is matched to its row shape above.
  for (const kind of ENTITY_INSERT_ORDER) {
    switch (kind satisfies EntityKind) {
      case 'settings':
        for (const row of data.settings) insertSettings.run(row satisfies SettingsRow);
        break;
      case 'appConfig':
        for (const row of data.appConfig) insertAppConfig.run(row satisfies AppConfigRow);
        break;
      case 'layouts':
        for (const row of data.layouts) insertLayout.run(row satisfies LayoutRow);
        break;
      case 'dashboards':
        for (const row of data.dashboards) insertDashboard.run(row satisfies DashboardRow);
        break;
      case 'widgets':
        for (const row of data.widgets) insertWidget.run(row satisfies WidgetRow);
        break;
      case 'devices':
        for (const row of data.devices) insertDevice.run(row satisfies DeviceRow);
        break;
      case 'devicePages':
        for (const row of data.devicePages) insertDevicePage.run(row satisfies DevicePageRow);
        break;
      case 'dashboardWidgets':
        for (const row of data.dashboardWidgets)
          insertDashboardWidget.run(row satisfies DashboardWidgetRow);
        break;
      case 'schedules':
        for (const row of data.schedules) insertSchedule.run(row satisfies ScheduleRow);
        break;
      case 'events':
        for (const row of data.events) insertEvent.run(row satisfies EventRow);
        break;
    }
  }
}

/**
 * Deletes every in-scope row in reverse-FK order plus the regenerable
 * `render_cache` / `widget_previews` / `dashboard_previews` tables, so the
 * subsequent inserts never hit a foreign-key violation and the regenerables are
 * left empty (Req 10.7).
 *
 * `render_cache` references `dashboards` + `devices`; `widget_previews`
 * references `widgets` and `dashboard_previews` references `dashboards` (both
 * ON DELETE cascade). All must be cleared BEFORE their parents are deleted, so
 * they come first in the reverse order. The emptied preview caches are refilled
 * by the post-restore regeneration pass (and on the next save/render).
 *
 * This runs INSIDE the transaction callback.
 */
function deleteAll(sqlite: Database.Database): void {
  // Reverse FK order: children (and regenerables that reference parents) first.
  const deleteOrder = [
    'render_cache',
    'widget_previews',
    'dashboard_previews',
    'schedules',
    'dashboard_widgets',
    'device_pages',
    'events',
    'devices',
    'widgets',
    'dashboards',
    'layouts',
    'app_config',
    'settings',
  ] as const;

  for (const table of deleteOrder) {
    sqlite.prepare(`DELETE FROM ${table}`).run();
  }
}

/**
 * Applies a validated, format-current {@link LogicalData} payload over the live
 * installation. See the module doc comment for the full fail-safe sequence.
 *
 * @param sqlite  raw better-sqlite3 handle (for a real synchronous transaction)
 * @param db      the Drizzle client (reserved for future read-backs; the apply
 *                itself uses the raw handle so the whole wipe+insert is one txn)
 * @param data    the logical rows to restore (ids preserved verbatim)
 * @param assets  archive-asset-path → bytes (e.g. `assets/widget-images/1.png`)
 * @param opts    `{ widgetImageDir }` — the live widget-image directory
 */
export async function applyRestore(
  sqlite: Database.Database,
  _db: DbClient,
  data: LogicalData,
  assets: Map<string, Uint8Array>,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const { widgetImageDir } = opts;
  const stagingDir = path.join(widgetImageDir, `.restore-staging-${Date.now()}`);

  try {
    // 1. Stage + verify all assets BEFORE any DB write (Req 10.4, 10.5).
    const { staged, skipped } = await stageAssets(assets, stagingDir, widgetImageDir);

    // 2. Single synchronous transaction: wipe in reverse-FK order, then insert
    //    in FK-safe order with ids preserved. A throw rolls everything back
    //    (Req 10.1, 10.2, 10.3, 10.8).
    const applyTxn = sqlite.transaction(() => {
      deleteAll(sqlite);
      insertAll(sqlite, data);
    });
    applyTxn();

    // 3. After commit, move staged assets into the live dir, replacing any
    //    existing files (Req 10.6). `rename` within the same filesystem is
    //    atomic and overwrites the destination.
    await mkdir(widgetImageDir, { recursive: true });
    let assetsWritten = 0;
    for (const asset of staged) {
      await rename(asset.stagingPath, asset.livePath);
      assetsWritten += 1;
    }

    // 4. render_cache / widget_previews were cleared in the wipe and are not
    //    repopulated — they stay empty and regenerate on demand (Req 10.7).

    return { assetsWritten, assetsSkipped: skipped };
  } finally {
    // 5. Always clean up the staging directory, success or failure.
    await rm(stagingDir, { recursive: true, force: true });
  }
}
