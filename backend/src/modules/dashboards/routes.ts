import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import { LAYOUT_TEMPLATE_KEYS, LAYOUT_TEMPLATES } from './layoutTemplates.js';
import {
  assignWidgetToSlot,
  cloneDashboard,
  createDashboard,
  DashboardInUseError,
  DashboardNotFoundError,
  deleteDashboard,
  getDashboard,
  InvalidLayoutTemplateError,
  listDashboards,
  listDashboardWidgets,
  removeWidgetFromSlot,
  SlotIndexOutOfRangeError,
  updateDashboard,
  WidgetNotFoundError,
} from './service.js';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';


const VALID_ORIENTATIONS = new Set(['landscape', 'portrait']);
const VALID_COLOR_MODES = new Set(['monochrome', 'color']);
const VALID_BOX_BORDER_STYLES = new Set(['none', 'solid', 'dashed', 'dotted']);
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

interface CreateDashboardBody {
  name?: unknown;
  layoutTemplate?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorMode?: unknown;
  boxBorderStyle?: unknown;
  boxBorderWidth?: unknown;
  boxBorderColor?: unknown;
  boxBackground?: unknown;
  refreshIntervalMinutes?: unknown;
}

interface UpdateDashboardBody {
  name?: unknown;
  layoutTemplate?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorMode?: unknown;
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
}

/**
 * Registers dashboard and dashboard-widget CRUD routes on the admin listener.
 * All routes are protected by the auth hook (they are not in PUBLIC_ADMIN_ROUTES).
 */
