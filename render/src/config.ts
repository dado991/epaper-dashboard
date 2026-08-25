/**
 * Environment-driven configuration for the render container.
 * This container is attached only to `internal-net` (no internet route) per
 * Requirement 10.1, so it never needs anything but a bind host/port here.
 */
export interface RenderConfig {
  host: string;
  port: number;
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RenderConfig {
  return {
    host: env.HOST ?? '0.0.0.0',
    port: parsePort(env.RENDER_PORT, 9090),
  };
}
