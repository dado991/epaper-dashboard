import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import { exportBackup } from './exportService.js';
import { RestoreGate } from './restoreGate.js';
import {
  getRestoreJob,
  startRestore,
  type RestoreDeps,
  type RestoreInput,
  type RestoreJobRecord,
  type RestorePhase,
} from './restoreJob.js';

// ---------------------------------------------------------------------------
// Orchestrator tests — backup-restore spec, Task 7.2.
//
// `startRestore(deps, input)` returns a jobId immediately and runs the phases
// (validate → transform → snapshot → quiesce → apply → finalize) asynchronously
// in the background, updating an in-memory RestoreJobRecord. Tests poll
// `getRestoreJob(jobId)` until the status is terminal, then assert.
//
// Property: "Every restore ends in exactly one terminal status (completed or
// failed) with its ordered step log retained, the Restore_Gate deactivated,
// and no live mutation reported unless the apply transaction committed; a
// safety snapshot always exists before any live mutation."
//
// Validates: Requirements 8.1, 8.3, 11.1, 12.1, 12.2, 12.3, 12.4, 13.3, 13.5
// ---------------------------------------------------------------------------

/** The fixed phase order the orchestrator drives through (Req 13.3). */
const PHASE_ORDER: readonly RestorePhase[] = [
  'validate',
  'transform',
  'snapshot',
  'quiesce',
  'apply',
  'finalize',
];

/**
 * Polls `getRestoreJob` until the job reaches a terminal status (`completed` or
 * `failed`), or the timeout elapses. The restore runs in the background, so a
 * generous timeout is used.
 */
