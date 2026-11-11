import { and, eq, inArray } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { recordEvent } from '../events/recorder.js';
import { markStaleForDevice } from '../render/cacheInvalidation.js';
import { assertOrientationMatch } from '../scheduler/scheduleResolution.js';
import { generateDeviceToken, hashDeviceToken, compareDeviceTokenHash } from './deviceToken.js';

export type Orientation = 'landscape' | 'portrait';

// Device_Profile Color_Model and Conversion_Algorithm value sets have a single
// source of truth in the render pipeline (Req 9.6); import them here rather than
// re-declaring, so the device CRUD/validation layer can never drift from the
// conversion pipeline. `render/pipeline.ts` is a leaf conversion module and does
// not import the devices module, so this import introduces no cycle.
export type { ColorModel, ConversionAlgorithm, ImageFormat } from '../render/pipeline.js';
import { DEFAULT_JPEG_QUALITY } from '../render/pipeline.js';
import type { ColorModel, ConversionAlgorithm, ImageFormat } from '../render/pipeline.js';

export type ScreenType = 'epaper' | 'eink' | 'oled' | 'lcd';
/** Render cadence (Phase 3, Req 3.1): 'lazy' renders on fetch past a floor; 'scheduled' is pre-warmed by the scheduler. */
export type RenderMode = 'lazy' | 'scheduled';

/**
 * Screen_Type_Preset map (Requirement 1.5): choosing a preset applies sensible
 * Device_Profile defaults server-side for any field the caller didn't provide.
 * Explicit fields always win over the preset (the preset only fills gaps).
 *
 * Combos are drawn from the design's Color_Model → conversion table:
 *   - epaper → 1bit-mono / dither / png   (monochrome e-paper, dithered)
 *   - eink   → gray-16   / dither16 / png (grayscale e-ink)
 *   - oled   → 1bit-mono / dither / png   (mono default)
 *   - lcd    → full-color / none / png    (full-color panel, no conversion)
 */
export const SCREEN_TYPE_PRESETS: Record<
  ScreenType,
  { colorModel: ColorModel; conversionAlgorithm: ConversionAlgorithm; imageFormat: ImageFormat }
> = {
  epaper: { colorModel: '1bit-mono', conversionAlgorithm: 'dither', imageFormat: 'png' },
  eink: { colorModel: 'gray-16', conversionAlgorithm: 'dither16', imageFormat: 'png' },
  oled: { colorModel: '1bit-mono', conversionAlgorithm: 'dither', imageFormat: 'png' },
  lcd: { colorModel: 'full-color', conversionAlgorithm: 'none', imageFormat: 'png' },
};

export interface CreateDeviceInput {
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: Orientation;
  colorModel?: ColorModel;
  conversionAlgorithm?: ConversionAlgorithm;
  conversionThreshold?: number;
  imageFormat?: ImageFormat;
  /** JPEG quality 1-100, used when imageFormat is 'jpeg'. Defaults to 80 on create. */
  jpegQuality?: number;
  screenType?: ScreenType;
  /** Render cadence (Phase 3, Req 3.1). Defaults to 'lazy' when omitted. */
  renderMode?: RenderMode;
  /** Per-device minimum seconds between lazy renders (Phase 3, Req 3.2.1). Defaults to 300 when omitted. */
  minRenderIntervalSeconds?: number;
  /**
   * Optional default dashboard for the device's page 0 (Req 2.2.3). Because
   * `device_pages.defaultDashboardId` is NOT NULL, page 0 can only be seeded at
   * create time when a dashboard is supplied. When provided, the dashboard's
   * orientation must match the device (Req 1.6) and page 0 is created in the
   * same transaction as the device. When omitted, the device is created with no
   * pages yet; page 0 is materialized on the first default-dashboard assignment
   * (see {@link setPageDefault} / {@link createDevicePage}).
   */
  defaultDashboardId?: number;
}

