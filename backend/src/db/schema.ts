import { sql } from 'drizzle-orm';
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * Drizzle ORM schema (SQLite via better-sqlite3).
 *
 * Field lists mirror the design document's "Data Models" section exactly
 * (see .kiro/specs/epaper-dashboard/design.md).
 *
 * Multi-page devices (device-profile-rendering Phase 2): a device owns one or
 * more ordered `device_pages`. Page 0 is the device's primary page and holds
 * the per-device default dashboard (this replaces the former
 * `devices.activeDashboardId`). Schedules belong to a page (not the device
 * directly) via `schedules.pageId`, so each page resolves its own dashboard
 * from its schedules, falling back to the page's `defaultDashboardId`.
 */

export const dashboards = sqliteTable('dashboards', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  // 'landscape' | 'portrait' — retained for device-assignment orientation validation
  orientation: text('orientation').notNull(),
  // Box style: border
  // 'none' | 'solid' | 'dashed' | 'dotted'
  boxBorderStyle: text('box_border_style').notNull().default('none'),
  boxBorderWidth: integer('box_border_width').notNull().default(1),
  // Hex color string e.g. '#000000'
  boxBorderColor: text('box_border_color').notNull().default('#000000'),
  // Box style: background hex color e.g. '#ffffff' or 'transparent'
  boxBackground: text('box_background').notNull().default('transparent'),
  // seconds; default 3h — governs how often the dashboard scheduler re-renders this dashboard
  refreshIntervalSeconds: integer('refresh_interval_seconds').notNull().default(10800),
  // Flexible Layouts: FK to the referenced `layouts` row. Modeled nullable at
  // the DB level; the non-null invariant (Req 9.1) is enforced at the service
  // layer (every create/update sets a validated `layoutId`).
  layoutId: integer('layout_id').references(() => layouts.id),
  // Render revision: bumped (revision = revision + 1) by every edit that changes
  // the dashboard's visual output. Cached images and thumbnails record the value
  // they were built from; staleness is computed by comparison, never stored.
  // Not part of the backup format (restored rows start at 0).
  revision: integer('revision').notNull().default(0),
});

/**
 * Flexible Layouts — a Layout is a reusable, named grid track-sizing on top of
 * one of the seven fixed Base_Presets (whose geometry stays in
 * `modules/dashboards/layoutTemplates.ts`). Dashboards reference a layout by
 * `layoutId`; editing a layout's divider percentages affects every referencing
 * dashboard on its next render (shared live binding).
 *
 *   - `builtinKey` is non-null for seeded Built_In_Layouts (equals the
 *     Base_Preset key) and null for user-created Custom_Layouts (Req 1.3, 1.4).
 *   - `readOnly` (0/1) is 1 for built-ins, 0 for custom layouts.
 *   - `basePresetKey` is exactly one of the seven Base_Preset keys (validated
 *     in Layouts_Service, not a DB CHECK — matching the dashboards.name pattern).
 *   - `dividerPercentages` is a JSON string
 *     `{ "columnSizes": number[], "rowSizes": number[] }` (Req 1.1).
 *
 * No DB-level UNIQUE on `builtinKey`: the uniqueness of the seven built-ins is
 * guaranteed by the idempotent seed (keyed on `builtinKey`). Names are
 * intentionally not unique (Req 3.7).
 */
export const layouts = sqliteTable('layouts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // 1..100 chars enforced in Layouts_Service (not a DB CHECK).
  name: text('name').notNull(),
  // Non-null for Built_In_Layout (equals basePresetKey); null for Custom_Layout.
  builtinKey: text('builtin_key'),
  // Boolean 0/1. 1 for built-ins; 0 for custom (Req 1.3, 1.4).
  readOnly: integer('read_only').notNull().default(0),
  // Exactly one of the seven Base_Preset keys (Req 1.6); validated in service.
  basePresetKey: text('base_preset_key').notNull(),
  // JSON string: { "columnSizes": number[], "rowSizes": number[] } (Req 1.1).
  dividerPercentages: text('divider_percentages').notNull(),
});

