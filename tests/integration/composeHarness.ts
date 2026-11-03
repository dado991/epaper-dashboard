import { exec as execCallback } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execCallback);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

/**
 * The suite runs the agent compose file (built from local source, data in a
 * bind-mounted host folder) under its own project name, ports and data folder,
 * so it never touches the user's dev stack or the agent sandbox and can run
 * while both are up.
 */
const composeFile = path.join(repoRoot, 'docker-compose.agent.yml');

/** Compose project for this suite: its own containers, networks and images. */
export const PROJECT_NAME = process.env.IT_PROJECT ?? 'epaper-dashboard-it';

const ADMIN_PORT = Number(process.env.IT_ADMIN_PORT ?? 28080);
const IMAGE_PORT = Number(process.env.IT_IMAGE_PORT ?? 28081);
const INTERNAL_PORT = Number(process.env.IT_INTERNAL_PORT ?? 28082);

export const ADMIN_BASE = `http://127.0.0.1:${ADMIN_PORT}`;
export const IMAGE_BASE = `http://127.0.0.1:${IMAGE_PORT}`;

/**
 * Throwaway data folder, recreated empty on every run and removed afterwards.
 * Set IT_KEEP_DATA=1 to keep it for inspecting a failed run (db.sqlite,
 * widget-images/, backups/).
 */
export const DATA_DIR = path.join(repoRoot, '.agent-it-data');

/** Scheduler tick for the suite: short, so scheduled-device tests stay fast. */
export const SCHEDULER_INTERVAL_MS = 5_000;

const composeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  AGENT_DATA_DIR: DATA_DIR,
  AGENT_ADMIN_PORT: String(ADMIN_PORT),
  AGENT_IMAGE_PORT: String(IMAGE_PORT),
  AGENT_INTERNAL_PORT: String(INTERNAL_PORT),
  AGENT_UID: String(process.getuid?.() ?? 1000),
  AGENT_GID: String(process.getgid?.() ?? 1000),
  // Production-equivalent session auth (the agent compose defaults to off).
  DISABLE_AUTH: 'false',
  SCHEDULER_INTERVAL_MS: String(SCHEDULER_INTERVAL_MS),
  LOG_LEVEL: 'debug',
};

const compose = `docker compose -f "${composeFile}" -p ${PROJECT_NAME}`;

interface ExecResult {
  stdout: string;
  stderr: string;
}

async function run(command: string, timeoutMs = 180_000): Promise<ExecResult> {
  return exec(command, {
    cwd: repoRoot,
    env: composeEnv,
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
}

/** Recreates the data folder, builds and starts the stack, waits for healthy. */
export async function composeUp(): Promise<void> {
  // A previous run may have left containers behind (e.g. interrupted).
  await run(`${compose} down --remove-orphans`);
  rmSync(DATA_DIR, { recursive: true, force: true });
  // Must exist before `up`, otherwise Docker creates it root-owned.
  mkdirSync(DATA_DIR, { recursive: true });
  await run(`${compose} up -d --build --wait --wait-timeout 180`, 600_000);
}

/** Tears the stack down and removes its data folder (unless IT_KEEP_DATA=1). */
export async function composeDown(): Promise<void> {
  if (process.env.IT_KEEP_DATA === '1') {
    const { stdout } = await run(`${compose} logs --no-color backend`);
    console.log(`[integration] keeping ${DATA_DIR}; backend log tail:\n${stdout.slice(-4000)}`);
  }
  await run(`${compose} down --remove-orphans`);
  if (process.env.IT_KEEP_DATA !== '1') {
    rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

/**
 * Runs `docker compose exec` inside a running service's container and returns
 * stdout. Throws if the command exits non-zero.
 */
export async function composeExec(service: string, command: string): Promise<string> {
  const { stdout } = await run(`${compose} exec -T ${service} ${command}`);
  return stdout;
}

/**
 * Runs a read/write SQL statement against the backend's SQLite DB from inside
 * the backend container and returns the rows (for SELECT) as JSON. Used to
 * inspect render_cache bookkeeping and to backdate timestamps so cadence tests
 * don't have to wait out real floors.
 */
export async function sqlInBackend<T = Record<string, unknown>>(
  sql: string,
  params: Array<string | number> = [],
): Promise<T[]> {
  const payload = Buffer.from(JSON.stringify({ sql, params })).toString('base64');
  const script =
    `const D=require('better-sqlite3');` +
    `const {sql,params}=JSON.parse(Buffer.from('${payload}','base64').toString());` +
    `const db=new D(process.env.DB_PATH||'/data/db.sqlite');db.pragma('busy_timeout = 5000');` +
    `const st=db.prepare(sql);` +
    `const out=st.reader?st.all(...params):(st.run(...params),[]);` +
    `db.close();process.stdout.write(JSON.stringify(out));`;
  const stdout = await composeExec('backend', `node --input-type=commonjs -e "${script}"`);
  return JSON.parse(stdout) as T[];
}
