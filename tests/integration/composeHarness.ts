import { exec as execCallback } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execCallback);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
// Use the dev compose: it builds both services from local source, so the
// integration suite runs on any host without pulling (private) GHCR images.
// We override DISABLE_AUTH=false below so production-equivalent session auth
// is exercised (the dev compose otherwise defaults DISABLE_AUTH to true).
const composeFile = path.join(repoRoot, 'docker-compose.dev.yml');

/** Distinct project name so these tests never collide with a dev `docker compose up`. */
export const PROJECT_NAME = 'epaper-dashboard-it';

interface ExecResult {
  stdout: string;
  stderr: string;
}

async function run(command: string, timeoutMs = 180_000): Promise<ExecResult> {
  return exec(command, { cwd: repoRoot, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
}

/** Builds and starts the full compose stack, detached. */
export async function composeUp(): Promise<void> {
  // Force production-equivalent auth for the suite; the dev compose reads
  // DISABLE_AUTH from the environment (defaulting to true for normal dev use).
  await run(
    `DISABLE_AUTH=false docker compose -f "${composeFile}" -p ${PROJECT_NAME} up -d --build`,
    300_000,
  );
}

/** Tears down the compose stack and removes its volumes/orphans. */
export async function composeDown(): Promise<void> {
  await run(`docker compose -f "${composeFile}" -p ${PROJECT_NAME} down -v --remove-orphans`);
}

/**
 * Runs `docker compose exec` inside a running service's container and returns
 * stdout. Throws if the command exits non-zero.
 */
export async function composeExec(service: string, command: string): Promise<string> {
  const { stdout } = await run(
    `docker compose -f "${composeFile}" -p ${PROJECT_NAME} exec -T ${service} ${command}`,
  );
  return stdout;
}

/**
 * Waits until a service's containers report healthy (per its Docker healthcheck),
 * polling `docker compose ps`. Throws if the timeout elapses first.
 */
export async function waitForHealthy(service: string, timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const { stdout } = await run(
      `docker compose -f "${composeFile}" -p ${PROJECT_NAME} ps --format json ${service}`,
    );
    const lines = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const healthy = lines.some((line) => {
      try {
        const parsed = JSON.parse(line) as { Health?: string; State?: string };
        return parsed.Health === 'healthy' || (!parsed.Health && parsed.State === 'running');
      } catch {
        return false;
      }
    });
    if (healthy) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for service "${service}" to become healthy`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
