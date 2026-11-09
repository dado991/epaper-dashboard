import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ADMIN_PORT,
  COMPOSE_FILE,
  DATA_DIR,
  IMAGE_PORT,
  INTERNAL_PORT,
  PROJECT,
  REPO_ROOT,
} from './config.js';

const execFileAsync = promisify(execFile);

let logLevel = 'debug';

/** Backend log level for the stack (debug gives the most to diagnose with). */
export function setLogLevel(level: string): void {
  logLevel = level;
}

/** Removes device tokens from saved logs (the app logs request URLs). */
export function redactLogs(text: string): string {
  return text.replace(/device_token=[^&\s"\\]+/g, 'device_token=REDACTED');
}

function composeEnv(schedulerIntervalMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGENT_DATA_DIR: DATA_DIR,
    AGENT_ADMIN_PORT: String(ADMIN_PORT),
    AGENT_IMAGE_PORT: String(IMAGE_PORT),
    AGENT_INTERNAL_PORT: String(INTERNAL_PORT),
    AGENT_UID: String(process.getuid?.() ?? 1000),
    AGENT_GID: String(process.getgid?.() ?? 1000),
    DISABLE_AUTH: 'true',
    SCHEDULER_INTERVAL_MS: String(schedulerIntervalMs),
    LOG_LEVEL: logLevel,
  };
}

async function compose(
  args: string[],
  schedulerIntervalMs: number,
  timeoutMs = 180_000,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    ['compose', '-f', COMPOSE_FILE, '-p', PROJECT, ...args],
    {
      cwd: REPO_ROOT,
      env: composeEnv(schedulerIntervalMs),
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return stdout;
}

/** Recreates the throwaway data folder, builds from source and starts the stack. */
export async function stackUp(schedulerIntervalMs: number): Promise<void> {
  // A previous run may have been interrupted.
  await compose(['down', '--remove-orphans'], schedulerIntervalMs);
  rmSync(DATA_DIR, { recursive: true, force: true });
  // Must exist before `up`, otherwise Docker creates it root-owned.
  mkdirSync(DATA_DIR, { recursive: true });
  await compose(
    ['up', '-d', '--build', '--wait', '--wait-timeout', '180'],
    schedulerIntervalMs,
    900_000,
  );
}

/** Saves container logs into `outDir`, then tears the stack down. */
export async function stackDown(
  schedulerIntervalMs: number,
  outDir: string,
  keepData: boolean,
): Promise<void> {
  for (const service of ['backend', 'render']) {
    try {
      const logs = await compose(['logs', '--no-color', service], schedulerIntervalMs);
      writeFileSync(path.join(outDir, `${service}.log`), redactLogs(logs));
    } catch {
      // Best effort: logs are a convenience, not a result.
    }
  }
  await compose(['down', '--remove-orphans'], schedulerIntervalMs);
  if (!keepData) rmSync(DATA_DIR, { recursive: true, force: true });
}

/** Container names compose gives the two services (compose v2 naming). */
export function containerNames(): string[] {
  return [`${PROJECT}-backend-1`, `${PROJECT}-render-1`];
}
