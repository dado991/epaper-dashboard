import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import { LAYOUT_TEMPLATES } from './layoutTemplates.js';
import {
  assignWidgetToSlot,
  cloneDashboard,
  createDashboard,
  DashboardInUseError,
  DashboardNotFoundError,
  deleteDashboard,
  getDashboard,
  InvalidLayoutTemplateError,
  LayoutReferenceNotFoundError,
  listDashboards,
  listDashboardWidgets,
  regenerateDashboardPreviewWithTimeout,
  removeWidgetFromSlot,
  SlotIndexOutOfRangeError,
  triggerDashboardPreviewRegen,
  updateDashboard,
  WidgetNotFoundError,
} from './service.js';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import { isStale, readRevision } from '../render/revisions.js';
import {
  PREVIEW_DEVICE_LARGE,
  type ConversionAlgorithm,
  type DeviceRenderProfile,
} from '../render/pipeline.js';

// Dashboard orientation doubles as the Device_Compatibility filter: 'landscape'
// / 'portrait' lock the dashboard to a matching device, 'both' makes it
// compatible with either. (Devices themselves stay strictly landscape/portrait.)
const VALID_ORIENTATIONS = new Set(['landscape', 'portrait', 'both']);
const VALID_BOX_BORDER_STYLES = new Set(['none', 'solid', 'dashed', 'dotted']);
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

interface CreateDashboardBody {
  name?: unknown;
  layoutId?: unknown;
  orientation?: unknown;
  boxBorderStyle?: unknown;
  boxBorderWidth?: unknown;
  boxBorderColor?: unknown;
  boxBackground?: unknown;
  refreshIntervalMinutes?: unknown;
}

interface UpdateDashboardBody {
  name?: unknown;
  layoutId?: unknown;
  orientation?: unknown;
  boxBorderStyle?: unknown;
  boxBorderWidth?: unknown;
  boxBorderColor?: unknown;
  boxBackground?: unknown;
  refreshIntervalMinutes?: unknown;
}

interface AssignWidgetBody {
  widgetId?: unknown;
}

export interface DashboardRouteOptions {
  renderer?: DashboardRenderer;
  /** Bound for a regenerate-on-view thumbnail render (default: 30000 ms). */
  previewRegenTimeoutMs?: number;
}

/**
 * Registers dashboard and dashboard-widget CRUD routes on the admin listener.
 * All routes are protected by the auth hook (they are not in PUBLIC_ADMIN_ROUTES).
 */
