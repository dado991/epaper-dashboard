import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifySession from '@fastify/session';
import fastifyStatic from '@fastify/static';
import type { DbClient } from './db/client.js';
import {
  registerBackupRoutes,
  registerRestoreRoutes,
  type RestoreGateLike,
} from './modules/backup/routes.js';
import type { RestoreDeps } from './modules/backup/restoreJob.js';
import { registerDashboardRoutes } from './modules/dashboards/routes.js';
import { registerDeviceRoutes } from './modules/devices/routes.js';
import { registerEventRoutes } from './modules/events/routes.js';
import { registerGeocodingRoutes } from './modules/geocoding/routes.js';
import { registerImageServingRoutes } from './modules/image-serving/routes.js';
import { registerLayoutRoutes } from './modules/layouts/routes.js';
import { registerRenderRoutes } from './modules/render/routes.js';
import { RequestLogController, type Logger } from './logger.js';
import type { DashboardRenderer } from './modules/render/dashboardRenderer.js';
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
   * Optional session store for the admin listener's `@fastify/session`. When
   * provided it is used instead of the plugin's default in-memory store, which
   * lets the wiring layer (`index.ts`) hold a handle to the backing storage and
   * clear every session after a successful restore (Req 11.1). When omitted the
   * plugin falls back to its own default MemoryStore (used by unit tests).
   */
  sessionStore?: fastifySession.SessionStore;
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
   * DashboardRenderer instance for the single-code-path dashboard render.
   * Used by the admin and image listeners (Requirement 6.2, 8.1, 8.2).
   */
  renderer?: DashboardRenderer;
  /**
   * Base URL for the internal render-target endpoint (e.g. 'http://localhost:8082').
   * Used by the image listener to construct the URL passed to the render container.
   */
  internalRenderBaseUrl?: string;
  /**
   * Base URL of the render microservice (e.g. 'http://render:3000'). Used by
   * the widget preview pipeline to take screenshots via POST /render.
   */
  renderServiceUrl?: string;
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
  /**
   * Optional process-wide Restore_Gate. When present and active, the backup
   * download route (and, later, the admin write/restore routes) are rejected
   * with 503. Wired fully in later tasks; absent here keeps the gate inactive.
   */
  restoreGate?: RestoreGateLike;
  /**
   * Optional factory returning the full {@link RestoreDeps} for a restore. When
   * provided, the admin listener registers the restore endpoints
   * (`POST /api/restore`, `GET /api/restore/:jobId`) ahead of the auth hook with
   * a "setup-incomplete OR authenticated" guard. The full deps (raw sqlite
   * handle, dirs, version markers, session/scheduler hooks) are only assembled
   * during end-to-end wiring (`index.ts`, Task 11); when absent the restore
   * routes are simply not registered (e.g. in current unit tests).
   */
  getRestoreDeps?: () => RestoreDeps;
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
    ...(options.loggerInstance ? { loggerInstance: options.loggerInstance } : { logger: true }),
    // Replaces Fastify's "incoming request" / "request completed" info lines,
    // which print the full URL (device tokens, widget keys) and make up most
    // of the log output, with one redacted debug-level line per request.
    logController: new RequestLogController(),
  }) as unknown as FastifyInstance;

  // Treat an empty body on an `application/json` request as "no body" instead
  // of Fastify's default FST_ERR_CTP_EMPTY_JSON_BODY (400). Body-less requests
  // that nonetheless set `Content-Type: application/json` are common from HTTP
  // clients and device firmware (e.g. DELETE /api/devices/:id/pages/:n,
  // regenerate-key); such requests must reach their handler rather than being
  // rejected for an empty body. A present-but-malformed JSON body still errors.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_req, bodyStr: string, done) => {
      const trimmed = typeof bodyStr === 'string' ? bodyStr.trim() : bodyStr;
      if (trimmed === undefined || trimmed === null || trimmed === '') {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(trimmed));
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error, undefined);
      }
    },
  );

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
      ...(options.sessionStore ? { store: options.sessionStore } : {}),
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

    // Restore endpoints (`POST /api/restore`, `GET /api/restore/:jobId`) are
    // registered BEFORE the admin auth hook — like the settings/setup routes —
    // because they must work during first-run setup, before a session exists.
    // They enforce their own "setup-incomplete OR authenticated" guard (Req
    // 14.7). Only registered when the full restore deps are available (wired in
    // index.ts, Task 11); absent in unit tests that don't exercise restore.
    if (options.getRestoreDeps) {
      registerRestoreRoutes(app, options.db, {
        restoreGate: options.restoreGate,
        getRestoreDeps: options.getRestoreDeps,
        disableAuth: options.disableAuth,
      });
    }

    // Restore_Gate write guard (Req 9.2, 15.1). While a restore is applying
    // live data, the admin listener must reject administrative WRITES
    // (POST/PUT/PATCH/DELETE) with 503 so no concurrent change races the
    // restore. Read requests (GET/HEAD/OPTIONS) pass through — notably the
    // restore-status GET (`GET /api/restore/:jobId`), which must stay reachable
    // for the progress page to poll.
    //
    // Registered before the auth hook so a quiescing installation sheds writes
    // uniformly. `POST /api/restore` itself is deliberately NOT blocked here:
    // the restore must be startable, and rejecting a *second* concurrent
    // restore with 503 (Req 15.1) is handled by the backup routes themselves.
    const restoreGate = options.restoreGate;
    if (restoreGate) {
      const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
      app.addHook('onRequest', (request, reply, done) => {
        if (!restoreGate.isActive) {
          done();
          return;
        }
        if (!MUTATING_METHODS.has(request.method)) {
          done();
          return;
        }
        // Let the restore-start route through; the backup routes enforce the
        // second-restore 503 (Req 15.1) themselves.
        const path = request.url.split('?')[0] ?? request.url;
        if (path === '/api/restore') {
          done();
          return;
        }
        reply.status(503).send({ error: 'A restore is in progress' });
      });
    }

    app.addHook('onRequest', createAuthHook({ disableAuth: options.disableAuth }));

    registerDeviceRoutes(app, options.db);
    registerWidgetRoutes(app, options.db, {
      internalRenderBaseUrl: options.internalRenderBaseUrl,
      renderServiceUrl: options.renderServiceUrl,
    });
    registerDashboardRoutes(app, options.db, {
      renderer: options.renderer,
    });
    registerLayoutRoutes(app, options.db);
    registerEventRoutes(app, options.db);
    registerGeocodingRoutes(app);
    registerBackupRoutes(app, options.db, {
      widgetImageDir: path.resolve(process.env.WIDGET_IMAGE_DIR || './data/widget-images'),
      restoreGate: options.restoreGate,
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

    // Protected stub route used to exercise the auth hook end-to-end
    // (setup -> login -> access a protected route; no session -> 401).
    app.get('/api/me', async (request) => {
      return { username: request.session.get('username') };
    });

    // Return the server's current time formatted in the configured timezone
    // so the frontend can display when schedules are evaluated.
    // Also returns the server OS timezone and its local time for diagnostics.
    app.get('/api/server-time', async () => {
      const settingsRow = await options.db!.query.settings.findFirst();
      const tz = settingsRow?.timezone ?? 'UTC';
      const now = new Date();
      const osTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return {
        time: now.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }),
        timezone: tz,
        serverOsTime: now.toLocaleTimeString('en-GB', {
          timeZone: osTimezone,
          hour: '2-digit',
          minute: '2-digit',
        }),
        serverOsTimezone: osTimezone,
      };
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
    const adminWidgetImageDir = path.resolve(
      process.env.WIDGET_IMAGE_DIR || './data/widget-images',
    );
    mkdirSync(adminWidgetImageDir, { recursive: true });
    void app.register(fastifyStatic, {
      root: adminWidgetImageDir,
      prefix: '/static/widget-images/',
      decorateReply: false,
    });

    // Not-found handling for the admin listener (Req 10.2):
    // - Unmatched `/api/*` routes return a 404 JSON error so API clients get a
    //   proper error instead of the SPA's index.html with a 200.
    // - Any other non-API route that doesn't match a static file serves
    //   index.html so Vue Router can handle client-side navigation (SPA fallback).
    app.setNotFoundHandler(async (request, reply) => {
      const requestPath = request.url.split('?')[0] ?? request.url;
      if (requestPath === '/api' || requestPath.startsWith('/api/')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html', guiRoot);
    });
  }

  if (options.listener === 'image') {
    if (!options.db) {
      throw new Error('buildApp: db is required for the image listener');
    }

    registerImageServingRoutes(app, {
      db: options.db,
      renderer: options.renderer,
      renderTimeoutMs: options.renderTimeoutMs,
      restoreGate: options.restoreGate,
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
    const immichCacheDir =
      options.immichCacheDir ?? (process.env.IMMICH_CACHE_DIR || './data/immich-cache');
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
