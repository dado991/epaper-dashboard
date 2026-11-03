import { execSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The e2e suite runs against an isolated instance of the agent compose stack
 * (docker-compose.agent.yml under its own project, ports and data folder), so
 * it never touches the user's dev stack or the agent sandbox. The backend image
 * serves the built GUI, so the browser talks to the admin port directly.
 *
 * Set E2E_BASE_URL (and E2E_IMAGE_BASE) to run the specs against an already
 * running instance instead; the stack is then not started or stopped.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const ADMIN_PORT = Number(process.env.E2E_ADMIN_PORT ?? 38080);
const IMAGE_PORT = Number(process.env.E2E_IMAGE_PORT ?? 38081);
const INTERNAL_PORT = Number(process.env.E2E_INTERNAL_PORT ?? 38082);

export const EXTERNAL_STACK = Boolean(process.env.E2E_BASE_URL);
export const BASE_URL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${ADMIN_PORT}`;
export const IMAGE_BASE = process.env.E2E_IMAGE_BASE ?? `http://127.0.0.1:${IMAGE_PORT}`;

/** Throwaway data folder; E2E_KEEP_DATA=1 keeps it for inspection. */
export const DATA_DIR = path.join(repoRoot, '.agent-e2e-data');

const PROJECT = process.env.E2E_PROJECT ?? 'epaper-dashboard-e2e';
const compose = `docker compose -f "${path.join(repoRoot, 'docker-compose.agent.yml')}" -p ${PROJECT}`;

function run(args: string): void {
  execSync(`${compose} ${args}`, {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      AGENT_DATA_DIR: DATA_DIR,
      AGENT_ADMIN_PORT: String(ADMIN_PORT),
      AGENT_IMAGE_PORT: String(IMAGE_PORT),
      AGENT_INTERNAL_PORT: String(INTERNAL_PORT),
      AGENT_UID: String(process.getuid?.() ?? 1000),
      AGENT_GID: String(process.getgid?.() ?? 1000),
      // The specs walk through the setup wizard and login.
      DISABLE_AUTH: 'false',
    },
  });
}

export function startStack(): void {
  run('down --remove-orphans');
  rmSync(DATA_DIR, { recursive: true, force: true });
  // Must exist before `up`, otherwise Docker creates it root-owned.
  mkdirSync(DATA_DIR, { recursive: true });
  run('up -d --build --wait --wait-timeout 180');
}

export function stopStack(): void {
  run('down --remove-orphans');
  if (process.env.E2E_KEEP_DATA !== '1') {
    rmSync(DATA_DIR, { recursive: true, force: true });
  }
}
