import Fastify, { type FastifyInstance } from 'fastify';
import { BrowserManager, type BrowserManagerOptions } from './browserManager.js';

export interface BuildAppOptions {
  logger?: boolean;
  /** Options forwarded to the BrowserManager. */
  browserManagerOptions?: BrowserManagerOptions;
  /** Provide an existing BrowserManager instance (useful for testing). */
  browserManager?: BrowserManager;
}

/**
 * Builds the render container's Fastify app.
 *
 * Endpoints:
 * - GET /health — liveness check.
 * - POST /render — accepts { url, width, height }, returns PNG screenshot.
 *
 * IMPORTANT: this service must never make outbound network calls of its own -
 * network isolation is enforced at the Docker network level (internal-net only,
 * see docker-compose.yml), not just in application code.
 */
export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  });

  const manager =
    options.browserManager ?? new BrowserManager(options.browserManagerOptions);

  // Expose the manager on the app for lifecycle management (e.g. shutdown).
  app.decorate('browserManager', manager);

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'render',
      timestamp: new Date().toISOString(),
    };
  });

  app.post<{
    Body: { url: string; width: number; height: number };
  }>('/render', async (request, reply) => {
    const { url, width, height } = request.body ?? {};

    if (!url || typeof url !== 'string') {
      return reply.status(400).send({ error: 'Missing or invalid "url" field' });
    }
    if (!width || typeof width !== 'number' || width <= 0 || !Number.isInteger(width)) {
      return reply.status(400).send({ error: 'Missing or invalid "width" field' });
    }
    if (!height || typeof height !== 'number' || height <= 0 || !Number.isInteger(height)) {
      return reply.status(400).send({ error: 'Missing or invalid "height" field' });
    }

    try {
      const result = await manager.render({ url, width, height });
      return reply.type('image/png').send(result.screenshot);
    } catch (err) {
      request.log.error(err, 'Render failed');
      return reply.status(500).send({
        error: 'Render failed',
        message: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  });

  app.addHook('onClose', async () => {
    await manager.shutdown();
  });

  return app;
}
