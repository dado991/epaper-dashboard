/**
 * Internal-only render endpoint (Requirement 5.1, 10.3).
 *
 * `GET /internal/render/:dashboardId?device=:deviceId` — reads the dashboard's
 * current layout, slot assignments, and each widget's `lastDataJson`, then
 * produces a full HTML document for the render container to screenshot. The
 * document is sized to the device's resolution (Req 1.9); the dashboard still
 * owns layout template, box style, and orientation.
 *
 * This endpoint is served ONLY on the internal port (reachable only from the
 * render container on internal-net), never on the admin or image ports.
 */

import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { type LayoutTemplateKey, isValidLayoutTemplate } from '../dashboards/layoutTemplates.js';
import { parseDividerPercentages } from '../layouts/dividers.js';
import {
  renderDashboardHtml,
  renderWidgetPreviewHtml,
  type OnInvalidAxis,
  type SlotData,
} from './templateEngine.js';
import { getProvider } from '../widgets/providers/index.js';

/**
 * Query for the internal render target. `device` sizes the document to a real
 * device's resolution; when absent, `w`/`h` give explicit dimensions for the
 * ephemeral preview path (no device lookup).
 */
interface RenderQuery {
  device?: string;
  w?: string;
  h?: string;
}

export function registerRenderRoutes(app: FastifyInstance, db: DbClient): void {
  app.get<{ Params: { dashboardId: string }; Querystring: RenderQuery }>(
    '/internal/render/:dashboardId',
    async (request, reply) => {
      const dashboardId = Number.parseInt(request.params.dashboardId, 10);

      if (!Number.isFinite(dashboardId) || dashboardId <= 0) {
        return reply.status(400).send({ error: 'Invalid dashboard ID' });
      }

      // Resolution normally comes from the device (Req 1.9). Two sizing modes:
      //   - `?device=<id>` → look up the device and size to its resolution (the
      //     real render path used by the scheduler / image endpoint).
      //   - `?w=&h=`        → explicit dimensions, NO device lookup, used by the
      //     ephemeral dashboard-preview path (incl. the synthetic "dumb
      //     device"), so a preview can render even when no device is assigned.
      // `device` wins when both are present. The HTML only needs resolution +
      // layout + slots — never the device row beyond resolution.
      const rawDevice = request.query.device;
      const hasDevice = rawDevice !== undefined && rawDevice !== '';

      let resolutionWidth: number;
      let resolutionHeight: number;

      if (hasDevice) {
        const deviceId = Number.parseInt(rawDevice, 10);
        if (!Number.isFinite(deviceId) || deviceId <= 0) {
          return reply.status(400).send({ error: 'Invalid device ID' });
        }
        const device = await db.query.devices.findFirst({
          where: eq(schema.devices.id, deviceId),
        });
        if (!device) {
          return reply.status(404).send({ error: 'Device not found' });
        }
        resolutionWidth = device.resolutionWidth;
        resolutionHeight = device.resolutionHeight;
      } else {
        // Explicit-dimension (preview) mode. Clamp so a bad query param can't
        // produce a huge/zero canvas (mirrors the widget-preview handler).
        const clampDim = (raw: string | undefined, fallback: number): number => {
          const n = Number.parseInt(raw ?? '', 10);
          if (!Number.isFinite(n)) return fallback;
          return Math.min(4000, Math.max(1, n));
        };
        resolutionWidth = clampDim(request.query.w, 800);
        resolutionHeight = clampDim(request.query.h, 480);
      }

      // Fetch the dashboard
      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });

      if (!dashboard) {
        return reply.status(404).send({ error: 'Dashboard not found' });
      }

      // Flexible Layouts: the dashboard references its layout by `layoutId`
      // (the former `layoutTemplate` column has been dropped). Resolve the
      // layout row and read its `basePresetKey` — that preset key carries the
      // grid geometry the render engine expects — plus its stored
      // `Divider_Percentages`, which drive per-axis track sizing (Req 11.1).
      if (dashboard.layoutId === null) {
        return reply.status(500).send({ error: 'Dashboard has no layout assigned' });
      }

      const layout = await db.query.layouts.findFirst({
        where: eq(schema.layouts.id, dashboard.layoutId),
      });

      if (!layout) {
        return reply.status(500).send({ error: 'Referenced layout not found for dashboard' });
      }

      if (!isValidLayoutTemplate(layout.basePresetKey)) {
        return reply.status(500).send({ error: 'Invalid layout template on dashboard' });
      }

      // Parse the layout's stored track sizing. Malformed JSON (or a shape
      // mismatch) yields `null` → pass `undefined` so the engine falls back to
      // equal tracks (`repeat(N, 1fr)`) — Req 11.4.
      const dividers = parseDividerPercentages(layout.dividerPercentages);

      // Fetch slot assignments for the dashboard
      const assignments = await db.query.dashboardWidgets.findMany({
        where: eq(schema.dashboardWidgets.dashboardId, dashboardId),
      });

      // Fetch widget data for each assigned widget
      const widgetIds = assignments.map((a) => a.widgetId);
      const widgetRows =
        widgetIds.length > 0
          ? await db.query.widgets.findMany({
              where: (widgets, { inArray }) => inArray(widgets.id, widgetIds),
            })
          : [];

      const widgetMap = new Map(widgetRows.map((w) => [w.id, w]));

      // Build slot data array
      const slots: SlotData[] = [];
      for (const assignment of assignments) {
        const widget = widgetMap.get(assignment.widgetId);
        if (!widget) continue;

        let config: unknown = {};
        try {
          config = JSON.parse(widget.config);
        } catch {
          // Leave config as empty object if parse fails
        }

        let data: unknown = null;
        if (widget.lastDataJson) {
          try {
            data = JSON.parse(widget.lastDataJson);
          } catch {
            // Leave data as null if parse fails
          }
        }

        slots.push({
          slotIndex: assignment.slotIndex,
          widgetType: widget.type,
          config,
          data,
        });
      }

      // Read the global settings row so the rendered document reflects the
      // configured language on the root `<html lang>` attribute (Req 10.1,
      // 10.2). Falls back to 'en' when no settings row / language is present.
      const settingsRow = await db.query.settings.findFirst();

      // Log a warning when an axis's percentages are present but invalid for
      // the base preset; the engine still falls back to equal tracks (Req 11.4).
      const onInvalidAxis: OnInvalidAxis = (axis, sizes, trackCount) => {
        request.log.warn(
          `Invalid Divider_Percentages for layout ${layout.id} (dashboard ${dashboardId}): ` +
            `${axis} axis ${JSON.stringify(sizes)} invalid for base preset ` +
            `"${layout.basePresetKey}" (expected ${trackCount} track(s)); falling back to equal tracks`,
        );
      };

      const html = renderDashboardHtml(
        {
          dashboardId,
          layoutTemplate: layout.basePresetKey as LayoutTemplateKey,
          resolutionWidth,
          resolutionHeight,
          slots,
          columnSizes: dividers?.columnSizes,
          rowSizes: dividers?.rowSizes,
          boxBorderStyle: dashboard.boxBorderStyle,
          boxBorderWidth: dashboard.boxBorderWidth,
          boxBorderColor: dashboard.boxBorderColor,
          boxBackground: dashboard.boxBackground,
          language: settingsRow?.language ?? 'en',
        },
        '/static',
        onInvalidAxis,
      );

      return reply.type('text/html; charset=utf-8').send(html);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { config?: string; w?: string; h?: string } }>(
    '/internal/widget-preview/:id',
    async (request, reply) => {
      const widgetId = Number.parseInt(request.params.id, 10);

      if (!Number.isFinite(widgetId) || widgetId <= 0) {
        return reply.status(400).send({ error: 'Invalid widget ID' });
      }

      const widget = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widgetId),
      });

      if (!widget) {
        return reply.status(404).send({ error: 'Widget not found' });
      }

      // Determine whether a config override was supplied via query param
      const rawConfigOverride = (request.query as { config?: string }).config;
      let configOverride: unknown | undefined;
      if (rawConfigOverride !== undefined) {
        try {
          configOverride = JSON.parse(rawConfigOverride);
        } catch {
          return reply.status(400).send({ error: 'Invalid JSON in config query parameter' });
        }
      }

      const hasOverride = configOverride !== undefined;

      // Use the override config when present, otherwise parse stored config
      let config: unknown = {};
      if (hasOverride) {
        config = configOverride;

        // For static_image widgets, preserve the system-managed `src` field
        // that the GUI form doesn't send back. The upload/download handlers
        // set `src` on the stored config; if the override omits it, the live
        // preview would otherwise render "No image available" for a widget
        // that actually has an uploaded/downloaded image. This mirrors the
        // preservation logic in updateWidget (widgets/service.ts).
        if (
          widget.type === 'static_image' &&
          configOverride &&
          typeof configOverride === 'object'
        ) {
          const overrideCfg = configOverride as Record<string, unknown>;
          if (overrideCfg.src === undefined) {
            try {
              const storedCfg = JSON.parse(widget.config) as Record<string, unknown>;
              if (typeof storedCfg.src === 'string' && storedCfg.src.length > 0) {
                overrideCfg.src = storedCfg.src;
              }
            } catch {
              // Stored config unparseable — nothing to preserve
            }
          }
        }
      } else {
        try {
          config = JSON.parse(widget.config);
        } catch {
          // Leave config as empty object if parse fails
        }
      }

      const provider = getProvider(widget.type);
      if (!provider) {
        return reply.status(500).send({ error: `No provider for widget type: ${widget.type}` });
      }

      // Build the provider context from the system settings so previews use
      // the same timezone / units / locale as the real dashboard render (e.g.
      // an Italian locale formats overlay dates in Italian). Fall back to
      // sensible defaults when no settings row exists yet.
      const settingsRow = await db.query.settings.findFirst();
      const ctx = {
        timezone: settingsRow?.timezone ?? 'UTC',
        unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
        language: (settingsRow?.language as 'en' | 'it') ?? 'en',
        locale: (settingsRow?.locale as 'en' | 'it') ?? 'en',
      };

      // Fetch fresh data using the resolved context. When a config override is
      // present, do NOT fall back to cached data on fetch failure (the caller
      // explicitly wants to test live fetching with the overridden config —
      // masking a failure with stale data would be misleading). When no
      // override is present, retain the existing fallback to cached
      // lastDataJson.
      let data: unknown = null;
      try {
        data = await provider.fetch(config, ctx);
      } catch (err) {
        request.log.error(`Widget preview fetch failed for widget ${widgetId}: ${err}`);
        if (!hasOverride && widget.lastDataJson) {
          try {
            data = JSON.parse(widget.lastDataJson);
          } catch {
            // Leave data as null
          }
        }
      }

      // Preview canvas size. Defaults to 400×300; callers (the preview
      // pipeline) may request a larger size via w/h for layouts meant for big
      // slots (e.g. the weather 'detailed-panel'). Values are clamped to a
      // sane range so a bad query param can't produce a huge/zero canvas.
      const query = request.query as { w?: string; h?: string };
      const clampDim = (raw: string | undefined, fallback: number): number => {
        const n = Number.parseInt(raw ?? '', 10);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(2000, Math.max(100, n));
      };
      const width = clampDim(query.w, 400);
      const height = clampDim(query.h, 300);

      const html = renderWidgetPreviewHtml(widget.type, config, data, {
        width,
        height,
      });

      return reply.type('text/html; charset=utf-8').send(html);
    },
  );
}