export interface UpdateDeviceInput {
  name?: string;
  resolutionWidth?: number;
  resolutionHeight?: number;
  orientation?: Orientation;
  colorModel?: ColorModel;
  conversionAlgorithm?: ConversionAlgorithm;
  conversionThreshold?: number;
  imageFormat?: ImageFormat;
  /** JPEG quality 1-100, used when imageFormat is 'jpeg'. Defaults to 80 on create. */
  jpegQuality?: number;
  screenType?: ScreenType;
  /** Render cadence (Phase 3, Req 3.1). */
  renderMode?: RenderMode;
  /** Per-device minimum seconds between lazy renders (Phase 3, Req 3.2.1). */
  minRenderIntervalSeconds?: number;
}

/** The public device shape returned by list/get endpoints (never includes the plaintext token). */
export interface DeviceRecord {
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
  screenType: string | null;
  /** Render cadence (Phase 3, Req 3.2): 'lazy' renders on fetch past a floor; 'scheduled' is pre-warmed by the scheduler. */
  renderMode: string;
  /** Per-device minimum seconds between lazy renders (Phase 3, Req 3.2). */
  minRenderIntervalSeconds: number;
  createdAt: string;
}

/** A single ordered page of a device (Req 2.1). */
export interface DevicePageRecord {
  id: number;
  deviceId: number;
  pageOrder: number;
  defaultDashboardId: number;
}

/** Returned only at creation/regeneration time — includes the one-time plaintext token. */
export interface DeviceWithToken extends DeviceRecord {
  deviceToken: string;
}

/**
 * Resolves the effective Device_Profile fields for a create, applying
 * Screen_Type_Preset defaults when a preset is chosen. Explicitly-provided
 * fields override the preset; the preset only fills unprovided fields. When no
 * preset is given, falls back to the epaper defaults for any missing field.
 */
function resolveCreateProfile(input: CreateDeviceInput): {
  colorModel: ColorModel;
  conversionAlgorithm: ConversionAlgorithm;
  conversionThreshold: number;
  imageFormat: ImageFormat;
  screenType: ScreenType | null;
} {
  const preset = input.screenType ? SCREEN_TYPE_PRESETS[input.screenType] : undefined;
  const base = preset ?? SCREEN_TYPE_PRESETS.epaper;

  return {
    colorModel: input.colorModel ?? base.colorModel,
    conversionAlgorithm: input.conversionAlgorithm ?? base.conversionAlgorithm,
    conversionThreshold: input.conversionThreshold ?? 128,
    imageFormat: input.imageFormat ?? base.imageFormat,
    screenType: input.screenType ?? null,
  };
}

/**
 * Creates a new device, generates its device token, and stores only the hash.
 * Returns the device record plus the plaintext token (shown once, Requirement 1.2).
 *
 * Page-0 contract (Req 2.1, 2.2): a device's per-device default dashboard now
 * lives on page 0 (`device_pages` where `pageOrder = 0`), and
 * `device_pages.defaultDashboardId` is NOT NULL. Since page 0 cannot exist
 * without a dashboard, page-0 creation is tied to having a default dashboard:
 *
 *   - When `input.defaultDashboardId` is provided, the dashboard is validated
 *     to exist and its orientation is checked against the device (Req 1.6), and
 *     page 0 is created together with the device in a SINGLE transaction
 *     (Req 2.2.3) — either both rows commit or neither does.
 *   - When it is omitted, the device is created with NO pages. Page 0 is
 *     materialized later, on the first default-dashboard assignment via
 *     {@link setPageDefault} (or via {@link createDevicePage}). This keeps the
 *     "every page has a non-null default" invariant true at all times while
 *     still allowing a device to be enrolled before any dashboard exists.
 */
