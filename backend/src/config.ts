/**
 * Centralized environment-driven configuration for the backend service.
 * Every setting has a documented default so `docker compose up` works out of the box.
 */
export interface AppConfig {
  /** Host/interface the Fastify listeners bind to. */
  host: string;
  /** Admin/API + GUI port. Intended to sit behind the user's reverse proxy. */
  adminPort: number;
  /** LAN-only device image-serving port. Never expose this through the reverse proxy. */
  imagePort: number;
  /** Internal-only port for the render-target endpoint. Reachable only from internal-net. */
  internalPort: number;
  /** Path to the SQLite database file. Mounted as a named volume in docker-compose. */
  dbPath: string;
  /**
   * Secret used to sign the admin session cookie (`@fastify/session`). Must
   * be at least 32 characters. Defaults to a fixed dev-only value so local
   * dev/tests work out of the box; production deployments MUST override this
   * via the `SESSION_SECRET` env var.
   */
  sessionSecret: string;
  /**
   * Directory for caching Immich image assets locally. The render service
   * serves images from here so it never needs network access.
   */
  immichCacheDir: string;
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    host: env.HOST ?? '0.0.0.0',
    adminPort: parsePort(env.ADMIN_PORT, 8080),
    imagePort: parsePort(env.IMAGE_PORT, 8081),
    internalPort: parsePort(env.INTERNAL_PORT, 8082),
    dbPath: env.DB_PATH ?? './data/db.sqlite',
    sessionSecret:
      env.SESSION_SECRET ?? 'dev-only-insecure-session-secret-change-me-32chars',
    immichCacheDir: env.IMMICH_CACHE_DIR ?? './data/immich-cache',
  };
}
