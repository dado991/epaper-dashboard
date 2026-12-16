import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import {
  cloneWidget,
  createWidget,
  deleteWidget,
  generateWidgetPreview,
  getWidget,
  listWidgets,
  previewWidgetData,
  updateWidget,
  WidgetInUseError,
  WidgetNotFoundError,
  WidgetNotRefreshableError,
  WidgetTypeNotFoundError,
  type PreviewSize,
  type WidgetPreviewRendererOptions,
} from './service.js';
import { fetchWidgetNow } from './fetchService.js';
import { bumpRevisionForWidget } from '../render/cacheInvalidation.js';
import { getRegisteredTypes } from './providers/index.js';
import { classifyDataSource } from './dataSource.js';
import type { ProviderContext } from './providers/types.js';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { ACCEPTED_MIME_TYPES, detectImageType, validateImage } from './imageValidation.js';
import { storeImage } from './imageStore.js';
import { defaultHttpClient } from './providers/immich.js';

/**
 * Returns a ProviderContext by reading system settings from the DB.
 * Falls back to sensible defaults if no settings row exists yet.
 */
async function getProviderContext(db: DbClient): Promise<ProviderContext> {
  const settingsRow = await db.query.settings.findFirst();
  return {
    timezone: settingsRow?.timezone ?? 'UTC',
    unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
    language: (settingsRow?.language as 'en' | 'it') ?? 'en',
    locale: (settingsRow?.locale as 'en' | 'it') ?? 'en',
  };
}

interface CreateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  minFetchIntervalMinutes?: unknown;
}

interface UpdateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  minFetchIntervalMinutes?: unknown;
}

interface IdParams {
  id: string;
}

export interface WidgetRouteOptions {
  internalRenderBaseUrl?: string;
  /** The render service URL (e.g. http://render:3000) used to take screenshots. */
  renderServiceUrl?: string;
}

/**
 * Registers widget CRUD endpoints and the preview-data debug endpoint on
 * the admin listener. All routes are protected by the auth hook (admin
 * routes require a valid session).
 */