export const devices = sqliteTable('devices', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  deviceTokenHash: text('device_token_hash').notNull().unique(),
  resolutionWidth: integer('resolution_width').notNull(),
  resolutionHeight: integer('resolution_height').notNull(),
  orientation: text('orientation').notNull(),
  // Device_Profile — screen-specific rendering decisions.
  // '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color'
  // Defaults to the epaper (reTerminal E1001) profile.
  colorModel: text('color_model').notNull().default('1bit-mono'),
  // Whole-screen conversion algorithm:
  // 'none' | 'threshold' | 'dither' | 'grayscale4' | 'dither4' | 'palette7'
  // Defaults to the epaper profile's 'dither'.
  conversionAlgorithm: text('conversion_algorithm').notNull().default('dither'),
  // Cutoff for 'threshold' mode (previously per-widget).
  conversionThreshold: integer('conversion_threshold').notNull().default(128),
  // 'png' | 'jpeg' | 'bmp24' | 'bmp8' (see IMAGE_FORMATS in render/pipeline.ts)
  imageFormat: text('image_format').notNull().default('png'),
  // JPEG quality 1-100, used only when imageFormat is 'jpeg'.
  jpegQuality: integer('jpeg_quality').notNull().default(80),
  // Optional last-applied preset for GUI display; not authoritative over the
  // individual fields. 'epaper' | 'eink' | 'oled' | 'lcd'
  screenType: text('screen_type'),
  // Render cadence (device-profile-rendering Phase 3).
  // Render_Mode — the device's render cadence mode: 'lazy' | 'scheduled'.
  //   'lazy'      → render on-demand when the device fetches /image, bounded by
  //                 the min-interval floor below (serve cache within the floor,
  //                 render fresh past it).
  //   'scheduled' → the periodic dashboard scheduler pre-warms the cache for
  //                 this device's currently-active dashboards.
  // Defaults to 'lazy'.
  renderMode: text('render_mode').notNull().default('lazy'),
  // Per-device render floor: the minimum seconds between renders for a lazy
  // device. Within this window a cache hit is served without re-rendering; past
  // it, a fresh render occurs. Default 300s (5 min) per design.md Phase 3.
  minRenderIntervalSeconds: integer('min_render_interval_seconds').notNull().default(300),
  // NOTE: the former `activeDashboardId` was removed in Phase 2 — the per-device
  // default dashboard now lives on page 0 (`device_pages.defaultDashboardId`).
  createdAt: text('created_at')
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

/**
 * Device pages — a device is composed of one or more ordered pages.
 *
 * Page model:
 *   - `pageOrder` is 0-based; page 0 is the device's PRIMARY page and always
 *     exists. Higher orders are additional pages the device can cycle through.
 *   - `defaultDashboardId` is the page's fallback dashboard, used whenever no
 *     schedule matches for that page. It is NOT NULL (Req 2.2): every page
 *     always resolves to a dashboard.
 *   - UNIQUE(deviceId, pageOrder) — a device cannot have two pages at the same
 *     order. `devices` and `dashboards` are both declared above, but FKs use
 *     the lazy `() =>` callback form for consistency with the rest of the file.
 */
export const devicePages = sqliteTable(
  'device_pages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    deviceId: integer('device_id')
      .notNull()
      .references(() => devices.id),
    // 0-based; page 0 is the primary page.
    pageOrder: integer('page_order').notNull(),
    // NOT NULL fallback dashboard for this page (used when no schedule matches).
    defaultDashboardId: integer('default_dashboard_id')
      .notNull()
      .references(() => dashboards.id),
  },
  (table) => [
    // A device may have at most one page per order value (UNIQUE(deviceId, pageOrder)).
    uniqueIndex('device_pages_device_id_page_order_unique').on(table.deviceId, table.pageOrder),
  ],
);

export const widgets = sqliteTable('widgets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  // provider registry key, e.g. 'static_text' | 'google_calendar' | ...
  type: text('type').notNull(),
  // JSON
  config: text('config').notNull(),
  // Minimum seconds between remote fetches (the fetch "floor"); 0 = no limit.
  // Default 900s (15 min). Static/computed widgets carry 0 (never fetched).
  minFetchIntervalSeconds: integer('min_fetch_interval_seconds').notNull().default(900),
  lastFetchedAt: text('last_fetched_at'),
  // JSON, cached last-good data
  lastDataJson: text('last_data_json'),
  // 'ok' | 'error' | 'pending'
  lastFetchStatus: text('last_fetch_status'),
  // ISO-8601 timestamp of the last successful fetch (null until first success).
  lastSuccessAt: text('last_success_at'),
  // ISO-8601 timestamp before which the widget must not be retried after a
  // failure (null when not in backoff).
  nextRetryAt: text('next_retry_at'),
  // Consecutive fetch-failure count driving the retry backoff; reset to 0 on success.
  fetchErrorCount: integer('fetch_error_count').notNull().default(0),
});

export const dashboardWidgets = sqliteTable(
  'dashboard_widgets',
  {
    dashboardId: integer('dashboard_id')
      .notNull()
      .references(() => dashboards.id),
    widgetId: integer('widget_id')
      .notNull()
      .references(() => widgets.id),
    slotIndex: integer('slot_index').notNull(),
  },
  (table) => [primaryKey({ columns: [table.dashboardId, table.slotIndex] })],
);

export const schedules = sqliteTable('schedules', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // Phase 2: a schedule belongs to a device PAGE (not the device directly), so
  // each page resolves its own dashboard independently.
  pageId: integer('page_id')
    .notNull()
    .references(() => devicePages.id),
  dashboardId: integer('dashboard_id')
    .notNull()
    .references(() => dashboards.id),
  // JSON array, null = every day (v1 default)
  daysOfWeek: text('days_of_week'),
  // 'HH:MM', null = start of day (v1 default)
  startTime: text('start_time'),
  // 'HH:MM', null = end of day (v1 default)
  endTime: text('end_time'),
  priority: integer('priority').notNull().default(0),
  // boolean (0/1)
  isActive: integer('is_active').notNull().default(1),
});