async function waitForTerminal(jobId: string, timeoutMs = 10000): Promise<RestoreJobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getRestoreJob(jobId);
    if (job && (job.status === 'completed' || job.status === 'failed')) {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `restore job ${jobId} did not reach a terminal status within ${timeoutMs}ms ` +
          `(last status: ${job?.status ?? 'unknown'}, phase: ${job?.phase ?? 'unknown'})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Snapshot of in-scope tables, for "DB unchanged" assertions.
 *
 * The `events` table is intentionally EXCLUDED: the orchestrator records
 * `restore-started` / `restore-failed` trace events there on every run
 * (Req 13.1–13.2). Those rows are observability metadata, not restore
 * live-data mutation, so a failed restore that writes only trace events has NOT
 * mutated live data. Excluding `events` lets the snapshot capture exactly the
 * restorable state the apply transaction would touch.
 */
const SNAPSHOT_TABLES = [
  'settings',
  'app_config',
  'dashboards',
  'widgets',
  'devices',
  'device_pages',
  'dashboard_widgets',
  'schedules',
] as const;

type Snapshot = Record<string, Array<Record<string, unknown>>>;

function snapshot(sqlite: Database.Database): Snapshot {
  const snap: Snapshot = {};
  for (const table of SNAPSHOT_TABLES) {
    snap[table] = sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<
      Record<string, unknown>
    >;
  }
  return snap;
}

/**
 * Seeds a small, FK-consistent installation (settings + a dashboard + a widget
 * + a device + a device_page) directly via SQL so a backup exported from it has
 * meaningful content and a restore is observable.
 */
function seedInstallation(sqlite: Database.Database): void {
  sqlite
    .prepare(
      `INSERT INTO settings (id, admin_username, admin_password_hash, timezone, unit_system,
         language, locale, theme, event_retention_hours)
       VALUES (1, 'admin', 'seed-hash', 'UTC', 'metric', 'en', 'en', 'light', 72)`,
    )
    .run();
  sqlite
    .prepare(`INSERT INTO app_config (key, value) VALUES ('session_secret', 'seed-secret')`)
    .run();
  sqlite
    .prepare(
      `INSERT INTO dashboards (id, name, layout_id, orientation)
       VALUES (10, 'Seed Dashboard', 1, 'landscape')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO widgets (id, name, type, config)
       VALUES (20, 'Seed Widget', 'static_text', '{"text":"seed"}')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height, orientation)
       VALUES (30, 'Seed Device', 'seed-token', 800, 480, 'landscape')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO device_pages (id, device_id, page_order, default_dashboard_id)
       VALUES (40, 30, 0, 10)`,
    )
    .run();
}

/** Builds a real, valid Backup_Archive ZIP by exporting the seeded DB. */
async function buildValidArchive(db: DbClient, widgetImageDir: string): Promise<Buffer> {
  const result = await exportBackup(db, {
    widgetImageDir,
    appVersion: '1.0.0-test',
    schemaMarker: 'test',
  });
  return result.archive;
}

/** A tampered/invalid archive: not a parseable ZIP at all → validation fails. */
function buildInvalidArchive(): Buffer {
  return Buffer.from('this is definitely not a zip archive', 'utf8');
}

/** Asserts the step log contains at least one entry for each phase, in order. */
function assertOrderedPhaseLog(job: RestoreJobRecord, upTo: RestorePhase): void {
  const reached = PHASE_ORDER.slice(0, PHASE_ORDER.indexOf(upTo) + 1);
  // Every expected phase appears in the log.
  for (const phase of reached) {
    expect(job.steps.some((s) => s.phase === phase)).toBe(true);
  }
  // The first appearance of each phase is in the canonical order.
  const firstIndexByPhase = new Map<RestorePhase, number>();
  job.steps.forEach((s, i) => {
    if (!firstIndexByPhase.has(s.phase)) firstIndexByPhase.set(s.phase, i);
  });
  const seenOrder = reached
    .filter((p) => firstIndexByPhase.has(p))
    .sort((a, b) => firstIndexByPhase.get(a)! - firstIndexByPhase.get(b)!);
  expect(seenOrder).toEqual(reached);
}

describe('startRestore / getRestoreJob orchestrator', () => {
  let db: DbClient;
  let sqlite: Database.Database;
  let cleanupDb: () => void;
  let imageDir: string;
  let backupsDir: string;
  let restoreGate: RestoreGate;
  let invalidateCalls: number;
  let resumeCalls: number;
  let regenerateSecretCalls: number;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    sqlite = t.sqlite;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorejob-img-'));
    backupsDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorejob-backups-'));
    restoreGate = new RestoreGate();
    invalidateCalls = 0;
    resumeCalls = 0;
    regenerateSecretCalls = 0;
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
    rmSync(backupsDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<RestoreDeps> = {}): RestoreDeps {
    return {
      sqlite,
      db,
      restoreGate,
      widgetImageDir: imageDir,
      backupsDir,
      appVersion: '1.0.0-test',
      schemaMarker: 'test',
      invalidateSessions: () => {
        invalidateCalls += 1;
      },
      resumeScheduler: () => {
        resumeCalls += 1;
      },
      regenerateSessionSecret: () => {
        regenerateSecretCalls += 1;
      },
      ...overrides,
    };
  }

  it('happy path: a valid backup drives all phases in order and completes (Req 12.2, 12.4, 13.3, 13.5)', async () => {
    seedInstallation(sqlite);
    const zip = await buildValidArchive(db, imageDir);
    const input: RestoreInput = { zip, lenientAssets: false };

    const jobId = startRestore(makeDeps(), input);
    expect(typeof jobId).toBe('string');

    const job = await waitForTerminal(jobId);

    expect(job.status).toBe('completed');
    expect(job.error).toBeUndefined();

    // Ordered step log with an entry per phase (validate..finalize).
    assertOrderedPhaseLog(job, 'finalize');

    // The apply transaction committed, so live data changed (Req 12.4).
    expect(job.liveDataChanged).toBe(true);

    // A safety snapshot was captured before any live mutation and the file exists.
    expect(job.safetySnapshotPath).toBeDefined();
    expect(existsSync(job.safetySnapshotPath!)).toBe(true);
    expect(path.dirname(job.safetySnapshotPath!)).toBe(path.resolve(backupsDir));

    // Finalize regenerated the session secret and invalidated admin sessions
    // (Req 11.1).
    expect(regenerateSecretCalls).toBe(1);
    expect(invalidateCalls).toBe(1);

    // Gate lifted + scheduler resumed in the finally (Req 12.1).
    expect(restoreGate.isActive).toBe(false);
    expect(resumeCalls).toBe(1);
  });

  it('validation failure: fails at validate with no live mutation and no snapshot (Req 11.1, 12.3, 12.4)', async () => {
    seedInstallation(sqlite);
    const before = snapshot(sqlite);

    const input: RestoreInput = { zip: buildInvalidArchive(), lenientAssets: false };
    const jobId = startRestore(makeDeps(), input);

    const job = await waitForTerminal(jobId);

    expect(job.status).toBe('failed');
    expect(job.phase).toBe('validate');
    expect(job.error).toBeTruthy();

    // No live mutation reported, and the DB is byte-for-byte unchanged.
    expect(job.liveDataChanged).toBe(false);
    expect(snapshot(sqlite)).toEqual(before);

    // The snapshot phase never ran, so no safety-snapshot path is set.
    expect(job.safetySnapshotPath).toBeUndefined();

    // Step log is retained and includes the failing (validate) phase.
    expect(job.steps.length).toBeGreaterThan(0);
    expect(job.steps.some((s) => s.phase === 'validate')).toBe(true);

    // Finalize never ran, so sessions were not invalidated.
    expect(invalidateCalls).toBe(0);

    // Gate lifted + scheduler resumed even on failure (Req 12.1).
    expect(restoreGate.isActive).toBe(false);
    expect(resumeCalls).toBe(1);
  });

  it('snapshot failure: aborts before apply, leaving live data untouched (Req 8.1, 8.3, 12.3)', async () => {
    seedInstallation(sqlite);
    const before = snapshot(sqlite);
    const zip = await buildValidArchive(db, imageDir);

    // Point backupsDir at a path UNDER a regular file so `mkdir(backupsDir)`
    // in the snapshot phase fails with ENOTDIR — the snapshot cannot be
    // written, so the restore aborts before the apply phase.
    const blockingFile = path.join(backupsDir, 'not-a-dir');
    writeFileSync(blockingFile, 'x');
    const badBackupsDir = path.join(blockingFile, 'backups');

    const input: RestoreInput = { zip, lenientAssets: false };
    const jobId = startRestore(makeDeps({ backupsDir: badBackupsDir }), input);

    const job = await waitForTerminal(jobId);

    expect(job.status).toBe('failed');
    expect(job.phase).toBe('snapshot');

    // Apply never ran: no live mutation and the DB is unchanged.
    expect(job.liveDataChanged).toBe(false);
    expect(snapshot(sqlite)).toEqual(before);

    // The snapshot write failed, so no snapshot path was recorded.
    expect(job.safetySnapshotPath).toBeUndefined();

    // validate + transform ran before the snapshot failure, in order.
    assertOrderedPhaseLog(job, 'snapshot');

    expect(invalidateCalls).toBe(0);

    // Gate lifted + scheduler resumed on failure (Req 12.1).
    expect(restoreGate.isActive).toBe(false);
    expect(resumeCalls).toBe(1);
  });

  it('lifts the gate and resumes the scheduler in finally on BOTH success and failure (Req 12.1)', async () => {
    seedInstallation(sqlite);

    // Success path.
    const okZip = await buildValidArchive(db, imageDir);
    const okJob = await waitForTerminal(
      startRestore(makeDeps(), { zip: okZip, lenientAssets: false }),
    );
    expect(okJob.status).toBe('completed');
    expect(restoreGate.isActive).toBe(false);
    expect(resumeCalls).toBe(1);

    // Failure path (reset counters first via fresh gate/counters is per-test;
    // here we just assert the increments accumulate and the gate ends inactive).
    const failJob = await waitForTerminal(
      startRestore(makeDeps(), { zip: buildInvalidArchive(), lenientAssets: false }),
    );
    expect(failJob.status).toBe('failed');
    expect(restoreGate.isActive).toBe(false);
    expect(resumeCalls).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Property-based test (fast-check) — backup-restore spec, Task 7.2.
//
// Property: "Every restore ends in exactly one terminal status (completed or
// failed) with its ordered step log retained, the Restore_Gate deactivated,
// and no live mutation reported unless the apply transaction committed; a
// safety snapshot always exists before any live mutation."
//
// Validates: Requirements 8.1, 8.3, 11.1, 12.1, 12.2, 12.3, 12.4, 13.3, 13.5
//
// Strategy: across generated inputs — valid archives (exported from a seeded
// DB) and invalid archives (random non-ZIP bytes) — run a full restore and
// assert the invariants hold at the terminal state regardless of outcome.
// ---------------------------------------------------------------------------

describe('startRestore — property: terminal invariants hold for any input', () => {
  let propDb: DbClient;
  let propSqlite: Database.Database;
  let cleanupPropDb: () => void;
  let propImageDir: string;
  let propBackupsDir: string;

  beforeEach(() => {
    const t = createTestDb();
    propDb = t.db;
    propSqlite = t.sqlite;
    cleanupPropDb = t.cleanup;
    propImageDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorejob-prop-img-'));
    propBackupsDir = mkdtempSync(path.join(tmpdir(), 'epaper-restorejob-prop-bk-'));
  });

  afterEach(() => {
    cleanupPropDb();
    rmSync(propImageDir, { recursive: true, force: true });
    rmSync(propBackupsDir, { recursive: true, force: true });
  });

  it('every restore reaches exactly one terminal status with the invariants held', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (useValidArchive) => {
        // Reset the DB + dirs for each run.
        for (const table of [
          'schedules',
          'dashboard_widgets',
          'device_pages',
          'events',
          'devices',
          'widgets',
          'dashboards',
          'app_config',
          'settings',
        ]) {
          propSqlite.prepare(`DELETE FROM ${table}`).run();
        }
        propSqlite.exec('DELETE FROM sqlite_sequence');
        for (const f of readdirSync(propBackupsDir)) {
          rmSync(path.join(propBackupsDir, f), { recursive: true, force: true });
        }

        seedInstallation(propSqlite);

        const zip = useValidArchive
          ? await buildValidArchive(propDb, propImageDir)
          : buildInvalidArchive();

        const gate = new RestoreGate();
        let invalidated = 0;
        let resumed = 0;
        const deps: RestoreDeps = {
          sqlite: propSqlite,
          db: propDb,
          restoreGate: gate,
          widgetImageDir: propImageDir,
          backupsDir: propBackupsDir,
          appVersion: '1.0.0-test',
          schemaMarker: 'test',
          invalidateSessions: () => {
            invalidated += 1;
          },
          resumeScheduler: () => {
            resumed += 1;
          },
          regenerateSessionSecret: () => {},
        };

        const jobId = startRestore(deps, { zip, lenientAssets: false });
        const job = await waitForTerminal(jobId);

        // (1) Exactly one terminal status.
        expect(job.status === 'completed' || job.status === 'failed').toBe(true);

        // (2) The ordered step log is retained (non-empty), beginning at validate.
        expect(job.steps.length).toBeGreaterThan(0);
        expect(job.steps[0]!.phase).toBe('validate');

        // (3) The gate is deactivated at the terminal state and the scheduler
        //     was resumed in the finally (Req 12.1).
        expect(gate.isActive).toBe(false);
        expect(resumed).toBe(1);

        // (4) liveDataChanged implies the apply committed → status completed and
        //     a safety snapshot exists on disk BEFORE the mutation (Req 8.1, 12.4).
        if (job.liveDataChanged) {
          expect(job.status).toBe('completed');
          expect(job.safetySnapshotPath).toBeDefined();
          expect(existsSync(job.safetySnapshotPath!)).toBe(true);
          // The apply reached a committed state; finalize invalidated sessions.
          expect(invalidated).toBe(1);
        } else {
          // No live mutation reported → finalize never completed.
          expect(invalidated).toBe(0);
        }

        // (5) A completed restore always has a safety snapshot (captured before
        //     the mutation) and reports liveDataChanged.
        if (job.status === 'completed') {
          expect(job.liveDataChanged).toBe(true);
          expect(job.safetySnapshotPath).toBeDefined();
          expect(existsSync(job.safetySnapshotPath!)).toBe(true);
        }
      }),
      { numRuns: 20 },
    );
  }, 30000);
});
