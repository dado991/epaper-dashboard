/**
 * Simple fetch-based API client for the admin backend.
 * All calls go through the Vite dev proxy (/api -> http://localhost:8080).
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
  ) {
    super(`API error ${status}`);
    this.name = 'ApiError';
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const opts: RequestInit = {
    method,
    credentials: 'include',
  };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

// --- Setup ---

/**
 * Why first-run setup is (in)complete (mirrors the backend `SetupStatusReason`):
 *  - `complete`             — set up; credentials present.
 *  - `uninitialized`        — fresh install, no settings row → full wizard.
 *  - `credentials-required` — post-restore: settings present but admin password
 *                             missing → credentials-only page.
 */
export type SetupStatusReason = 'complete' | 'uninitialized' | 'credentials-required';

export function getSetupStatus() {
  return request<{ setupComplete: boolean; reason: SetupStatusReason }>('GET', '/api/setup/status');
}

export function postSetup(data: {
  username: string;
  password: string;
  // timezone/unitSystem are omitted on the post-restore credentials-only page;
  // the backend keeps the restored values in that case.
  timezone?: string;
  unitSystem?: string;
  language?: string;
  locale?: string;
}) {
  return request<{ id: number; username: string }>('POST', '/api/setup', data);
}

// --- Settings ---
export interface SettingsView {
  timezone: string;
  unitSystem: 'metric' | 'imperial';
  language: 'en' | 'it';
  locale: 'en' | 'it';
  eventRetentionHours: number;
  theme: 'light' | 'dark';
}

export function getSettings() {
  return request<SettingsView>('GET', '/api/settings');
}

export function updateSettings(patch: Partial<SettingsView>) {
  return request<SettingsView>('PATCH', '/api/settings', patch);
}

export function updateCredentials(patch: { username?: string; password?: string }) {
  return request<{ username: string }>('PATCH', '/api/credentials', patch);
}

// --- Geocoding ---
export interface GeocodeResult {
  displayName: string;
  lat: number;
  lon: number;
}

/**
 * Searches a free-text city/place name and returns candidate coordinates.
 * Backed by OpenStreetMap Nominatim (server-side); used by the weather widget
 * form to fill lat/lon from a city name.
 */
export function geocodeCity(query: string) {
  return request<{ results: GeocodeResult[] }>(
    'GET',
    `/api/geocode?q=${encodeURIComponent(query)}`,
  );
}

// --- Auth ---
export function postLogin(data: { username: string; password: string }) {
  return request<{ username: string }>('POST', '/api/login', data);
}

export function postLogout() {
  return request<void>('POST', '/api/logout');
}

export function getMe() {
  return request<{ username: string }>('GET', '/api/me');
}

// --- Server Time ---
export function getServerTime() {
  return request<{
    time: string;
    timezone: string;
    serverOsTime: string;
    serverOsTimezone: string;
  }>('GET', '/api/server-time');
}

// --- Schedule ---
export interface Schedule {
  id: number;
  pageId: number;
  dashboardId: number;
  daysOfWeek: string | null;
  startTime: string | null;
  endTime: string | null;
  priority: number;
  isActive: number;
}

// --- Device pages (Phase 2) ---
/**
 * An ordered page belonging to a device. Page 0 holds the per-device default
 * dashboard (the former `devices.activeDashboardId`). Each page resolves its
 * own dashboard from its embedded schedules, falling back to its
 * `defaultDashboardId`.
 */
export interface DevicePage {
  id: number;
  deviceId: number;
  pageOrder: number;
  defaultDashboardId: number;
  schedules: Schedule[];
}

// --- Devices ---

/** Device_Profile enums (mirror the backend device service unions). */
export type ColorModel = '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color';
export type ConversionAlgorithm =
  | 'none'
  | 'threshold'
  | 'dither'
  | 'grayscale4'
  | 'dither4'
  | 'grayscale16'
  | 'dither16'
  | 'palette7';
