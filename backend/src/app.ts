import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifySession from '@fastify/session';
import fastifyStatic from '@fastify/static';
import type { DbClient } from './db/client.js';
import { registerDashboardRoutes } from './modules/dashboards/routes.js';
import { registerDeviceRoutes } from './modules/devices/routes.js';
import { registerImageServingRoutes } from './modules/image-serving/routes.js';
import { registerRenderRoutes } from './modules/render/routes.js';
import type { Logger } from './logger.js';
import type { RenderQueue } from './modules/render/renderQueue.js';
import { createAuthHook } from './modules/settings/authHook.js';
import { registerSettingsRoutes } from './modules/settings/routes.js';
import { registerWidgetRoutes } from './modules/widgets/routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Which of the backend's three independent listeners this Fastify instance serves.
 * - 'admin': Admin/API + GUI port (behind reverse proxy)
 * - 'image': LAN-only device image-serving port
 * - 'internal': Internal-only port reachable only from the render container (internal-net)
 */
export type ListenerKind = 'admin' | 'image' | 'internal';

export interface BuildAppOptions {
  listener: ListenerKind;
  /**
   * Pre-built Pino child logger for this listener. When provided, Fastify
   * uses this instance (with listener context) for all request logging.
   * Falls back to default Pino logging when omitted (backward compat for tests).
   */
  loggerInstance?: Logger;
  /**
   * Shared Drizzle DB client. Required for all listeners.
   */
  db?: DbClient;
  /** Secret for signing the admin session cookie. Required for the admin listener. */
  sessionSecret?: string;
  /**
   * Root directory for GUI static assets (gui/dist). Used by the admin listener
   * to serve the Vue SPA. Defaults to `../../gui/dist` relative to this file.
   */
  guiRoot?: string;
  /**
   * Root directory for static assets (fonts, icons). Used by the internal
   * listener to serve assets referenced in dashboard HTML. Defaults to
   * `../static` relative to this file (the build output).
   */
  staticRoot?: string;
  /**
   * Directory for cached Immich image assets. Used by the internal listener
   * to serve images downloaded by the Immich provider. Falls back to
   * IMMICH_CACHE_DIR env var or './data/immich-cache'.
   */
  immichCacheDir?: string;
  /**
   * The render queue instance for on-demand renders. Used by the image listener
   * to trigger a render when no cached image exists (Requirement 6.2).
   */
  renderQueue?: RenderQueue;
  /**
   * Base URL for the internal render-target endpoint (e.g. 'http://localhost:8082').
   * Used by the image listener to construct the URL passed to the render container.
   */
  internalRenderBaseUrl?: string;
  /**
   * Timeout in milliseconds for on-demand renders triggered by the image endpoint.
   * Defaults to 30000 (30 seconds).
   */
  renderTimeoutMs?: number;
  /**
   * Public base URL for the device image-serving endpoint. Exposed via
   * `GET /api/image-url-base` so the frontend can display pre-compiled URLs.
   * Example: 'http://192.168.1.50:8081'
   */
  imageBaseUrl?: string;
  /**
   * The port number the image-serving listener runs on. Exposed via
   * `GET /api/image-url-base` so the frontend can construct a fallback URL
   * when IMAGE_BASE_URL is not explicitly configured.
   */
  imagePort?: number;
  /**
   * When true, skip session authentication on the admin listener.
   * Useful for local development/debugging. NEVER enable in production.
   */
  disableAuth?: boolean;
}

