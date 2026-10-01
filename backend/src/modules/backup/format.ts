import type {
  appConfig,
  dashboards,
  dashboardWidgets,
  devicePages,
  devices,
  events,
  schedules,
  settings,
  widgets,
} from '../../db/schema.js';

/**
 * Backup format definitions — the single source of truth for the on-disk
 * Backup_Archive shape.
 *
 * The backup format is **logical**, not a physical `db.sqlite` copy: the
 * application's in-scope entities are serialized as JSON (plus the referenced
 * widget-image assets), decoupling a backup from the exact Drizzle schema
 * version. `backupFormatVersion` (not the schema) drives compatibility; older
 * backups are transformed forward via the transform chain (see transform.ts)
 * before restore.
 */

/**
 * The current backup format version. Independent of the database schema
 * version. Bumped only when the logical backup layout changes in a way that
 * requires a transform.
 */
export const CURRENT_BACKUP_FORMAT_VERSION = 1;

/**
 * FK-safe insertion order (parents before children). Deletion on restore uses
 * the reverse of this order so child rows are removed before their parents.
 *
 * The graph (see design.md "Data Models"):
 *   settings (single row), app_config (k/v)   — no FKs
 *   dashboards                                 — no FKs
 *   widgets                                    — no FKs
 *   devices                                    — no FKs
 *   device_pages    -> devices, dashboards
 *   dashboard_widgets -> dashboards, widgets
 *   schedules       -> device_pages, dashboards
 *   events          — nullable, non-FK refs (restored as-is)
 */
export const ENTITY_INSERT_ORDER = [
  'settings',
  'appConfig',
  'dashboards',
  'widgets',
  'devices',
  'devicePages',
  'dashboardWidgets',
  'schedules',
  'events',
] as const;

export type EntityKind = (typeof ENTITY_INSERT_ORDER)[number];

// Row types mirror the Drizzle `$inferSelect` types from db/schema.ts.
export type SettingsRow = typeof settings.$inferSelect;
export type AppConfigRow = typeof appConfig.$inferSelect;
export type DashboardRow = typeof dashboards.$inferSelect;
export type WidgetRow = typeof widgets.$inferSelect;
export type DeviceRow = typeof devices.$inferSelect;
export type DevicePageRow = typeof devicePages.$inferSelect;
export type DashboardWidgetRow = typeof dashboardWidgets.$inferSelect;
export type ScheduleRow = typeof schedules.$inferSelect;
export type EventRow = typeof events.$inferSelect;

/**
 * The logical backup payload — one array of rows per in-scope table. The
 * exporter, validator, transform chain, and importer all share this shape.
 */
export interface LogicalData {
  settings: SettingsRow[]; // 0..1 row
  appConfig: AppConfigRow[];
  dashboards: DashboardRow[];
  widgets: WidgetRow[];
  devices: DeviceRow[];
  devicePages: DevicePageRow[];
  dashboardWidgets: DashboardWidgetRow[];
  schedules: ScheduleRow[];
  events: EventRow[];
}

/**
 * The manifest written at the root of the Backup_Archive. `schemaMarker` is
 * recorded for diagnostics; the authoritative compatibility decision is driven
 * by `backupFormatVersion` plus the transform chain.
 */
export interface BackupManifest {
  /** Integer, independent of the schema; v1 now. */
  backupFormatVersion: number;
  /** Backend package.json version. */
  appVersion: string;
  /** UTC ISO-8601 creation timestamp. */
  createdAt: string;
  /** Latest applied drizzle migration tag (from drizzle/meta/_journal.json). */
  schemaMarker: string;
  /** Per-entity-kind row counts. */
  counts: Record<string, number>;
  /** Keyed by archive path, e.g. "data/widgets.json". */
  files: Record<
    string,
    {
      sha256: string;
    }
  >;
  assets: Array<{
    /** e.g. "assets/widget-images/1.png" */
    path: string;
    widgetId: number;
    /** null when the asset was missing at export. */
    sha256: string | null;
    /** false => referenced but absent on disk. */
    present: boolean;
  }>;
}

/** Archive path of the manifest. */
export const MANIFEST_PATH = 'manifest.json';

/** Directory (within the archive) holding the per-entity JSON files. */
export const DATA_DIR = 'data';

/** Directory (within the archive) holding widget-image assets. */
export const ASSETS_DIR = 'assets';

/** Sub-directory (within {@link ASSETS_DIR}) holding widget images. */
export const WIDGET_IMAGES_ASSET_DIR = `${ASSETS_DIR}/widget-images`;

/**
 * Fixed `data/*.json` archive paths, keyed by entity kind. These are the
 * canonical file names the exporter writes and the validator/importer expect.
 */
export const DATA_FILE_PATHS: Record<EntityKind, string> = {
  settings: `${DATA_DIR}/settings.json`,
  appConfig: `${DATA_DIR}/app_config.json`,
  dashboards: `${DATA_DIR}/dashboards.json`,
  widgets: `${DATA_DIR}/widgets.json`,
  devices: `${DATA_DIR}/devices.json`,
  devicePages: `${DATA_DIR}/device_pages.json`,
  dashboardWidgets: `${DATA_DIR}/dashboard_widgets.json`,
  schedules: `${DATA_DIR}/schedules.json`,
  events: `${DATA_DIR}/events.json`,
};