export async function createDevice(
  db: DbClient,
  input: CreateDeviceInput,
): Promise<DeviceWithToken> {
  const deviceToken = generateDeviceToken();
  const deviceTokenHash = hashDeviceToken(deviceToken);
  const profile = resolveCreateProfile(input);

  // If a default dashboard is supplied, validate it up front (existence +
  // orientation) so we never open a transaction we know will fail.
  if (input.defaultDashboardId !== undefined) {
    const dashboard = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, input.defaultDashboardId),
    });
    if (!dashboard) {
      throw new DashboardNotFoundError(input.defaultDashboardId);
    }
    assertOrientationMatch(dashboard.orientation, input.orientation);
  }

  const deviceValues = {
    name: input.name,
    deviceTokenHash,
    resolutionWidth: input.resolutionWidth,
    resolutionHeight: input.resolutionHeight,
    orientation: input.orientation,
    colorModel: profile.colorModel,
    conversionAlgorithm: profile.conversionAlgorithm,
    conversionThreshold: profile.conversionThreshold,
    imageFormat: profile.imageFormat,
    jpegQuality: input.jpegQuality ?? DEFAULT_JPEG_QUALITY,
    screenType: profile.screenType,
    // Render cadence (Phase 3, Req 3.1 / 3.2.1). Fall back to the design
    // defaults ('lazy' / 300s) when the caller omits them.
    renderMode: input.renderMode ?? 'lazy',
    minRenderIntervalSeconds: input.minRenderIntervalSeconds ?? 300,
  };

  // Create the device and (when a default dashboard is provided) its page 0 in
  // one atomic step (Req 2.2.3). better-sqlite3 transactions are synchronous;
  // drizzle statements execute synchronously inside the callback.
  const inserted = db.transaction((tx) => {
    const [device] = tx.insert(schema.devices).values(deviceValues).returning().all();
    if (!device) {
      throw new Error('Failed to insert device');
    }

    if (input.defaultDashboardId !== undefined) {
      tx.insert(schema.devicePages)
        .values({
          deviceId: device.id,
          pageOrder: 0,
          defaultDashboardId: input.defaultDashboardId,
        })
        .run();
    }

    return device;
  });

  // Creation enrolls the device and issues its initial token in one step, so a
  // single device-created event covers it (no separate enrollment event). The
  // plaintext token is never included in the description (Req 5.2).
  recordEvent(db, {
    type: 'device-created',
    description: `Device created: id ${inserted.id} (${inserted.name})`,
    deviceId: inserted.id,
  });

  return {
    ...toDeviceRecord(inserted),
    deviceToken,
  };
}

/**
 * Lists all devices. Never exposes the device token hash or plaintext (Requirement 1.5).
 */
export async function listDevices(db: DbClient): Promise<DeviceRecord[]> {
  const rows = await db.select().from(schema.devices);
  return rows.map(toDeviceRecord);
}

/**
 * Gets a single device by ID. Returns null if not found.
 */
export async function getDevice(db: DbClient, id: number): Promise<DeviceRecord | null> {
  const row = await db.query.devices.findFirst({
    where: eq(schema.devices.id, id),
  });
  return row ? toDeviceRecord(row) : null;
}

/**
 * Updates a device's mutable fields. Returns the updated record or null if not found.
 *
 * Screen_Type_Preset behavior on update mirrors create: when `screenType` is
 * provided, its preset defaults fill in any Device_Profile field the caller did
 * not explicitly set in the same request. Explicitly-provided fields override
 * the preset.
 */
