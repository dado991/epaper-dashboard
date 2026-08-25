import 'fastify';

/**
 * Shape of the data stored in the admin session cookie (`@fastify/session`).
 * Augments the ambient `Session` interface declared by `@fastify/session`'s
 * own types so `request.session.get('authenticated')` etc. are typed.
 */
declare module 'fastify' {
  interface Session {
    authenticated?: boolean;
    username?: string;
  }
}
