import type {
  appConfig,
  dashboards,
  dashboardWidgets,
  devicePages,
  devices,
  events,
  layouts,
  schedules,
  settings,
  widgets,
} from '../../db/schema.js';
import type { EncryptionParams } from './crypto.js';
import type { SecretMode, StrippedSecretField } from './secrets.js';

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
 *
 * v2 (Flexible Layouts): adds the `layouts` entity and replaces the dashboard
 * `layoutTemplate` string with a `layoutId` reference. The 1 -> 2 transform
 * (see transform.ts) synthesizes the built-in layouts and remaps each legacy
 * dashboard's `layoutTemplate` to the matching built-in `layoutId`.
 *
 * v3 (minimum fetch interval + fetch resilience): the `widgets` row drops the
 * old `refreshIntervalSeconds` field in favour of `minFetchIntervalSeconds`
 * (the fetch "floor") and gains three fetch-bookkeeping columns —
 * `lastSuccessAt`, `nextRetryAt`, `fetchErrorCount`. The 2 -> 3 transform (see
 * transform.ts) maps each legacy widget's `refreshIntervalSeconds` straight
 * across into `minFetchIntervalSeconds` (preserving the user's configured
 * seconds) and defaults the three new columns (null / null / 0).
 *
 * v4 (standard image formats): the `devices` row's `imageFormat` is one of
 * 'png' | 'jpeg' | 'bmp24' | 'bmp8' (the v3 values 'bmp' and 'raw' are gone)
 * and the row gains `jpegQuality`. The 3 -> 4 transform maps 'bmp' to 'bmp24'
 * (identical bytes), 'raw' and any unknown value to 'png', and defaults
 * `jpegQuality` to 80.
 */
export const CURRENT_BACKUP_FORMAT_VERSION = 4;

/**
 * FK-safe insertion order (parents before children). Deletion on restore uses
 * the reverse of this order so child rows are removed before their parents.
 *
 * The graph (see design.md "Data Models"):
 *   settings (single row), app_config (k/v)   — no FKs
 *   layouts                                    — no FKs
 *   dashboards      -> layouts (layoutId)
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
  'layouts',
  'dashboards',
  'widgets',
  'devices',
  'devicePages',
  'dashboardWidgets',
  'schedules',
  'events',
] as const;

export type EntityKind = (typeof ENTITY_INSERT_ORDER)[number];

/**
 * The entity kinds present in a Backup_Archive written at `version`, in FK-safe
 * order. The logical layout is version-dependent: v1 predates Flexible Layouts
 * and has no `layouts` entity (its dashboards carried a `layoutTemplate`
 * string). From v2 on, `layouts` is a first-class entity and dashboards
 * reference it by `layoutId`.
 *
 * The validator uses this to decide which `data/*.json` files a given archive
 * is required to contain; the transform chain upgrades older layouts forward.
 */
export function entityKindsForVersion(version: number): readonly EntityKind[] {
  if (version < 2) {
    return ENTITY_INSERT_ORDER.filter((k) => k !== 'layouts');
  }
  return ENTITY_INSERT_ORDER;
}

// Row types mirror the Drizzle `$inferSelect` types from db/schema.ts, except
// dashboards, which omit the render `revision` counter: it is local render-cache
// bookkeeping, never part of an archive (a restored row takes the DB default 0).
export type SettingsRow = typeof settings.$inferSelect;
export type AppConfigRow = typeof appConfig.$inferSelect;
export type LayoutRow = typeof layouts.$inferSelect;
export type DashboardRow = Omit<typeof dashboards.$inferSelect, 'revision'>;
export type WidgetRow = typeof widgets.$inferSelect;
export type DeviceRow = typeof devices.$inferSelect;

/**
 * A v3 device row: before standard image formats. `imageFormat` could be
 * 'png' | 'bmp' | 'jpeg' | 'raw' and there was no `jpegQuality` column.
 */
export type LegacyDeviceRowV3 = Omit<DeviceRow, 'jpegQuality'> & { jpegQuality?: number };
export type DevicePageRow = typeof devicePages.$inferSelect;
export type DashboardWidgetRow = typeof dashboardWidgets.$inferSelect;
export type ScheduleRow = typeof schedules.$inferSelect;
export type EventRow = typeof events.$inferSelect;

