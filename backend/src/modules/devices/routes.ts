import type { FastifyInstance, FastifyReply } from 'fastify';
import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  createDevice,
  createDevicePage,
  DashboardNotFoundError,
  deleteDevice,
  deleteDevicePage,
  DeviceNotFoundError,
  getDevice,
  LastPageError,
  listDevicePages,
  listDevices,
  PageNotFoundError,
  regenerateDeviceToken,
  setPageDefault,
  updateDevice,
} from './service.js';
import type {
  ColorModel,
  ConversionAlgorithm,
  ImageFormat,
  RenderMode,
  ScreenType,
} from './service.js';
// Color_Model and Conversion_Algorithm value sets have a single source of truth
// in the render pipeline (Req 9.6); build the route validators from those
// authoritative arrays rather than re-listing the members here.
import {
  COLOR_MODELS as COLOR_MODEL_VALUES,
  CONVERSION_ALGORITHMS as CONVERSION_ALGORITHM_VALUES,
  IMAGE_FORMATS as IMAGE_FORMAT_VALUES,
  MAX_JPEG_QUALITY,
  MIN_JPEG_QUALITY,
} from '../render/pipeline.js';
import {
  assertOrientationMatch,
  createScheduleEntry,
  deleteScheduleEntry,
  isValid15MinTime,
  listSchedules,
  OrientationMismatchError,
  resolveDashboardForPage,
  ScheduleOverlapError,
  updateScheduleEntry,
} from '../scheduler/scheduleResolution.js';

const ORIENTATIONS = new Set(['landscape', 'portrait']);
// Device_Profile enum sets. Color_Model and Conversion_Algorithm are derived
// from the pipeline's authoritative value arrays so they can never drift.
const COLOR_MODELS = new Set<string>(COLOR_MODEL_VALUES);
const CONVERSION_ALGORITHMS = new Set<string>(CONVERSION_ALGORITHM_VALUES);
const IMAGE_FORMATS = new Set<string>(IMAGE_FORMAT_VALUES);
const IMAGE_FORMAT_ERROR = `imageFormat must be one of ${IMAGE_FORMAT_VALUES.map((f) => `'${f}'`).join(', ')}`;
const JPEG_QUALITY_ERROR = `jpegQuality must be an integer between ${MIN_JPEG_QUALITY} and ${MAX_JPEG_QUALITY}`;

/** True when `value` is omitted or a valid JPEG quality. */
function isValidJpegQuality(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= MIN_JPEG_QUALITY &&
      value <= MAX_JPEG_QUALITY)
  );
}
const SCREEN_TYPES = new Set(['epaper', 'eink', 'oled', 'lcd']);
// Render cadence (Phase 3, Req 3.1 / 3.2.1).
const RENDER_MODES = new Set(['lazy', 'scheduled']);
// Sane bounds for the per-device render floor. The design (Phase 3) specifies a
// default of 300s but no explicit range; we clamp to [30s, 86400s] (30 seconds
// to 24 hours) so a device can't be configured to hammer the render pipeline
// nor to effectively never refresh.
const MIN_RENDER_INTERVAL_FLOOR = 30;
const MIN_RENDER_INTERVAL_CEILING = 86400;

interface CreateDeviceBody {
  name?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorModel?: unknown;
  conversionAlgorithm?: unknown;
  conversionThreshold?: unknown;
  imageFormat?: unknown;
  jpegQuality?: unknown;
  screenType?: unknown;
  renderMode?: unknown;
  minRenderIntervalSeconds?: unknown;
  defaultDashboardId?: unknown;
}

interface UpdateDeviceBody {
  name?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorModel?: unknown;
  conversionAlgorithm?: unknown;
  conversionThreshold?: unknown;
  imageFormat?: unknown;
  jpegQuality?: unknown;
  screenType?: unknown;
  renderMode?: unknown;
  minRenderIntervalSeconds?: unknown;
}

interface IdParams {
  id?: string;
}