export function registerDashboardRoutes(
  app: FastifyInstance,
  db: DbClient,
  options?: DashboardRouteOptions,
): void {
  // ─── Layout template registry (public info, useful for the GUI) ─────────

  app.get('/api/layout-templates', async () => {
    return LAYOUT_TEMPLATES;
  });

  // ─── Dashboard CRUD ─────────────────────────────────────────────────────

  app.post<{ Body: CreateDashboardBody }>('/api/dashboards', async (request, reply) => {
    const {
      name,
      layoutId,
      orientation,
      boxBorderStyle,
      boxBorderWidth,
      boxBorderColor,
      boxBackground,
      refreshIntervalMinutes,
    } = request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof layoutId !== 'number' || !Number.isFinite(layoutId)) {
      return reply.code(400).send({ error: 'layoutId must be a number' });
    }
    if (typeof orientation !== 'string' || !VALID_ORIENTATIONS.has(orientation)) {
      return reply
        .code(400)
        .send({ error: "orientation must be 'landscape', 'portrait', or 'both'" });
    }
    if (
      boxBorderStyle !== undefined &&
      (typeof boxBorderStyle !== 'string' || !VALID_BOX_BORDER_STYLES.has(boxBorderStyle))
    ) {
      return reply
        .code(400)
        .send({ error: 'boxBorderStyle must be one of: none, solid, dashed, dotted' });
    }
    if (
      boxBorderWidth !== undefined &&
      (typeof boxBorderWidth !== 'number' || boxBorderWidth < 0 || boxBorderWidth > 20)
    ) {
      return reply.code(400).send({ error: 'boxBorderWidth must be a number between 0 and 20' });
    }
    if (
      boxBorderColor !== undefined &&
      (typeof boxBorderColor !== 'string' || !HEX_COLOR_REGEX.test(boxBorderColor))
    ) {
      return reply.code(400).send({ error: 'boxBorderColor must be a hex color (e.g. #000000)' });
    }
    if (
      boxBackground !== undefined &&
      boxBackground !== 'transparent' &&
      (typeof boxBackground !== 'string' || !HEX_COLOR_REGEX.test(boxBackground))
    ) {
      return reply
        .code(400)
        .send({ error: "boxBackground must be 'transparent' or a hex color (e.g. #ffffff)" });
    }
    if (refreshIntervalMinutes !== undefined) {
      if (
        typeof refreshIntervalMinutes !== 'number' ||
        refreshIntervalMinutes < 15 ||
        refreshIntervalMinutes > 1440
      ) {
        return reply
          .code(400)
          .send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
      }
    }

    try {
      const dashboard = await createDashboard(db, {
        name: name.trim(),
        layoutId,
        orientation,
        ...(boxBorderStyle !== undefined && { boxBorderStyle }),
        ...(boxBorderWidth !== undefined && { boxBorderWidth }),
        ...(boxBorderColor !== undefined && { boxBorderColor }),
        ...(boxBackground !== undefined && { boxBackground: boxBackground as string }),
        ...(refreshIntervalMinutes != null && {
          refreshIntervalSeconds: (refreshIntervalMinutes as number) * 60,
        }),
      });

      // Fire-and-forget: refresh the persisted list-thumbnail preview on the
      // generic preview device (same source the Widgets list uses).
      if (options?.renderer) {
        triggerDashboardPreviewRegen(db, dashboard.id, options.renderer);
      }

      return reply.code(201).send(dashboard);
    } catch (error) {
      if (error instanceof LayoutReferenceNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get('/api/dashboards', async () => {
    return listDashboards(db);
  });

  app.get<{ Params: { id: string } }>('/api/dashboards/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id)) {
      return reply.code(400).send({ error: 'id must be a number' });
    }

    try {
      const dashboard = await getDashboard(db, id);
      return dashboard;
    } catch (error) {
      if (error instanceof DashboardNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  app.patch<{ Params: { id: string }; Body: UpdateDashboardBody }>(
    '/api/dashboards/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isFinite(id)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }

      const {
        name,
        layoutId,
        orientation,
        boxBorderStyle,
        boxBorderWidth,
        boxBorderColor,
        boxBackground,
        refreshIntervalMinutes,
      } = request.body ?? {};

      const updates: Record<string, unknown> = {};

      if (name !== undefined) {
        if (typeof name !== 'string' || name.trim().length === 0) {
          return reply.code(400).send({ error: 'name must be a non-empty string' });
        }
        updates.name = name.trim();
      }
      if (layoutId !== undefined) {
        if (typeof layoutId !== 'number' || !Number.isFinite(layoutId)) {
          return reply.code(400).send({ error: 'layoutId must be a number' });
        }
        updates.layoutId = layoutId;
      }
      if (orientation !== undefined) {
        if (typeof orientation !== 'string' || !VALID_ORIENTATIONS.has(orientation)) {
          return reply
            .code(400)
            .send({ error: "orientation must be 'landscape', 'portrait', or 'both'" });
        }
        updates.orientation = orientation;
      }
      if (boxBorderStyle !== undefined) {
        if (typeof boxBorderStyle !== 'string' || !VALID_BOX_BORDER_STYLES.has(boxBorderStyle)) {
          return reply
            .code(400)
            .send({ error: 'boxBorderStyle must be one of: none, solid, dashed, dotted' });
        }
        updates.boxBorderStyle = boxBorderStyle;
      }
      if (boxBorderWidth !== undefined) {
        if (typeof boxBorderWidth !== 'number' || boxBorderWidth < 0 || boxBorderWidth > 20) {
          return reply
            .code(400)
            .send({ error: 'boxBorderWidth must be a number between 0 and 20' });
        }
        updates.boxBorderWidth = boxBorderWidth;
      }
      if (boxBorderColor !== undefined) {
        if (typeof boxBorderColor !== 'string' || !HEX_COLOR_REGEX.test(boxBorderColor)) {
          return reply
            .code(400)
            .send({ error: 'boxBorderColor must be a hex color (e.g. #000000)' });
        }
        updates.boxBorderColor = boxBorderColor;
      }
      if (boxBackground !== undefined) {
        if (
          boxBackground !== 'transparent' &&
          (typeof boxBackground !== 'string' || !HEX_COLOR_REGEX.test(boxBackground))
        ) {
          return reply
            .code(400)
            .send({ error: "boxBackground must be 'transparent' or a hex color (e.g. #ffffff)" });
        }
        updates.boxBackground = boxBackground;
      }
      if (refreshIntervalMinutes !== undefined) {
        if (
          typeof refreshIntervalMinutes !== 'number' ||
          refreshIntervalMinutes < 15 ||
          refreshIntervalMinutes > 1440
        ) {
          return reply
            .code(400)
            .send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
        }
        updates.refreshIntervalSeconds = refreshIntervalMinutes * 60;
      }

      if (Object.keys(updates).length === 0) {
        return reply.code(400).send({ error: 'No valid fields to update' });
      }

      try {
        const { dashboard, removedSlots, visualChanged } = await updateDashboard(db, id, updates);
        if (visualChanged && options?.renderer) {
          triggerDashboardPreviewRegen(db, id, options.renderer);
        }
        return { ...dashboard, removedSlots: removedSlots.length > 0 ? removedSlots : undefined };
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof LayoutReferenceNotFoundError) {
          return reply.code(400).send({ error: error.message });
        }
        if (error instanceof InvalidLayoutTemplateError) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>(
    '/api/dashboards/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isFinite(id)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }

      const force = request.query.force === 'true';

      try {
        await deleteDashboard(db, id, force);
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof DashboardInUseError) {
          return reply.code(409).send({
            error: error.message,
            references: error.references,
          });
        }
        throw error;
      }
    },
  );

  // POST /api/dashboards/:id/clone — shallow-clone a dashboard
  app.post<{ Params: { id: string } }>('/api/dashboards/:id/clone', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id)) {
      return reply.code(400).send({ error: 'id must be a number' });
    }

    try {
      const cloned = await cloneDashboard(db, id);
      if (options?.renderer) {
        triggerDashboardPreviewRegen(db, cloned.id, options.renderer);
      }
      return reply.code(201).send(cloned);
    } catch (error) {
      if (error instanceof DashboardNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // ─── Dashboard-widget slot assignment ───────────────────────────────────

  app.get<{ Params: { id: string } }>('/api/dashboards/:id/widgets', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id)) {
      return reply.code(400).send({ error: 'id must be a number' });
    }

    try {
      return await listDashboardWidgets(db, id);
    } catch (error) {
      if (error instanceof DashboardNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  app.put<{ Params: { id: string; slotIndex: string }; Body: AssignWidgetBody }>(
    '/api/dashboards/:id/widgets/:slotIndex',
    async (request, reply) => {
      const dashboardId = Number(request.params.id);
      const slotIndex = Number(request.params.slotIndex);

      if (!Number.isFinite(dashboardId)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }
      if (!Number.isInteger(slotIndex) || slotIndex < 0) {
        return reply.code(400).send({ error: 'slotIndex must be a non-negative integer' });
      }

      const { widgetId } = request.body ?? {};
      if (typeof widgetId !== 'number' || !Number.isFinite(widgetId)) {
        return reply.code(400).send({ error: 'widgetId must be a number' });
      }

      try {
        const changed = await assignWidgetToSlot(db, dashboardId, slotIndex, widgetId);
        if (changed && options?.renderer) {
          triggerDashboardPreviewRegen(db, dashboardId, options.renderer);
        }
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof WidgetNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof SlotIndexOutOfRangeError) {
          return reply.code(400).send({ error: error.message });
        }
        if (error instanceof InvalidLayoutTemplateError) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: { id: string; slotIndex: string } }>(
    '/api/dashboards/:id/widgets/:slotIndex',
    async (request, reply) => {
      const dashboardId = Number(request.params.id);
      const slotIndex = Number(request.params.slotIndex);

      if (!Number.isFinite(dashboardId)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }
      if (!Number.isInteger(slotIndex) || slotIndex < 0) {
        return reply.code(400).send({ error: 'slotIndex must be a non-negative integer' });
      }

      try {
        const changed = await removeWidgetFromSlot(db, dashboardId, slotIndex);
        if (changed && options?.renderer) {
          triggerDashboardPreviewRegen(db, dashboardId, options.renderer);
        }
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  // GET /api/dashboards/:id/preview-live.png — render an EPHEMERAL preview on
  // demand and stream it back, without touching render_cache. Works even when
  // no device is assigned. The `device` query param selects the render profile:
  //   - omitted / 'generic' → synthetic full-color 800×480 "dumb device".
  //   - a numeric device id  → that real device's Device_Profile (resolution +
  //     color/conversion), so the admin can preview exactly how a given screen
  //     would show it. The real per-(dashboard,device) cache is NOT written.
  app.get<{ Params: { id: string }; Querystring: { device?: string } }>(
    '/api/dashboards/:id/preview-live.png',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'id must be a positive integer' });
      }

      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, id),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }
      if (dashboard.layoutId === null) {
        return reply.code(409).send({ error: 'Dashboard has no layout assigned' });
      }

      if (!options?.renderer) {
        return reply.code(503).send({ error: 'Render service not available' });
      }

      // Resolve the render profile from the `device` selector.
      const rawDevice = request.query.device;
      let profile: DeviceRenderProfile;
      if (rawDevice === undefined || rawDevice === '' || rawDevice === 'generic') {
        profile = PREVIEW_DEVICE_LARGE;
      } else {
        const deviceId = Number(rawDevice);
        if (!Number.isInteger(deviceId) || deviceId <= 0) {
          return reply.code(400).send({ error: "device must be 'generic' or a positive integer" });
        }
        const device = await db.query.devices.findFirst({
          where: eq(schema.devices.id, deviceId),
        });
        if (!device) {
          return reply.code(404).send({ error: 'Device not found' });
        }
        profile = {
          colorModel: device.colorModel,
          conversionAlgorithm: device.conversionAlgorithm as ConversionAlgorithm,
          conversionThreshold: device.conversionThreshold,
          // Always encode the PREVIEW as PNG so the browser can display it,
          // regardless of the device's real wire format (e.g. BMP or JPEG).
          // The color/conversion is still the device's — only the container
          // format differs, which is what the admin needs to *see*.
          imageFormat: 'png',
          jpegQuality: device.jpegQuality,
          resolutionWidth: device.resolutionWidth,
          resolutionHeight: device.resolutionHeight,
          orientation: device.orientation,
        };
      }

      try {
        const image = await options.renderer.renderPreview(id, profile);
        if (!image) {
          return reply.code(503).send({ error: 'Preview render failed' });
        }
        // Ephemeral + per-request: never cache a preview on the client either.
        return reply
          .header('Content-Type', 'image/png')
          .header('Cache-Control', 'no-store')
          .send(image);
      } catch (err) {
        request.log.error(`Dashboard preview render failed: ${err}`);
        return reply.code(503).send({ error: 'Preview render failed' });
      }
    },
  );

  // GET /api/dashboards/:id/preview.png — serve the last rendered image from cache
  app.get<{ Params: { id: string } }>('/api/dashboards/:id/preview.png', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'id must be a positive integer' });
    }

    // The persisted list-thumbnail preview is rendered on the generic preview
    // device and stored in `dashboard_previews` (mirrors `widget_previews`),
    // so it works even when no device is assigned and never reads the real
    // per-(dashboard,device) `render_cache`.
    const preview = await db.query.dashboardPreviews.findFirst({
      where: eq(schema.dashboardPreviews.dashboardId, id),
    });

    if (!preview) {
      return reply.code(404).send({ error: 'No preview available' });
    }

    let imageData = preview.imageData;
    // The served bytes are fresh iff the (possibly re-read) row's revision stamp
    // matches the current dashboard revision (computed, never stored).
    let fresh = !isStale(preview, readRevision(db, id));

    // Regenerate-on-view: a stale thumbnail is re-rendered once (concurrent
    // views coalesce in regenerateDashboardPreview). On timeout/failure, or
    // with no renderer wired, the stale bytes are served and the row stays
    // behind the current revision so the next view retries.
    if (!fresh && options?.renderer) {
      await regenerateDashboardPreviewWithTimeout(
        db,
        id,
        options.renderer,
        options.previewRegenTimeoutMs,
      );
      // The re-read row is the source of truth: a successful render leaves it
      // at the current revision (fresh bytes); a timeout/failure leaves it
      // behind (the old bytes we still serve).
      const refreshed = await db.query.dashboardPreviews.findFirst({
        where: eq(schema.dashboardPreviews.dashboardId, id),
      });
      if (refreshed) {
        imageData = refreshed.imageData;
        fresh = !isStale(refreshed, readRevision(db, id));
      }
    }

    // Only let browsers cache fresh bytes. Stale/fallback bytes (render failed,
    // timed out, or no renderer wired) are served with no-store so the next
    // view retries the regeneration instead of reusing the stale image.
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', fresh ? 'public, max-age=60' : 'no-store')
      .send(imageData);
  });

  // POST /api/dashboards/:id/refresh — manually re-render a dashboard and update the cached preview
  app.post<{ Params: { id: string } }>('/api/dashboards/:id/refresh', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid dashboard ID' });
    }

    const dashboard = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, id),
    });
    if (!dashboard) {
      return reply.code(404).send({ error: 'Dashboard not found' });
    }

    if (!options?.renderer) {
      return reply.code(503).send({ error: 'Render service not available' });
    }

    // Renders are device-scoped (the Device_Profile drives resolution and
    // conversion). Re-render the dashboard for every device that references
    // it through one of its pages — either as a page default
    // (`device_pages.defaultDashboardId`) or via a page schedule
    // (`schedules.dashboardId` on one of the device's pages). Phase 2: the
    // per-device `activeDashboardId` is gone; targets are resolved via pages.
    const defaultPages = await db.query.devicePages.findMany({
      where: eq(schema.devicePages.defaultDashboardId, id),
    });
    const scheduleRows = await db
      .select({ deviceId: schema.devicePages.deviceId })
      .from(schema.schedules)
      .innerJoin(schema.devicePages, eq(schema.schedules.pageId, schema.devicePages.id))
      .where(eq(schema.schedules.dashboardId, id));

    const targetDeviceIds = [
      ...new Set<number>([
        ...defaultPages.map((p) => p.deviceId),
        ...scheduleRows.map((r) => r.deviceId),
      ]),
    ];

    if (targetDeviceIds.length === 0) {
      return reply.code(409).send({ error: 'Dashboard is not assigned to any device' });
    }

    try {
      const results = await Promise.all(
        targetDeviceIds.map((deviceId) => options.renderer!.renderNow(id, deviceId)),
      );
      if (results.some((result) => !result)) {
        return reply.code(503).send({ error: 'Render failed' });
      }

      return {
        id: dashboard.id,
        name: dashboard.name,
        renderedAt: new Date().toISOString(),
      };
    } catch (err) {
      request.log.error(`Dashboard refresh render failed: ${err}`);
      return reply.code(503).send({ error: 'Render failed' });
    }
  });
}