export function registerDashboardRoutes(app: FastifyInstance, db: DbClient, options?: DashboardRouteOptions): void {
  // ─── Layout template registry (public info, useful for the GUI) ─────────

  app.get('/api/layout-templates', async () => {
    return LAYOUT_TEMPLATES;
  });

  // ─── Dashboard CRUD ─────────────────────────────────────────────────────

  app.post<{ Body: CreateDashboardBody }>('/api/dashboards', async (request, reply) => {
    const { name, layoutTemplate, resolutionWidth, resolutionHeight, orientation, colorMode,
      boxBorderStyle, boxBorderWidth, boxBorderColor, boxBackground, refreshIntervalMinutes } =
      request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof layoutTemplate !== 'string' || !LAYOUT_TEMPLATE_KEYS.includes(layoutTemplate as any)) {
      return reply.code(400).send({
        error: `layoutTemplate must be one of: ${LAYOUT_TEMPLATE_KEYS.join(', ')}`,
      });
    }
    if (typeof resolutionWidth !== 'number' || resolutionWidth <= 0) {
      return reply.code(400).send({ error: 'resolutionWidth must be a positive number' });
    }
    if (typeof resolutionHeight !== 'number' || resolutionHeight <= 0) {
      return reply.code(400).send({ error: 'resolutionHeight must be a positive number' });
    }
    if (typeof orientation !== 'string' || !VALID_ORIENTATIONS.has(orientation)) {
      return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
    }
    if (typeof colorMode !== 'string' || !VALID_COLOR_MODES.has(colorMode)) {
      return reply.code(400).send({ error: "colorMode must be 'monochrome' or 'color'" });
    }
    if (boxBorderStyle !== undefined && (typeof boxBorderStyle !== 'string' || !VALID_BOX_BORDER_STYLES.has(boxBorderStyle))) {
      return reply.code(400).send({ error: "boxBorderStyle must be one of: none, solid, dashed, dotted" });
    }
    if (boxBorderWidth !== undefined && (typeof boxBorderWidth !== 'number' || boxBorderWidth < 0 || boxBorderWidth > 20)) {
      return reply.code(400).send({ error: 'boxBorderWidth must be a number between 0 and 20' });
    }
    if (boxBorderColor !== undefined && (typeof boxBorderColor !== 'string' || !HEX_COLOR_REGEX.test(boxBorderColor))) {
      return reply.code(400).send({ error: 'boxBorderColor must be a hex color (e.g. #000000)' });
    }
    if (boxBackground !== undefined && boxBackground !== 'transparent' && (typeof boxBackground !== 'string' || !HEX_COLOR_REGEX.test(boxBackground))) {
      return reply.code(400).send({ error: "boxBackground must be 'transparent' or a hex color (e.g. #ffffff)" });
    }
    if (refreshIntervalMinutes !== undefined) {
      if (typeof refreshIntervalMinutes !== 'number' || refreshIntervalMinutes < 15 || refreshIntervalMinutes > 1440) {
        return reply.code(400).send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
      }
    }

    const dashboard = await createDashboard(db, {
      name: name.trim(),
      layoutTemplate,
      resolutionWidth,
      resolutionHeight,
      orientation,
      colorMode,
      ...(boxBorderStyle !== undefined && { boxBorderStyle }),
      ...(boxBorderWidth !== undefined && { boxBorderWidth }),
      ...(boxBorderColor !== undefined && { boxBorderColor }),
      ...(boxBackground !== undefined && { boxBackground: boxBackground as string }),
      ...(refreshIntervalMinutes != null && { refreshIntervalSeconds: (refreshIntervalMinutes as number) * 60 }),
    });

    return reply.code(201).send(dashboard);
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

      const { name, layoutTemplate, resolutionWidth, resolutionHeight, orientation, colorMode,
        boxBorderStyle, boxBorderWidth, boxBorderColor, boxBackground, refreshIntervalMinutes } =
        request.body ?? {};

      const updates: Record<string, unknown> = {};

      if (name !== undefined) {
        if (typeof name !== 'string' || name.trim().length === 0) {
          return reply.code(400).send({ error: 'name must be a non-empty string' });
        }
        updates.name = name.trim();
      }
      if (layoutTemplate !== undefined) {
        if (typeof layoutTemplate !== 'string' || !LAYOUT_TEMPLATE_KEYS.includes(layoutTemplate as any)) {
          return reply.code(400).send({
            error: `layoutTemplate must be one of: ${LAYOUT_TEMPLATE_KEYS.join(', ')}`,
          });
        }
        updates.layoutTemplate = layoutTemplate;
      }
      if (resolutionWidth !== undefined) {
        if (typeof resolutionWidth !== 'number' || resolutionWidth <= 0) {
          return reply.code(400).send({ error: 'resolutionWidth must be a positive number' });
        }
        updates.resolutionWidth = resolutionWidth;
      }
      if (resolutionHeight !== undefined) {
        if (typeof resolutionHeight !== 'number' || resolutionHeight <= 0) {
          return reply.code(400).send({ error: 'resolutionHeight must be a positive number' });
        }
        updates.resolutionHeight = resolutionHeight;
      }
      if (orientation !== undefined) {
        if (typeof orientation !== 'string' || !VALID_ORIENTATIONS.has(orientation)) {
          return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
        }
        updates.orientation = orientation;
      }
      if (colorMode !== undefined) {
        if (typeof colorMode !== 'string' || !VALID_COLOR_MODES.has(colorMode)) {
          return reply.code(400).send({ error: "colorMode must be 'monochrome' or 'color'" });
        }
        updates.colorMode = colorMode;
      }
      if (boxBorderStyle !== undefined) {
        if (typeof boxBorderStyle !== 'string' || !VALID_BOX_BORDER_STYLES.has(boxBorderStyle)) {
          return reply.code(400).send({ error: "boxBorderStyle must be one of: none, solid, dashed, dotted" });
        }
        updates.boxBorderStyle = boxBorderStyle;
      }
      if (boxBorderWidth !== undefined) {
        if (typeof boxBorderWidth !== 'number' || boxBorderWidth < 0 || boxBorderWidth > 20) {
          return reply.code(400).send({ error: 'boxBorderWidth must be a number between 0 and 20' });
        }
        updates.boxBorderWidth = boxBorderWidth;
      }
      if (boxBorderColor !== undefined) {
        if (typeof boxBorderColor !== 'string' || !HEX_COLOR_REGEX.test(boxBorderColor)) {
          return reply.code(400).send({ error: 'boxBorderColor must be a hex color (e.g. #000000)' });
        }
        updates.boxBorderColor = boxBorderColor;
      }
      if (boxBackground !== undefined) {
        if (boxBackground !== 'transparent' && (typeof boxBackground !== 'string' || !HEX_COLOR_REGEX.test(boxBackground))) {
          return reply.code(400).send({ error: "boxBackground must be 'transparent' or a hex color (e.g. #ffffff)" });
        }
        updates.boxBackground = boxBackground;
      }
      if (refreshIntervalMinutes !== undefined) {
        if (typeof refreshIntervalMinutes !== 'number' || refreshIntervalMinutes < 15 || refreshIntervalMinutes > 1440) {
          return reply.code(400).send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
        }
        updates.refreshIntervalSeconds = refreshIntervalMinutes * 60;
      }

      if (Object.keys(updates).length === 0) {
        return reply.code(400).send({ error: 'No valid fields to update' });
      }

      try {
        const { dashboard, removedSlots } = await updateDashboard(db, id, updates);
        return { ...dashboard, removedSlots: removedSlots.length > 0 ? removedSlots : undefined };
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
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
      return reply.code(201).send(cloned);
    } catch (error) {
      if (error instanceof DashboardNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // ─── Dashboard-widget slot assignment ───────────────────────────────────

  app.get<{ Params: { id: string } }>(
    '/api/dashboards/:id/widgets',
    async (request, reply) => {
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
    },
  );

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
        await assignWidgetToSlot(db, dashboardId, slotIndex, widgetId);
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
        await removeWidgetFromSlot(db, dashboardId, slotIndex);
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof DashboardNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  // GET /api/dashboards/:id/preview.png — serve the last rendered image from cache
  app.get<{ Params: { id: string } }>(
    '/api/dashboards/:id/preview.png',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'id must be a positive integer' });
      }

      const cached = await db.query.renderCache.findFirst({
        where: eq(schema.renderCache.dashboardId, id),
      });

      if (!cached) {
        return reply.code(404).send({ error: 'No preview available' });
      }

      return reply
        .header('Content-Type', 'image/png')
        .header('Cache-Control', 'public, max-age=60')
        .send(cached.imageData);
    },
  );

  // POST /api/dashboards/:id/refresh — manually re-render a dashboard and update the cached preview
  app.post<{ Params: { id: string } }>(
    '/api/dashboards/:id/refresh',
    async (request, reply) => {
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

      try {
        const result = await options.renderer.renderNow(id);
        if (!result) {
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
    },
  );

}