/**
 * Validates the Phase 3 render-cadence fields when provided. Sends a 400 reply
 * and returns false on the first invalid field; returns true when both fields
 * are either omitted or valid. Shared by the create and update handlers so the
 * accepted shape stays identical (Req 3.1 / 3.2.1).
 */
function validateCadenceFields(
  reply: FastifyReply,
  renderMode: unknown,
  minRenderIntervalSeconds: unknown,
): boolean {
  if (
    renderMode !== undefined &&
    (typeof renderMode !== 'string' || !RENDER_MODES.has(renderMode))
  ) {
    reply.code(400).send({ error: "renderMode must be 'lazy' or 'scheduled'" });
    return false;
  }
  if (
    minRenderIntervalSeconds !== undefined &&
    (typeof minRenderIntervalSeconds !== 'number' ||
      !Number.isInteger(minRenderIntervalSeconds) ||
      minRenderIntervalSeconds < MIN_RENDER_INTERVAL_FLOOR ||
      minRenderIntervalSeconds > MIN_RENDER_INTERVAL_CEILING)
  ) {
    reply.code(400).send({
      error: `minRenderIntervalSeconds must be an integer between ${MIN_RENDER_INTERVAL_FLOOR} and ${MIN_RENDER_INTERVAL_CEILING}`,
    });
    return false;
  }
  return true;
}

/**
 * Registers device CRUD + API key regeneration routes on the admin listener.
 * All routes are protected by the auth hook (they don't appear in
 * PUBLIC_ADMIN_ROUTES). Requirements 1.1-1.6, 11.1.
 */