export type ImageFormat = 'png' | 'jpeg' | 'bmp24' | 'bmp8';
export type ScreenType = 'epaper' | 'eink' | 'oled' | 'lcd';
/** Render cadence (Phase 3): 'lazy' renders on fetch past a floor; 'scheduled' is pre-warmed by the scheduler. */
export type RenderMode = 'lazy' | 'scheduled';

export interface Device {
  id: number;
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: string;
  colorModel: string;
  conversionAlgorithm: string;
  conversionThreshold: number;
  imageFormat: string;
  /** JPEG quality 1-100, used when imageFormat is 'jpeg'. */
  jpegQuality: number;
  screenType?: string | null;
  /** Render cadence mode (Phase 3). */
  renderMode: string;
  /** Per-device minimum seconds between lazy renders (Phase 3). */
  minRenderIntervalSeconds: number;
  createdAt: string;
}

export interface DeviceWithKey extends Device {
  deviceToken: string;
}

export function listDevices() {
  return request<Device[]>('GET', '/api/devices');
}

export function getDevice(id: number) {
  return request<Device>('GET', `/api/devices/${id}`);
}

export function createDevice(data: {
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: string;
  // Profile fields are optional on create — presets fill them server-side.
  colorModel?: string;
  conversionAlgorithm?: string;
  conversionThreshold?: number;
  imageFormat?: string;
  jpegQuality?: number;
  screenType?: string;
  // Render cadence (Phase 3) — optional on create; backend defaults 'lazy'/300s.
  renderMode?: string;
  minRenderIntervalSeconds?: number;
  // Optional page-0 default dashboard; when present the backend creates page 0
  // alongside the device in one transaction (orientation-validated).
  defaultDashboardId?: number;
}) {
  return request<DeviceWithKey>('POST', '/api/devices', data);
}

export function updateDevice(
  id: number,
  data: {
    name?: string;
    resolutionWidth?: number;
    resolutionHeight?: number;
    orientation?: string;
    colorModel?: string;
    conversionAlgorithm?: string;
    conversionThreshold?: number;
    imageFormat?: string;
    jpegQuality?: number;
    screenType?: string;
    // Render cadence (Phase 3).
    renderMode?: string;
    minRenderIntervalSeconds?: number;
  },
) {
  return request<Device>('PATCH', `/api/devices/${id}`, data);
}

export function deleteDevice(id: number) {
  return request<void>('DELETE', `/api/devices/${id}`);
}

export function regenerateDeviceToken(id: number) {
  return request<DeviceWithKey>('POST', `/api/devices/${id}/regenerate-key`);
}

// --- Device pages & page-scoped schedules (Phase 2) ---

/** Lists a device's ordered pages, each with its embedded schedule entries. */
export function listDevicePages(deviceId: number) {
  return request<DevicePage[]>('GET', `/api/devices/${deviceId}/pages`);
}

/** Appends a new page to a device with the given default dashboard. */
export function createDevicePage(deviceId: number, defaultDashboardId: number) {
  return request<DevicePage>('POST', `/api/devices/${deviceId}/pages`, { defaultDashboardId });
}

/**
 * Sets (or materializes) the default dashboard for the page at `pageOrder`.
 * Passing `pageOrder = 0` sets the per-device default, creating page 0 if it
 * does not exist yet.
 */
export function setPageDefault(deviceId: number, pageOrder: number, dashboardId: number) {
  return request<DevicePage>('PUT', `/api/devices/${deviceId}/pages/${pageOrder}/default`, {
    dashboardId,
  });
}

/** Deletes a page. The device's last remaining page cannot be deleted (409). */
export function deleteDevicePage(deviceId: number, pageOrder: number) {
  return request<void>('DELETE', `/api/devices/${deviceId}/pages/${pageOrder}`);
}

export function listPageSchedules(deviceId: number, pageOrder: number) {
  return request<Schedule[]>('GET', `/api/devices/${deviceId}/pages/${pageOrder}/schedules`);
}

