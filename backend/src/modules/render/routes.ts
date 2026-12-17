/**
 * Internal-only render endpoint (Requirement 2.3, 5.1, 10.3).
 *
 * `GET /internal/render/:dashboardId?snapshot=:token` — the primary path. The
 * backend builds a {@link RenderSnapshot} (layout, box style, language, output
 * size, and the fully-resolved slot data), registers it to get a single-use
 * token, and points the render container's screenshot at this URL. The route
 * reads the snapshot back and produces the HTML. Because the slot data was
 * gathered once and travels in the snapshot, the screenshot and the (later)
 * Render_Fingerprint describe exactly the same values (Req 2.3). An unknown or
 * expired token resolves to a 404.
 *
 * `GET /internal/render/:dashboardId?device=:id` / `?w=&h=` — a fallback that
 * builds a snapshot INLINE (no remote fetching) and renders from it, so manual
 * debugging still works and there is a single rendering code path. `?device=`
 * sizes the document to a real device's resolution (→ `'device'` mode); `?w=&h=`
 * gives explicit dimensions for the ephemeral preview path (→ `'preview'` mode).
 *
 * This endpoint is served ONLY on the internal port (reachable only from the
 * render container on internal-net), never on the admin or image ports. The
 * snapshot token therefore only ever travels the internal Docker network.
 */

import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  renderDashboardHtml,
  renderWidgetPreviewHtml,
  type OnInvalidAxis,
} from './templateEngine.js';
import { getProvider } from '../widgets/providers/index.js';
import { classifyDataSource } from '../widgets/dataSource.js';
import { buildRenderSnapshot, takeSnapshot, type RenderSnapshot } from './renderSnapshot.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import type { Logger } from 'pino';

/**
 * Query for the internal render target. `snapshot` is the primary path (a
 * single-use token minted by `registerSnapshot`). When absent, the route builds
 * a snapshot inline: `device` sizes the document to a real device's resolution;
 * `w`/`h` give explicit dimensions for the ephemeral preview path.
 */
interface RenderQuery {
  snapshot?: string;
  device?: string;
  w?: string;
  h?: string;
}

/**
 * Renders a {@link RenderSnapshot} into the dashboard HTML document — the single
 * rendering code path shared by the snapshot-token and inline-fallback branches.
 * Both resolve to a snapshot first, so the screenshot always reflects exactly
 * the slot data captured in that snapshot (Req 2.3).
 *
 * `mode` follows the snapshot's `deviceId`: a device-targeted snapshot renders
 * in `'device'` mode (no empty-slot placeholder — Req 10.1); a device-less
 * snapshot (dashboard preview) renders in `'preview'` mode.
 */
function renderSnapshotToHtml(snapshot: RenderSnapshot, onInvalidAxis?: OnInvalidAxis): string {
  return renderDashboardHtml(
    {
      dashboardId: snapshot.dashboardId,
      layoutTemplate: snapshot.layout.layoutTemplate,
      resolutionWidth: snapshot.width,
      resolutionHeight: snapshot.height,
      slots: snapshot.slots,
      columnSizes: snapshot.layout.columnSizes,
      rowSizes: snapshot.layout.rowSizes,
      boxBorderStyle: snapshot.box.boxBorderStyle,
      boxBorderWidth: snapshot.box.boxBorderWidth,
      boxBorderColor: snapshot.box.boxBorderColor,
      boxBackground: snapshot.box.boxBackground,
      language: snapshot.language,
      // Device-targeted snapshots are what a real panel fetches, so empty slots
      // get no background (Req 10.1). A device-less snapshot is the GUI
      // dashboard preview, which shows the empty-slot placeholder.
      mode: snapshot.deviceId !== null ? 'device' : 'preview',
    },
    '/static',
    onInvalidAxis,
  );
}

/**
 * Reads the system settings into a {@link ProviderContext} for an inline
 * snapshot build (the fallback debug path). Falls back to sensible defaults
 * when no settings row exists yet — the same defaults the renderer uses.
 */
async function buildProviderContext(db: DbClient): Promise<ProviderContext> {
  const settingsRow = await db.query.settings.findFirst();
  return {
    timezone: settingsRow?.timezone ?? 'UTC',
    unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
    language: (settingsRow?.language as 'en' | 'it') ?? 'en',
    locale: (settingsRow?.locale as 'en' | 'it') ?? 'en',
  };
}