export async function updateDevice(
  db: DbClient,
  id: number,
  input: UpdateDeviceInput,
): Promise<DeviceRecord | null> {
  const values: Record<string, unknown> = {};
  if (input.name !== undefined) values.name = input.name;
  if (input.resolutionWidth !== undefined) values.resolutionWidth = input.resolutionWidth;
  if (input.resolutionHeight !== undefined) values.resolutionHeight = input.resolutionHeight;
  if (input.orientation !== undefined) values.orientation = input.orientation;

  // Apply preset defaults first (only for fields not explicitly provided), then
  // let explicit fields override below.
  const preset = input.screenType ? SCREEN_TYPE_PRESETS[input.screenType] : undefined;
  if (preset) {
    if (input.colorModel === undefined) values.colorModel = preset.colorModel;
    if (input.conversionAlgorithm === undefined)
      values.conversionAlgorithm = preset.conversionAlgorithm;
    if (input.imageFormat === undefined) values.imageFormat = preset.imageFormat;
    values.screenType = input.screenType;
  } else if (input.screenType !== undefined) {
    values.screenType = input.screenType;
  }

  if (input.colorModel !== undefined) values.colorModel = input.colorModel;
  if (input.conversionAlgorithm !== undefined)
    values.conversionAlgorithm = input.conversionAlgorithm;
  if (input.conversionThreshold !== undefined)
    values.conversionThreshold = input.conversionThreshold;
  if (input.imageFormat !== undefined) values.imageFormat = input.imageFormat;
  if (input.jpegQuality !== undefined) values.jpegQuality = input.jpegQuality;

  // Render cadence (Phase 3, Req 3.1 / 3.2.1).
  if (input.renderMode !== undefined) values.renderMode = input.renderMode;
  if (input.minRenderIntervalSeconds !== undefined)
    values.minRenderIntervalSeconds = input.minRenderIntervalSeconds;

  if (Object.keys(values).length === 0) {
    return getDevice(db, id);
  }

  // Keep the pre-update row so we can detect whether a rendering-relevant field
  // actually changed (cache invalidation, Req 5.2).
  const before = await db.query.devices.findFirst({
    where: eq(schema.devices.id, id),
  });

  const [updated] = await db
    .update(schema.devices)
    .set(values)
    .where(eq(schema.devices.id, id))
    .returning();

  if (updated) {
    recordEvent(db, {
      type: 'device-updated',
      description: `Device updated: id ${updated.id} (${updated.name})`,
      deviceId: updated.id,
    });

    // Invalidate this device's cached images when a field that affects the
    // rendered image changed: resolution, orientation, or the render-profile
    // fields (color model, conversion algorithm/threshold, image format, JPEG
    // quality)
    // (Req 5.2). A name-only edit — or a change confined to render cadence
    // (`renderMode` / `minRenderIntervalSeconds`), which does not alter the
    // image — marks nothing (Req 5.4). `screenType` is only a display hint; its
    // preset effect is already reflected in the profile fields compared here.
    const renderRelevantChanged =
      before !== undefined &&
      (updated.resolutionWidth !== before.resolutionWidth ||
        updated.resolutionHeight !== before.resolutionHeight ||
        updated.orientation !== before.orientation ||
        updated.colorModel !== before.colorModel ||
        updated.conversionAlgorithm !== before.conversionAlgorithm ||
        updated.conversionThreshold !== before.conversionThreshold ||
        updated.imageFormat !== before.imageFormat ||
        updated.jpegQuality !== before.jpegQuality);
    if (renderRelevantChanged) {
      await markStaleForDevice(db, id);
    }
  }

  return updated ? toDeviceRecord(updated) : null;
}

/**
 * Deletes a device by ID and all of its dependent rows. Returns true if a row
 * was deleted, false if the device did not exist.
 *
 * The device has inbound foreign keys from `render_cache` (deviceId),
 * `device_pages` (deviceId), and `schedules` (pageId → device_pages). With
 * foreign_keys ON (production), deleting the device directly fails with a
 * FOREIGN KEY constraint error once it has any pages or cached renders. So we
 * remove the dependents first, in FK-safe order, inside a single transaction:
 *   1. render_cache rows for this device,
 *   2. schedules belonging to this device's pages,
 *   3. the device's pages,
 *   4. the device itself.
 */