export function registerWidgetRoutes(
  app: FastifyInstance,
  db: DbClient,
  options?: WidgetRouteOptions,
): void {
  // Build preview renderer options if render infrastructure is available.
  // The fetcher calls the render service's POST /render endpoint to take
  // a screenshot of the internal widget-preview HTML page.
  let previewRendererOptions: WidgetPreviewRendererOptions | undefined;
  if (options?.internalRenderBaseUrl && options?.renderServiceUrl) {
    const renderServiceUrl = options.renderServiceUrl;
    previewRendererOptions = {
      internalRenderBaseUrl: options.internalRenderBaseUrl,
      fetcher: async (url: string, width: number, height: number): Promise<Buffer> => {
        const response = await fetch(`${renderServiceUrl}/render`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, width, height }),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(`Render service returned ${response.status}: ${text.slice(0, 200)}`);
        }
        const arrayBuf = await response.arrayBuffer();
        return Buffer.from(arrayBuf);
      },
    };
  }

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
      return reply
        .code(400)
        .send({ reachable: false, error: 'Only HTTP and HTTPS URLs are supported' });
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

  // POST /api/widgets/immich/albums — Albums_Proxy: list an Immich instance's
  // albums by name so the editor can offer a name-based picker. The API key is
  // sent to Immich server-side only and never echoed back to the browser
  // (Req 2.1, 2.3, 2.6, 3.4). Mirrors the URL validation shape of test-url.
  // POST with a JSON body (not GET with a query string) so the API key never
  // appears in a URL, and therefore never in server or reverse-proxy logs.
  app.post<{ Body: { serverUrl?: unknown; apiKey?: unknown } }>(
    '/api/widgets/immich/albums',
    async (request, reply) => {
      const { serverUrl, apiKey } = request.body ?? {};

      if (!serverUrl || typeof serverUrl !== 'string') {
        return reply.code(400).send({ error: 'serverUrl is required' });
      }
      if (!apiKey || typeof apiKey !== 'string') {
        return reply.code(400).send({ error: 'apiKey is required' });
      }

      // Validate the URL the same way test-url does: parseable and http(s).
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(serverUrl);
      } catch {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return reply.code(400).send({ error: 'Only HTTP and HTTPS URLs are supported' });
      }

      // Immich AlbumResponseDto exposes id, albumName, assetCount (among other
      // fields); we consume only those three.
      interface ImmichAlbumDto {
        id: string;
        albumName: string;
        assetCount: number;
      }

      const TIMEOUT_MS = 10_000;
      // Strip a trailing slash so we don't produce a double slash in the path.
      const base = serverUrl.replace(/\/+$/, '');
      const url = `${base}/api/albums`;

      // defaultHttpClient.getJson uses the global fetch without a caller-supplied
      // signal, so bound the request with a timeout race to keep it from hanging
      // on an unreachable host (matching test-url's 10s bound).
      try {
        const albums = await Promise.race([
          defaultHttpClient.getJson<ImmichAlbumDto[]>(url, { 'x-api-key': apiKey }),
          new Promise<never>((_, rejectTimeout) =>
            setTimeout(() => rejectTimeout(new Error('Request timed out')), TIMEOUT_MS),
          ),
        ]);

        const mapped = (albums ?? []).map((a) => ({
          id: a.id,
          albumName: a.albumName,
          assetCount: a.assetCount,
        }));

        return { albums: mapped };
      } catch (err) {
        // Immich error / unreachable / rejected key → structured failure the
        // form can fall back on (manual album-ID entry).
        const message = err instanceof Error ? err.message : 'Failed to reach Immich';
        return { albums: [], error: message };
      }
    },
  );

  // POST /api/widgets/immich/ping — Connection_Check: verify that a serverUrl +
  // apiKey pair can reach the Immich instance and authenticate, without saving
  // anything. Reuses the cheap authenticated albums call. The API key is sent
  // to Immich server-side only and never echoed back (Req 4.2, 4.3, 4.4, 4.5).
  // Mirrors the URL validation shape of the albums proxy / test-url.
  // POST with a JSON body so the API key never appears in a URL or a log.
  app.post<{ Body: { serverUrl?: unknown; apiKey?: unknown } }>(
    '/api/widgets/immich/ping',
    async (request, reply) => {
      const { serverUrl, apiKey } = request.body ?? {};

      if (!serverUrl || typeof serverUrl !== 'string') {
        return reply.code(400).send({ error: 'serverUrl is required' });
      }
      if (!apiKey || typeof apiKey !== 'string') {
        return reply.code(400).send({ error: 'apiKey is required' });
      }

      // Validate the URL the same way the albums proxy / test-url does:
      // parseable and http(s).
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(serverUrl);
      } catch {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return reply.code(400).send({ error: 'Only HTTP and HTTPS URLs are supported' });
      }

      const TIMEOUT_MS = 10_000;
      // Strip a trailing slash so we don't produce a double slash in the path.
      const base = serverUrl.replace(/\/+$/, '');
      const url = `${base}/api/albums`;

      // Perform a cheap authenticated request (reuse the albums call). Bound it
      // with a timeout race so an unreachable host can't hang the request.
      try {
        await Promise.race([
          defaultHttpClient.getJson<unknown>(url, { 'x-api-key': apiKey }),
          new Promise<never>((_, rejectTimeout) =>
            setTimeout(() => rejectTimeout(new Error('Request timed out')), TIMEOUT_MS),
          ),
        ]);

        return { ok: true };
      } catch (err) {
        // Immich error / unreachable / rejected key → structured failure the
        // form can surface inline.
        const message = err instanceof Error ? err.message : 'Failed to reach Immich';
        return { ok: false, error: message };
      }
    },
  );

  // POST /api/widgets/home-assistant/ping — Connection_Check: verify that a
  // baseUrl + token pair can reach the Home Assistant instance and
  // authenticate, without saving anything. Hits the cheap `GET {baseUrl}/api/`
  // root endpoint with a bearer token. The token is sent to Home Assistant
  // server-side only and never echoed back. Mirrors the Immich ping proxy.
  // POST with a JSON body so the token never appears in a URL or a log.
  app.post<{ Body: { baseUrl?: unknown; token?: unknown } }>(
    '/api/widgets/home-assistant/ping',
    async (request, reply) => {
      const { baseUrl, token } = request.body ?? {};

      if (!baseUrl || typeof baseUrl !== 'string') {
        return reply.code(400).send({ error: 'baseUrl is required' });
      }
      if (!token || typeof token !== 'string') {
        return reply.code(400).send({ error: 'token is required' });
      }

      // Validate the URL the same way the Immich ping proxy does: parseable and
      // http(s).
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(baseUrl);
      } catch {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return reply.code(400).send({ error: 'Only HTTP and HTTPS URLs are supported' });
      }

      const TIMEOUT_MS = 10_000;
      // Strip a trailing slash so we don't produce a double slash in the path.
      const base = baseUrl.replace(/\/+$/, '');
      const url = `${base}/api/`;

      // Perform a cheap authenticated request against the HA API root. Bound it
      // with a timeout race so an unreachable host can't hang the request.
      try {
        await Promise.race([
          defaultHttpClient.getJson<unknown>(url, { Authorization: `Bearer ${token}` }),
          new Promise<never>((_, rejectTimeout) =>
            setTimeout(() => rejectTimeout(new Error('Request timed out')), TIMEOUT_MS),
          ),
        ]);

        return { ok: true };
      } catch (err) {
        // HA error / unreachable / rejected token → structured failure the form
        // can surface inline. Never include the token in the message. The shared
        // HTTP client prefixes errors with "Immich API error:"; strip that so the
        // surfaced message is provider-neutral for Home Assistant.
        const raw = err instanceof Error ? err.message : 'Failed to reach Home Assistant';
        const message = raw.replace(/^Immich API error:\s*/, '');
        return { ok: false, error: message };
      }
    },
  );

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
    const { name, type, config, minFetchIntervalMinutes } = request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof type !== 'string' || type.trim().length === 0) {
      return reply.code(400).send({ error: 'type is required' });
    }
    if (minFetchIntervalMinutes !== undefined) {
      // Min_Fetch_Interval applies to remote widgets only; static/computed
      // widgets ignore it, so the API refuses a value for them (Req 3.4).
      if (classifyDataSource(type, config) !== 'remote') {
        return reply.code(400).send({
          error: 'minFetchIntervalMinutes is not accepted for static/computed widgets',
        });
      }
      if (
        typeof minFetchIntervalMinutes !== 'number' ||
        minFetchIntervalMinutes < 0 ||
        minFetchIntervalMinutes > 1440
      ) {
        return reply
          .code(400)
          .send({ error: 'minFetchIntervalMinutes must be a number between 0 and 1440' });
      }
    }

    try {
      const widget = await createWidget(
        db,
        {
          name,
          type,
          config,
          minFetchIntervalSeconds:
            minFetchIntervalMinutes != null ? (minFetchIntervalMinutes as number) * 60 : undefined,
        },
        previewRendererOptions,
      );
      return reply.code(201).send(widget);
    } catch (error) {
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // PATCH /api/widgets/:id — update a widget
  app.patch<{ Params: IdParams; Body: UpdateWidgetBody }>(
    '/api/widgets/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid widget ID' });
      }

      const { name, type, config, minFetchIntervalMinutes } = request.body ?? {};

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
      if (minFetchIntervalMinutes !== undefined) {
        // Classify using the effective type/config (body values if supplied,
        // otherwise the stored ones) so Min_Fetch_Interval is only accepted for
        // remote widgets (Req 3.4).
        const existing = await db.query.widgets.findFirst({
          where: eq(schema.widgets.id, id),
        });
        if (!existing) {
          return reply.code(404).send({ error: `Widget not found: ${id}` });
        }
        const effectiveType = typeof type === 'string' ? type : existing.type;
        let effectiveConfig: unknown;
        if (config !== undefined) {
          effectiveConfig = config;
        } else {
          try {
            effectiveConfig = JSON.parse(existing.config);
          } catch {
            effectiveConfig = {};
          }
        }
        if (classifyDataSource(effectiveType, effectiveConfig) !== 'remote') {
          return reply.code(400).send({
            error: 'minFetchIntervalMinutes is not accepted for static/computed widgets',
          });
        }
        if (
          typeof minFetchIntervalMinutes !== 'number' ||
          minFetchIntervalMinutes < 0 ||
          minFetchIntervalMinutes > 1440
        ) {
          return reply
            .code(400)
            .send({ error: 'minFetchIntervalMinutes must be a number between 0 and 1440' });
        }
        input.minFetchIntervalSeconds = minFetchIntervalMinutes * 60;
      }

      try {
        return await updateWidget(db, id, input, previewRendererOptions);
      } catch (error) {
        if (error instanceof WidgetNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof WidgetTypeNotFoundError) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }
    },
  );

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
      if (error instanceof WidgetInUseError) {
        return reply.code(409).send({
          error:
            'This widget is in use by one or more dashboards and cannot be deleted. Remove it from those dashboards first.',
          dashboardIds: error.dashboardIds,
        });
      }
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets/:id/clone — clone a widget
  app.post<{ Params: IdParams }>('/api/widgets/:id/clone', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      const cloned = await cloneWidget(db, id, previewRendererOptions);
      return reply.code(201).send(cloned);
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

  // POST /api/widgets/:id/refresh — manual "Refresh now": fetch and persist the
  // widget's provider data immediately, ignoring the minimum fetch interval and
  // any pending backoff (Req 3.8). Remote widgets only — static and computed
  // widgets carry nothing to fetch and are refused with 409. Returns the
  // updated widget.
  app.post<{ Params: IdParams }>('/api/widgets/:id/refresh', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    // Load the widget row for fetchWidgetNow; 404 if it doesn't exist.
    const widget = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, id),
    });
    if (!widget) {
      return reply.code(404).send({ error: new WidgetNotFoundError(id).message });
    }

    try {
      const ctx = await getProviderContext(db);
      // fetchWidgetNow bypasses the floor + backoff, applies the standard
      // success/failure bookkeeping, refuses static/computed widgets with
      // WidgetNotRefreshableError, and rethrows provider errors on failure.
      await fetchWidgetNow(db, widget, ctx);
      // Re-read so the response reflects the freshly persisted data.
      return await getWidget(db, id);
    } catch (error) {
      if (error instanceof WidgetNotRefreshableError) {
        return reply.code(409).send({ error: error.message });
      }
      // Provider fetch failed (e.g. upstream calendar/weather/immich error).
      // The previous data has been left intact and lastFetchStatus set to
      // 'error'; surface a 502 so the GUI can show a fetch failure.
      return reply.code(502).send({ error: `Fetch failed: ${String(error).slice(0, 200)}` });
    }
  });

  // POST /api/widgets/:id/generate-preview — live-render a widget using unsaved
  // config (Req 3.1, 3.3, 3.4, 3.5, 9.4). An optional `previewSize`
  // ('small' | 'large', default 'small') selects the Small (400×300) or Large
  // (800×480) Generic_Preview_Device.
  app.post<{ Params: IdParams; Body: { config?: unknown; previewSize?: unknown } }>(
    '/api/widgets/:id/generate-preview',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid widget ID' });
      }

      const { config, previewSize } = request.body ?? {};
      if (config === undefined || config === null) {
        return reply.code(400).send({ error: 'config is required' });
      }

      // Validate the optional size toggle; default to the Small preview device.
      let size: PreviewSize = 'small';
      if (previewSize !== undefined) {
        if (previewSize !== 'small' && previewSize !== 'large') {
          return reply.code(400).send({ error: "previewSize must be 'small' or 'large'" });
        }
        size = previewSize;
      }

      if (!previewRendererOptions) {
        return reply.code(503).send({ error: 'Render infrastructure not available' });
      }

      // Look up the widget to get its type
      const widget = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, id),
      });
      if (!widget) {
        return reply.code(404).send({ error: `Widget not found: ${id}` });
      }

      const ctx = await getProviderContext(db);

      try {
        const png = await generateWidgetPreview(
          id,
          widget.type,
          config,
          ctx,
          previewRendererOptions,
          size,
        );
        return reply.header('Content-Type', 'image/png').send(png);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Preview generation failed';
        return reply.code(500).send({ error: message });
      }
    },
  );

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
        minFetchIntervalSeconds: 0,
        lastDataJson: dataJson,
        lastFetchStatus: 'ok',
        lastFetchedAt: new Date().toISOString(),
      })
      .where(eq(schema.widgets.id, id));

    // The uploaded image is new content, so the rendered image changes for
    // every dashboard containing this widget (Req 5.2). The upload write has no
    // service wrapper — it is performed inline here — so the invalidation is
    // triggered at this write site rather than from a service method.
    bumpRevisionForWidget(db, id);

    return reply.code(200).send({ src: newPath });
  });
}