export function registerRenderRoutes(app: FastifyInstance, db: DbClient): void {
  app.get<{ Params: { dashboardId: string }; Querystring: RenderQuery }>(
    '/internal/render/:dashboardId',
    async (request, reply) => {
      const dashboardId = Number.parseInt(request.params.dashboardId, 10);

      if (!Number.isFinite(dashboardId) || dashboardId <= 0) {
        return reply.status(400).send({ error: 'Invalid dashboard ID' });
      }

      // A warning hook invoked when a snapshot's track sizing is present but
      // invalid for the base preset; the engine still falls back to equal
      // tracks (Req 11.4). Shared by both the token and inline-build paths.
      const onInvalidAxis: OnInvalidAxis = (axis, sizes, trackCount) => {
        request.log.warn(
          `Invalid Divider_Percentages for dashboard ${dashboardId}: ` +
            `${axis} axis ${JSON.stringify(sizes)} invalid for the base preset ` +
            `(expected ${trackCount} track(s)); falling back to equal tracks`,
        );
      };

      // PRIMARY PATH (Req 2.3): a single-use snapshot token. The backend
      // (device render / dashboard preview) gathered the slot data once, built
      // the snapshot, and handed us the token — so the screenshot reflects
      // exactly those values. An unknown / expired / already-read token → 404.
      const rawToken = request.query.snapshot;
      if (rawToken !== undefined && rawToken !== '') {
        const snapshot = takeSnapshot(rawToken);
        if (!snapshot) {
          return reply.status(404).send({ error: 'Snapshot not found or expired' });
        }
        const html = renderSnapshotToHtml(snapshot, onInvalidAxis);
        return reply.type('text/html; charset=utf-8').send(html);
      }

      // FALLBACK PATH: no token. Build a snapshot INLINE (no remote fetching —
      // remote widgets read their stored `lastDataJson`) so manual debugging
      // still works through the same rendering code path. Two sizing modes:
      //   - `?device=<id>` → look up the device, size to its resolution, and
      //     carry its id so the snapshot renders in `'device'` mode (Req 10.1).
      //   - `?w=&h=`        → explicit dimensions, NO device lookup, device-less
      //     snapshot → `'preview'` mode, so a preview can render even when no
      //     device is assigned. `device` wins when both are present.
      const rawDevice = request.query.device;
      const hasDevice = rawDevice !== undefined && rawDevice !== '';

      let resolutionWidth: number;
      let resolutionHeight: number;
      let deviceId: number | null = null;

      if (hasDevice) {
        const parsedDeviceId = Number.parseInt(rawDevice, 10);
        if (!Number.isFinite(parsedDeviceId) || parsedDeviceId <= 0) {
          return reply.status(400).send({ error: 'Invalid device ID' });
        }
        const device = await db.query.devices.findFirst({
          where: eq(schema.devices.id, parsedDeviceId),
        });
        if (!device) {
          return reply.status(404).send({ error: 'Device not found' });
        }
        resolutionWidth = device.resolutionWidth;
        resolutionHeight = device.resolutionHeight;
        deviceId = device.id;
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

      const ctx = await buildProviderContext(db);
      const result = await buildRenderSnapshot(
        db,
        dashboardId,
        { width: resolutionWidth, height: resolutionHeight },
        ctx,
        deviceId,
        { logger: request.log as Logger },
      );

      if (result.snapshot === null) {
        // Map the build failure reason to the status the previous inline path
        // returned: a missing dashboard was a 404; a missing/invalid layout was
        // a 500 ("Dashboard has no layout assigned" / "Invalid layout …").
        if (result.reason === 'dashboard-not-found') {
          return reply.status(404).send({ error: 'Dashboard not found' });
        }
        return reply.status(500).send({ error: 'Dashboard cannot be rendered' });
      }

      const html = renderSnapshotToHtml(result.snapshot, onInvalidAxis);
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

      // Compute the preview data at preview time (Req 2.6). Branch on the
      // widget's Data_Policy so static/computed widgets always reflect the
      // current moment, while remote widgets keep their established behaviour:
      //
      //   - static / computed: derived from config (plus the render context for
      //     computed widgets), with NO network. Always computed fresh here and
      //     NEVER sourced from the persisted `lastDataJson` — a stale clock or
      //     countdown must not leak into its own preview. A compute failure
      //     renders the provider's fallback (data = null); it is not masked
      //     with stored data.
      //   - remote: fetched live via the provider. When no config override is
      //     present, fall back to the cached `lastDataJson` on fetch failure
      //     (previews should still show the last-good data). When an override
      //     is present, do NOT fall back — the caller explicitly wants to test
      //     live fetching with the overridden config, so masking a failure with
      //     stale data would be misleading.
      const dataSource = classifyDataSource(widget.type, config);
      const allowStaleFallback = dataSource === 'remote' && !hasOverride;

      let data: unknown = null;
      try {
        data = await provider.fetch(config, ctx);
      } catch (err) {
        // A failing preview is usually a configuration problem (empty or wrong
        // key, unreachable server), not a server fault, so log it as a warning.
        request.log.warn(`Widget preview fetch failed for widget ${widgetId}: ${err}`);
        if (allowStaleFallback && widget.lastDataJson) {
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