export async function deleteDevice(db: DbClient, id: number): Promise<boolean> {
  const deleted = db.transaction((tx) => {
    const existing = tx
      .select({ id: schema.devices.id, name: schema.devices.name })
      .from(schema.devices)
      .where(eq(schema.devices.id, id))
      .all();
    if (existing.length === 0) {
      return undefined;
    }

    // Collect this device's page ids so we can remove their schedules.
    const pageRows = tx
      .select({ id: schema.devicePages.id })
      .from(schema.devicePages)
      .where(eq(schema.devicePages.deviceId, id))
      .all();
    const pageIds = pageRows.map((r) => r.id);

    // 1. render_cache rows for this device.
    tx.delete(schema.renderCache).where(eq(schema.renderCache.deviceId, id)).run();
    // 2. schedules belonging to this device's pages.
    if (pageIds.length > 0) {
      tx.delete(schema.schedules).where(inArray(schema.schedules.pageId, pageIds)).run();
    }
    // 3. the device's pages.
    tx.delete(schema.devicePages).where(eq(schema.devicePages.deviceId, id)).run();
    // 4. the device itself.
    tx.delete(schema.devices).where(eq(schema.devices.id, id)).run();

    return existing[0];
  });

  if (deleted) {
    recordEvent(db, {
      type: 'device-deleted',
      description: `Device deleted: id ${deleted.id} (${deleted.name})`,
      deviceId: deleted.id,
    });
  }

  return deleted !== undefined;
}

/**
 * Regenerates a device's token (Requirement 1.6). The old token is immediately
 * invalidated because the hash is overwritten. Returns the new plaintext token or
 * null if the device doesn't exist.
 */
export async function regenerateDeviceToken(
  db: DbClient,
  id: number,
): Promise<DeviceWithToken | null> {
  const existing = await db.query.devices.findFirst({
    where: eq(schema.devices.id, id),
  });
  if (!existing) return null;

  const deviceToken = generateDeviceToken();
  const deviceTokenHash = hashDeviceToken(deviceToken);

  const [updated] = await db
    .update(schema.devices)
    .set({ deviceTokenHash })
    .where(eq(schema.devices.id, id))
    .returning();

  if (!updated) return null;

  // Description references the device by id/name only — never the new or old
  // token value (Req 5.2).
  recordEvent(db, {
    type: 'device-token-refreshed',
    description: `Device token refreshed: id ${updated.id} (${updated.name})`,
    deviceId: updated.id,
  });

  return {
    ...toDeviceRecord(updated),
    deviceToken,
  };
}

/**
 * Looks up a device by its plaintext device token. Uses constant-time hash
 * comparison to prevent timing side-channels (Requirement 1.4, correctness
 * property 2). Returns the device record or null.
 *
 * Implementation note: we hash the candidate token once, then iterate all
 * device hashes using constant-time compare. For the expected scale (handful
 * of devices), a table scan is fine. If this ever needs to scale, an index
 * on deviceTokenHash with a direct DB lookup (still constant-time for the single
 * compare) would be the next step.
 */
export async function findDeviceByToken(
  db: DbClient,
  deviceToken: string,
): Promise<DeviceRecord | null> {
  const candidateHash = hashDeviceToken(deviceToken);
  const allDevices = await db.select().from(schema.devices);

  for (const device of allDevices) {
    if (compareDeviceTokenHash(candidateHash, device.deviceTokenHash)) {
      return toDeviceRecord(device);
    }
  }

  return null;
}

/** Strips the deviceTokenHash from a raw DB row to produce a safe public record. */
function toDeviceRecord(row: typeof schema.devices.$inferSelect): DeviceRecord {
  return {
    id: row.id,
    name: row.name,
    resolutionWidth: row.resolutionWidth,
    resolutionHeight: row.resolutionHeight,
    orientation: row.orientation,
    colorModel: row.colorModel,
    conversionAlgorithm: row.conversionAlgorithm,
    conversionThreshold: row.conversionThreshold,
    imageFormat: row.imageFormat,
    jpegQuality: row.jpegQuality,
    screenType: row.screenType,
    renderMode: row.renderMode,
    minRenderIntervalSeconds: row.minRenderIntervalSeconds,
    createdAt: row.createdAt,
  };
}

// ─── Device page CRUD (Phase 2, Req 2.1 / 2.2) ──────────────────────────────

/**
 * Lists a device's pages, ordered by `pageOrder` ascending (page 0 first).
 */
export async function listDevicePages(db: DbClient, deviceId: number): Promise<DevicePageRecord[]> {
  const rows = await db
    .select()
    .from(schema.devicePages)
    .where(eq(schema.devicePages.deviceId, deviceId));

  rows.sort((a, b) => a.pageOrder - b.pageOrder);
  return rows.map(toDevicePageRecord);
}

