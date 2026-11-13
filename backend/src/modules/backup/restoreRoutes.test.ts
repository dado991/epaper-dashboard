// ---------------------------------------------------------------------------
// Restore API routes (Feature: backup-restore, Task 8.2)
//
// Tests the restore endpoints registered by `registerRestoreRoutes`:
//
//   - POST /api/restore
//       - works during first-run setup (no settings row) → 202 { jobId }
//         (first-run restore, Req 14.7)
//       - on a setup-complete installation WITHOUT auth → 401 (Req 14.7)
//       - on a setup-complete installation WITH an authenticated session →
//         202 { jobId } (Req 14.7)
//       - while the Restore_Gate is active → 503 (Req 15.1)
//       - with no file / empty body → 400 (Req 13.1)
//   - GET /api/restore/:jobId
//       - returns the Restore_Job record for a known id (Req 13.2)
//       - 404 for an unknown id (Req 13.2)
//
// The harness registers multipart + cookie + session + settings routes + the
// restore routes on a bare Fastify instance (mirroring how `app.ts` wires them
// ahead of the auth hook) so the "setup-incomplete OR authenticated" guard and
// the gate can be exercised in isolation with a real `RestoreGate` and a
// `getRestoreDeps` factory wired to the test DB and a real backups temp dir.
//
// A real Backup_Archive is produced via `exportBackup` over the seeded DB and
// uploaded as a multipart/form-data body (built by hand). Starting a real
// restore runs the orchestrator in the background; these route tests assert the
// response shape and that the job is registered (`getRestoreJob(jobId)`), not
// the full restore completion (that is covered by 7.2). The injected
// `invalidateSessions`/`resumeScheduler` hooks are spies so the background run
// stays self-contained.
// ---------------------------------------------------------------------------
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifySession from '@fastify/session';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type Database from 'better-sqlite3';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { completeSetup } from '../settings/service.js';
import { registerSettingsRoutes } from '../settings/routes.js';
import { exportBackup } from './exportService.js';
import {
  getRestoreJob,
  type RestoreDeps,
  type SchedulerResume,
  type SessionInvalidator,
} from './restoreJob.js';
import { RestoreGate } from './restoreGate.js';
import { registerRestoreRoutes } from './routes.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

/** A simple multipart/form-data field (archive file or a plain text field). */
interface MultipartFilePart {
  name: string;
  filename: string;
  contentType: string;
  content: Buffer;
}
interface MultipartFieldPart {
  name: string;
  value: string;
}

/**
 * Builds a multipart/form-data request body + headers for `app.inject`. Fastify
 * light-my-request accepts a Buffer payload with an explicit `content-type`
 * carrying the boundary, which `@fastify/multipart` then parses.
 */
