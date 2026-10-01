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
  // 'single' | '2x1' | '1x3' | '2x2' | '1large2small' | ...
  layoutTemplate: text('layout_template').notNull(),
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
});

export const devices = sqliteTable('devices', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  deviceTokenHash: text('device_token_hash').notNull().unique(),
  resolutionWidth: integer('resolution_width').notNull(),
  resolutionHeight: integer('resolution_height').notNull(),
  orientation: text('orientation').notNull(),
  // Device_Profile — screen-specific rendering decisions (replaces the coarse colorMode).
  // '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color'
  // Defaults to the epaper (reTerminal E1001) profile so an ADD COLUMN
  // migration can backfill existing device rows (SQLite rejects a NOT NULL
  // column with no default on a populated table).
  colorModel: text('color_model').notNull().default('1bit-mono'),
  // Whole-screen conversion algorithm:
  // 'none' | 'threshold' | 'dither' | 'grayscale4' | 'dither4' | 'palette7'
  // Defaults to the epaper profile's 'dither' for the same backfill reason.
  conversionAlgorithm: text('conversion_algorithm').notNull().default('dither'),
  // Cutoff for 'threshold' mode (previously per-widget).
  conversionThreshold: integer('conversion_threshold').notNull().default(128),
  // 'png' | 'bmp' | 'jpeg' | 'raw'
  imageFormat: text('image_format').notNull().default('png'),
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
  // Defaults to 'lazy' so an ADD COLUMN migration can backfill existing device
  // rows (SQLite rejects a NOT NULL column with no default on a populated table).
  renderMode: text('render_mode').notNull().default('lazy'),
  // Per-device render floor: the minimum seconds between renders for a lazy
  // device. Within this window a cache hit is served without re-rendering; past
  // it, a fresh render occurs. Default 300s (5 min) per design.md Phase 3.
  // Has a default for the same backfill-safety reason as renderMode.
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
  // seconds; default 3h per design doc
  refreshIntervalSeconds: integer('refresh_interval_seconds').notNull().default(10800),
  lastFetchedAt: text('last_fetched_at'),
  // JSON, cached last-good data
  lastDataJson: text('last_data_json'),
  // 'ok' | 'error' | 'pending'
  lastFetchStatus: text('last_fetch_status'),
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
