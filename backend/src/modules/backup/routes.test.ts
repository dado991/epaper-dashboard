// ---------------------------------------------------------------------------
// Backup download route (Feature: backup-restore, Task 2.2)
//
// Tests the `GET /api/backup` route registered by `registerBackupRoutes`:
//
//   - 200 + `Content-Type: application/zip` + a `Content-Disposition` that
//     declares an attachment under a timestamped filename (Req 4.1, 4.2)
//   - the response body is a well-formed ZIP (unzippable with fflate) carrying
//     the expected manifest + per-entity data files
//   - a `backup-created` trace event row is recorded after the request (Req 4.3)
//   - a 503 is returned while an active Restore_Gate is injected (Req 15.2)
//
// Uses the isolated route harness (bare Fastify + registerBackupRoutes +
// createTestDb), like settings-updated.event.test.ts, to keep the test focused
// on the backup route rather than the whole admin app. `recordEvent` is
// fire-and-forget (setImmediate + async insert), so we poll the events table
// until the row appears before asserting.
// ---------------------------------------------------------------------------
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { unzipSync, strFromU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import {
  CURRENT_BACKUP_FORMAT_VERSION,
  DATA_FILE_PATHS,
  MANIFEST_PATH,
  type BackupManifest,
} from './format.js';
import { registerBackupRoutes, type RestoreGateLike } from './routes.js';

/** Flushes the fire-and-forget `recordEvent` continuation (setImmediate + insert). */
async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 5));
}

/**
 * Polls the events table for `backup-created` rows until at least one appears or
 * a short timeout elapses, then returns the matching rows. `recordEvent` is
 * fire-and-forget, so a direct read right after the response can race the insert.
 */
async function waitForBackupCreatedEvents(
  db: DbClient,
): Promise<Array<typeof schema.events.$inferSelect>> {
  const deadline = Date.now() + 1000;
  for (;;) {
    const rows = await db
      .select()
      .from(schema.events)
      .where(eq(schema.events.eventType, 'backup-created'));
    if (rows.length > 0 || Date.now() > deadline) {
      return rows;
    }
    await flush();
  }
}

describe('GET /api/backup — backup download route', () => {
  let app: FastifyInstance;
  let db: DbClient;
  let cleanupDb: () => void;
  let widgetImageDir: string;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanupDb = testDb.cleanup;
    widgetImageDir = mkdtempSync(path.join(tmpdir(), 'epaper-backup-images-'));
  });

  afterEach(async () => {
    await app.close();
    cleanupDb();
    rmSync(widgetImageDir, { recursive: true, force: true });
  });

  /**
   * Builds the isolated harness. An optional Restore_Gate is injected so the
   * 503 path can be exercised without wiring the whole admin app.
   */
  function setup(restoreGate?: RestoreGateLike): void {
    app = Fastify() as unknown as FastifyInstance;
    registerBackupRoutes(app, db, { widgetImageDir, restoreGate });
  }

  /** Seeds a dashboard so the exported archive carries some non-empty data. */
  async function seedDashboard(): Promise<void> {
    await db
      .insert(schema.dashboards)
      .values({ name: 'Backup Fixture', layoutId: 1, orientation: 'landscape' });
  }

  it('responds 200 with application/zip and a timestamped attachment filename', async () => {
    setup();
    await app.ready();
    await seedDashboard();

    const resp = await app.inject({ method: 'GET', url: '/api/backup' });

    expect(resp.statusCode).toBe(200);
    expect(resp.headers['content-type']).toBe('application/zip');

    // Content-Disposition declares an attachment under a timestamped filename
    // (Req 4.2), e.g. `attachment; filename="backup-2025-01-02T03-04-05Z.zip"`.
    const disposition = resp.headers['content-disposition'];
    expect(disposition).toBeTypeOf('string');
    expect(disposition).toContain('attachment');
    const match = /filename="(backup-[^"]+\.zip)"/.exec(disposition as string);
    expect(match).not.toBeNull();
    const fileName = match![1]!;
    // Timestamped: `backup-<YYYY-MM-DDTHH-MM-SSZ>.zip` — contains an ISO date
    // whose separators are filesystem-safe (`:`/`.` replaced by `-`).
    expect(fileName).toMatch(/^backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.zip$/);
  });

  it('returns a well-formed ZIP carrying the manifest and per-entity data files', async () => {
    setup();
    await app.ready();
    await seedDashboard();

    const resp = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(resp.statusCode).toBe(200);

    // `rawPayload` is the unmodified response body as a Buffer.
    const archive = resp.rawPayload;
    expect(Buffer.isBuffer(archive)).toBe(true);
    expect(archive.length).toBeGreaterThan(0);

    // The archive unzips cleanly (valid ZIP) and contains the manifest.
    const entries = unzipSync(new Uint8Array(archive));
    expect(Object.keys(entries)).toContain(MANIFEST_PATH);

    const manifest = JSON.parse(strFromU8(entries[MANIFEST_PATH]!)) as BackupManifest;
    expect(manifest.backupFormatVersion).toBe(CURRENT_BACKUP_FORMAT_VERSION);
    // Every per-entity data file declared by the format is present in the archive.
    for (const dataPath of Object.values(DATA_FILE_PATHS)) {
      expect(Object.keys(entries)).toContain(dataPath);
    }
    // The seeded dashboard is reflected in the manifest counts + the data file.
    expect(manifest.counts.dashboards).toBe(1);
    const dashboards = JSON.parse(strFromU8(entries[DATA_FILE_PATHS.dashboards]!)) as Array<{
      name: string;
    }>;
    expect(dashboards).toHaveLength(1);
    expect(dashboards[0]!.name).toBe('Backup Fixture');
  });

  it('records a backup-created trace event after a successful download (Req 4.3)', async () => {
    setup();
    await app.ready();
    await seedDashboard();

    const resp = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(resp.statusCode).toBe(200);

    const events = await waitForBackupCreatedEvents(db);
    expect(events).toHaveLength(1);
    expect(events[0]!.eventType).toBe('backup-created');
  });

  it('returns 503 while the Restore_Gate is active (Req 15.2)', async () => {
    const activeGate: RestoreGateLike = { isActive: true };
    setup(activeGate);
    await app.ready();
    await seedDashboard();

    const resp = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(resp.statusCode).toBe(503);

    // No backup-created event is recorded when the download is rejected.
    await flush();
    const events = await db
      .select()
      .from(schema.events)
      .where(eq(schema.events.eventType, 'backup-created'));
    expect(events).toHaveLength(0);
  });
});