export function registerDeviceRoutes(app: FastifyInstance, db: DbClient): void {
  // List all devices (Requirement 1.5: plaintext key never returned)
  app.get('/api/devices', async () => {
    return listDevices(db);
  });

  // Get a single device by ID
  app.get<{ Params: IdParams }>('/api/devices/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const device = await getDevice(db, id);
    if (!device) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    return device;
  });

  // Create a device (Requirement 1.1, 1.2: key shown once)
  app.post<{ Body: CreateDeviceBody }>('/api/devices', async (request, reply) => {
    const {
      name,
      resolutionWidth,
      resolutionHeight,
      orientation,
      colorModel,
      conversionAlgorithm,
      conversionThreshold,
      imageFormat,
      jpegQuality,
      screenType,
      renderMode,
      minRenderIntervalSeconds,
      defaultDashboardId,
    } = request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (
      typeof resolutionWidth !== 'number' ||
      !Number.isInteger(resolutionWidth) ||
      resolutionWidth <= 0
    ) {
      return reply.code(400).send({ error: 'resolutionWidth must be a positive integer' });
    }
    if (
      typeof resolutionHeight !== 'number' ||
      !Number.isInteger(resolutionHeight) ||
      resolutionHeight <= 0
    ) {
      return reply.code(400).send({ error: 'resolutionHeight must be a positive integer' });
    }
    if (typeof orientation !== 'string' || !ORIENTATIONS.has(orientation)) {
      return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
    }
    // Device_Profile fields are optional on create — Screen_Type_Preset defaults
    // (or the epaper fallback) fill any that are omitted. Validate any that are
    // provided against the allowed enum sets.
    if (
      colorModel !== undefined &&
      (typeof colorModel !== 'string' || !COLOR_MODELS.has(colorModel))
    ) {
      return reply.code(400).send({
        error:
          "colorModel must be one of '1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color'",
      });
    }
    if (
      conversionAlgorithm !== undefined &&
      (typeof conversionAlgorithm !== 'string' || !CONVERSION_ALGORITHMS.has(conversionAlgorithm))
    ) {
      return reply
        .code(400)
        .send({ error: 'conversionAlgorithm must be a valid conversion algorithm' });
    }
    if (
      conversionThreshold !== undefined &&
      (typeof conversionThreshold !== 'number' ||
        !Number.isInteger(conversionThreshold) ||
        conversionThreshold < 0 ||
        conversionThreshold > 255)
    ) {
      return reply
        .code(400)
        .send({ error: 'conversionThreshold must be an integer between 0 and 255' });
    }
    if (
      imageFormat !== undefined &&
      (typeof imageFormat !== 'string' || !IMAGE_FORMATS.has(imageFormat))
    ) {
      return reply.code(400).send({ error: IMAGE_FORMAT_ERROR });
    }
    if (!isValidJpegQuality(jpegQuality)) {
      return reply.code(400).send({ error: JPEG_QUALITY_ERROR });
    }
    if (
      screenType !== undefined &&
      (typeof screenType !== 'string' || !SCREEN_TYPES.has(screenType))
    ) {
      return reply
        .code(400)
        .send({ error: "screenType must be one of 'epaper', 'eink', 'oled', 'lcd'" });
    }
    // Render cadence (Phase 3, Req 3.1 / 3.2.1) — optional on create.
    if (!validateCadenceFields(reply, renderMode, minRenderIntervalSeconds)) {
      return reply;
    }
    // Optional page-0 default dashboard (Req 2.2.3). When present, the service
    // creates page 0 alongside the device in one transaction and validates the
    // dashboard exists + orientation matches.
    if (
      defaultDashboardId !== undefined &&
      (typeof defaultDashboardId !== 'number' ||
        !Number.isInteger(defaultDashboardId) ||
        defaultDashboardId <= 0)
    ) {
      return reply.code(400).send({ error: 'defaultDashboardId must be a positive integer' });
    }

    try {
      const device = await createDevice(db, {
        name,
        resolutionWidth,
        resolutionHeight,
        orientation: orientation as 'landscape' | 'portrait',
        colorModel: colorModel as ColorModel | undefined,
        conversionAlgorithm: conversionAlgorithm as ConversionAlgorithm | undefined,
        conversionThreshold: conversionThreshold as number | undefined,
        imageFormat: imageFormat as ImageFormat | undefined,
        jpegQuality: jpegQuality as number | undefined,
        screenType: screenType as ScreenType | undefined,
        renderMode: renderMode as RenderMode | undefined,
        minRenderIntervalSeconds: minRenderIntervalSeconds as number | undefined,
        defaultDashboardId: defaultDashboardId as number | undefined,
      });

      return reply.code(201).send(device);
    } catch (err) {
      if (err instanceof DashboardNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof OrientationMismatchError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  // Update a device
  app.patch<{ Params: IdParams; Body: UpdateDeviceBody }>(
    '/api/devices/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const {
        name,
        resolutionWidth,
        resolutionHeight,
        orientation,
        colorModel,
        conversionAlgorithm,
        conversionThreshold,
        imageFormat,
        jpegQuality,
        screenType,
        renderMode,
        minRenderIntervalSeconds,
      } = request.body ?? {};

      // Validate fields only if provided
      if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
        return reply.code(400).send({ error: 'name must be a non-empty string' });
      }
      if (
        resolutionWidth !== undefined &&
        (typeof resolutionWidth !== 'number' ||
          !Number.isInteger(resolutionWidth) ||
          resolutionWidth <= 0)
      ) {
        return reply.code(400).send({ error: 'resolutionWidth must be a positive integer' });
      }
      if (
        resolutionHeight !== undefined &&
        (typeof resolutionHeight !== 'number' ||
          !Number.isInteger(resolutionHeight) ||
          resolutionHeight <= 0)
      ) {
        return reply.code(400).send({ error: 'resolutionHeight must be a positive integer' });
      }
      if (
        orientation !== undefined &&
        (typeof orientation !== 'string' || !ORIENTATIONS.has(orientation))
      ) {
        return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
      }
      if (
        colorModel !== undefined &&
        (typeof colorModel !== 'string' || !COLOR_MODELS.has(colorModel))
      ) {
        return reply.code(400).send({
          error:
            "colorModel must be one of '1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color'",
        });
      }
      if (
        conversionAlgorithm !== undefined &&
        (typeof conversionAlgorithm !== 'string' || !CONVERSION_ALGORITHMS.has(conversionAlgorithm))
      ) {
        return reply
          .code(400)
          .send({ error: 'conversionAlgorithm must be a valid conversion algorithm' });
      }
      if (
        conversionThreshold !== undefined &&
        (typeof conversionThreshold !== 'number' ||
          !Number.isInteger(conversionThreshold) ||
          conversionThreshold < 0 ||
          conversionThreshold > 255)
      ) {
        return reply
          .code(400)
          .send({ error: 'conversionThreshold must be an integer between 0 and 255' });
      }
      if (
        imageFormat !== undefined &&
        (typeof imageFormat !== 'string' || !IMAGE_FORMATS.has(imageFormat))
      ) {
        return reply.code(400).send({ error: IMAGE_FORMAT_ERROR });
      }
      if (!isValidJpegQuality(jpegQuality)) {
        return reply.code(400).send({ error: JPEG_QUALITY_ERROR });
      }
      if (
        screenType !== undefined &&
        (typeof screenType !== 'string' || !SCREEN_TYPES.has(screenType))
      ) {
        return reply
          .code(400)
          .send({ error: "screenType must be one of 'epaper', 'eink', 'oled', 'lcd'" });
      }
      // Render cadence (Phase 3, Req 3.1 / 3.2.1).
      if (!validateCadenceFields(reply, renderMode, minRenderIntervalSeconds)) {
        return reply;
      }

      const updated = await updateDevice(db, id, {
        name: name as string | undefined,
        resolutionWidth: resolutionWidth as number | undefined,
        resolutionHeight: resolutionHeight as number | undefined,
        orientation: orientation as 'landscape' | 'portrait' | undefined,
        colorModel: colorModel as ColorModel | undefined,
        conversionAlgorithm: conversionAlgorithm as ConversionAlgorithm | undefined,
        conversionThreshold: conversionThreshold as number | undefined,
        imageFormat: imageFormat as ImageFormat | undefined,
        jpegQuality: jpegQuality as number | undefined,
        screenType: screenType as ScreenType | undefined,
        renderMode: renderMode as RenderMode | undefined,
        minRenderIntervalSeconds: minRenderIntervalSeconds as number | undefined,
      });

      if (!updated) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      return updated;
    },
  );

  // Delete a device
  app.delete<{ Params: IdParams }>('/api/devices/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const deleted = await deleteDevice(db, id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    return reply.code(204).send();
  });

  // Regenerate a device's token (Requirement 1.6: old token immediately invalid)
  app.post<{ Params: IdParams }>('/api/devices/:id/regenerate-key', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const result = await regenerateDeviceToken(db, id);
    if (!result) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    return result;
  });

  // ─── Device page management (Phase 2, Req 2.1 / 2.2 / 1.6) ──────────────

  /**
   * Maps a service error thrown by the page CRUD functions to an HTTP reply.
   * Returns true when the error was handled (and a reply sent), false to let
   * the caller rethrow.
   */
  function sendPageError(reply: FastifyReply, err: unknown): boolean {
    if (err instanceof DeviceNotFoundError) {
      reply.code(404).send({ error: err.message });
      return true;
    }
    if (err instanceof PageNotFoundError) {
      reply.code(404).send({ error: err.message });
      return true;
    }
    if (err instanceof DashboardNotFoundError) {
      reply.code(404).send({ error: err.message });
      return true;
    }
    if (err instanceof OrientationMismatchError) {
      reply.code(400).send({ error: err.message });
      return true;
    }
    if (err instanceof LastPageError) {
      reply.code(409).send({ error: err.message });
      return true;
    }
    return false;
  }

  // List a device's pages (ordered by pageOrder), each with its default
  // dashboard and the ids of its schedule entries.
  app.get<{ Params: IdParams }>('/api/devices/:id/pages', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const device = await getDevice(db, id);
    if (!device) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    const pages = await listDevicePages(db, id);
    // Attach each page's schedule entries so the GUI can render the page editor
    // in a single round-trip.
    const withSchedules = await Promise.all(
      pages.map(async (page) => ({
        ...page,
        schedules: await listSchedules(db, page.id),
      })),
    );
    return withSchedules;
  });

  // Append a new page to a device (orientation-validated). Body: { defaultDashboardId }.
  app.post<{ Params: IdParams; Body: { defaultDashboardId?: unknown } }>(
    '/api/devices/:id/pages',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const { defaultDashboardId } = request.body ?? {};
      if (
        typeof defaultDashboardId !== 'number' ||
        !Number.isInteger(defaultDashboardId) ||
        defaultDashboardId <= 0
      ) {
        return reply.code(400).send({ error: 'defaultDashboardId must be a positive integer' });
      }

      try {
        const page = await createDevicePage(db, id, defaultDashboardId);
        return reply.code(201).send(page);
      } catch (err) {
        if (sendPageError(reply, err)) return reply;
        throw err;
      }
    },
  );

  // Set the default dashboard for a page (orientation-validated).
  // Body: { dashboardId }. If page 0 doesn't exist yet it is materialized here.
  app.put<{ Params: { id?: string; pageOrder?: string }; Body: { dashboardId?: unknown } }>(
    '/api/devices/:id/pages/:pageOrder/default',
    async (request, reply) => {
      const id = Number(request.params.id);
      const pageOrder = Number(request.params.pageOrder);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(pageOrder) || pageOrder < 0) {
        return reply.code(400).send({ error: 'Invalid page order' });
      }

      const { dashboardId } = request.body ?? {};
      if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
      }

      try {
        const page = await setPageDefault(db, id, pageOrder, dashboardId);
        return page;
      } catch (err) {
        if (sendPageError(reply, err)) return reply;
        throw err;
      }
    },
  );

  // Delete a page (blocks deleting the device's last remaining page → 409).
  app.delete<{ Params: { id?: string; pageOrder?: string } }>(
    '/api/devices/:id/pages/:pageOrder',
    async (request, reply) => {
      const id = Number(request.params.id);
      const pageOrder = Number(request.params.pageOrder);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(pageOrder) || pageOrder < 0) {
        return reply.code(400).send({ error: 'Invalid page order' });
      }

      try {
        await deleteDevicePage(db, id, pageOrder);
        return reply.code(204).send();
      } catch (err) {
        if (sendPageError(reply, err)) return reply;
        throw err;
      }
    },
  );

  // ─── Per-page schedule entry CRUD ───────────────────────────────────────
  //
  // Schedules are scoped to a device PAGE (Phase 2). Each handler resolves the
  // page id from (deviceId, pageOrder), 404s when the page is missing, then
  // delegates to the page-scoped scheduler CRUD. Orientation validation
  // (Req 1.6) is applied on any dashboard bound by a schedule.

  /** Resolves the page id for (deviceId, pageOrder), or null if it doesn't exist. */
  async function resolvePageId(deviceId: number, pageOrder: number): Promise<number | null> {
    const page = await db.query.devicePages.findFirst({
      where: and(
        eq(schema.devicePages.deviceId, deviceId),
        eq(schema.devicePages.pageOrder, pageOrder),
      ),
    });
    return page?.id ?? null;
  }

  // List all schedule entries for a page, ordered by startTime.
  app.get<{ Params: { id?: string; pageOrder?: string } }>(
    '/api/devices/:id/pages/:pageOrder/schedules',
    async (request, reply) => {
      const id = Number(request.params.id);
      const pageOrder = Number(request.params.pageOrder);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(pageOrder) || pageOrder < 0) {
        return reply.code(400).send({ error: 'Invalid page order' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }
      const pageId = await resolvePageId(id, pageOrder);
      if (pageId === null) {
        return reply.code(404).send({ error: 'Page not found' });
      }

      return listSchedules(db, pageId);
    },
  );

  // Create a schedule entry for a page.
  app.post<{
    Params: { id?: string; pageOrder?: string };
    Body: { dashboardId?: unknown; startTime?: unknown; endTime?: unknown };
  }>('/api/devices/:id/pages/:pageOrder/schedules', async (request, reply) => {
    const id = Number(request.params.id);
    const pageOrder = Number(request.params.pageOrder);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }
    if (!Number.isInteger(pageOrder) || pageOrder < 0) {
      return reply.code(400).send({ error: 'Invalid page order' });
    }

    const device = await getDevice(db, id);
    if (!device) {
      return reply.code(404).send({ error: 'Device not found' });
    }
    const pageId = await resolvePageId(id, pageOrder);
    if (pageId === null) {
      return reply.code(404).send({ error: 'Page not found' });
    }

    const { dashboardId, startTime, endTime } = request.body ?? {};

    // Validate dashboardId
    if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
      return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
    }

    // Validate times
    if (typeof startTime !== 'string' || !isValid15MinTime(startTime)) {
      return reply
        .code(400)
        .send({ error: 'startTime must be a valid HH:MM time on a 15-minute boundary' });
    }
    if (typeof endTime !== 'string' || !isValid15MinTime(endTime)) {
      return reply
        .code(400)
        .send({ error: 'endTime must be a valid HH:MM time on a 15-minute boundary' });
    }
    if (startTime >= endTime) {
      return reply.code(400).send({ error: 'startTime must be before endTime' });
    }

    // Verify dashboard exists and is compatible
    const dashboard = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });
    if (!dashboard) {
      return reply.code(404).send({ error: 'Dashboard not found' });
    }
    // Orientation-only compatibility (Requirement 1.6).
    try {
      assertOrientationMatch(dashboard.orientation, device.orientation);
    } catch (err) {
      if (err instanceof OrientationMismatchError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }

    try {
      const entry = await createScheduleEntry(db, pageId, dashboardId, startTime, endTime);
      return reply.code(201).send(entry);
    } catch (err) {
      if (err instanceof ScheduleOverlapError) {
        return reply.code(409).send({ error: err.message });
      }
      throw err;
    }
  });

  // Update a schedule entry belonging to a page.
  app.patch<{
    Params: { id?: string; pageOrder?: string; scheduleId?: string };
    Body: { dashboardId?: unknown; startTime?: unknown; endTime?: unknown };
  }>('/api/devices/:id/pages/:pageOrder/schedules/:scheduleId', async (request, reply) => {
    const deviceId = Number(request.params.id);
    const pageOrder = Number(request.params.pageOrder);
    const scheduleId = Number(request.params.scheduleId);
    if (!Number.isInteger(deviceId) || deviceId <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }
    if (!Number.isInteger(pageOrder) || pageOrder < 0) {
      return reply.code(400).send({ error: 'Invalid page order' });
    }
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      return reply.code(400).send({ error: 'Invalid schedule id' });
    }

    const device = await getDevice(db, deviceId);
    if (!device) {
      return reply.code(404).send({ error: 'Device not found' });
    }
    const pageId = await resolvePageId(deviceId, pageOrder);
    if (pageId === null) {
      return reply.code(404).send({ error: 'Page not found' });
    }

    // Verify the schedule entry exists and belongs to THIS page
    const existing = await db.query.schedules.findFirst({
      where: eq(schema.schedules.id, scheduleId),
    });
    if (!existing || existing.pageId !== pageId) {
      return reply.code(404).send({ error: 'Schedule entry not found' });
    }

    const { dashboardId, startTime, endTime } = request.body ?? {};
    const updates: { dashboardId?: number; startTime?: string; endTime?: string } = {};

    // Validate optional fields
    if (dashboardId !== undefined) {
      if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
      }
      // Verify dashboard exists and is compatible
      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }
      // Orientation-only compatibility (Requirement 1.6).
      try {
        assertOrientationMatch(dashboard.orientation, device.orientation);
      } catch (err) {
        if (err instanceof OrientationMismatchError) {
          return reply.code(400).send({ error: err.message });
        }
        throw err;
      }
      updates.dashboardId = dashboardId;
    }

    if (startTime !== undefined) {
      if (typeof startTime !== 'string' || !isValid15MinTime(startTime)) {
        return reply
          .code(400)
          .send({ error: 'startTime must be a valid HH:MM time on a 15-minute boundary' });
      }
      updates.startTime = startTime;
    }

    if (endTime !== undefined) {
      if (typeof endTime !== 'string' || !isValid15MinTime(endTime)) {
        return reply
          .code(400)
          .send({ error: 'endTime must be a valid HH:MM time on a 15-minute boundary' });
      }
      updates.endTime = endTime;
    }

    // Validate startTime < endTime when both are provided or one is changing
    const finalStart = updates.startTime ?? existing.startTime!;
    const finalEnd = updates.endTime ?? existing.endTime!;
    if (finalStart >= finalEnd) {
      return reply.code(400).send({ error: 'startTime must be before endTime' });
    }

    try {
      const updated = await updateScheduleEntry(db, scheduleId, updates);
      if (!updated) {
        return reply.code(404).send({ error: 'Schedule entry not found' });
      }
      return updated;
    } catch (err) {
      if (err instanceof ScheduleOverlapError) {
        return reply.code(409).send({ error: err.message });
      }
      throw err;
    }
  });

  // Delete a schedule entry belonging to a page.
  app.delete<{ Params: { id?: string; pageOrder?: string; scheduleId?: string } }>(
    '/api/devices/:id/pages/:pageOrder/schedules/:scheduleId',
    async (request, reply) => {
      const deviceId = Number(request.params.id);
      const pageOrder = Number(request.params.pageOrder);
      const scheduleId = Number(request.params.scheduleId);
      if (!Number.isInteger(deviceId) || deviceId <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(pageOrder) || pageOrder < 0) {
        return reply.code(400).send({ error: 'Invalid page order' });
      }
      if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
        return reply.code(400).send({ error: 'Invalid schedule id' });
      }

      const device = await getDevice(db, deviceId);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }
      const pageId = await resolvePageId(deviceId, pageOrder);
      if (pageId === null) {
        return reply.code(404).send({ error: 'Page not found' });
      }

      // Verify the schedule entry belongs to THIS page
      const existing = await db.query.schedules.findFirst({
        where: eq(schema.schedules.id, scheduleId),
      });
      if (!existing || existing.pageId !== pageId) {
        return reply.code(404).send({ error: 'Schedule entry not found' });
      }

      await deleteScheduleEntry(db, scheduleId);
      return reply.code(204).send();
    },
  );

  // ─── Current image preview (admin) ──────────────────────────────────────

  // Serves the same image a real device would receive right now, using
  // per-page schedule resolution + render cache. Authenticated via the admin
  // session cookie (no API key needed). Used by the schedule management UI so
  // the admin can see what the device is currently displaying. Defaults to
  // page 0; an optional ?page=<n> selects another page (Phase 2). The device
  // image endpoint (task 12) handles the token-authed variant separately.
  app.get<{ Params: IdParams; Querystring: { page?: string } }>(
    '/api/devices/:id/current-image',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      // Optional page selector; defaults to page 0 (Req 2.3.2).
      const pageOrder = request.query.page === undefined ? 0 : Number(request.query.page);
      if (!Number.isInteger(pageOrder) || pageOrder < 0) {
        return reply.code(400).send({ error: 'page must be a non-negative integer' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      // Read user-configured timezone for schedule resolution
      const settingsRow = await db.query.settings.findFirst();
      const timezone = settingsRow?.timezone ?? 'UTC';

      const dashboardId = await resolveDashboardForPage(
        db,
        device.id,
        pageOrder,
        undefined,
        timezone,
      );

      // A null result means the page does not exist for this device (a missing
      // page 0 means no dashboard has been assigned yet).
      if (!dashboardId) {
        return reply.code(404).send({ error: 'No dashboard assigned to this page' });
      }

      // Render cache is now keyed (dashboardId, deviceId); read this device's row.
      const cacheRow = await db.query.renderCache.findFirst({
        where: and(
          eq(schema.renderCache.dashboardId, dashboardId),
          eq(schema.renderCache.deviceId, device.id),
        ),
      });

      if (!cacheRow) {
        return reply.code(404).send({ error: 'No rendered image available yet' });
      }

      return reply
        .header('Content-Type', 'image/png')
        .header('Cache-Control', 'no-cache')
        .send(cacheRow.imageData);
    },
  );
}
