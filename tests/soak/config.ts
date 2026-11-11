import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashKey } from './types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');
export const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.agent.yml');

/**
 * The soak runs the agent compose file under its own project, ports and data
 * folder, so it never touches the dev stack or the `.agent-data` sandbox.
 * Auth is disabled (the agent compose default), so no login is needed.
 */
export const PROJECT = process.env.SOAK_PROJECT ?? 'epaper-dashboard-soak';
export const ADMIN_PORT = Number(process.env.SOAK_ADMIN_PORT ?? 48080);
export const IMAGE_PORT = Number(process.env.SOAK_IMAGE_PORT ?? 48081);
export const INTERNAL_PORT = Number(process.env.SOAK_INTERNAL_PORT ?? 48082);
export const ADMIN_BASE = `http://127.0.0.1:${ADMIN_PORT}`;
export const IMAGE_BASE = `http://127.0.0.1:${IMAGE_PORT}`;
export const DATA_DIR = process.env.SOAK_DATA_DIR ?? path.join(REPO_ROOT, '.agent-soak-data');
export const DB_PATH = path.join(DATA_DIR, 'db.sqlite');
export const REPORT_ROOT = path.join(REPO_ROOT, '.agents', 'soak');

/**
 * Refuses overrides that could point the harness at live data. The run creates
 * and deletes records, tears a compose project down, and removes a data folder,
 * so all three must be unmistakably the soak's own.
 */
export function assertSafeTarget(): void {
  const protectedProjects = [
    'epaper-dashboard',
    'epaper-dashboard-dev',
    'epaper-dashboard-agent',
    'epaper-dashboard-it',
    'epaper-dashboard-e2e',
  ];
  if (protectedProjects.includes(PROJECT) || !PROJECT.includes('soak')) {
    throw new Error(`SOAK_PROJECT "${PROJECT}" must contain "soak" and not be an existing stack`);
  }
  const rel = path.relative(REPO_ROOT, DATA_DIR);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !path.basename(DATA_DIR).includes('soak')) {
    throw new Error(
      `SOAK_DATA_DIR "${DATA_DIR}" must be inside the repository and its folder name must contain "soak"`,
    );
  }
  const livePorts = new Set([8080, 8081, 8082, 18080, 18081, 18082, 28080, 28081, 28082]);
  for (const port of [ADMIN_PORT, IMAGE_PORT, INTERNAL_PORT]) {
    if (livePorts.has(port)) {
      throw new Error(`port ${port} belongs to another stack; pick a different SOAK_*_PORT`);
    }
  }
}

export const DEFAULT_SCHEDULER_INTERVAL_MS = 5_000;
/** The image endpoint's on-demand render timeout (renderTimeoutMs default). */
export const RENDER_TIMEOUT_MS = 30_000;

/** Lucca, Italy (Open-Meteo, no API key needed). */
export const LUCCA = { lat: 43.8376, lon: 10.4951, name: 'Lucca' };
/** A different random image on every request. */
export const PICSUM_URL = 'https://picsum.photos/200';

export interface DashboardSpec {
  name: string;
  /** Built-in layout key. */
  layout: string;
  /**
   * Dashboard refresh interval in seconds. The API only accepts >= 15 min, so
   * smaller values are written straight into the throwaway DB to get a
   * cadence that is observable inside a 10 to 30 min run.
   */
  refreshSeconds: number;
}

/**
 * All dashboards are orientation "both", so any device (landscape or portrait,
 * any resolution) can show any of them; the layout adapts to the device size.
 * The scheduler cadence of a (dashboard, device) pair is
 * max(dashboard refresh, device floor).
 */
export const DASHBOARD_SPECS: Record<DashKey, DashboardSpec> = {
  DA: { name: 'Soak A (static + clock)', layout: '2x1', refreshSeconds: 30 },
  DB: { name: 'Soak B (remote widgets)', layout: '1x3', refreshSeconds: 120 },
  DC: { name: 'Soak C (clock only)', layout: 'single', refreshSeconds: 600 },
  // Schedule alternative for the chaotic devices: static only, cheap to render.
  DD: { name: 'Soak D (schedule alternative)', layout: '2x1', refreshSeconds: 60 },
  DO: { name: 'Soak O (orphan, no device)', layout: 'single', refreshSeconds: 900 },
};