export function createPageSchedule(
  deviceId: number,
  pageOrder: number,
  data: { dashboardId: number; startTime: string; endTime: string },
) {
  return request<Schedule>('POST', `/api/devices/${deviceId}/pages/${pageOrder}/schedules`, data);
}

export function updatePageSchedule(
  deviceId: number,
  pageOrder: number,
  scheduleId: number,
  data: { dashboardId?: number; startTime?: string; endTime?: string },
) {
  return request<Schedule>(
    'PATCH',
    `/api/devices/${deviceId}/pages/${pageOrder}/schedules/${scheduleId}`,
    data,
  );
}

export function deletePageSchedule(deviceId: number, pageOrder: number, scheduleId: number) {
  return request<void>(
    'DELETE',
    `/api/devices/${deviceId}/pages/${pageOrder}/schedules/${scheduleId}`,
  );
}

export function getImageBaseUrl() {
  return request<{ imageBaseUrl: string; imagePort: number }>('GET', '/api/image-url-base');
}

/**
 * Returns a usable image base URL. If the backend's configured IMAGE_BASE_URL
 * still points at localhost (the default when the env var isn't set), we
 * substitute the hostname the browser is actually using so the displayed URL
 * is reachable from LAN devices.
 */
export async function resolveImageBaseUrl(): Promise<string> {
  const { imageBaseUrl, imagePort } = await getImageBaseUrl();

  try {
    const parsed = new URL(imageBaseUrl);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return `${parsed.protocol}//${window.location.hostname}:${imagePort}`;
    }
  } catch {
    // URL parsing failed — fall through to raw value
  }

  return imageBaseUrl;
}

// --- Widgets ---
export type WidgetDataSource = 'static' | 'computed' | 'remote';

export interface Widget {
  id: number;
  name: string;
  type: string;
  config: string;
  /**
   * Minimum minutes between provider fetches for a `'remote'` widget (0–1440);
   * `0` means "no limit" — the widget fetches on every render. Only meaningful
   * for `'remote'` widgets; `'static'` and `'computed'` widgets carry `0` and
   * never fetch on a schedule.
   */
  minFetchIntervalMinutes: number;
  /**
   * Single source of truth for the static/computed/remote distinction (computed
   * by the backend). `'static'` (config-only) and `'computed'` (in-memory, no
   * network) widgets carry no fetched data — they have no fetch status and
   * cannot be manually refreshed. Only `'remote'` widgets fetch. Prefer this
   * over re-deriving from minFetchIntervalMinutes.
   */
  dataSource: WidgetDataSource;
  /** Whether this widget's backing API enforces a daily request quota. */
  dailyQuota: boolean;
  lastFetchedAt: string | null;
  lastDataJson: string | null;
  lastFetchStatus: string | null;
  previewGeneratedAt: string | null;
}

export function listWidgets() {
  return request<Widget[]>('GET', '/api/widgets');
}

export function getWidget(id: number) {
  return request<Widget>('GET', `/api/widgets/${id}`);
}

export function createWidget(data: {
  name: string;
  type: string;
  config: Record<string, unknown>;
  minFetchIntervalMinutes?: number;
}) {
  return request<Widget>('POST', '/api/widgets', data);
}

export function updateWidget(
  id: number,
  data: {
    name?: string;
    type?: string;
    config?: Record<string, unknown>;
    minFetchIntervalMinutes?: number;
  },
) {
  return request<Widget>('PATCH', `/api/widgets/${id}`, data);
}

export function deleteWidget(id: number) {
  return request<void>('DELETE', `/api/widgets/${id}`);
}

export function cloneWidget(id: number) {
  return request<Widget>('POST', `/api/widgets/${id}/clone`);
}

export function previewWidgetData(id: number) {
  return request<{ data: unknown }>('POST', `/api/widgets/${id}/preview-data`);
}

/**
 * Manually fetches and persists a widget's provider data now (for widgets with
 * a fetch interval: calendar, weather, immich, etc.). Returns the updated
 * widget with refreshed lastFetchedAt / lastFetchStatus / lastDataJson.
 */
