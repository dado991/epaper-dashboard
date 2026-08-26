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
  /**
   * Public base URL that devices use to reach the image-serving endpoint.
   * Shown in the admin GUI so admins can copy a ready-to-use URL.
   * Example: 'http://192.168.1.50:8081'
   * Defaults to 'http://localhost:<imagePort>'.
   */
  imageBaseUrl: string;
  /**
   * Maximum time (ms) a widget URL download may remain in 'fetching' state
   * before being considered stale and reported as an error.
   * Defaults to 120 000 ms (2 minutes).
   */
  widgetFetchTimeoutMs: number;
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function parseMs(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const imagePort = parsePort(env.IMAGE_PORT, 8081);
  return {
    host: env.HOST ?? '0.0.0.0',
    adminPort: parsePort(env.ADMIN_PORT, 8080),
    imagePort,
    internalPort: parsePort(env.INTERNAL_PORT, 8082),
    dbPath: env.DB_PATH ?? './data/db.sqlite',
    sessionSecret:
      env.SESSION_SECRET ?? 'dev-only-insecure-session-secret-change-me-32chars',
    immichCacheDir: env.IMMICH_CACHE_DIR ?? './data/immich-cache',
    imageBaseUrl: env.IMAGE_BASE_URL ?? `http://localhost:${imagePort}`,
    widgetFetchTimeoutMs: parseMs(env.WIDGET_FETCH_TIMEOUT_MS, 120_000),
  };
}
