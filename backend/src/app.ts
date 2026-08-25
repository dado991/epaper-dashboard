import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import type { DbClient } from './db/client.js';
import { registerDashboardRoutes } from './modules/dashboards/routes.js';
import { registerDeviceRoutes } from './modules/devices/routes.js';
import { requireAuth } from './modules/settings/authHook.js';
import { registerSettingsRoutes } from './modules/settings/routes.js';
import { registerWidgetRoutes } from './modules/widgets/routes.js';

/**
 * Which of the backend's two independent listeners this Fastify instance serves.
 * Kept as a literal so later modules (auth middleware, image endpoint, etc.) can
 * register routes conditionally per-listener.
 */
export type ListenerKind = 'admin' | 'image';

export interface BuildAppOptions {
  listener: ListenerKind;
  logger?: boolean;
  /**
   * Shared Drizzle DB client. Required for the admin listener (settings/auth
   * routes read/write it); the image listener will need it starting with
   * Task 10 but does not use it yet.
   */
  db?: DbClient;
  /** Secret for signing the admin session cookie. Required for the admin listener. */
  sessionSecret?: string;
}

/**
 * Builds a Fastify instance for one of the backend's two listeners (admin/API or
 * LAN-only image-serving). Both listeners expose the same minimal `GET /health`
 * liveness check (always public, per Requirement 9.4/task 1). The admin
 * listener additionally registers session/cookie support, the first-run
 * setup + login/logout routes, and an auth hook that protects every other
 * admin route.
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  });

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

    app.addHook('onRequest', requireAuth);

    registerDeviceRoutes(app, options.db);
    registerWidgetRoutes(app, options.db);
    registerDashboardRoutes(app, options.db);

    // Protected stub route used to exercise the auth hook end-to-end
    // (setup -> login -> access a protected route; no session -> 401).
    app.get('/api/me', async (request) => {
      return { username: request.session.get('username') };
    });
  }

  return app;
}