export const renderCache = sqliteTable(
  'render_cache',
  {
    dashboardId: integer('dashboard_id')
      .notNull()
      .references(() => dashboards.id),
    deviceId: integer('device_id')
      .notNull()
      .references(() => devices.id),
    imageData: blob('image_data', { mode: 'buffer' }).notNull(),
    dataHash: text('data_hash').notNull(),
    generatedAt: text('generated_at').notNull(),
    // Render & Refresh Consistency (Phase 3).
    // sha256 hex of the render inputs (snapshot + device profile + render
    // version). Null until the first full render writes it (Req 6.1).
    fingerprint: text('fingerprint'),
    // ISO-8601 timestamp of the last render check (full render or skip). Null
    // until the first check; cadence falls back to `generated_at` when null
    // (Req 6.1, 6.6).
    checkedAt: text('checked_at'),
    // dashboards.revision read BEFORE the render's data reads. The row is stale
    // iff it differs from the current value (see render/revisions.ts). Default -1
    // never matches a real revision, so a row without a stamp is stale.
    dashboardRev: integer('dashboard_rev').notNull().default(-1),
  },
  (table) => [primaryKey({ columns: [table.dashboardId, table.deviceId] })],
);

export const widgetPreviews = sqliteTable('widget_previews', {
  widgetId: integer('widget_id')
    .primaryKey()
    .references(() => widgets.id, { onDelete: 'cascade' }),
  imageData: blob('image_data', { mode: 'buffer' }).notNull(),
  generatedAt: text('generated_at').notNull(),
});

/**
 * Persisted dashboard list-thumbnail previews, mirroring {@link widgetPreviews}.
 *
 * One row per dashboard holding the last preview image rendered on the generic
 * "dumb" preview device (the full-colour 800x480 `PREVIEW_DEVICE_LARGE` used by
 * the edit-menu live preview), so the Dashboards list can show a thumbnail
 * without a real device being assigned and without reading the per-(dashboard,
 * device) `render_cache`. Like `widget_previews` this is a REGENERABLE cache:
 * it is excluded from backups and wiped (not repopulated inline) on restore —
 * a post-restore regeneration pass and the on-save regeneration refill it.
 */
export const dashboardPreviews = sqliteTable('dashboard_previews', {
  dashboardId: integer('dashboard_id')
    .primaryKey()
    .references(() => dashboards.id, { onDelete: 'cascade' }),
  imageData: blob('image_data', { mode: 'buffer' }).notNull(),
  generatedAt: text('generated_at').notNull(),
  // dashboards.revision the thumbnail was built from; stale iff it differs from
  // the current value.
  dashboardRev: integer('dashboard_rev').notNull().default(-1),
});

/**
 * Internal key-value table for app-level secrets and config that must survive
 * container restarts (e.g. the auto-generated session signing secret). Not
 * exposed via any API — purely for backend internal use.
 */
export const appConfig = sqliteTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const settings = sqliteTable(
  'settings',
  {
    // single row; the CHECK constraint below forces id to always be 1, so
    // SQLite's primary key uniqueness guarantees at most one row can ever
    // exist (a second `POST /api/setup` insert attempt fails at the DB level
    // in addition to the application-level 409 check).
    id: integer('id').primaryKey().default(1),
    adminUsername: text('admin_username').notNull(),
    adminPasswordHash: text('admin_password_hash').notNull(),
    timezone: text('timezone').notNull(),
    // 'metric' | 'imperial'
    unitSystem: text('unit_system').notNull(),
    // 'en' | 'it' — translated-string selection
    language: text('language').notNull().default('en'),
    // 'en' | 'it' — BCP 47 formatting locale
    locale: text('locale').notNull().default('en'),
    // 'light' | 'dark' — admin UI theme
    theme: text('theme').notNull().default('light'),
    // Event-trace retention window in hours; constrained to {12, 24, 72, 168}
    // at the application layer (see modules/events/retention.ts).
    eventRetentionHours: integer('event_retention_hours').notNull().default(72),
  },
  (table) => [check('settings_single_row', sql`${table.id} = 1`)],
);

/**
 * High-level audit/troubleshooting trace events (Event Tracing feature).
 *
 * Entity references are plain nullable integer columns — deliberately NOT
 * foreign keys with cascade — so trace events outlive the device/dashboard/
 * widget they reference (the audit trail should survive entity deletion, and
 * a lifecycle *delete* event can reference an id that is about to be removed).
 */
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // Event_Type — one of the taxonomy keys (see modules/events/eventTypes.ts).
    eventType: text('event_type').notNull(),
    // UTC ISO-8601 timestamp, e.g. '2025-01-01T12:00:00.000Z'
    createdAt: text('created_at')
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    // Short human description, max 500 chars (enforced in the recorder).
    description: text('description').notNull(),
    // Optional entity references — null when not associated.
    deviceId: integer('device_id'),
    dashboardId: integer('dashboard_id'),
    widgetId: integer('widget_id'),
  },
  (table) => [
    index('events_created_at_idx').on(table.createdAt),
    index('events_device_id_idx').on(table.deviceId),
    index('events_dashboard_id_idx').on(table.dashboardId),
    index('events_widget_id_idx').on(table.widgetId),
    index('events_event_type_idx').on(table.eventType),
  ],
);
