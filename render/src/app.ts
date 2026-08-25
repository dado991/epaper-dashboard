import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Builds the render container's Fastify app. This is currently just the liveness
 * check; `POST /render` (Puppeteer screenshotting) is added in a later task.
 *
 * IMPORTANT: this service must never make outbound network calls of its own -
 * network isolation is enforced at the Docker network level (internal-net only,
 * see docker-compose.yml), not just in application code.
 */
export function buildApp(options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  });

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'render',
      timestamp: new Date().toISOString(),
    };
  });

  return app;
}
