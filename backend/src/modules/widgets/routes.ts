import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import {
  createWidget,
  deleteWidget,
  getWidget,
  listWidgets,
  previewWidgetData,
  refreshWidgetData,
  triggerPreviewGeneration,
  updateWidget,
  WidgetNotFoundError,
  WidgetTypeNotFoundError,
  type PreviewGenerationOptions,
} from './service.js';
import { getProvider, getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import type { RenderQueue } from '../render/renderQueue.js';
import { processAndCacheRender } from '../render/pipeline.js';
import { renderWidgetPreviewHtml } from '../render/templateEngine.js';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { ACCEPTED_MIME_TYPES, detectImageType, validateImage } from './imageValidation.js';
import { storeImage } from './imageStore.js';

/**
 * Returns a ProviderContext by reading system settings from the DB.
 * Falls back to sensible defaults if no settings row exists yet.
 */
async function getProviderContext(db: DbClient): Promise<ProviderContext> {
  const settingsRow = await db.query.settings.findFirst();
  return {
    timezone: settingsRow?.timezone ?? 'UTC',
    unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
  };
}

interface CreateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  refreshIntervalMinutes?: unknown;
}

interface UpdateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  refreshIntervalMinutes?: unknown;
}

interface IdParams {
  id: string;
}

export interface WidgetRouteOptions {
  renderQueue?: RenderQueue;
  internalRenderBaseUrl?: string;
}

/**
 * Registers widget CRUD endpoints and the preview-data debug endpoint on
 * the admin listener. All routes are protected by the auth hook (admin
 * routes require a valid session).
 */