function buildMultipart(parts: Array<MultipartFilePart | MultipartFieldPart>): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const boundary = `----epaperTestBoundary${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ('filename' in part) {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.contentType}\r\n\r\n`,
        ),
      );
      chunks.push(part.content);
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`),
      );
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** Ids of restore jobs a test started through the API (awaited in afterEach). */
const restoreJobsStarted: string[] = [];

describe('restore API routes (Task 8.2)', () => {
  let app: FastifyInstance;
  let db: DbClient;
  let sqlite: Database.Database;
  let cleanupDb: () => void;
  let widgetImageDir: string;
  let backupsDir: string;
  let restoreGate: RestoreGate;
  let invalidateSessions: ReturnType<typeof vi.fn<SessionInvalidator>>;
  let resumeScheduler: ReturnType<typeof vi.fn<SchedulerResume>>;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    sqlite = testDb.sqlite;
    cleanupDb = testDb.cleanup;
    widgetImageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restore-images-'));
    backupsDir = mkdtempSync(path.join(tmpdir(), 'epaper-restore-backups-'));
    restoreGate = new RestoreGate();
    invalidateSessions = vi.fn<SessionInvalidator>();
    resumeScheduler = vi.fn<SchedulerResume>();
  });

  afterEach(async () => {
    // Jobs run in the background; let them finish so the process-wide
    // "restore running" flag is clear before the next test starts one.
    while (restoreJobsStarted.some((id) => getRestoreJob(id)?.status === 'running')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    restoreJobsStarted.length = 0;
    await app.close();
    cleanupDb();
    rmSync(widgetImageDir, { recursive: true, force: true });
    rmSync(backupsDir, { recursive: true, force: true });
  });

  /**
   * Builds the isolated restore-route harness: multipart + cookie + session +
   * settings routes + restore routes, with a real gate and a `getRestoreDeps`
   * factory wired to the test DB, a real backups dir, and spy hooks. Mirrors
   * `app.ts`, which registers the restore routes ahead of the admin auth hook.
   */
  async function setup(): Promise<void> {
    app = Fastify() as unknown as FastifyInstance;
    await app.register(fastifyCookie);
    await app.register(fastifyMultipart, { limits: { fileSize: 5 * 1024 * 1024 } });
    await app.register(fastifySession, {
      secret: SESSION_SECRET,
      cookie: { secure: false, httpOnly: true, sameSite: 'lax', path: '/' },
    });

    registerSettingsRoutes(app, db);
    registerRestoreRoutes(app, db, {
      restoreGate,
      getRestoreDeps: (): RestoreDeps => ({
        sqlite,
        db,
        restoreGate,
        widgetImageDir,
        backupsDir,
        appVersion: '0.0.0-test',
        schemaMarker: 'test',
        invalidateSessions,
        resumeScheduler,
        regenerateSessionSecret: () => {},
      }),
    });

    await app.ready();
  }

  /** Seeds a dashboard so the exported archive carries non-empty data. */
  async function seedDashboard(): Promise<void> {
    await db
      .insert(schema.dashboards)
      .values({ name: 'Restore Fixture', layoutId: 1, orientation: 'landscape' });
  }

  /** Builds a real Backup_Archive from the current DB state via `exportBackup`. */
  async function buildArchive(): Promise<Buffer> {
    const { archive } = await exportBackup(db, {
      widgetImageDir,
      appVersion: '0.0.0-test',
      schemaMarker: 'test',
    });
    return archive;
  }

  /** Builds a multipart body carrying the given archive as the upload file. */
  function archiveUpload(archive: Buffer): {
    payload: Buffer;
    headers: Record<string, string>;
  } {
    return buildMultipart([
      { name: 'file', filename: 'backup.zip', contentType: 'application/zip', content: archive },
    ]);
  }

  /** Completes first-run setup and returns an authenticated session cookie. */
  async function setupAndLogin(): Promise<string> {
    await completeSetup(db, {
      username: 'admin',
      password: 'super-secret-password',
      timezone: 'UTC',
      unitSystem: 'metric',
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'super-secret-password' },
    });
    expect(login.statusCode).toBe(200);
    const header = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'][0]
      : login.headers['set-cookie'];
    expect(header).toBeTypeOf('string');
    return (header as string).split(';')[0] ?? '';
  }

  it('starts a restore during first-run setup (no session) → 202 { jobId } (Req 14.7)', async () => {
    await setup();
    await seedDashboard();
    const archive = await buildArchive();

    const { payload, headers } = archiveUpload(archive);
    const resp = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });

    expect(resp.statusCode).toBe(202);
    const body = resp.json() as { jobId: string };
    restoreJobsStarted.push(body.jobId);
    expect(body.jobId).toBeTypeOf('string');
    expect(body.jobId.length).toBeGreaterThan(0);
    // The job object exists immediately after startRestore returns (Req 13.1).
    expect(getRestoreJob(body.jobId)).toBeDefined();
    expect(getRestoreJob(body.jobId)!.id).toBe(body.jobId);
  });

  it('rejects an unauthenticated restore on a setup-complete installation → 401 (Req 14.7)', async () => {
    await setup();
    // Complete setup WITHOUT logging in, so no session cookie is sent.
    await completeSetup(db, {
      username: 'admin',
      password: 'super-secret-password',
      timezone: 'UTC',
      unitSystem: 'metric',
    });
    const archive = await buildArchive();

    const { payload, headers } = archiveUpload(archive);
    const resp = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });

    expect(resp.statusCode).toBe(401);
    expect(resp.json()).toEqual({ error: 'Unauthorized' });
  });

  it('starts a restore for an authenticated session on a setup-complete installation → 202 { jobId } (Req 14.7)', async () => {
    await setup();
    const cookie = await setupAndLogin();
    const archive = await buildArchive();

    const { payload, headers } = archiveUpload(archive);
    const resp = await app.inject({
      method: 'POST',
      url: '/api/restore',
      payload,
      headers: { ...headers, cookie },
    });

    expect(resp.statusCode).toBe(202);
    const body = resp.json() as { jobId: string };
    restoreJobsStarted.push(body.jobId);
    expect(body.jobId).toBeTypeOf('string');
    expect(getRestoreJob(body.jobId)).toBeDefined();
  });

  it('rejects a second concurrent restore while the gate is active → 503 (Req 15.1)', async () => {
    await setup();
    await seedDashboard();
    const archive = await buildArchive();

    // Simulate an in-progress restore by activating the gate directly.
    restoreGate.begin();

    const { payload, headers } = archiveUpload(archive);
    const resp = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });

    expect(resp.statusCode).toBe(503);
    expect(resp.json()).toEqual({ error: 'A restore is already in progress' });

    restoreGate.end();
  });

  it('two concurrent restore uploads start one job and refuse the other → 503', async () => {
    await setup();
    await seedDashboard();
    const archive = await buildArchive();
    // Both requests pass the (still inactive) gate check before either job
    // reaches the quiesce step; only the running flag can refuse the second.
    const upload = () => {
      const { payload, headers } = archiveUpload(archive);
      return app.inject({ method: 'POST', url: '/api/restore', payload, headers });
    };
    const responses = await Promise.all([upload(), upload()]);
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([202, 503]);
    const accepted = responses.find((r) => r.statusCode === 202)!;
    restoreJobsStarted.push((accepted.json() as { jobId: string }).jobId);
    const refused = responses.find((r) => r.statusCode === 503)!;
    expect(refused.json()).toEqual({ error: 'A restore is already in progress' });
  });

  it('rejects an upload with no file part → 400 (Req 13.1)', async () => {
    await setup();

    // A multipart body carrying only a text field (no file part at all).
    const { payload, headers } = buildMultipart([{ name: 'lenientAssets', value: 'false' }]);
    const resp = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });

    expect(resp.statusCode).toBe(400);
    expect((resp.json() as { error: string }).error).toBeTypeOf('string');
  });

  it('rejects an empty archive file → 400 (Req 13.1)', async () => {
    await setup();

    const { payload, headers } = archiveUpload(Buffer.alloc(0));
    const resp = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });

    expect(resp.statusCode).toBe(400);
    expect((resp.json() as { error: string }).error).toBe('Uploaded backup archive is empty');
  });

  it('GET /api/restore/:jobId returns the job record for a known id (Req 13.2)', async () => {
    await setup();
    await seedDashboard();
    const archive = await buildArchive();

    const { payload, headers } = archiveUpload(archive);
    const started = await app.inject({ method: 'POST', url: '/api/restore', payload, headers });
    expect(started.statusCode).toBe(202);
    const { jobId } = started.json() as { jobId: string };
    restoreJobsStarted.push(jobId);

    const resp = await app.inject({ method: 'GET', url: `/api/restore/${jobId}` });
    expect(resp.statusCode).toBe(200);
    const job = resp.json() as { id: string; status: string; steps: unknown[] };
    expect(job.id).toBe(jobId);
    expect(['running', 'completed', 'failed']).toContain(job.status);
    expect(Array.isArray(job.steps)).toBe(true);
  });

  it('GET /api/restore/:jobId returns 404 for an unknown id (Req 13.2)', async () => {
    await setup();

    const resp = await app.inject({
      method: 'GET',
      url: '/api/restore/00000000-0000-0000-0000-000000000000',
    });

    expect(resp.statusCode).toBe(404);
    expect(resp.json()).toEqual({ error: 'Restore job not found' });
  });
});
