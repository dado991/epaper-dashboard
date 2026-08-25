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
  /** Path to the SQLite database file. Mounted as a named volume in docker-compose. */
  dbPath: string;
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
    dbPath: env.DB_PATH ?? './data/db.sqlite',
  };
}
