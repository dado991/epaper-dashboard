/**
 * Single running restore: `startRestore` refuses a second job while one is
 * still running (the gate only becomes active at the quiesce step), and the
 * running flag is cleared whatever the first job's outcome (completed, failed
 * validation, or paused at needs-confirmation).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import { exportBackup } from './exportService.js';
import { RestoreGate } from './restoreGate.js';
import {
  getRestoreJob,
  RestoreAlreadyRunningError,
  startRestore,
  type RestoreDeps,
  type RestoreJobRecord,
} from './restoreJob.js';

// The transform chain is replaced by a switch so one test can make the upgrade
// report skipped rows (an older archive that needs a partial-restore decision).
const transformControl = vi.hoisted(() => ({ skip: false }));
vi.mock('./transform.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./transform.js')>();
  return {
    ...original,
    transformToCurrent: (...args: Parameters<typeof original.transformToCurrent>) => {
      const result = original.transformToCurrent(...args);
      return transformControl.skip
        ? {
            ...result,
            skipped: [{ entity: 'dashboards', id: 1, label: 'x', reason: 'unknown preset' }],
          }
        : result;
    },
  };
});

async function waitForStatus(
  jobId: string,
  statuses: RestoreJobRecord['status'][],
): Promise<RestoreJobRecord> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const job = getRestoreJob(jobId);
    if (job && statuses.includes(job.status)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not reach ${statuses.join('/')}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('startRestore: only one restore at a time', () => {
  let db: DbClient;
  let sqlite: ReturnType<typeof createTestDb>['sqlite'];
  let cleanupDb: () => void;
  let imageDir: string;
  let backupsDir: string;
  let gate: RestoreGate;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    sqlite = t.sqlite;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorerun-img-'));
    backupsDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorerun-bk-'));
    gate = new RestoreGate();
    transformControl.skip = false;
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
    rmSync(backupsDir, { recursive: true, force: true });
  });

  const deps = (): RestoreDeps => ({
    sqlite,
    db,
    restoreGate: gate,
    widgetImageDir: imageDir,
    backupsDir,
    appVersion: '1.0.0-test',
    schemaMarker: 'test',
    invalidateSessions: () => {},
    resumeScheduler: () => {},
    regenerateSessionSecret: () => {},
  });

  async function archive(): Promise<Buffer> {
    const { archive: zip } = await exportBackup(db, {
      widgetImageDir: imageDir,
      appVersion: '1.0.0-test',
      schemaMarker: 'test',
    });
    return zip;
  }

  it('refuses a second restore while the first is running, then accepts one again', async () => {
    const zip = await archive();
    const first = startRestore(deps(), { zip, lenientAssets: false });
    // The gate is not active yet (validate/snapshot run first), so only the
    // running flag can refuse the second job.
    expect(gate.isActive).toBe(false);
    expect(() => startRestore(deps(), { zip, lenientAssets: false })).toThrow(
      RestoreAlreadyRunningError,
    );

    expect((await waitForStatus(first, ['completed', 'failed'])).status).toBe('completed');
    expect(gate.generation).toBe(1); // only the first job ever began the gate

    const again = startRestore(deps(), { zip, lenientAssets: false });
    expect((await waitForStatus(again, ['completed', 'failed'])).status).toBe('completed');
  });

  it('clears the flag after a validation failure', async () => {
    const bad = startRestore(deps(), { zip: Buffer.from('not a zip'), lenientAssets: false });
    expect((await waitForStatus(bad, ['failed'])).status).toBe('failed');
    expect(gate.isActive).toBe(false);

    const ok = startRestore(deps(), { zip: await archive(), lenientAssets: false });
    expect((await waitForStatus(ok, ['completed', 'failed'])).status).toBe('completed');
  });

  it('clears the flag when the job stops at needs-confirmation, without touching live data', async () => {
    transformControl.skip = true;
    const paused = startRestore(deps(), { zip: await archive(), lenientAssets: false });
    const job = await waitForStatus(paused, ['needs-confirmation']);
    expect(job.liveDataChanged).toBe(false);
    expect(gate.isActive).toBe(false);
    expect(gate.generation).toBe(0);

    transformControl.skip = false;
    const ok = startRestore(deps(), { zip: await archive(), lenientAssets: false });
    expect((await waitForStatus(ok, ['completed', 'failed'])).status).toBe('completed');
  });
});