/**
 * Appends a new page to a device at the next available page order (max + 1, or
 * 0 when the device has no pages yet). Validates that the dashboard exists and
 * that its orientation matches the device (Req 1.6).
 *
 * This is also the path that materializes page 0 for a device created without a
 * default dashboard: the first page created lands at order 0.
 *
 * @throws DeviceNotFoundError when the device does not exist.
 * @throws DashboardNotFoundError when the dashboard does not exist.
 * @throws OrientationMismatchError when orientations differ.
 */
export async function createDevicePage(
  db: DbClient,
  deviceId: number,
  defaultDashboardId: number,
): Promise<DevicePageRecord> {
  const device = await db.query.devices.findFirst({
    where: eq(schema.devices.id, deviceId),
  });
  if (!device) {
    throw new DeviceNotFoundError(deviceId);
  }

  const dashboard = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, defaultDashboardId),
  });
  if (!dashboard) {
    throw new DashboardNotFoundError(defaultDashboardId);
  }
  assertOrientationMatch(dashboard.orientation, device.orientation);

  const existing = await listDevicePages(db, deviceId);
  const nextOrder = existing.length === 0 ? 0 : Math.max(...existing.map((p) => p.pageOrder)) + 1;

  const [inserted] = await db
    .insert(schema.devicePages)
    .values({ deviceId, pageOrder: nextOrder, defaultDashboardId })
    .returning();

  if (!inserted) {
    throw new Error('Failed to insert device page');
  }

  return toDevicePageRecord(inserted);
}

/**
 * Sets (or updates) the default dashboard for a device page identified by its
 * `pageOrder`. Validates the dashboard exists and its orientation matches the
 * device (Req 1.6).
 *
 * If the page does not exist yet, it is CREATED at that order — this is how
 * page 0 is materialized for a device created without a default dashboard. To
 * keep the page set contiguous, a page can only be created here at order 0 (the
 * device's first page) or at the next contiguous order (max + 1); an
 * out-of-range order for a non-existent page is rejected with
 * {@link PageNotFoundError}. Existing pages at any order are simply updated.
 *
 * @throws DeviceNotFoundError when the device does not exist.
 * @throws DashboardNotFoundError when the dashboard does not exist.
 * @throws OrientationMismatchError when orientations differ.
 * @throws PageNotFoundError when targeting a non-contiguous, non-existent order.
 */
export async function setPageDefault(
  db: DbClient,
  deviceId: number,
  pageOrder: number,
  dashboardId: number,
): Promise<DevicePageRecord> {
  const device = await db.query.devices.findFirst({
    where: eq(schema.devices.id, deviceId),
  });
  if (!device) {
    throw new DeviceNotFoundError(deviceId);
  }

  const dashboard = await db.query.dashboards.findFirst({
    where: eq(schema.dashboards.id, dashboardId),
  });
  if (!dashboard) {
    throw new DashboardNotFoundError(dashboardId);
  }
  assertOrientationMatch(dashboard.orientation, device.orientation);

  const existingPage = await db.query.devicePages.findFirst({
    where: and(
      eq(schema.devicePages.deviceId, deviceId),
      eq(schema.devicePages.pageOrder, pageOrder),
    ),
  });

  if (existingPage) {
    const [updated] = await db
      .update(schema.devicePages)
      .set({ defaultDashboardId: dashboardId })
      .where(eq(schema.devicePages.id, existingPage.id))
      .returning();
    return toDevicePageRecord(updated!);
  }

  // Page does not exist — only allow creating it if the order keeps the page
  // set contiguous (0 for the first page, or max+1 for an append). Anything
  // else is a bad target.
  const pages = await listDevicePages(db, deviceId);
  const nextOrder = pages.length === 0 ? 0 : Math.max(...pages.map((p) => p.pageOrder)) + 1;
  if (pageOrder !== nextOrder) {
    throw new PageNotFoundError(deviceId, pageOrder);
  }

  const [inserted] = await db
    .insert(schema.devicePages)
    .values({ deviceId, pageOrder, defaultDashboardId: dashboardId })
    .returning();
  return toDevicePageRecord(inserted!);
}

