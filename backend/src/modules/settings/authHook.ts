import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Admin API routes that remain reachable without an authenticated session.
 * Everything else on the admin listener is protected by `requireAuth`
 * (Requirement 9.4). `/health` is registered on both listeners and is always
 * open (Task 1); it is listed here too for clarity/documentation purposes.
 */
export const PUBLIC_ADMIN_ROUTES: ReadonlySet<string> = new Set([
  '/health',
  '/api/setup/status',
  '/api/setup',
  '/api/login',
]);

/**
 * Fastify `onRequest` hook (registered on the admin listener only) that
 * rejects any request to a non-public admin route with HTTP 401 unless the
 * request carries an authenticated session. Runs before route handlers, so
 * no handler logic or DB read happens for unauthenticated requests
 * (correctness property 5).
 */
export function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  done: (err?: Error) => void,
): void {
  const path = request.url.split('?')[0] ?? request.url;
  if (PUBLIC_ADMIN_ROUTES.has(path)) {
    done();
    return;
  }

  if (request.session.get('authenticated') === true) {
    done();
    return;
  }

  reply.code(401).send({ error: 'Unauthorized' });
}