export function registerWidgetRoutes(app: FastifyInstance, db: DbClient, options?: WidgetRouteOptions): void {
  // Build preview generation options if render infrastructure is available
  const previewGenOptions: PreviewGenerationOptions | undefined =
    options?.renderQueue && options?.internalRenderBaseUrl
      ? { renderQueue: options.renderQueue, internalRenderBaseUrl: options.internalRenderBaseUrl }
      : undefined;

  // GET /api/widgets — list all widgets
  app.get('/api/widgets', async () => {
    const widgets = await listWidgets(db);
    return widgets.map((w) => ({
      ...w,
      previewUrl: `/api/widgets/${w.id}/preview.png`,
    }));
  });

  // GET /api/widgets/types — list registered provider types
  app.get('/api/widgets/types', async () => {
    return { types: getRegisteredTypes() };
  });

  // GET /api/widgets/test-url — test URL reachability and detect image type
  app.get<{ Querystring: { url?: string } }>('/api/widgets/test-url', async (request, reply) => {
    const url = request.query.url;
    if (!url || typeof url !== 'string') {
      return reply.code(400).send({ error: 'url query parameter is required' });
    }

    // Basic URL validation
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return reply.code(400).send({ reachable: false, error: 'Invalid URL' });
    }

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return reply.code(400).send({ reachable: false, error: 'Only HTTP and HTTPS URLs are supported' });
    }

    const TIMEOUT_MS = 10_000;
    const acceptedSet = new Set<string>(ACCEPTED_MIME_TYPES);

    // Step 1: Try HEAD request
    try {
      const headResponse = await fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (headResponse.ok) {
        const contentType = headResponse.headers.get('content-type')?.split(';')[0]?.trim();
        if (contentType && acceptedSet.has(contentType)) {
          return { reachable: true, detectedType: contentType };
        }
      }
    } catch {
      // HEAD failed — fall through to ranged GET
    }

    // Step 2: Ranged GET for magic-byte detection
    try {
      const getResponse = await fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-8191' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (!getResponse.ok && getResponse.status !== 206) {
        return { reachable: false, error: `Server returned status ${getResponse.status}` };
      }

      const arrayBuffer = await getResponse.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (buffer.length === 0) {
        return { reachable: false, error: 'Empty response body' };
      }

      const detectedType = await detectImageType(buffer);
      if (detectedType) {
        return { reachable: true, detectedType };
      }

      return { reachable: false, error: 'Could not detect a supported image type' };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed';
      return { reachable: false, error: message };
    }
  });

  // POST /api/widgets/preview — render a widget preview as HTML from unsaved config
  app.post<{ Body: { type?: unknown; config?: unknown; widgetId?: unknown } }>('/api/widgets/preview', async (request, reply) => {
    const { type, config, widgetId } = request.body ?? {};

    if (typeof type !== 'string' || type.trim().length === 0) {
      return reply.code(400).send({ error: 'type is required' });
    }

    const provider = getProvider(type);
    if (!provider) {
      return reply.code(400).send({ error: `Unknown widget type: ${type}` });
    }

    // For static_image in upload mode, merge the persisted 'src' from the DB
    // since the frontend form doesn't track system-managed fields.
    let mergedConfig = (config ?? {}) as Record<string, unknown>;
    if (type === 'static_image' && typeof widgetId === 'number' && widgetId > 0) {
      const existingWidget = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, widgetId),
      });
      if (existingWidget) {
        try {
          const existingConfig = JSON.parse(existingWidget.config) as Record<string, unknown>;
          if (existingConfig.src && mergedConfig.src === undefined) {
            mergedConfig = { ...mergedConfig, src: existingConfig.src };
          }
        } catch {
          // ignore parse errors
        }
      }
    }

    const ctx: ProviderContext = { timezone: 'UTC', unitSystem: 'metric' };

    let data: unknown;
    try {
      data = await provider.fetch(mergedConfig, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Provider fetch failed';
      return reply.code(500).send({ error: message });
    }

    const html = renderWidgetPreviewHtml(type, mergedConfig, data, { width: 400, height: 300 });
    return reply.type('text/html').send(html);
  });

  // GET /api/widgets/:id — get a single widget
  app.get<{ Params: IdParams }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      return await getWidget(db, id);
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // GET /api/widgets/:id/preview.png — serve the persisted widget preview image
  app.get<{ Params: IdParams }>('/api/widgets/:id/preview.png', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    const preview = await db.query.widgetPreviews.findFirst({
      where: eq(schema.widgetPreviews.widgetId, id),
    });

    if (!preview) {
      return reply.code(404).send({ error: 'No preview available' });
    }

    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('ETag', `"${preview.generatedAt}"`)
      .send(preview.imageData);
  });

  // POST /api/widgets — create a widget
  app.post<{ Body: CreateWidgetBody }>('/api/widgets', async (request, reply) => {
    const { name, type, config, refreshIntervalMinutes } = request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof type !== 'string' || type.trim().length === 0) {
      return reply.code(400).send({ error: 'type is required' });
    }
    if (refreshIntervalMinutes !== undefined) {
      if (typeof refreshIntervalMinutes !== 'number' || refreshIntervalMinutes < 15 || refreshIntervalMinutes > 1440) {
        return reply.code(400).send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
      }
    }

    try {
      const ctx = await getProviderContext(db);
      const widget = await createWidget(db, {
        name,
        type,
        config,
        refreshIntervalSeconds: refreshIntervalMinutes != null ? (refreshIntervalMinutes as number) * 60 : undefined,
      }, previewGenOptions ? { preview: previewGenOptions, ctx } : undefined);
      return reply.code(201).send(widget);
    } catch (error) {
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // PATCH /api/widgets/:id — update a widget
  app.patch<{ Params: IdParams; Body: UpdateWidgetBody }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    const { name, type, config, refreshIntervalMinutes } = request.body ?? {};

    const input: Record<string, unknown> = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return reply.code(400).send({ error: 'name must be a non-empty string' });
      }
      input.name = name;
    }
    if (type !== undefined) {
      if (typeof type !== 'string' || type.trim().length === 0) {
        return reply.code(400).send({ error: 'type must be a non-empty string' });
      }
      input.type = type;
    }
    if (config !== undefined) {
      input.config = config;
    }
    if (refreshIntervalMinutes !== undefined) {
      if (typeof refreshIntervalMinutes !== 'number' || refreshIntervalMinutes < 15 || refreshIntervalMinutes > 1440) {
        return reply.code(400).send({ error: 'refreshIntervalMinutes must be a number between 15 and 1440' });
      }
      input.refreshIntervalSeconds = refreshIntervalMinutes * 60;
    }

    try {
      const ctx = await getProviderContext(db);
      return await updateWidget(db, id, input, previewGenOptions ? { preview: previewGenOptions, ctx } : undefined);
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // DELETE /api/widgets/:id — delete a widget
  app.delete<{ Params: IdParams }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      await deleteWidget(db, id);
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets/:id/preview-data — run provider fetch and return data
  app.post<{ Params: IdParams }>('/api/widgets/:id/preview-data', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      const ctx = await getProviderContext(db);
      const data = await previewWidgetData(db, id, ctx);
      return { data };
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets/:id/refresh — manually trigger a data fetch, persist result,
  // and re-render affected dashboards if data changed.
  app.post<{ Params: IdParams }>('/api/widgets/:id/refresh', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      const ctx = await getProviderContext(db);
      const { widget, dataChanged } = await refreshWidgetData(db, id, ctx);

      // If data changed and render infrastructure is available, trigger re-renders
      if (dataChanged && options?.renderQueue && options?.internalRenderBaseUrl) {
        const assignments = await db
          .select()
          .from(schema.dashboardWidgets)
          .where(eq(schema.dashboardWidgets.widgetId, id));

        const dashboardIds = [...new Set(assignments.map((a) => a.dashboardId))];

        for (const dashboardId of dashboardIds) {
          const dashboard = await db.query.dashboards.findFirst({
            where: eq(schema.dashboards.id, dashboardId),
          });
          if (!dashboard) continue;

          const renderUrl = `${options.internalRenderBaseUrl}/internal/render/${dashboardId}`;
          try {
            const result = await options.renderQueue.enqueue({
              dashboardId,
              url: renderUrl,
              width: dashboard.resolutionWidth,
              height: dashboard.resolutionHeight,
            });
            await processAndCacheRender(db, dashboardId, result.screenshot, request.log);
          } catch (err) {
            request.log.error(`Re-render failed for dashboard ${dashboardId} after widget ${id} refresh: ${err}`);
          }
        }

        // Also regenerate the widget preview thumbnail
        triggerPreviewGeneration(
          db,
          id,
          widget.type,
          widget.config,
          ctx,
          { renderQueue: options.renderQueue, internalRenderBaseUrl: options.internalRenderBaseUrl },
        );
      }

      return widget;
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets/:id/upload-image — upload an image file for a static_image widget
  app.post<{ Params: IdParams }>('/api/widgets/:id/upload-image', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    // Ensure the widget exists
    const row = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, id),
    });
    if (!row) {
      return reply.code(404).send({ error: `Widget not found: ${id}` });
    }

    // Parse multipart file upload
    const file = await request.file();
    if (!file) {
      return reply.code(400).send({ error: 'No file uploaded' });
    }

    const buffer = await file.toBuffer();

    // Validate image (checks size and MIME type via magic bytes)
    let mimeType: string;
    try {
      mimeType = await validateImage(buffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid image';
      return reply.code(400).send({ error: message });
    }

    // Determine previous image path from current widget config
    const config = JSON.parse(row.config) as Record<string, unknown>;
    const previousPath = typeof config.src === 'string' ? config.src : undefined;

    // Store the image (handles cleanup of previous file if format changed)
    const newPath = await storeImage(id, buffer, mimeType, previousPath);

    // Update widget config: set src and imageSourceMode
    config.src = newPath;
    config.imageSourceMode = 'upload';

    // Persist config and also set lastDataJson so the dashboard render route
    // has data available without needing a scheduler fetch cycle.
    const dataJson = JSON.stringify({ src: newPath, alt: config.alt ?? '' });

    await db
      .update(schema.widgets)
      .set({
        config: JSON.stringify(config),
        refreshIntervalSeconds: 0,
        lastDataJson: dataJson,
        lastFetchStatus: 'ok',
        lastFetchedAt: new Date().toISOString(),
      })
      .where(eq(schema.widgets.id, id));

    return reply.code(200).send({ src: newPath });
  });
}