/**
 * Deletes a device page identified by its `pageOrder`.
 *
 * Guards (Req 2.1.3): the device's LAST remaining page cannot be deleted —
 * every device must always keep at least page 0. Attempting to delete the last
 * page throws {@link LastPageError}.
 *
 * Deleting a page also deletes that page's schedules (schedules are FK-scoped
 * to `pageId`). After removing a non-last page, the remaining pages are
 * re-normalized so their `pageOrder` values stay contiguous (0..n-1). This
 * keeps ordering clean for the page-cycling firmware and for `?page=<n>`
 * addressing. Re-normalization runs in the same transaction as the delete.
 *
 * @throws DeviceNotFoundError when the device does not exist.
 * @throws PageNotFoundError when no page exists at that order.
 * @throws LastPageError when attempting to delete the last remaining page.
 */
export async function deleteDevicePage(
  db: DbClient,
  deviceId: number,
  pageOrder: number,
): Promise<void> {
  const device = await db.query.devices.findFirst({
    where: eq(schema.devices.id, deviceId),
  });
  if (!device) {
    throw new DeviceNotFoundError(deviceId);
  }

  const pages = await listDevicePages(db, deviceId);
  const target = pages.find((p) => p.pageOrder === pageOrder);
  if (!target) {
    throw new PageNotFoundError(deviceId, pageOrder);
  }
  if (pages.length <= 1) {
    throw new LastPageError(deviceId);
  }

  db.transaction((tx) => {
    // Delete the page's schedules first (FK to device_pages.id), then the page.
    tx.delete(schema.schedules).where(eq(schema.schedules.pageId, target.id)).run();
    tx.delete(schema.devicePages).where(eq(schema.devicePages.id, target.id)).run();

    // Re-normalize remaining pages to a contiguous 0..n-1 order, preserving
    // their relative ordering. Only rows whose order actually shifts are
    // updated.
    const remaining = pages
      .filter((p) => p.id !== target.id)
      .sort((a, b) => a.pageOrder - b.pageOrder);
    remaining.forEach((page, index) => {
      if (page.pageOrder !== index) {
        tx.update(schema.devicePages)
          .set({ pageOrder: index })
          .where(eq(schema.devicePages.id, page.id))
          .run();
      }
    });
  });
}

/** Maps a raw device_pages row to the public record shape. */
function toDevicePageRecord(row: typeof schema.devicePages.$inferSelect): DevicePageRecord {
  return {
    id: row.id,
    deviceId: row.deviceId,
    pageOrder: row.pageOrder,
    defaultDashboardId: row.defaultDashboardId,
  };
}

// ─── Error classes ──────────────────────────────────────────────────────────

/** Thrown when a referenced device does not exist. */
export class DeviceNotFoundError extends Error {
  constructor(public readonly deviceId: number) {
    super(`Device ${deviceId} not found`);
    this.name = 'DeviceNotFoundError';
  }
}

/** Thrown when a referenced dashboard does not exist. */
export class DashboardNotFoundError extends Error {
  constructor(public readonly dashboardId: number) {
    super(`Dashboard ${dashboardId} not found`);
    this.name = 'DashboardNotFoundError';
  }
}

/** Thrown when a referenced device page does not exist. */
export class PageNotFoundError extends Error {
  constructor(
    public readonly deviceId: number,
    public readonly pageOrder: number,
  ) {
    super(`Device ${deviceId} has no page at order ${pageOrder}`);
    this.name = 'PageNotFoundError';
  }
}

/** Thrown when attempting to delete a device's last remaining page (Req 2.1.3). */
export class LastPageError extends Error {
  constructor(public readonly deviceId: number) {
    super(`Cannot delete the last remaining page of device ${deviceId}`);
    this.name = 'LastPageError';
  }
}
