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
 * Creates a Fastify `onRequest` hook that enforces session authentication on
 * the admin listener. When `disableAuth` is true, all requests are allowed
 * through without checking the session — useful for local debugging.
 *
 * The returned hook rejects any request to a non-public admin route with
 * HTTP 401 unless the request carries an authenticated session. Runs before
 * route handlers, so no handler logic or DB read happens for unauthenticated
 * requests (correctness property 5).
 */
export function createAuthHook(options: { disableAuth?: boolean } = {}) {
  return function requireAuth(
    request: FastifyRequest,
    reply: FastifyReply,
    done: (err?: Error) => void,
  ): void {
    // When auth is disabled (debug mode), skip all checks.
    if (options.disableAuth) {
      done();
      return;
    }

    const path = request.url.split('?')[0] ?? request.url;

    // Allow public API routes without auth
    if (PUBLIC_ADMIN_ROUTES.has(path)) {
      done();
      return;
    }

    // Allow non-API routes (static assets, SPA HTML) without auth.
    // The GUI itself is not sensitive — it just shows a login/setup form
    // until the user authenticates. Only /api/* routes need protection.
    if (!path.startsWith('/api/')) {
      done();
      return;
    }

    if (request.session.get('authenticated') === true) {
      done();
      return;
    }

    reply.code(401).send({ error: 'Unauthorized' });
  };
}

/**
 * Default auth hook with authentication enabled.
 * Kept for backward compatibility with existing tests/imports.
 */
export const requireAuth = createAuthHook();