/**
 * The pre-v2 (Flexible Layouts) dashboard row shape, as serialized in a v1
 * Backup_Archive: it carried a `layoutTemplate` base-preset string and had no
 * `layoutId`. The 1 -> 2 transform maps `layoutTemplate` to the synthesized
 * built-in `layoutId`. All other dashboard columns are unchanged, so we model
 * the legacy row as the current row minus `layoutId`, plus `layoutTemplate`.
 */
export type LegacyDashboardRowV1 = Omit<DashboardRow, 'layoutId'> & {
  layoutTemplate: string;
};

/**
 * The pre-v3 (minimum fetch interval) widget row shape, as serialized in a v2
 * Backup_Archive. A v2 widget carried a single `refreshIntervalSeconds` field
 * and none of the Phase-2 fetch-bookkeeping columns. The 2 -> 3 transform maps
 * `refreshIntervalSeconds` to `minFetchIntervalSeconds` (preserving the stored
 * seconds) and defaults `lastSuccessAt`/`nextRetryAt`/`fetchErrorCount`. We
 * model the legacy row as the current row minus the four Phase-2 columns, plus
 * the old `refreshIntervalSeconds`.
 */
export type LegacyWidgetRowV2 = Omit<
  WidgetRow,
  'minFetchIntervalSeconds' | 'lastSuccessAt' | 'nextRetryAt' | 'fetchErrorCount'
> & {
  refreshIntervalSeconds: number;
};

/**
 * The logical backup payload — one array of rows per in-scope table. The
 * exporter, validator, transform chain, and importer all share this shape.
 */
export interface LogicalData {
  settings: SettingsRow[]; // 0..1 row
  appConfig: AppConfigRow[];
  layouts: LayoutRow[];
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
 *
 * Secret handling (see secrets.ts): every manifest records how the backup
 * treated secret `widgets.config` fields via `secretMode`.
 *   - `strip`   → `strippedSecretFields` lists the widget/field pairs blanked,
 *                 so a restore can warn the operator to re-enter them.
 *   - `encrypt` → `encryption` carries the KDF/cipher params and the archive's
 *                 `data/` + `assets/` live inside the single encrypted
 *                 {@link PAYLOAD_PATH} blob instead of as plaintext entries.
 *   - `include` → secrets are present in clear text in the data files.
 */
export interface BackupManifest {
  /** Integer, independent of the schema; see CURRENT_BACKUP_FORMAT_VERSION. */
  backupFormatVersion: number;
  /** Backend package.json version. */
  appVersion: string;
  /** UTC ISO-8601 creation timestamp. */
  createdAt: string;
  /** Latest applied drizzle migration tag (from drizzle/meta/_journal.json). */
  schemaMarker: string;
  /**
   * How secret `widgets.config` fields were handled. Absent in pre-feature
   * archives; treated as `'include'` (their secrets were stored in clear text).
   */
  secretMode?: SecretMode;
  /**
   * Widget/field pairs blanked under `secretMode: 'strip'`. Empty/absent
   * otherwise. Drives the restore's "re-enter credentials" warning.
   */
  strippedSecretFields?: StrippedSecretField[];
  /**
   * Present only under `secretMode: 'encrypt'`. When set, the archive's
   * `data/` + `assets/` are NOT plaintext entries — they live inside the single
   * encrypted {@link PAYLOAD_PATH} blob, decryptable with these params + the
   * operator's passphrase. `files`/`assets` below describe the INNER payload.
   */
  encryption?: EncryptionParams;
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

/**
 * Archive path of the single encrypted payload blob used by `secretMode:
 * 'encrypt'`. The blob's plaintext is itself a ZIP of the normal `data/*.json`
 * + `assets/` entries, so a restore decrypts it and feeds the inner archive to
 * the ordinary validator. Only present in an encrypted backup.
 */
export const PAYLOAD_PATH = 'payload.enc';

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
  layouts: `${DATA_DIR}/layouts.json`,
  dashboards: `${DATA_DIR}/dashboards.json`,
  widgets: `${DATA_DIR}/widgets.json`,
  devices: `${DATA_DIR}/devices.json`,
  devicePages: `${DATA_DIR}/device_pages.json`,
  dashboardWidgets: `${DATA_DIR}/dashboard_widgets.json`,
  schedules: `${DATA_DIR}/schedules.json`,
  events: `${DATA_DIR}/events.json`,
};