export function refreshWidgetData(id: number) {
  return request<Widget>('POST', `/api/widgets/${id}/refresh`);
}

/** Size of a generated widget preview (Req 9.4). Persisted previews are always Small. */
export type PreviewSize = 'small' | 'large';

export async function generateWidgetPreview(
  id: number,
  config: unknown,
  previewSize: PreviewSize = 'small',
): Promise<Blob> {
  const res = await fetch(`/api/widgets/${id}/generate-preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ config, previewSize }),
  });
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
  return res.blob();
}

export async function uploadWidgetImage(widgetId: number, file: File): Promise<void> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch(`/api/widgets/${widgetId}/upload-image`, {
    method: 'POST',
    credentials: 'include',
    body: formData,
  });
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
}

// --- Immich widget helpers ---
export interface ImmichAlbumSummary {
  id: string;
  albumName: string;
  assetCount: number;
}

export function listImmichAlbums(serverUrl: string, apiKey: string) {
  const params = new URLSearchParams({ serverUrl, apiKey });
  return request<{ albums: ImmichAlbumSummary[]; error?: string }>(
    'GET',
    `/api/widgets/immich/albums?${params.toString()}`,
  );
}

export function checkImmichConnection(serverUrl: string, apiKey: string) {
  const params = new URLSearchParams({ serverUrl, apiKey });
  return request<{ ok: boolean; error?: string }>(
    'GET',
    `/api/widgets/immich/ping?${params.toString()}`,
  );
}

// --- Home Assistant widget helpers ---
export function checkHomeAssistantConnection(baseUrl: string, token: string) {
  const params = new URLSearchParams({ baseUrl, token });
  return request<{ ok: boolean; error?: string }>(
    'GET',
    `/api/widgets/home-assistant/ping?${params.toString()}`,
  );
}

// --- Dashboards ---
export interface DashboardWidget {
  slotIndex: number;
  widgetId: number;
  widgetName?: string;
  widgetType?: string;
}

export interface Dashboard {
  id: number;
  name: string;
  /**
   * The id of the `layouts` row this dashboard renders with (Flexible
   * Layouts). Replaces the former `layoutTemplate` string key: a layout now
   * owns the base-preset structure plus per-axis divider percentages, and the
   * dashboard references it by id.
   */
  layoutId: number;
  /**
   * Device_Compatibility filter: 'landscape' | 'portrait' lock the dashboard to
   * a device of that orientation; 'both' is compatible with either. (Resolution
   * and color mode now live on the device, not the dashboard.)
   */
  orientation: string;
  boxBorderStyle: string;
  boxBorderWidth: number;
  boxBorderColor: string;
  boxBackground: string;
  refreshIntervalMinutes: number;
  /**
   * Timestamp of the dashboard's persisted list-thumbnail preview
   * (`dashboard_previews`), or null when none has been generated yet. Used to
   * cache-bust the `/api/dashboards/:id/preview.png` thumbnail, mirroring the
   * widget list. Regenerated on save and by the post-restore regeneration pass.
   */
  previewGeneratedAt?: string | null;
  /**
   * True when the persisted thumbnail is out of date (a render-relevant edit
   * happened since it was generated). The next `preview.png` GET regenerates
   * it server-side. False when fresh or when no preview exists yet.
   */
  previewStale: boolean;
  widgets?: DashboardWidget[];
}

/**
 * Whether a dashboard is compatible with a device, matching the backend's
 * `assertOrientationMatch` (scheduler/scheduleResolution.ts): a 'both'
 * dashboard fits any device orientation; otherwise the orientations must be
 * equal. This is the single source of truth for the GUI's compatibility
 * filters — do not reintroduce inline `d.orientation === device.orientation`
 * checks, which incorrectly drop 'both' dashboards (Req 1.6).
 */
export function isDashboardCompatible(
  dashboardOrientation: string,
  deviceOrientation: string,
): boolean {
  return dashboardOrientation === 'both' || dashboardOrientation === deviceOrientation;
}

export interface LayoutTemplate {
  label: string;
  slotCount: number;
  columns: number;
  rows: number;
  slots: { colStart: number; colEnd: number; rowStart: number; rowEnd: number }[];
}

export function getLayoutTemplates() {
  return request<Record<string, LayoutTemplate>>('GET', '/api/layout-templates');
}

// --- Layouts (Flexible Layouts) ---

/**
 * Per-axis track sizing for a layout. Both arrays are always present; a
 * single-track axis is stored as `[100]`. Percentages are integers in normal
 * use (snap step 5) and sum to ~100 per axis.
 */
export interface DividerPercentages {
  columnSizes: number[];
  rowSizes: number[];
}

/**
 * A layout: the base-preset structure (`basePresetKey`) plus the per-axis
 * divider percentages that size its grid tracks. Built-ins carry a
 * `builtinKey` and `readOnly = 1`; customs have `builtinKey = null` and
 * `readOnly = 0`.
 */
export interface Layout {
  id: number;
  name: string;
  builtinKey: string | null;
  readOnly: number;
  basePresetKey: string;
  dividerPercentages: DividerPercentages;
}

/** A dashboard referencing a layout, as returned by the references endpoint. */
export interface LayoutDashboardRef {
  id: number;
  name: string;
}

/** Lists all layouts: built-ins first (by `builtinKey`), then customs (by id). */
export function listLayouts() {
  return request<Layout[]>('GET', '/api/layouts');
}

/** Fetches a single layout by id. */
export function getLayout(id: number) {
  return request<Layout>('GET', `/api/layouts/${id}`);
}

/** Lists the dashboards referencing a layout, in ascending dashboard-id order. */
export function getLayoutDashboards(id: number) {
  return request<LayoutDashboardRef[]>('GET', `/api/layouts/${id}/dashboards`);
}

/** Creates a custom layout from a base preset and its divider percentages. */
export function createLayout(data: {
  name: string;
  basePresetKey: string;
  dividerPercentages: DividerPercentages;
}) {
  return request<Layout>('POST', '/api/layouts', data);
}

/** Updates a custom layout's name and/or divider percentages. */
export function updateLayout(
  id: number,
  data: {
    name?: string;
    dividerPercentages?: DividerPercentages;
  },
) {
  return request<Layout>('PATCH', `/api/layouts/${id}`, data);
}

/** Deletes a custom layout (409 if still referenced by dashboards). */
export function deleteLayout(id: number) {
  return request<void>('DELETE', `/api/layouts/${id}`);
}

export function listDashboards() {
  return request<Dashboard[]>('GET', '/api/dashboards');
}

export function getDashboard(id: number) {
  return request<Dashboard>('GET', `/api/dashboards/${id}`);
}

export function createDashboard(data: {
  name: string;
  layoutId: number;
  orientation: string;
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  refreshIntervalMinutes?: number;
}) {
  return request<Dashboard>('POST', '/api/dashboards', data);
}

export function updateDashboard(
  id: number,
  data: {
    name?: string;
    layoutId?: number;
    orientation?: string;
    boxBorderStyle?: string;
    boxBorderWidth?: number;
    boxBorderColor?: string;
    boxBackground?: string;
    refreshIntervalMinutes?: number;
  },
) {
  return request<Dashboard & { removedSlots?: number[] }>('PATCH', `/api/dashboards/${id}`, data);
}

export function deleteDashboard(id: number) {
  return request<void>('DELETE', `/api/dashboards/${id}`);
}

export function cloneDashboard(id: number) {
  return request<Dashboard>('POST', `/api/dashboards/${id}/clone`);
}

export function refreshDashboard(id: number) {
  return request<{ id: number; name: string; renderedAt: string }>(
    'POST',
    `/api/dashboards/${id}/refresh`,
  );
}

/**
 * The `device` selector value for the live-preview endpoint: the synthetic
 * full-color 800×480 "Generic Device", or a real device's id.
 */
export type PreviewDevice = 'generic' | number;

/**
 * Builds the URL for an ephemeral dashboard preview rendered on demand (and
 * never cached). `device` chooses the render profile: 'generic' uses a
 * synthetic full-color 800×480 surface; a numeric id renders against that
 * real device's profile. `cacheBust` forces the browser to refetch.
 */
export function dashboardPreviewLiveUrl(
  id: number,
  device: PreviewDevice,
  cacheBust?: string | number,
): string {
  const params = new URLSearchParams({ device: String(device) });
  if (cacheBust !== undefined) params.set('t', String(cacheBust));
  return `/api/dashboards/${id}/preview-live.png?${params.toString()}`;
}

export function getDashboardWidgets(dashboardId: number) {
  return request<DashboardWidget[]>('GET', `/api/dashboards/${dashboardId}/widgets`);
}

export function assignWidgetToSlot(dashboardId: number, slotIndex: number, widgetId: number) {
  return request<void>('PUT', `/api/dashboards/${dashboardId}/widgets/${slotIndex}`, { widgetId });
}

export function removeWidgetFromSlot(dashboardId: number, slotIndex: number) {
  return request<void>('DELETE', `/api/dashboards/${dashboardId}/widgets/${slotIndex}`);
}

// --- Events ---
export interface TraceEvent {
  id: number;
  eventType: string;
  createdAt: string;
  description: string;
  deviceId: number | null;
  dashboardId: number | null;
  widgetId: number | null;
}

export interface EventQuery {
  from?: string;
  to?: string;
  deviceId?: number;
  dashboardId?: number;
  widgetId?: number;
  eventType?: string;
  limit?: number;
}

export function listEvents(q?: EventQuery) {
  const params = new URLSearchParams();
  if (q) {
    if (q.from !== undefined) params.set('from', q.from);
    if (q.to !== undefined) params.set('to', q.to);
    if (q.deviceId !== undefined) params.set('deviceId', String(q.deviceId));
    if (q.dashboardId !== undefined) params.set('dashboardId', String(q.dashboardId));
    if (q.widgetId !== undefined) params.set('widgetId', String(q.widgetId));
    if (q.eventType !== undefined) params.set('eventType', q.eventType);
    if (q.limit !== undefined) params.set('limit', String(q.limit));
  }
  const qs = params.toString();
  return request<TraceEvent[]>('GET', `/api/events${qs ? `?${qs}` : ''}`);
}

export function listEventTypes() {
  return request<{ types: string[] }>('GET', '/api/event-types');
}

// --- Backup & Restore ---

/** The ordered phases a restore passes through (mirrors backend restoreJob.ts). */
export type RestorePhase = 'validate' | 'transform' | 'snapshot' | 'quiesce' | 'apply' | 'finalize';

/** Terminal/transient status of a restore job. */
export type RestoreStatus = 'running' | 'completed' | 'failed' | 'needs-confirmation';

/**
 * A single old-format row that could not be migrated forward when restoring an
 * older backup. Shown to the operator so they can choose a partial restore or
 * abort.
 */
export interface RestoreSkippedItem {
  entity: string;
  id: number | string | null;
  label: string;
  reason: string;
}

/**
 * The restore job record returned by the status endpoint, mirroring the backend
 * `restoreJob.ts` RestoreJobRecord. Poll `getRestoreStatus` to follow progress.
 */
export interface RestoreJobRecord {
  /** Opaque job id (a UUID). */
  id: string;
  /** The phase currently running, or the phase a failure occurred in. */
  phase: RestorePhase;
  /** `running` until the engine reaches a terminal `completed` / `failed`. */
  status: RestoreStatus;
  /** Ordered progress log; each phase appends at least one entry. */
  steps: Array<{ at: string; phase: RestorePhase; message: string }>;
  /** A secret-free failure summary, present only when `status === 'failed'`. */
  error?: string;
  /** `false` until the apply transaction commits; truthful always. */
  liveDataChanged: boolean;
  /** Path of the pre-restore safety snapshot, once it has been written. */
  safetySnapshotPath?: string;
  /**
   * Old-format rows that could not be migrated forward. Non-empty only when the
   * job is `needs-confirmation` (an older backup needs a partial-restore / abort
   * decision).
   */
  skipped?: RestoreSkippedItem[];
  /**
   * Widget credentials the backup had blanked (created with `secretMode:
   * 'strip'`). Non-empty => these must be re-entered after the restore. Shown
   * to the operator on completion.
   */
  strippedSecretFields?: Array<{ widgetId: number; widgetType: string; field: string }>;
}

/** A downloaded backup: the archive bytes plus the server-suggested filename. */
export interface BackupDownload {
  blob: Blob;
  /** Timestamped filename, e.g. `backup-2026-01-02T03-04-05Z.zip`. */
  filename: string;
}

/**
 * Parses the download filename from a `Content-Disposition` header, e.g.
 * `attachment; filename="backup-2026-01-02T03-04-05Z.zip"`. Returns `null` when
 * the header is absent or carries no filename.
 */
function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  // Prefer RFC 5987 `filename*=UTF-8''...` when present, else plain `filename=`.
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() ?? null;
}

/** Builds a client-side timestamped fallback filename for a backup download. */
function fallbackBackupFilename(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[:.]/g, '-');
  return `backup-${stamp}.zip`;
}

/**
 * Downloads the full backup archive (GET `/api/backup`). Returns the archive
 * blob plus a timestamped filename taken from the response's
 * `Content-Disposition` header (so different backups are distinguishable), with
 * a client-generated timestamped fallback if the header is missing. Follows the
 * fetch + ApiError pattern used by `generateWidgetPreview` since the response is
 * binary rather than JSON.
 */
/**
 * How a backup treats secret `widgets.config` fields (mirrors the backend
 * `SecretMode`). `strip` is the safe default; `encrypt` requires a passphrase;
 * `include` keeps credentials in clear text (the GUI warns on this choice).
 */
export type SecretMode = 'strip' | 'encrypt' | 'include';

/** Options for {@link downloadBackup}. */
export interface DownloadBackupOptions {
  /** Secret-handling mode; defaults to `strip`. */
  secretMode?: SecretMode;
  /** Passphrase, required when `secretMode === 'encrypt'`. */
  passphrase?: string;
}

export async function downloadBackup(options: DownloadBackupOptions = {}): Promise<BackupDownload> {
  const { secretMode = 'strip', passphrase } = options;
  const params = new URLSearchParams({ secretMode });
  if (secretMode === 'encrypt' && passphrase) {
    params.set('passphrase', passphrase);
  }
  const res = await fetch(`/api/backup?${params.toString()}`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
  const filename =
    parseContentDispositionFilename(res.headers.get('content-disposition')) ??
    fallbackBackupFilename();
  const blob = await res.blob();
  return { blob, filename };
}

/**
 * Uploads a backup archive and starts a restore (multipart POST `/api/restore`).
 * Returns the new job's id; poll `getRestoreStatus` to follow its progress.
 */
export async function startRestore(
  file: File,
  lenientAssets: boolean,
  confirmPartial = false,
  passphrase?: string,
): Promise<{ jobId: string }> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('lenientAssets', lenientAssets ? 'true' : 'false');
  formData.append('confirmPartial', confirmPartial ? 'true' : 'false');
  if (passphrase) {
    formData.append('passphrase', passphrase);
  }
  const res = await fetch('/api/restore', {
    method: 'POST',
    credentials: 'include',
    body: formData,
  });
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
  return res.json() as Promise<{ jobId: string }>;
}

/** Returns the current state of a restore job (GET `/api/restore/:jobId`). */
export function getRestoreStatus(jobId: string) {
  return request<RestoreJobRecord>('GET', `/api/restore/${jobId}`);
}