/**
 * Builds a Fastify instance for one of the backend's three listeners:
 * - 'admin': Admin/API + GUI (behind reverse proxy, session-authenticated)
 * - 'image': LAN-only device image-serving
 * - 'internal': Internal-only render-target endpoint (reachable only from internal-net)
 *
 * All listeners expose `GET /health`. The admin listener additionally registers
 * session/cookie support, settings/auth routes, and an auth hook. The internal
 * listener serves the render-target HTML page and static font/icon assets.
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    ...(options.loggerInstance
      ? { loggerInstance: options.loggerInstance }
      : { logger: true }),
  }) as unknown as FastifyInstance;

  app.get('/health', async () => {
    return {
      status: 'ok',
      listener: options.listener,
      timestamp: new Date().toISOString(),
    };
  });

  if (options.listener === 'admin') {
    if (!options.db || !options.sessionSecret) {
      throw new Error('buildApp: db and sessionSecret are required for the admin listener');
    }

    void app.register(fastifyCookie);
    void app.register(fastifyMultipart, {
      limits: { fileSize: 5 * 1024 * 1024 },
    });
    void app.register(fastifySession, {
      secret: options.sessionSecret,
      cookie: {
        // The admin port is documented as sitting behind the user's existing
        // reverse proxy, which may or may not terminate TLS; default to
        // non-secure so local/dev HTTP setups aren't locked out, while still
        // marking the cookie httpOnly.
        secure: false,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      },
    });

    registerSettingsRoutes(app, options.db);

    app.addHook('onRequest', createAuthHook({ disableAuth: options.disableAuth }));

    registerDeviceRoutes(app, options.db);
    registerWidgetRoutes(app, options.db, {
      renderQueue: options.renderQueue,
      internalRenderBaseUrl: options.internalRenderBaseUrl,
    });
    registerDashboardRoutes(app, options.db, {
      renderQueue: options.renderQueue,
      internalRenderBaseUrl: options.internalRenderBaseUrl,
    });

    // Expose the configured image base URL so the frontend can show a
    // ready-to-use device image URL (pre-compiled with the API key).
    app.get('/api/image-url-base', async () => {
      const base = options.imageBaseUrl ?? 'http://localhost';
      const port = options.imagePort ?? 8081;
      return {
        imageBaseUrl: `${base}:${port}`,
        imagePort: port,
      };
    });

    // Preview endpoint for dashboards: triggers a render and returns the image.
    // This requires the render queue and internal render base URL. If not available
    // (e.g. no render container running), returns 503.
    app.post<{ Params: { id: string } }>('/api/dashboards/:id/preview', async (request, reply) => {
      const dashboardId = Number(request.params.id);
      if (!Number.isFinite(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'Invalid dashboard ID' });
      }

      const dashboard = await options.db!.query.dashboards.findFirst({
        where: (dashboards, { eq }) => eq(dashboards.id, dashboardId),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }

      if (!options.renderQueue || !options.internalRenderBaseUrl) {
        return reply.code(503).send({ error: 'Render service not available' });
      }

      const renderUrl = `${options.internalRenderBaseUrl}/internal/render/${dashboardId}`;
      try {
        const { processAndCacheRender } = await import('./modules/render/pipeline.js');
        const result = await Promise.race([
          options.renderQueue.enqueue({
            dashboardId,
            url: renderUrl,
            width: dashboard.resolutionWidth,
            height: dashboard.resolutionHeight,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Render timeout')), 30_000),
          ),
        ]);
        const imageBuffer = await processAndCacheRender(
          options.db!,
          dashboardId,
          result.screenshot,
        );
        if (imageBuffer) {
          return reply.header('Content-Type', 'image/png').send(imageBuffer);
        }
        return reply.code(500).send({ error: 'Render processing failed' });
      } catch (err) {
        request.log.error(`Dashboard preview render failed: ${err}`);
        return reply.code(503).send({ error: 'Render failed' });
      }
    });

    // Protected stub route used to exercise the auth hook end-to-end
    // (setup -> login -> access a protected route; no session -> 401).
    app.get('/api/me', async (request) => {
      return { username: request.session.get('username') };
    });

    // Serve the Vue SPA static assets from gui/dist.
    // The wildcard fallback to index.html enables client-side routing.
    const guiRoot = options.guiRoot ?? path.join(__dirname, '..', 'gui', 'dist');
    void app.register(fastifyStatic, {
      root: guiRoot,
      prefix: '/',
      decorateReply: true,
      wildcard: false,
    });

    // Serve widget images on the admin listener so in-browser previews
    // (srcdoc iframes) can load them directly via <img src="/static/widget-images/...">.
    const adminWidgetImageDir = path.resolve(process.env.WIDGET_IMAGE_DIR || './data/widget-images');
    mkdirSync(adminWidgetImageDir, { recursive: true });
    void app.register(fastifyStatic, {
      root: adminWidgetImageDir,
      prefix: '/static/widget-images/',
      decorateReply: false,
    });

    // SPA fallback: any non-API route that doesn't match a static file
    // serves index.html so Vue Router can handle client-side navigation.
    app.setNotFoundHandler(async (_request, reply) => {
      return reply.sendFile('index.html', guiRoot);
    });
  }

  if (options.listener === 'image') {
    if (!options.db) {
      throw new Error('buildApp: db is required for the image listener');
    }

    registerImageServingRoutes(app, {
      db: options.db,
      renderQueue: options.renderQueue,
      internalRenderBaseUrl: options.internalRenderBaseUrl,
      renderTimeoutMs: options.renderTimeoutMs,
    });
  }

  if (options.listener === 'internal') {
    if (!options.db) {
      throw new Error('buildApp: db is required for the internal listener');
    }

    // Serve static font/icon assets at /static (local-only, never remote)
    const staticRoot = options.staticRoot ?? path.join(__dirname, '..', 'static');
    void app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/static/',
      decorateReply: true,
    });

    // Serve cached Immich image assets at /static/immich-cache/ so the
    // render step can reference them without network access (Requirement 10.2)
    const immichCacheDir = options.immichCacheDir ?? (process.env.IMMICH_CACHE_DIR || './data/immich-cache');
    void app.register(fastifyStatic, {
      root: path.resolve(immichCacheDir),
      prefix: '/static/immich-cache/',
      decorateReply: false,
    });

    // Serve uploaded/downloaded widget images at /static/widget-images/ so
    // the render container can load them via HTTP during screenshot.
    const widgetImageDir = path.resolve(process.env.WIDGET_IMAGE_DIR || './data/widget-images');
    mkdirSync(widgetImageDir, { recursive: true });
    void app.register(fastifyStatic, {
      root: widgetImageDir,
      prefix: '/static/widget-images/',
      decorateReply: false,
    });

    registerRenderRoutes(app, options.db);
  }

  return app;
}
