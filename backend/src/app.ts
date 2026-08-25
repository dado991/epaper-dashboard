import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Which of the backend's two independent listeners this Fastify instance serves.
 * Kept as a literal so later modules (auth middleware, image endpoint, etc.) can
 * register routes conditionally per-listener.
 */
export type ListenerKind = 'admin' | 'image';

export interface BuildAppOptions {
  listener: ListenerKind;
  logger?: boolean;
}

/**
 * Builds a Fastify instance for one of the backend's two listeners (admin/API or
 * LAN-only image-serving). Both listeners currently expose the same minimal
 * `GET /health` liveness check; listener-specific routes are added by later tasks.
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

  return app;
}
